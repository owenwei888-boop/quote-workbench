import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { getSessionSecret, signSession } from '../src/auth/session.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { quotes, users } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { buildLiveDocument } from '../src/documents/service.js';
import { renderDocumentHtml } from '../src/documents/render.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesId: number;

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

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  salesId = db.select({ id: users.id }).from(users).where(eq(users.email, 'sales@demo.local')).get()!.id;
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
});
afterAll(() => sqlite.close());

describe('T-09 D1 会话安全 / 名片', () => {
  it('商务名片保存、报价创建快照、官方模板展示；中性模板与历史快照不显示', async () => {
    const saved = await req(adminCookie, '/api/me/profile', { method: 'PUT', body: { jobTitle: '销售总监', mobile: '13800001111', whatsapp: '+8613800001111', wechat: 'wx-boss' } });
    expect(saved.status).toBe(200);
    expect(await json(saved)).toMatchObject({ profile: { jobTitle: '销售总监', mobile: '13800001111', whatsapp: '+8613800001111', wechat: 'wx-boss' } });
    expect((await req(adminCookie, '/api/me/profile', { method: 'PUT', body: { jobTitle: 'x'.repeat(101) } })).status).toBe(400);

    const created = await req(adminCookie, '/api/quotes', { method: 'POST', body: { customerId: 1, title: '名片报价' } });
    expect(created.status).toBe(201);
    const quoteId = (await json<{ quote: { id: number } }>(created)).quote.id;
    const salesperson = JSON.parse(db.select({ salespersonJson: quotes.salespersonJson }).from(quotes).where(eq(quotes.id, quoteId)).get()!.salespersonJson) as Record<string, string>;
    expect(salesperson).toMatchObject({ jobTitle: '销售总监', mobile: '13800001111', whatsapp: '+8613800001111', wechat: 'wx-boss' });
    expect(salesperson.name).toBeTruthy();

    const html = await (await req(adminCookie, '/api/quotes/' + quoteId + '/print?lang=zh&template=classic')).text();
    expect(html).toContain('经办人');
    expect(html).toContain('销售总监');
    expect(html).toContain('13800001111');
    expect(html).toContain('wx-boss');

    const doc = buildLiveDocument(db, quoteId, { language: 'zh' })!;
    const neutralHtml = renderDocumentHtml({ ...doc, company: null });
    expect(neutralHtml).not.toContain('经办人');
    const historical = { ...doc };
    delete historical.salesperson;
    expect(renderDocumentHtml(historical)).not.toContain('经办人');
  });

  it('第 4 台登录挤出最早会话；手动下线他端、禁止下线当前会话；旧无 sid Cookie 兼容', async () => {
    const c1 = await login('sales@demo.local', 'sales123');
    const c2 = await login('sales@demo.local', 'sales123');
    const c3 = await login('sales@demo.local', 'sales123');
    const c4 = await login('sales@demo.local', 'sales123');
    expect((await req(c1, '/api/products')).status).toBe(401);
    expect((await req(c2, '/api/products')).status).toBe(200);
    expect((await req(c4, '/api/products')).status).toBe(200);

    const sessionsRes = await req(c4, '/api/me/sessions');
    const sessions = (await json<{ sessions: { sid: string; current: boolean; userAgent: string; ip: string; createdAt: string; lastSeenAt: string }[] }>(sessionsRes)).sessions;
    expect(sessions).toHaveLength(3);
    expect(sessions.filter((s) => s.current)).toHaveLength(1);
    const current = sessions.find((s) => s.current)!;
    expect(current.sid).toHaveLength(8);
    const other = sessions.find((s) => !s.current)!;
    const kick = await req(c4, '/api/me/sessions/' + other.sid, { method: 'DELETE' });
    expect(kick.status).toBe(200);
    expect((await req(c4, '/api/me/sessions/' + current.sid, { method: 'DELETE' })).status).toBe(409);
    // c2 是最早仍活跃设备（c1 已被挤出），应被手动下线
    expect((await req(c2, '/api/products')).status).toBe(401);

    const secret = getSessionSecret(db);
    const legacy = signSession(salesId, secret, 3600);
    const legacyCookie = 'qw_session=' + legacy;
    expect((await req(legacyCookie, '/api/products')).status).toBe(200);
    expect((await req(legacyCookie, '/api/auth/me')).status).toBe(200);
  });

  it('自助改密踢出其他设备保留当前；管理员重置后全部 401', async () => {
    const c1 = await login('sales@demo.local', 'sales123');
    const c2 = await login('sales@demo.local', 'sales123');
    const c3 = await login('sales@demo.local', 'sales123');
    const changed = await req(c3, '/api/auth/change-password', { method: 'POST', body: { currentPassword: 'sales123', newPassword: 'sales456' } });
    expect(changed.status).toBe(200);
    expect(await json(changed)).toMatchObject({ ok: true, otherSessionsRevoked: true });
    expect((await req(c1, '/api/products')).status).toBe(401);
    expect((await req(c2, '/api/products')).status).toBe(401);
    expect((await req(c3, '/api/products')).status).toBe(200);
    expect((await req(null, '/api/auth/login', { method: 'POST', body: { email: 'sales@demo.local', password: 'sales123' } })).status).toBe(401);
    const c4 = await login('sales@demo.local', 'sales456');

    const reset = await req(adminCookie, '/api/users/' + salesId, { method: 'PUT', body: { password: 'reset1234' } });
    expect(reset.status, await reset.clone().text()).toBe(200);
    expect((await req(c3, '/api/products')).status).toBe(401);
    expect((await req(c4, '/api/products')).status).toBe(401);
  });
});
