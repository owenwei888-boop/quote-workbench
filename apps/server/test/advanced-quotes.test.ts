import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status, '登录失败：' + email).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

function req(cookie: string | null, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function createRole(body: Record<string, unknown>) {
  const res = await req(adminCookie, '/api/rbac/roles', { method: 'POST', body });
  expect(res.status).toBe(201);
  return (await json<{ role: { id: number; name: string; permissions: string[]; dataScope: string } }>(res)).role;
}

async function createUser(body: Record<string, unknown>) {
  const res = await req(adminCookie, '/api/users', { method: 'POST', body: { password: 'pass1234', ...body } });
  expect(res.status).toBe(201);
  return (await json<{ user: { id: number; roleIds: number[]; dataScope: string; roleName: string } }>(res)).user;
}

async function createQuoteAs(cookie: string, customerId: number, title: string) {
  const res = await req(cookie, '/api/quotes', { method: 'POST', body: { customerId, title } });
  expect(res.status).toBe(201);
  return (await json<{ quote: { id: number; quoteNo: string } }>(res)).quote;
}

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db;
  sqlite = opened.sqlite;
  runMigrations(db);
  seedContainers(db);
  seedDemoData(db);
  seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
});

afterAll(() => {
  sqlite.close();
});

describe('报价主业深化（v0.11）', () => {
  it('quotes.cost 已拆分为查看成本与调整价格：两种权限互不越权；角色支持复制', async () => {
    const dept = (await json<{ departments: { id: number; name: string }[] }>(await req(adminCookie, '/api/rbac/departments'))).departments[0]!;
    const viewRole = await createRole({
      name: '仅看成本', description: '', dataScope: 'all',
      permissions: ['customers.view', 'products.view', 'quotes.view', 'quotes.create', 'quotes.edit', 'quotes.cost.view'],
    });
    const priceRole = await createRole({
      name: '仅调价格', description: '', dataScope: 'all',
      permissions: ['customers.view', 'products.view', 'quotes.view', 'quotes.edit', 'quotes.price.edit'],
    });
    await createUser({ name: '看成本', email: 'cost-view@test.local', roleIds: [viewRole.id], departmentId: dept.id });
    await createUser({ name: '调价格', email: 'price-edit@test.local', roleIds: [priceRole.id], departmentId: dept.id });
    const viewCookie = await login('cost-view@test.local', 'pass1234');
    const priceCookie = await login('price-edit@test.local', 'pass1234');

    const custRes = await req(adminCookie, '/api/customers', { method: 'POST', body: { name: '成本拆分测试客户' } });
    const customerId = (await json<{ customer: { id: number } }>(custRes)).customer.id;
    const quote = await createQuoteAs(adminCookie, customerId, '成本拆分测试报价');
    const lineRes = await req(adminCookie, '/api/quotes/' + quote.id + '/items', { method: 'POST', body: { productId: 1, qty: 10 } });
    expect(lineRes.status).toBe(201);
    const line = (await json<{ quote: { items: { id: number; lineProfit: number }[]; totals: Record<string, number> } }>(lineRes)).quote;

    const viewDetail = await json<{ quote: { totals: Record<string, number>; items: Record<string, unknown>[] } }>(await req(viewCookie, '/api/quotes/' + quote.id));
    expect(viewDetail.quote.totals.totalCost).toBeGreaterThan(0);
    expect(viewDetail.quote.totals.totalProfit).toBeGreaterThan(0);
    expect(viewDetail.quote.items[0]).toHaveProperty('unitCost');

    // 只有查看权限：不能改加点 / 批量加点 / 刷新底价
    expect((await req(viewCookie, '/api/quotes/' + quote.id + '/items/' + line.items[0]!.id, { method: 'PUT', body: { markupPct: 30 } })).status).toBe(403);
    expect((await req(viewCookie, '/api/quotes/' + quote.id + '/batch-markup', { method: 'POST', body: { markupPct: 30 } })).status).toBe(403);
    expect((await req(viewCookie, '/api/quotes/' + quote.id + '/items/' + line.items[0]!.id, { method: 'PUT', body: { refreshCost: true } })).status).toBe(403);

    const priceDetail = await json<{ quote: { totals: Record<string, number>; items: Record<string, unknown>[] } }>(await req(priceCookie, '/api/quotes/' + quote.id));
    expect(priceDetail.quote.totals).not.toHaveProperty('totalCost');
    expect(priceDetail.quote.totals).not.toHaveProperty('totalProfit');
    expect(priceDetail.quote.items[0]).not.toHaveProperty('unitCost');

    // 只有调价权限：可以改加点并重算，但响应仍不返回任何成本字段
    const editedRes = await req(priceCookie, '/api/quotes/' + quote.id + '/items/' + line.items[0]!.id, { method: 'PUT', body: { markupPct: 35 } });
    expect(editedRes.status).toBe(200);
    const edited = (await json<{ quote: { items: { unitPrice: number; markupPct?: number }[]; totals: Record<string, number> } }>(editedRes)).quote;
    expect(edited.totals).not.toHaveProperty('totalCost');
    expect(edited.items[0]).not.toHaveProperty('markupPct');
    expect(edited.items[0]!.unitPrice).toBeGreaterThan(priceDetail.quote.items[0]!.unitPrice as number);
    expect((await req(priceCookie, '/api/quotes/' + quote.id + '/batch-markup', { method: 'POST', body: { markupPct: 28 } })).status).toBe(200);

    // 角色复制：副本为自定义角色，可修改且不影响原角色；超级管理员不可直接复制
    const roles = (await json<{ roles: { id: number; code: string; name: string; permissions: string[] }[] }>(await req(adminCookie, '/api/rbac/roles'))).roles;
    const manager = roles.find((r) => r.code === 'sales_manager')!;
    const copyRes = await req(adminCookie, '/api/rbac/roles/' + manager.id + '/duplicate', { method: 'POST' });
    expect(copyRes.status).toBe(201);
    const copy = (await json<{ role: { id: number; name: string; isSystem: boolean; permissions: string[]; dataScope: string } }>(copyRes)).role;
    expect(copy.name).toContain('副本');
    expect(copy.isSystem).toBe(false);
    expect(copy.dataScope).toBe('department');
    expect(copy.permissions).toEqual(manager.permissions);
    const upd = await req(adminCookie, '/api/rbac/roles/' + copy.id, { method: 'PUT', body: { name: '复制后的主管', description: '', dataScope: 'self', permissions: ['customers.view'] } });
    expect(upd.status).toBe(200);
    const originalAfter = (await json<{ roles: { id: number; permissions: string[] }[] }>(await req(adminCookie, '/api/rbac/roles'))).roles.find((r) => r.id === manager.id)!;
    expect(originalAfter.permissions).toEqual(manager.permissions);
    expect((await req(adminCookie, '/api/rbac/roles/' + copy.id, { method: 'DELETE' })).status).toBe(200);
    const superAdmin = roles.find((r) => r.code === 'super_admin')!;
    expect((await req(adminCookie, '/api/rbac/roles/' + superAdmin.id + '/duplicate', { method: 'POST' })).status).toBe(409);
  });

  it('每用户多角色：权限取并集、数据范围取最高档；变更角色后当前会话即时生效', async () => {
    const depts = (await json<{ departments: { id: number; name: string }[] }>(await req(adminCookie, '/api/rbac/departments'))).departments;
    const salesDept = depts.find((d) => d.name === '外贸一部')!;
    const roleA = await createRole({ name: '多角色-A客户', description: '', dataScope: 'self', permissions: ['customers.view', 'customers.create'] });
    const roleB = await createRole({ name: '多角色-B报价', description: '', dataScope: 'department', permissions: ['quotes.view', 'quotes.create', 'quotes.edit'] });
    const multi = await createUser({ name: '多角色成员', email: 'multi@test.local', roleIds: [roleA.id, roleB.id], departmentId: salesDept.id });
    expect(multi.roleIds).toEqual([roleA.id, roleB.id]);
    expect(multi.dataScope).toBe('department');
    const cookie = await login('multi@test.local', 'pass1234');
    const me = await json<{ user: { roleIds: number[]; dataScope: string; permissions: string[]; roleName: string } }>(await req(cookie, '/api/auth/me'));
    expect(me.user.roleIds).toEqual([roleA.id, roleB.id]);
    expect(me.user.dataScope).toBe('department');
    expect(me.user.roleName).toContain('多角色-A客户');
    expect(me.user.roleName).toContain('多角色-B报价');
    expect(me.user.permissions).toEqual(expect.arrayContaining(['customers.view', 'customers.create', 'quotes.view', 'quotes.create', 'quotes.edit']));
    expect(me.user.permissions).not.toContain('customers.edit');

    const createdCustomer = await req(cookie, '/api/customers', { method: 'POST', body: { name: '多角色创建的客户' } });
    expect(createdCustomer.status).toBe(201);
    expect((await req(cookie, '/api/quotes')).status).toBe(200);
    const customerId = (await json<{ customer: { id: number } }>(createdCustomer)).customer.id;
    expect((await req(cookie, '/api/customers/' + customerId, { method: 'PUT', body: { name: '越权编辑', country: '', contacts: [], language: 'en' } })).status).toBe(403);

    // 只保留角色 A：同一会话下一次请求即失去报价查看权限
    const upd = await req(adminCookie, '/api/users/' + multi.id, { method: 'PUT', body: { roleIds: [roleA.id] } });
    expect(upd.status).toBe(200);
    const afterMe = await json<{ user: { roleIds: number[]; dataScope: string; permissions: string[] } }>(await req(cookie, '/api/auth/me'));
    expect(afterMe.user.roleIds).toEqual([roleA.id]);
    expect(afterMe.user.dataScope).toBe('self');
    expect(afterMe.user.permissions).not.toContain('quotes.view');
    expect((await req(cookie, '/api/quotes')).status).toBe(403);

    const adminMe = await json<{ user: { id: number } }>(await req(adminCookie, '/api/auth/me'));
    const selfRoleChange = await req(adminCookie, '/api/users/' + adminMe.user.id, { method: 'PUT', body: { roleIds: [roleA.id] } });
    expect(selfRoleChange.status).toBe(409);
    expect((await json<{ error: string }>(selfRoleChange)).error).toBe('SELF_PROTECT');
  });

  it('部门负责人：可设置 / 更换，成员选项与部门列表可读', async () => {
    const users = (await json<{ users: { id: number; name: string }[] }>(await req(adminCookie, '/api/users'))).users;
    const salesUser = users.find((u) => u.name === '销售小林')!;
    const hq = (await json<{ departments: { id: number }[] }>(await req(adminCookie, '/api/rbac/departments'))).departments[0]!;
    const create = await req(adminCookie, '/api/rbac/departments', { method: 'POST', body: { name: '负责人测试部', parentId: hq.id, leaderId: salesUser.id, sortOrder: 99 } });
    expect(create.status).toBe(201);
    const dept = (await json<{ department: { id: number } }>(create)).department;
    let list = await json<{ departments: { id: number; leaderId: number | null; leaderName: string | null }[] }>(await req(adminCookie, '/api/rbac/departments'));
    expect(list.departments.find((d) => d.id === dept.id)).toMatchObject({ leaderId: salesUser.id, leaderName: '销售小林' });
    const update = await req(adminCookie, '/api/rbac/departments/' + dept.id, { method: 'PUT', body: { name: '负责人测试部', parentId: hq.id, leaderId: null, sortOrder: 99 } });
    expect(update.status).toBe(200);
    list = await json<{ departments: { id: number; leaderId: number | null; leaderName: string | null }[] }>(await req(adminCookie, '/api/rbac/departments'));
    expect(list.departments.find((d) => d.id === dept.id)).toMatchObject({ leaderId: null, leaderName: null });
    expect((await req(adminCookie, '/api/rbac/departments/' + dept.id, { method: 'PUT', body: { name: '负责人测试部', parentId: hq.id, leaderId: 999999 } })).status).toBe(404);
    const options = await req(adminCookie, '/api/rbac/member-options');
    expect(options.status).toBe(200);
    expect((await json<{ users: { id: number }[] }>(options)).users.some((u) => u.id === salesUser.id)).toBe(true);
    expect((await req(adminCookie, '/api/rbac/departments/' + dept.id, { method: 'DELETE' })).status).toBe(200);
  });

  it('负责人转交与报价过期自动化：已发送过期自动转 expired，可派生草稿；待审批过期自动关闭审批', async () => {
    const depts = (await json<{ departments: { id: number }[] }>(await req(adminCookie, '/api/rbac/departments'))).departments;
    const dept = depts[0]!;
    const role = await createRole({
      name: '转交与过期测试角色', description: '', dataScope: 'all',
      permissions: ['customers.view', 'customers.create', 'products.view', 'quotes.view', 'quotes.create', 'quotes.edit', 'quotes.submit', 'quotes.transfer', 'quotes.issue', 'quotes.cost.view', 'quotes.price.edit', 'quotes.approve'],
    });
    const owner = await createUser({ name: '转交原负责人', email: 'transfer-owner@test.local', roleIds: [role.id], departmentId: dept.id });
    const target = await createUser({ name: '转交新负责人', email: 'transfer-target@test.local', roleIds: [role.id], departmentId: dept.id });
    const ownerCookie = await login('transfer-owner@test.local', 'pass1234');
    const targetCookie = await login('transfer-target@test.local', 'pass1234');

    const targets = await json<{ users: { id: number; name: string }[] }>(await req(ownerCookie, '/api/quote-transfer-targets'));
    expect(targets.users.some((u) => u.id === target.id)).toBe(true);

    const cust = await req(ownerCookie, '/api/customers', { method: 'POST', body: { name: '转交测试客户' } });
    expect(cust.status).toBe(201);
    const customerId = (await json<{ customer: { id: number } }>(cust)).customer.id;
    const quote = await createQuoteAs(ownerCookie, customerId, '负责人转交测试');
    expect((await req(ownerCookie, '/api/quotes/' + quote.id + '/items', { method: 'POST', body: { productId: 1, qty: 10 } })).status).toBe(201);
    const tr = await req(ownerCookie, '/api/quotes/' + quote.id + '/transfer', { method: 'POST', body: { ownerId: target.id } });
    expect(tr.status).toBe(200);
    expect((await json<{ ownerName: string }>(tr)).ownerName).toBe('转交新负责人');
    const detailAsTarget = await json<{ quote: { ownerId: number; owner: { name: string } } }>(await req(targetCookie, '/api/quotes/' + quote.id));
    expect(detailAsTarget.quote.ownerId).toBe(target.id);
    expect(detailAsTarget.quote.owner.name).toBe('转交新负责人');
    expect((await req(ownerCookie, '/api/quotes/' + quote.id + '/transfer', { method: 'POST', body: { ownerId: owner.id } })).status).toBe(200);
    expect((await json<{ quote: { ownerId: number } }>(await req(ownerCookie, '/api/quotes/' + quote.id))).quote.ownerId).toBe(owner.id);

    // 已发送报价过期：访问列表 / 详情时惰性转为 expired；expired 仍可派生新草稿
    expect((await req(ownerCookie, '/api/quotes/' + quote.id, { method: 'PUT', body: { validUntil: '2000-01-01' } })).status).toBe(200);
    expect((await req(ownerCookie, '/api/quotes/' + quote.id + '/issue-version', { method: 'POST', body: {} })).status).toBe(201);
    const expiredDetail = await json<{ quote: { status: string } }>(await req(ownerCookie, '/api/quotes/' + quote.id));
    expect(expiredDetail.quote.status).toBe('expired');
    const revised = await req(ownerCookie, '/api/quotes/' + quote.id + '/revise', { method: 'POST' });
    expect(revised.status).toBe(200);
    expect((await json<{ quote: { status: string } }>(revised)).quote.status).toBe('draft');

    // 待审批报价过期：审批中不能转交；过期后自动关闭待审批申请，进入审批历史
    const quote2 = await createQuoteAs(ownerCookie, customerId, '待审批过期测试');
    expect((await req(ownerCookie, '/api/quotes/' + quote2.id + '/items', { method: 'POST', body: { productId: 1, qty: 1, priceMode: 'manual', manualUnitPrice: 0.1 } })).status).toBe(201);
    expect((await req(ownerCookie, '/api/quotes/' + quote2.id, { method: 'PUT', body: { validUntil: '2000-01-01' } })).status).toBe(200);
    expect((await req(ownerCookie, '/api/quotes/' + quote2.id + '/submit-approval', { method: 'POST', body: {} })).status).toBe(200);
    expect((await req(ownerCookie, '/api/quotes/' + quote2.id + '/transfer', { method: 'POST', body: { ownerId: target.id } })).status).toBe(409);
    const queue = await json<{ pending: { quoteId: number }[]; history: { quoteId: number; status: string; decisionNote: string | null }[] }>(await req(ownerCookie, '/api/quote-approvals'));
    expect(queue.pending.some((p) => p.quoteId === quote2.id)).toBe(false);
    const record = queue.history.find((h) => h.quoteId === quote2.id);
    expect(record?.status).toBe('withdrawn');
    expect(record?.decisionNote).toContain('过期');
    expect((await json<{ quote: { status: string } }>(await req(ownerCookie, '/api/quotes/' + quote2.id))).quote.status).toBe('expired');
  });
});

