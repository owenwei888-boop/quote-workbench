import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { appSettings } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;
let probeServer: http.Server;
let probePort = 0;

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
function submit(token: string, body: Record<string, unknown>, origin = 'https://shop.example.com', ip = '203.0.113.50'): Promise<Response> {
  return Promise.resolve(app.request('/api/public/inquiries/' + token, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Forwarded-For': ip }, body: JSON.stringify(body),
  }));
}

beforeAll(async () => {
  probeServer = http.createServer((request, response) => {
    if (request.url === '/health') { response.writeHead(200, { 'Content-Type': 'text/plain' }); response.end('ok'); }
    else { response.writeHead(500); response.end('bad'); }
  });
  await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
  probePort = (probeServer.address() as AddressInfo).port;
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
});
afterAll(async () => { await new Promise<void>((resolve) => probeServer.close(() => resolve())); sqlite.close(); });

describe('T-06 C1 多站点 / 探测灯 / Spam 队列', () => {
  it('旧 /config 默认站点继续可用；多站点 token 脱敏、留空保留、轮换；CORS 域名匹配', async () => {
    const initialSites = await json<{ sites: unknown[] }>(await req(adminCookie, '/api/inbox/sites'));
    expect(initialSites.sites).toHaveLength(0);
    const cfg = await json<{ token: string }>(await req(adminCookie, '/api/inbox/config'));
    expect(cfg.token).toBeTruthy();
    const legacySubmit = await submit(cfg.token, { name: 'Legacy', email: 'legacy@test.local', message: 'hello from old form' }, 'https://anything.example');
    expect(legacySubmit.status).toBe(201);
    expect(legacySubmit.headers.get('access-control-allow-origin')).toBe('https://anything.example');

    const createdRes = await req(adminCookie, '/api/inbox/sites', { method: 'POST', body: { name: '独立站 A', domains: ['shop.example.com'], probeUrl: 'http://127.0.0.1:' + probePort + '/health', active: true } });
    expect(createdRes.status).toBe(201);
    const created = await json<{ site: { id: number; hasToken: boolean; tokenMask: string; probeStatus: string }; token: string }>(createdRes);
    expect(created.site).toMatchObject({ hasToken: true, probeStatus: 'gray' });
    expect(created.site.tokenMask).toBe('****' + created.token.slice(-4));
    const listText = await (await req(adminCookie, '/api/inbox/sites')).text();
    expect(listText).not.toContain(created.token);

    // 留空保留 Token；仅改名称不重置其它字段
    const renamed = await req(adminCookie, '/api/inbox/sites/' + created.site.id, { method: 'PUT', body: { name: '独立站 A2' } });
    expect(renamed.status).toBe(200);
    expect((await submit(created.token, { email: 'a@shop.example.com', message: 'site A inquiry' })).status).toBe(201);

    // CORS 白名单：命中站点 domains 才放行
    const allowedOrigin = await submit(created.token, { email: 'cors@test.local', message: 'cors ok' }, 'https://shop.example.com');
    expect(allowedOrigin.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    const deniedOrigin = await submit(created.token, { email: 'cors2@test.local', message: 'cors blocked' }, 'https://evil.example.com');
    expect(deniedOrigin.headers.get('access-control-allow-origin')).toBeNull();

    // 显式轮换 Token
    const rotatedRes = await req(adminCookie, '/api/inbox/sites/' + created.site.id, { method: 'PUT', body: { rotateToken: true } });
    expect(rotatedRes.status).toBe(200);
    const rotated = await json<{ token: string }>(rotatedRes);
    expect(rotated.token).not.toBe(created.token);
    expect((await submit(created.token, { email: 'old@test.local', message: 'old' })).status).toBe(401);
    expect((await submit(rotated.token, { email: 'new@test.local', message: 'new' })).status).toBe(201);
  });

  it('连通探测：绿/红持久化、改地址重置灰、停用灰；sales 管理 403', async () => {
    expect((await req(salesCookie, '/api/inbox/sites')).status).toBe(403);
    const sites = await json<{ sites: { id: number; name: string; probeUrl: string }[] }>(await req(adminCookie, '/api/inbox/sites'));
    const site = sites.sites.find((s) => s.name === '独立站 A2')!;
    const green = await req(adminCookie, '/api/inbox/sites/' + site.id + '/probe', { method: 'POST' });
    expect(green.status).toBe(200);
    expect(await json<{ status: string }>(green)).toMatchObject({ status: 'green' });
    let after = (await json<{ sites: { id: number; probeStatus: string; probedAt: string | null }[] }>(await req(adminCookie, '/api/inbox/sites'))).sites.find((s) => s.id === site.id)!;
    expect(after.probeStatus).toBe('green');
    expect(after.probedAt).toBeTruthy();

    // 改地址后自动重置灰
    expect((await req(adminCookie, '/api/inbox/sites/' + site.id, { method: 'PUT', body: { probeUrl: 'http://127.0.0.1:' + probePort + '/bad' } })).status).toBe(200);
    after = (await json<{ sites: { id: number; probeStatus: string }[] }>(await req(adminCookie, '/api/inbox/sites'))).sites.find((s) => s.id === site.id)!;
    expect(after.probeStatus).toBe('gray');
    const red = await req(adminCookie, '/api/inbox/sites/' + site.id + '/probe', { method: 'POST' });
    expect(await json<{ status: string }>(red)).toMatchObject({ status: 'red' });

    // 停用后探测返回灰
    expect((await req(adminCookie, '/api/inbox/sites/' + site.id, { method: 'PUT', body: { active: false } })).status).toBe(200);
    const gray = await req(adminCookie, '/api/inbox/sites/' + site.id + '/probe', { method: 'POST' });
    expect(await json<{ status: string }>(gray)).toMatchObject({ status: 'gray' });
    const finalSite = (await json<{ sites: { id: number; probeStatus: string }[] }>(await req(adminCookie, '/api/inbox/sites'))).sites.find((s) => s.id === site.id)!;
    expect(finalSite.probeStatus).toBe('gray');
  });

  it('垃圾关键词落 pending、默认视图不含；meta 切换 normal/spam 与 review 筛选生效', async () => {
    db.insert(appSettings).values({ key: 'inquiry_spam_keywords_json', value: JSON.stringify(['casino']) }).run();
    const cfg = await json<{ token: string }>(await req(adminCookie, '/api/inbox/config'));
    const sub = await submit(cfg.token, { name: 'Spammer', email: 'spam@test.local', subject: 'CASINO bonus', message: 'win now' }, 'https://x.example', '203.0.113.88');
    expect(sub.status).toBe(201);
    const defaultList = await json<{ conversations: { contactName: string; spamState: string }[] }>(await req(adminCookie, '/api/inbox/conversations'));
    expect(defaultList.conversations.some((c) => c.contactName === 'Spammer')).toBe(false);
    const pendingList = await json<{ conversations: { id: number; contactName: string; spamState: string }[] }>(await req(adminCookie, '/api/inbox/conversations?review=pending'));
    const pending = pendingList.conversations.find((c) => c.contactName === 'Spammer')!;
    expect(pending).toMatchObject({ spamState: 'pending' });

    const normal = await req(adminCookie, '/api/inbox/conversations/' + pending.id + '/meta', { method: 'PUT', body: { spamState: 'normal', labels: ['VIP', '重点'] } });
    expect(normal.status).toBe(200);
    expect(await json(normal)).toMatchObject({ labels: ['VIP', '重点'], spamState: 'normal' });
    const normalList = await json<{ conversations: { id: number; labels: string[] }[] }>(await req(adminCookie, '/api/inbox/conversations?search=VIP'));
    expect(normalList.conversations.some((c) => c.id === pending.id)).toBe(true);

    expect((await req(adminCookie, '/api/inbox/conversations/' + pending.id + '/meta', { method: 'PUT', body: { spamState: 'spam' } })).status).toBe(200);
    const spamList = await json<{ conversations: { id: number }[] }>(await req(adminCookie, '/api/inbox/conversations?review=spam'));
    expect(spamList.conversations.some((c) => c.id === pending.id)).toBe(true);
    const normalAgain = await json<{ conversations: { id: number }[] }>(await req(adminCookie, '/api/inbox/conversations?review=normal'));
    expect(normalAgain.conversations.some((c) => c.id === pending.id)).toBe(false);
  });
});
