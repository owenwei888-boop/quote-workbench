import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { aiEngines, roles, users } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { encryptAiKey } from '../src/services/ai/crypto.js';
import { SYSTEM_SMTP_KEY, saveSmtpConfig } from '../src/services/smtp.js';
import { getHeartbeatConfig, getHeartbeatStatus, heartbeatTick, runHeartbeat, saveHeartbeatConfig } from '../src/services/heartbeat.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;

async function login(targetApp: ReturnType<typeof createApp>, email: string, password: string): Promise<string> {
  const res = await targetApp.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
function req(cookie: string | null, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(path, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
}
async function json<T>(res: Response): Promise<T> { return (await res.json()) as T; }

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  const now = new Date().toISOString();
  db.insert(aiEngines).values({ kind: 'text', protocol: 'openai_compat', name: '心跳测试引擎', baseUrl: 'http://127.0.0.1:1', model: 'mock', apiKeyEnc: encryptAiKey(db, 'test-mock-key-123456'), enabled: true, isPrimary: true, extraJson: '{}', createdAt: now, updatedAt: now }).run();
  saveSmtpConfig(db, SYSTEM_SMTP_KEY, { host: '127.0.0.1', port: 25, secure: false, username: 'sys@test.local', password: 'pw', fromName: 'System', fromEmail: 'sys@test.local' });
  saveHeartbeatConfig(db, { enabled: true, intervalMinutes: 15, emails: ['ops@test.local'] });
  app = createApp(db);
  adminCookie = await login(app, 'admin@demo.local', 'admin123');
  salesCookie = await login(app, 'sales@demo.local', 'sales123');
});
afterAll(() => sqlite.close());

describe('T-10 D2 心跳巡检与告警', () => {
  it('故障告警→恢复通知→冷却不刷屏→冷却后再次告警；告警脱敏且不调用聊天 Token', async () => {
    const sent: { to: string[]; subject: string; text: string }[] = [];
    let mode: 'fail' | 'ok' = 'fail';
    let modelCalls = 0;
    const t0 = new Date('2026-12-28T00:00:00.000Z');
    const deps = {
      listModels: vi.fn(async () => { modelCalls += 1; if (mode === 'fail') throw new Error('HTTP 503 token=test-mock-key-123456 password=abc'); return ['mock']; }),
      sendMail: async (mail: { to: string[]; subject: string; text: string }) => { sent.push(mail); },
      now: () => t0,
    };

    const first = await runHeartbeat(db, deps);
    expect(modelCalls).toBe(1); // 只调用 listModels（轻量 /models），无 chat
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toContain('异常');
    expect(sent[0]!.to).toEqual(['ops@test.local']);
    expect(sent[0]!.text).not.toContain('test-mock-key-123456');
    expect(sent[0]!.text).not.toContain('password=abc');
    const aiTarget = first.targets.find((t) => t.kind === 'ai_engine')!;
    expect(aiTarget.status).toBe('fail');
    expect(aiTarget.lastFailAt).toBe('2026-12-28T00:00:00.000Z');
    expect(aiTarget.lastAlertAt).toBe('2026-12-28T00:00:00.000Z');
    expect(first.targets.find((t) => t.kind === 'smtp')).toMatchObject({ status: 'ok' });

    // 5 分钟后恢复 → 恢复邮件
    mode = 'ok';
    const t5 = new Date(t0.getTime() + 5 * 60_000);
    const second = await runHeartbeat(db, { ...deps, now: () => t5 });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.subject).toContain('恢复');
    expect(second.targets.find((t) => t.kind === 'ai_engine')).toMatchObject({ status: 'ok', lastOkAt: t5.toISOString() });

    // 10 分钟后再次故障，处于 60 分钟冷却期 → 不重复告警
    mode = 'fail';
    const t10 = new Date(t0.getTime() + 10 * 60_000);
    await runHeartbeat(db, { ...deps, now: () => t10 });
    expect(sent).toHaveLength(2);

    // 恢复后 65 分钟再次故障 → 冷却已过，重新告警
    mode = 'ok';
    const t70 = new Date(t0.getTime() + 70 * 60_000);
    await runHeartbeat(db, { ...deps, now: () => t70 });
    expect(sent).toHaveLength(3);
    mode = 'fail';
    const t135 = new Date(t0.getTime() + 135 * 60_000);
    await runHeartbeat(db, { ...deps, now: () => t135 });
    expect(sent).toHaveLength(4);
    expect(sent[3]!.subject).toContain('异常');

    const persisted = getHeartbeatStatus(db);
    expect(persisted.targets.find((t) => t.kind === 'ai_engine')).toMatchObject({ status: 'fail', lastAlertAt: t135.toISOString() });
  });

  it('定时 tick：禁用零动作、未到期不执行、到期执行；无 SMTP 发送失败也只落状态不崩溃', async () => {
    saveHeartbeatConfig(db, { enabled: false });
    const list = vi.fn(async () => []);
    expect(await heartbeatTick(db, { listModels: list, now: () => new Date() })).toBe(false);
    expect(list).not.toHaveBeenCalled();

    saveHeartbeatConfig(db, { enabled: true, intervalMinutes: 15 });
    const recent = new Date(Date.now()).toISOString();
    // 用当前时间与刚刚巡检记录比较，保证未到期
    await runHeartbeat(db, { listModels: async () => [], now: () => new Date(recent), sendMail: async () => {} });
    const before = list.mock.calls.length;
    expect(await heartbeatTick(db, { listModels: list, now: () => new Date(recent) })).toBe(false);
    expect(list).toHaveBeenCalledTimes(before);
    expect(await heartbeatTick(db, { listModels: list, now: () => new Date(new Date(recent).getTime() + 16 * 60_000), sendMail: async () => {} })).toBe(true);
  });

  it('API 权限与干净库无引擎/无 SMTP/无站点优雅跳过；配置邮箱校验', async () => {
    expect((await req(adminCookie, '/api/heartbeat/config')).status).toBe(200);
    expect((await req(salesCookie, '/api/heartbeat/config')).status).toBe(403);
    expect((await req(salesCookie, '/api/heartbeat/run-now', { method: 'POST' })).status).toBe(403);
    expect((await req(adminCookie, '/api/heartbeat/config', { method: 'PUT', body: { emails: ['not-an-email'] } })).status).toBe(400);
    expect((await req(adminCookie, '/api/heartbeat/config', { method: 'PUT', body: { emails: ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com', 'f@x.com'] } })).status).toBe(400);
    const cfg = await json<{ config: { enabled: boolean; intervalMinutes: number; emails: string[] } }>(await req(adminCookie, '/api/heartbeat/config'));
    expect(cfg.config.intervalMinutes).toBe(15);

    // 隔离空库：无引擎/无 SMTP/无站点，run-now 零报错
    const empty = openDb(':memory:');
    try {
      runMigrations(empty.db); seedRbac(empty.db);
      const role = empty.db.select().from(roles).where(eq(roles.code, 'super_admin')).get()!;
      empty.db.insert(users).values({ name: '干净管理员', email: 'clean@test.local', passwordHash: hashPassword('clean123'), role: 'admin', roleId: role.id, active: true }).run();
      const emptyApp = createApp(empty.db);
      const cookie = await login(emptyApp, 'clean@test.local', 'clean123');
      const cfgRes = await emptyApp.request('/api/heartbeat/config', { headers: { Cookie: cookie } });
      expect(await cfgRes.json()).toMatchObject({ config: { enabled: false, intervalMinutes: 15, emails: [] } });
      const run = await emptyApp.request('/api/heartbeat/run-now', { method: 'POST', headers: { Cookie: cookie } });
      expect(run.status).toBe(200);
      const runBody = (await run.json()) as { ok: boolean; status: { targets: unknown[] } };
      expect(runBody.ok).toBe(true);
      expect(runBody.status.targets).toEqual([]);
      const statusRes = await emptyApp.request('/api/heartbeat/status', { headers: { Cookie: cookie } });
      expect(statusRes.status).toBe(200);
    } finally {
      empty.sqlite.close();
    }
  });
});
