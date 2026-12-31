import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { closePdfBrowser } from '../src/documents/pdf.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;
const createdCustomerIds: number[] = [];

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
});
afterAll(async () => {
  for (const id of createdCustomerIds) await req(adminCookie, '/api/customers/' + id, { method: 'DELETE' });
  await closePdfBrowser();
  sqlite.close();
});
async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
function req(cookie: string | null, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(path, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
}
function submitInquiry(token: string, body: Record<string, unknown>, ip = '203.0.113.10'): Promise<Response> {
  return Promise.resolve(app.request('/api/public/inquiries/' + token, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, Origin: 'https://quotes.example.com' }, body: JSON.stringify(body) }));
}

describe('消息中心与独立站询盘', () => {
  let token = '';

  it('独立站表单配置、公开提交、蜜罐、校验与限流', async () => {
    const cfgRes = await req(adminCookie, '/api/inbox/config');
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as { token: string; endpoint: string; snippet: string };
    token = cfg.token;
    expect(cfg.endpoint).toContain('/api/public/inquiries/' + token);
    expect(cfg.snippet).toContain('fetch(');

    // 无效 token
    expect((await submitInquiry('bad-token', { message: 'hi', email: 'a@b.com' })).status).toBe(401);
    // 缺联系方式
    expect((await submitInquiry(token, { name: 'A', message: 'hello' })).status).toBe(400);
    // 缺少内容
    expect((await submitInquiry(token, { email: 'a@b.com' })).status).toBe(400);
    // 蜜罐字段静默成功但不创建
    const honey = await submitInquiry(token, { email: 'bot@spam.com', message: 'spam', _website: 'http://spam' }, '203.0.113.99');
    expect(honey.status).toBe(200);
    // 正常提交，CORS 允许外部站点
    const ok = await submitInquiry(token, { name: 'Alice Buyer', company: 'Ocean Trade Ltd', email: 'alice@ocean.example', phone: '+1 555 0100', country: 'USA', subject: 'Pump inquiry', message: 'Need 500 pcs solar pump, please quote FOB.' }, '203.0.113.11');
    expect(ok.status).toBe(201);
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://quotes.example.com');
    const okBody = (await ok.json()) as { ok: boolean; ticket: string };
    expect(okBody.ok).toBe(true);
    expect(okBody.ticket).toMatch(/^INQ-/);

    // 同一 IP 每分钟 10 次限制（已用 1 次）
    for (let i = 0; i < 9; i += 1) await submitInquiry(token, { email: 'rate' + i + '@x.com', message: 'msg' }, '203.0.113.11');
    expect((await submitInquiry(token, { email: 'rate10@x.com', message: 'msg' }, '203.0.113.11')).status).toBe(429);

    // 轮换 token 后旧 token 失效
    const rotated = await req(adminCookie, '/api/inbox/config/rotate', { method: 'POST' });
    expect(rotated.status).toBe(200);
    const newToken = ((await rotated.json()) as { token: string }).token;
    expect(newToken).not.toBe(token);
    expect((await submitInquiry(token, { email: 'old@x.com', message: 'old token' }, '203.0.113.12')).status).toBe(401);
    token = newToken;
  });

  it('公海认领、并发防撞单、回复、归档与重新打开', async () => {
    // 用新 token 提交专属会话
    const sub = await submitInquiry(token, { name: 'Bob', company: 'Bob Imports', email: 'bob@imports.example', country: 'Germany', message: 'Interested in 3 inch pump' }, '198.51.100.1');
    expect(sub.status).toBe(201);
    const ticketId = Number(((await sub.json()) as { ticket: string }).ticket.replace('INQ-', ''));
    const list = (await (await req(salesCookie, '/api/inbox/conversations?filter=unassigned')).json()) as { conversations: { id: number; ownerId: number | null; contactName: string }[]; counts: { unassigned: number } };
    expect(list.conversations.some((c) => c.id === ticketId && c.ownerId === null)).toBe(true);
    expect(list.counts.unassigned).toBeGreaterThan(0);

    // 未认领不能回复
    const early = await req(salesCookie, '/api/inbox/conversations/' + ticketId + '/messages', { method: 'POST', body: { content: 'reply before claim', sendEmail: false } });
    expect(early.status).toBe(409);
    // 认领
    const claim = await req(salesCookie, '/api/inbox/conversations/' + ticketId + '/claim', { method: 'POST' });
    expect(claim.status).toBe(200);
    // 管理员尝试抢已认领会话
    const adminClaim = await req(adminCookie, '/api/inbox/conversations/' + ticketId + '/claim', { method: 'POST' });
    expect(adminClaim.status).toBe(409);
    // 销售回复
    const sent = await req(salesCookie, '/api/inbox/conversations/' + ticketId + '/messages', { method: 'POST', body: { content: 'Thanks Bob, we will send the quotation today.', sendEmail: false } });
    expect(sent.status).toBe(201);
    const detail = (await (await req(salesCookie, '/api/inbox/conversations/' + ticketId)).json()) as { conversation: { ownerId: number; unreadCount: number }; messages: { direction: string; content: string }[] };
    expect(detail.conversation.unreadCount).toBe(0);
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[0]?.direction).toBe('inbound');
    expect(detail.messages[1]?.direction).toBe('outbound');

    // 归档 → archived 列表可见，默认全部列表隐藏；重新打开
    expect((await req(salesCookie, '/api/inbox/conversations/' + ticketId + '/status', { method: 'POST', body: { status: 'archived' } })).status).toBe(200);
    const archived = (await (await req(salesCookie, '/api/inbox/conversations?filter=archived')).json()) as { conversations: { id: number }[] };
    expect(archived.conversations.some((c) => c.id === ticketId)).toBe(true);
    const allList = (await (await req(salesCookie, '/api/inbox/conversations?filter=all')).json()) as { conversations: { id: number }[] };
    expect(allList.conversations.some((c) => c.id === ticketId)).toBe(false);
    expect((await req(salesCookie, '/api/inbox/conversations/' + ticketId + '/status', { method: 'POST', body: { status: 'open' } })).status).toBe(200);
  });

  it('询盘转入 CRM：新建客户并关联会话', async () => {
    const sub = await submitInquiry(token, { name: 'Cathy', company: 'Cathy Solar GmbH', email: 'cathy@solar.example', phone: '+49 30 1234', country: 'Germany', message: 'Please send catalog' }, '198.51.100.2');
    const convId = Number(((await sub.json()) as { ticket: string }).ticket.replace('INQ-', ''));
    expect((await req(salesCookie, '/api/inbox/conversations/' + convId + '/claim', { method: 'POST' })).status).toBe(200);
    const convRes = await req(salesCookie, '/api/inbox/conversations/' + convId + '/convert', { method: 'POST', body: {} });
    expect(convRes.status).toBe(201);
    const convBody = (await convRes.json()) as { customer: { id: number; name: string }; created: boolean };
    expect(convBody.created).toBe(true);
    expect(convBody.customer.name).toBe('Cathy Solar GmbH');
    createdCustomerIds.push(convBody.customer.id);
    const detail = (await (await req(salesCookie, '/api/inbox/conversations/' + convId)).json()) as { conversation: { customerId: number; ownerId: number }; customer: { name: string; stage: string } | null };
    expect(detail.conversation.customerId).toBe(convBody.customer.id);
    expect(detail.customer?.stage).toBe('new_inquiry');
    // 再次转换返回已关联，不重复建客户
    const again = await req(salesCookie, '/api/inbox/conversations/' + convId + '/convert', { method: 'POST', body: {} });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { alreadyLinked: boolean }).alreadyLinked).toBe(true);
    const customersList = (await (await req(salesCookie, '/api/customers')).json()) as { customers: { id: number; name: string }[] };
    expect(customersList.customers.some((c) => c.id === convBody.customer.id && c.name === 'Cathy Solar GmbH')).toBe(true);
  });

  it('快捷回复模板：个人 / 团队共享与权限', async () => {
    const personal = await req(salesCookie, '/api/inbox/templates', { method: 'POST', body: { name: '个人模板', content: 'Hello from sales', shared: true } });
    expect(personal.status).toBe(201);
    const p = ((await personal.json()) as { template: { id: number; shared: boolean } }).template;
    expect(p.shared).toBe(false); // 销售无管理权限，shared 被忽略为个人模板
    const shared = await req(adminCookie, '/api/inbox/templates', { method: 'POST', body: { name: '团队模板', content: 'Team reply', shared: true } });
    expect(shared.status).toBe(201);
    const s = ((await shared.json()) as { template: { id: number; shared: boolean } }).template;
    expect(s.shared).toBe(true);
    const list = (await (await req(salesCookie, '/api/inbox/templates')).json()) as { templates: { name: string }[] };
    expect(list.templates.some((t) => t.name === '团队模板')).toBe(true);
    expect(list.templates.some((t) => t.name === '个人模板')).toBe(true);
    // 销售不能删除团队共享模板，但可删除自己的
    expect((await req(salesCookie, '/api/inbox/templates/' + s.id, { method: 'DELETE' })).status).toBe(404);
    expect((await req(salesCookie, '/api/inbox/templates/' + p.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/inbox/templates/' + s.id, { method: 'DELETE' })).status).toBe(200);
  });

  it('客户邮件沟通手动录入：渠道 / 方向 / 主题 / 下次跟进', async () => {
    const res = await req(salesCookie, '/api/customers/1/followups', {
      method: 'POST',
      body: { channel: 'email', direction: 'inbound', subject: 'Re: Quotation for solar pump', content: '客户回复：价格可以接受，要求先寄 2 台样品，下周三前确认。', nextFollowAt: '2026-12-31' },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { followups: { channel: string; direction: string; subject: string; content: string; nextFollowAt: string | null; createdByName: string }[] };
    const row = body.followups.find((f) => f.subject === 'Re: Quotation for solar pump');
    expect(row?.channel).toBe('email');
    expect(row?.direction).toBe('inbound');
    expect(row?.content).toContain('先寄 2 台样品');
    expect(row?.nextFollowAt).toBe('2026-12-31');
    expect(row?.createdByName).toBeTruthy();
    // 普通备注仍可添加（默认值）
    const note = await req(salesCookie, '/api/customers/1/followups', { method: 'POST', body: { content: '内部备注：注意样品库存' } });
    expect(note.status).toBe(201);
    const noteBody = (await note.json()) as { followups: { channel: string; content: string }[] };
    expect(noteBody.followups.find((f) => f.content.includes('样品库存'))?.channel).toBe('note');
  });
});

