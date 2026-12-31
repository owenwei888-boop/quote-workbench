import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import * as schema from '../src/db/schema.js';
import { decryptAiKey } from '../src/services/ai/crypto.js';
import { resetGatewayState } from '../src/services/ai/gateway.js';
import { MockAiServer } from './utils/mock-ai-server.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let mock: MockAiServer;
let adminCookie: string;
let salesCookie: string;

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
function req(cookie: string | null, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(path, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
}
async function body<T>(res: Response): Promise<T> { return (await res.json()) as T; }

beforeAll(async () => {
  mock = await new MockAiServer().start();
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
});
beforeEach(() => { mock.reset(); resetGatewayState(); db.delete(schema.aiEngines).run(); });
afterAll(async () => { await mock.close(); sqlite.close(); });

async function createEngine(input: Record<string, unknown>): Promise<Record<string, any>> {
  const res = await req(adminCookie, '/api/ai/engines', {
    method: 'POST',
    body: { kind: 'text', protocol: 'openai_compat', name: '测试引擎', baseUrl: mock.url, model: 'mock-model-a', apiKey: 'test-mock-key-plain-1234abcd', ...input },
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await body<{ engine: Record<string, any> }>(res)).engine;
}

describe('T-02 密钥加密、引擎池 CRUD、主备与 settings', () => {
  it('AES-256-GCM 落库、GET 不回明文、留空保留与 clearApiKey 清空', async () => {
    const engine = await createEngine({ name: 'DeepSeek 主引擎', protocol: 'deepseek' });
    expect(engine.hasApiKey).toBe(true);
    expect(engine.apiKeyMask).toBe('****abcd');
    expect(JSON.stringify(engine)).not.toContain('test-mock-key');
    const row = db.select().from(schema.aiEngines).where(eq(schema.aiEngines.id, engine.id)).get()!;
    expect(row.apiKeyEnc).not.toContain('test-mock-key');
    expect(row.apiKeyEnc).not.toBe('test-mock-key-plain-1234abcd');
    expect(decryptAiKey(db, row.apiKeyEnc)).toBe('test-mock-key-plain-1234abcd');

    const listText = await (await req(adminCookie, '/api/ai/engines')).text();
    expect(listText).not.toContain('test-mock-key');
    expect(listText).toContain('****abcd');

    const keep = await req(adminCookie, '/api/ai/engines/' + engine.id, { method: 'PUT', body: { name: '改名', apiKey: '', baseUrl: mock.url, model: 'mock-model-a' } });
    expect(keep.status).toBe(200);
    const keptRow = db.select().from(schema.aiEngines).where(eq(schema.aiEngines.id, engine.id)).get()!;
    expect(decryptAiKey(db, keptRow.apiKeyEnc)).toBe('test-mock-key-plain-1234abcd');
    expect(keptRow.name).toBe('改名');

    const cleared = await req(adminCookie, '/api/ai/engines/' + engine.id, { method: 'PUT', body: { clearApiKey: true } });
    const clearedBody = await body<{ engine: Record<string, any> }>(cleared);
    expect(clearedBody.engine.hasApiKey).toBe(false);
    expect(clearedBody.engine.apiKeyMask).toBe('');
    expect(db.select().from(schema.aiEngines).where(eq(schema.aiEngines.id, engine.id)).get()!.apiKeyEnc).toBe('');
  });

  it('主引擎同 kind 切换旧 primary 让位；删除后主标志消失', async () => {
    const first = await createEngine({ name: '主 1', isPrimary: true });
    const second = await createEngine({ name: '主 2', protocol: 'openai_compat', isPrimary: true });
    const rows = db.select().from(schema.aiEngines).all();
    expect(rows.find((row) => row.id === first.id)?.isPrimary).toBe(false);
    expect(rows.find((row) => row.id === second.id)?.isPrimary).toBe(true);
    const del = await req(adminCookie, '/api/ai/engines/' + second.id, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(db.select().from(schema.aiEngines).all()).toHaveLength(1);
    expect(db.select().from(schema.aiEngines).all()[0]!.isPrimary).toBe(false);
  });

  it('连通测试/模型列表/并发锁；sales 访问全部管理端点 403；settings 双开关门禁', async () => {
    const engine = await createEngine({ name: '测试引擎' });
    mock.enqueue({ text: 'OK' });
    const testRes = await req(adminCookie, '/api/ai/engines/' + engine.id + '/test', { method: 'POST' });
    expect(testRes.status).toBe(200);
    expect(await body<Record<string, any>>(testRes)).toMatchObject({ ok: true });

    mock.reset();
    mock.enqueue({ delayMs: 150, text: 'OK' });
    const firstPromise = req(adminCookie, '/api/ai/engines/' + engine.id + '/test', { method: 'POST' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await req(adminCookie, '/api/ai/engines/' + engine.id + '/test', { method: 'POST' });
    expect(await body<Record<string, any>>(second)).toMatchObject({ ok: false, inProgress: true });
    expect((await firstPromise).status).toBe(200);

    const models = await req(adminCookie, '/api/ai/engines/' + engine.id + '/models', { method: 'POST' });
    expect(await body<{ models: string[] }>(models)).toMatchObject({ models: ['mock-model-a', 'mock-model-b', 'whisper-large-v3-turbo'] });

    for (const [method, path] of [['GET', '/api/ai/engines'], ['POST', '/api/ai/engines'], ['PUT', '/api/ai/engines/' + engine.id], ['DELETE', '/api/ai/engines/' + engine.id], ['POST', '/api/ai/engines/' + engine.id + '/test'], ['POST', '/api/ai/engines/' + engine.id + '/models'], ['GET', '/api/ai/settings'], ['PUT', '/api/ai/settings']] as const) {
      const res = await req(salesCookie, path, { method, body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      expect(res.status, method + ' ' + path).toBe(403);
    }

    const off = await req(adminCookie, '/api/ai/settings', { method: 'PUT', body: { inboundAutoTranslate: true, draftTranslate: false, workingLanguage: 'zh-CN' } });
    expect(await body<{ settings: Record<string, any> }>(off)).toMatchObject({ settings: { inboundAutoTranslate: true, draftTranslate: false, workingLanguage: 'zh-CN' } });
    const personalDenied = await req(salesCookie, '/api/me/ai-settings', { method: 'PUT', body: { draftTranslate: true } });
    expect(personalDenied.status).toBe(403);
    expect((await body<{ error: string }>(personalDenied)).error).toBe('AI_DRAFT_TRANSLATE_DISABLED');
    await req(adminCookie, '/api/ai/settings', { method: 'PUT', body: { draftTranslate: true } });
    const personal = await req(salesCookie, '/api/me/ai-settings', { method: 'PUT', body: { draftTranslate: true } });
    expect(personal.status).toBe(200);
    expect((await body<{ settings: Record<string, any> }>(personal)).settings.draftTranslate).toBe(true);
  });
});
