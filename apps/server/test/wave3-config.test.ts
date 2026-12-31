import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { appSettings } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { getWhatsappConfig } from '../src/services/whatsapp/config.js';
import { runHeartbeat } from '../src/services/heartbeat.js';
import { MockMetaServer } from './utils/mock-meta-server.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;
let mock: MockMetaServer;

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
async function json<T>(res: Response): Promise<T> { return (await res.json()) as T; }

const SECRETS = {
  accessToken: 'EAAG-access-token-secret-1234',
  appSecret: 'app-secret-value-5678',
  verifyToken: 'verify-token-value-9012',
  relaySecret: 'relay-secret-value-3456',
};

beforeAll(async () => {
  mock = await new MockMetaServer().start();
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
});
beforeEach(() => { mock.reset(); });
afterAll(async () => { await mock.close(); sqlite.close(); });

describe('T-02 WhatsApp 配置中心 / 凭证安全 / 心跳', () => {
  it('sales 全部 403；PUT 加密落库、GET 零明文仅 has*+****末4位；留空保留/替换/显式清空', async () => {
    for (const [method, path] of [['GET', '/api/whatsapp/config'], ['PUT', '/api/whatsapp/config'], ['POST', '/api/whatsapp/test'], ['GET', '/api/whatsapp/webhook-url'], ['POST', '/api/whatsapp/sync-templates']] as const) {
      const res = await req(salesCookie, path, { method, body: method === 'GET' ? undefined : {} });
      expect(res.status, method + ' ' + path).toBe(403);
    }
    const saved = await req(adminCookie, '/api/whatsapp/config', { method: 'PUT', body: {
      enabled: true, mode: 'direct_webhook', phoneNumberId: 'phone-1', wabaId: 'waba-1', graphApiVersion: 'v21.0',
      accessToken: SECRETS.accessToken, appSecret: SECRETS.appSecret, verifyToken: SECRETS.verifyToken,
      relayEndpointUrl: 'https://relay.example.com/pull', relaySecret: SECRETS.relaySecret, relayPullIntervalSec: 5,
      outboundProxyUrl: 'http://user:pass@proxy.example.com:8080', graphBaseUrl: mock.url,
    } });
    expect(saved.status, await saved.clone().text()).toBe(200);
    const savedText = await saved.text();
    for (const secret of [SECRETS.accessToken, SECRETS.appSecret, SECRETS.verifyToken, SECRETS.relaySecret, 'user:pass@proxy']) expect(savedText).not.toContain(secret);
    const savedBody = JSON.parse(savedText) as { config: Record<string, any> };
    expect(savedBody.config).toMatchObject({
      enabled: true, mode: 'direct_webhook', phoneNumberId: 'phone-1', wabaId: 'waba-1', graphApiVersion: 'v21.0',
      relayPullIntervalSec: 5,
      hasAccessToken: true, accessTokenMask: '****1234', hasAppSecret: true, appSecretMask: '****5678',
      hasVerifyToken: true, verifyTokenMask: '****9012', hasRelaySecret: true, relaySecretMask: '****3456',
      hasOutboundProxyUrl: true, outboundProxyUrlMask: '****8080',
    });
    const raw = db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, 'whatsapp_config')).get()!.value;
    for (const secret of [SECRETS.accessToken, SECRETS.appSecret, SECRETS.verifyToken, SECRETS.relaySecret, 'user:pass@proxy']) expect(raw).not.toContain(secret);
    const internal = getWhatsappConfig(db);
    expect(internal.accessToken).toBe(SECRETS.accessToken);
    expect(internal.appSecret).toBe(SECRETS.appSecret);
    expect(internal.verifyToken).toBe(SECRETS.verifyToken);
    expect(internal.relaySecret).toBe(SECRETS.relaySecret);
    expect(internal.outboundProxyUrl).toBe('http://user:pass@proxy.example.com:8080');

    const keep = await req(adminCookie, '/api/whatsapp/config', { method: 'PUT', body: { accessToken: '', appSecret: '   ', verifyToken: '', relaySecret: '', outboundProxyUrl: '', phoneNumberId: 'phone-2' } });
    expect(keep.status).toBe(200);
    const kept = getWhatsappConfig(db);
    expect(kept.accessToken).toBe(SECRETS.accessToken);
    expect(kept.appSecret).toBe(SECRETS.appSecret);
    expect(kept.phoneNumberId).toBe('phone-2');

    const replaced = await req(adminCookie, '/api/whatsapp/config', { method: 'PUT', body: { accessToken: 'new-access-token-9999' } });
    expect((await json<{ config: { accessTokenMask: string } }>(replaced)).config.accessTokenMask).toBe('****9999');
    const cleared = await req(adminCookie, '/api/whatsapp/config', { method: 'PUT', body: { clearAccessToken: true, clearOutboundProxyUrl: true } });
    const clearedCfg = (await json<{ config: Record<string, unknown> }>(cleared)).config;
    expect(clearedCfg).toMatchObject({ hasAccessToken: false, accessTokenMask: '', hasOutboundProxyUrl: false, outboundProxyUrlMask: '' });
    expect(getWhatsappConfig(db).accessToken).toBe('');

    expect((await req(adminCookie, '/api/whatsapp/config', { method: 'PUT', body: { graphApiVersion: '21.0' } })).status).toBe(400);
    expect((await req(adminCookie, '/api/whatsapp/config', { method: 'PUT', body: { relayPullIntervalSec: 2 } })).status).toBe(400);
    expect((await req(adminCookie, '/api/whatsapp/config', { method: 'PUT', body: { relayPullIntervalSec: 61 } })).status).toBe(400);
    const url = await json<{ url: string; webhookUrl: string }>(await req(adminCookie, '/api/whatsapp/webhook-url'));
    expect(url.url).toContain('/api/webhooks/whatsapp');
    expect(url.webhookUrl).toBe(url.url);
  });

  it('连通性测试走 Mock 返回认证名/展示号/延迟；并发锁防覆盖；心跳启用时出现 whatsapp 目标、禁用时跳过', async () => {
    await req(adminCookie, '/api/whatsapp/config', { method: 'PUT', body: {
      enabled: true, mode: 'direct_webhook', phoneNumberId: 'phone-test', wabaId: 'waba-test', accessToken: SECRETS.accessToken,
      appSecret: SECRETS.appSecret, verifyToken: SECRETS.verifyToken, graphBaseUrl: mock.url,
    } });
    mock.enqueue({ delayMs: 120 });
    const firstPromise = req(adminCookie, '/api/whatsapp/test', { method: 'POST' });
    await new Promise((r) => setTimeout(r, 20));
    const second = await req(adminCookie, '/api/whatsapp/test', { method: 'POST' });
    expect(await json(second)).toMatchObject({ ok: false, inProgress: true });
    const first = await firstPromise;
    expect(first.status).toBe(200);
    const firstBody = await json<{ ok: boolean; latencyMs: number; verifiedName?: string; displayPhoneNumber?: string }>(first);
    expect(firstBody).toMatchObject({ ok: true, verifiedName: mock.verifiedName, displayPhoneNumber: mock.displayPhoneNumber });
    expect(firstBody.latencyMs).toBeGreaterThanOrEqual(0);
    const captured = mock.requests.at(-1)!;
    expect(captured.url).toContain('/v21.0/phone-test?fields=verified_name,display_phone_number');
    expect(captured.headers.authorization).toBe('Bearer ' + SECRETS.accessToken);

    mock.reset();
    const status = await runHeartbeat(db, { sendMail: async () => {} });
    const wa = status.targets.find((t) => t.kind === 'whatsapp');
    expect(wa).toMatchObject({ kind: 'whatsapp', status: 'ok' });
    expect(mock.requests.some((r) => r.path.endsWith('/phone-test'))).toBe(true);

    await req(adminCookie, '/api/whatsapp/config', { method: 'PUT', body: { enabled: false } });
    mock.reset();
    const disabledStatus = await runHeartbeat(db, { sendMail: async () => {} });
    expect(disabledStatus.targets.some((t) => t.kind === 'whatsapp')).toBe(false);
    expect(mock.requests).toHaveLength(0);
    expect((await req(adminCookie, '/api/whatsapp/test', { method: 'POST' })).status).toBe(409);
  });
});
