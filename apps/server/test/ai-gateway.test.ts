import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { auditLogs, aiEngines } from '../src/db/schema.js';
import { encryptAiKey } from '../src/services/ai/crypto.js';
import { AiGatewayError, AiNotConfiguredError, chatViaGateway, resetGatewayState } from '../src/services/ai/gateway.js';
import { MockAiServer } from './utils/mock-ai-server.js';

let db: AppDb;
let sqlite: SqliteHandle;
let mock: MockAiServer;

beforeAll(async () => {
  mock = await new MockAiServer().start();
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db);
});
beforeEach(() => {
  mock.reset(); resetGatewayState();
  db.delete(auditLogs).run();
  db.delete(aiEngines).run();
});
afterAll(async () => { await mock.close(); sqlite.close(); });

function addEngine(name: string, key: string, isPrimary: boolean) {
  const now = new Date().toISOString();
  return db.insert(aiEngines).values({
    kind: 'text', protocol: 'openai_compat', name, baseUrl: mock.url, model: 'mock-model-a', apiKeyEnc: encryptAiKey(db, key),
    enabled: true, isPrimary, extraJson: '{}', createdAt: now, updatedAt: now,
  }).returning().get();
}

describe('T-04 AI 网关主备冷却与审计', () => {
  it('主 429 自动切备、冷却窗口内直接走备，审计 detail 无 Key 无正文', async () => {
    const primary = addEngine('主引擎', 'primary-secret-1234', true);
    const fallback = addEngine('备引擎', 'fallback-secret-5678', false);
    mock.enqueue({ status: 429, errorMessage: 'rate limit' });
    mock.enqueue({ text: 'fallback answer' });
    const result = await chatViaGateway(db, { kind: 'text', stream: false, actorId: null, messages: [{ role: 'user', content: 'CUSTOMER_PRIVATE_BODY' }] });
    expect(result.text).toBe('fallback answer');
    expect(result.engine.id).toBe(fallback.id);
    expect(mock.requests).toHaveLength(2);
    const logs = db.select().from(auditLogs).all();
    const failover = logs.find((row) => row.action === 'AI_GATEWAY_FAILOVER')!;
    expect(failover.entity).toBe('ai_gateway');
    expect(JSON.parse(failover.detailJson)).toMatchObject({ reason: '429', triedEngineIds: [primary.id, fallback.id] });
    expect(failover.detailJson).not.toContain('primary-secret');
    expect(failover.detailJson).not.toContain('CUSTOMER_PRIVATE_BODY');

    mock.enqueue({ text: 'direct fallback' });
    const second = await chatViaGateway(db, { kind: 'text', stream: false, messages: [{ role: 'user', content: 'again' }] });
    expect(second.text).toBe('direct fallback');
    expect(second.engine.id).toBe(fallback.id);
    expect(mock.requests).toHaveLength(3);
    expect(mock.requests.filter((row) => row.headers.authorization === 'Bearer primary-secret-1234')).toHaveLength(1);
    expect(mock.requests.filter((row) => row.headers.authorization === 'Bearer fallback-secret-5678')).toHaveLength(2);
  });

  it('主 429 + 备 500 → 结构化 AI_GATEWAY_FAILED 与全失败审计', async () => {
    const primary = addEngine('主引擎', 'secret-a', true);
    const fallback = addEngine('备引擎', 'secret-b', false);
    mock.enqueue({ status: 429 });
    mock.enqueue({ status: 500 });
    await expect(chatViaGateway(db, { kind: 'text', stream: false, actorId: null, messages: [{ role: 'user', content: 'PRIVATE_PROMPT' }] })).rejects.toMatchObject({ code: 'AI_GATEWAY_FAILED' });
    const logs = db.select().from(auditLogs).all();
    const allFailed = logs.find((row) => row.action === 'AI_GATEWAY_ALL_FAILED')!;
    expect(allFailed).toBeTruthy();
    expect(JSON.parse(allFailed.detailJson)).toMatchObject({ triedEngineIds: [primary.id, fallback.id] });
    expect(allFailed.detailJson).not.toContain('secret-a');
    expect(allFailed.detailJson).not.toContain('PRIVATE_PROMPT');
  });

  it('零启用引擎返回 AiNotConfiguredError；流式首包前 429 也可切备', async () => {
    await expect(chatViaGateway(db, { kind: 'text', stream: false, messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeInstanceOf(AiNotConfiguredError);
    addEngine('主引擎', 'secret-a', true);
    addEngine('备引擎', 'secret-b', false);
    mock.enqueue({ status: 429 });
    mock.enqueue({ chunks: ['A', 'B'], text: 'AB' });
    const result = await chatViaGateway(db, { kind: 'text', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    let text = '';
    for await (const chunk of result.iterable!) text += chunk.delta;
    expect(text).toBe('AB');
    expect(new AiGatewayError('X', 'x').code).toBe('X');
  });

  it('主引擎连续 2 次 5xx 后进入冷却，后续请求不再打到主引擎', async () => {
    const primary = addEngine('5xx 主引擎', 'secret-5xx-primary', true);
    const fallback = addEngine('5xx 备引擎', 'secret-5xx-fallback', false);
    mock.enqueue({ status: 500 }); mock.enqueue({ text: 'fb-1' });
    expect((await chatViaGateway(db, { kind: 'text', stream: false, messages: [{ role: 'user', content: 'one' }] })).text).toBe('fb-1');
    mock.enqueue({ status: 500 }); mock.enqueue({ text: 'fb-2' });
    expect((await chatViaGateway(db, { kind: 'text', stream: false, messages: [{ role: 'user', content: 'two' }] })).text).toBe('fb-2');
    mock.enqueue({ text: 'fb-3' });
    const third = await chatViaGateway(db, { kind: 'text', stream: false, messages: [{ role: 'user', content: 'three' }] });
    expect(third.text).toBe('fb-3');
    expect(third.engine.id).toBe(fallback.id);
    expect(mock.requests.filter((row) => row.headers.authorization === 'Bearer secret-5xx-primary')).toHaveLength(2);
    expect(primary.id).toBeGreaterThan(0);
  });
});
