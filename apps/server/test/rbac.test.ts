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
let salesCookie: string;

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

async function createRole(cookie: string, body: Record<string, unknown>) {
  const res = await req(cookie, '/api/rbac/roles', { method: 'POST', body });
  expect(res.status).toBe(201);
  return json<{ role: { id: number; code: string; name: string; isSystem: boolean; permissions: string[]; userCount: number } }>(res).then((r) => r.role);
}

async function createDept(cookie: string, name: string, parentId: number | null) {
  const res = await req(cookie, '/api/rbac/departments', { method: 'POST', body: { name, parentId, sortOrder: 0 } });
  expect(res.status).toBe(201);
  return json<{ department: { id: number; name: string; parentId: number | null } }>(res).then((r) => r.department);
}

async function createUser(cookie: string, body: Record<string, unknown>) {
  const res = await req(cookie, '/api/users', {
    method: 'POST',
    body: { password: 'pass1234', ...body },
  });
  expect(res.status).toBe(201);
  return json<{ user: { id: number; email: string; roleName: string; dataScope: string; departmentName: string | null } }>(res).then((r) => r.user);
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
  salesCookie = await login('sales@demo.local', 'sales123');
});

afterAll(() => {
  sqlite.close();
});

describe('RBAC：部门 / 自定义角色 / 数据范围', () => {
  it('初始化默认部门树、内置角色与权限目录；无 rbac.manage 不可管理组织', async () => {
    const deptsRes = await req(adminCookie, '/api/rbac/departments');
    expect(deptsRes.status).toBe(200);
    const { departments } = await json<{ departments: { id: number; name: string; parentId: number | null; userCount: number }[] }>(deptsRes);
    expect(departments.map((d) => d.name)).toEqual(['总公司', '外贸一部', '外贸二部', '产品与供应链部']);
    expect(departments.find((d) => d.name === '总公司')?.userCount).toBe(1);
    expect(departments.find((d) => d.name === '外贸一部')?.userCount).toBe(1);

    const rolesRes = await req(adminCookie, '/api/rbac/roles');
    expect(rolesRes.status).toBe(200);
    const { roles, permissionCatalog } = await json<{
      roles: { code: string; name: string; dataScope: string; isSystem: boolean; permissions: string[] }[];
      permissionCatalog: { key: string }[];
    }>(rolesRes);
    expect(roles.map((r) => r.code)).toEqual(['super_admin', 'sales', 'sales_manager', 'docs_assistant']);
    expect(roles.find((r) => r.code === 'super_admin')).toMatchObject({ dataScope: 'all', isSystem: true, permissions: ['*'] });
    expect(roles.find((r) => r.code === 'sales_manager')).toMatchObject({ dataScope: 'department', isSystem: false });
    expect(roles.find((r) => r.code === 'docs_assistant')).toMatchObject({ dataScope: 'self', isSystem: false });
    expect(permissionCatalog.length).toBe(30);

    const me = await json<{ user: { roleName: string; dataScope: string; permissions: string[]; departmentId: number } }>(await req(adminCookie, '/api/auth/me'));
    expect(me.user).toMatchObject({ roleName: '超级管理员', dataScope: 'all' });
    expect(me.user.permissions).toContain('*');
    expect(me.user.departmentId).toBe(departments.find((d) => d.name === '总公司')!.id);

    expect((await req(salesCookie, '/api/rbac/departments', { method: 'POST', body: { name: '越权部门' } })).status).toBe(403);
    expect((await req(salesCookie, '/api/rbac/roles', { method: 'POST', body: { name: '越权角色', dataScope: 'all', permissions: [] } })).status).toBe(403);
    expect((await req(salesCookie, '/api/users')).status).toBe(403);
    expect((await req(salesCookie, '/api/audit-logs')).status).toBe(403);
  });

  it('部门树 CRUD：新增 / 改名 / 移动 / 防成环 / 有子部门或成员不可删', async () => {
    const hq = (await json<{ departments: { id: number; name: string }[] }>(await req(adminCookie, '/api/rbac/departments'))).departments.find((d) => d.name === '总公司')!;
    const a = await createDept(adminCookie, '测试一部', hq.id);
    const a1 = await createDept(adminCookie, '测试一组', a.id);
    const b = await createDept(adminCookie, '测试二部', hq.id);

    const rename = await req(adminCookie, '/api/rbac/departments/' + a1.id, { method: 'PUT', body: { name: '测试一组（改名）', parentId: a.id, sortOrder: 9 } });
    expect(rename.status).toBe(200);

    const cycle = await req(adminCookie, '/api/rbac/departments/' + a.id, { method: 'PUT', body: { name: '测试一部', parentId: a1.id, sortOrder: 0 } });
    expect(cycle.status).toBe(409);
    expect((await json<{ error: string }>(cycle)).error).toBe('DEPT_CYCLE');

    const hasChild = await req(adminCookie, '/api/rbac/departments/' + a.id, { method: 'DELETE' });
    expect(hasChild.status).toBe(409);
    expect((await json<{ error: string }>(hasChild)).error).toBe('DEPT_HAS_CHILDREN');

    const move = await req(adminCookie, '/api/rbac/departments/' + a1.id, { method: 'PUT', body: { name: '测试一组（改名）', parentId: b.id, sortOrder: 0 } });
    expect(move.status).toBe(200);

    // 有成员不可删
    const salesRole = (await json<{ roles: { id: number; code: string }[] }>(await req(adminCookie, '/api/rbac/roles'))).roles.find((r) => r.code === 'sales')!;
    const member = await createUser(adminCookie, { name: '部门保护测试', email: 'dept-guard@test.local', roleId: salesRole.id, departmentId: a.id });
    const inUse = await req(adminCookie, '/api/rbac/departments/' + a.id, { method: 'DELETE' });
    expect(inUse.status).toBe(409);
    expect((await json<{ error: string }>(inUse)).error).toBe('DEPT_IN_USE');
    expect((await req(adminCookie, '/api/users/' + member.id, { method: 'PUT', body: { active: false, departmentId: hq.id } })).status).toBe(200);

    expect((await req(adminCookie, '/api/rbac/departments/' + a.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/rbac/departments/' + a1.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/rbac/departments/' + b.id, { method: 'DELETE' })).status).toBe(200);
  });

  it('自定义角色 CRUD：未知权限拒绝；内置角色不可改删；使用中的角色不可删', async () => {
    const invalid = await req(adminCookie, '/api/rbac/roles', {
      method: 'POST',
      body: { name: '坏角色', description: '', dataScope: 'self', permissions: ['customers.view', 'fake.permission'] },
    });
    expect(invalid.status).toBe(400);
    expect((await json<{ error: string }>(invalid)).error).toBe('INVALID_PERMISSION');

    const dependentRole = await createRole(adminCookie, {
      name: '依赖权限补齐测试',
      description: '只勾选操作权限，由后端补齐查看依赖',
      dataScope: 'self',
      permissions: ['quotes.approve', 'staging.use'],
    });
    expect(dependentRole.permissions).toEqual(expect.arrayContaining(['quotes.approve', 'quotes.view', 'staging.use', 'products.view', 'customers.view']));
    expect((await req(adminCookie, '/api/rbac/roles/' + dependentRole.id, { method: 'DELETE' })).status).toBe(200);

    const role = await createRole(adminCookie, {
      name: '测试跟单员',
      description: '只读客户与报价',
      dataScope: 'self',
      permissions: ['customers.view', 'quotes.view', 'customers.view'],
    });
    expect(role).toMatchObject({ name: '测试跟单员', isSystem: false });
    expect(role.permissions).toEqual(['customers.view', 'quotes.view']);

    const updated = await req(adminCookie, '/api/rbac/roles/' + role.id, {
      method: 'PUT',
      body: { name: '测试单证', description: '更新说明', dataScope: 'department', permissions: ['customers.view', 'quotes.view', 'drive.public'] },
    });
    expect(updated.status).toBe(200);
    expect((await json<{ role: { name: string; dataScope: string; permissions: string[] } }>(updated)).role).toMatchObject({
      name: '测试单证',
      dataScope: 'department',
      permissions: ['customers.view', 'quotes.view', 'drive.public'],
    });

    const roles = (await json<{ roles: { id: number; code: string }[] }>(await req(adminCookie, '/api/rbac/roles'))).roles;
    const superAdmin = roles.find((r) => r.code === 'super_admin')!;
    expect((await req(adminCookie, '/api/rbac/roles/' + superAdmin.id, { method: 'PUT', body: { name: '改名', dataScope: 'all', permissions: [] } })).status).toBe(409);
    expect((await req(adminCookie, '/api/rbac/roles/' + superAdmin.id, { method: 'DELETE' })).status).toBe(409);

    const depts = (await json<{ departments: { id: number; name: string }[] }>(await req(adminCookie, '/api/rbac/departments'))).departments;
    const dept2 = depts.find((d) => d.name === '外贸二部')!;
    const member = await createUser(adminCookie, { name: '角色占用测试', email: 'role-guard@test.local', roleId: role.id, departmentId: dept2.id });
    const inUse = await req(adminCookie, '/api/rbac/roles/' + role.id, { method: 'DELETE' });
    expect(inUse.status).toBe(409);
    expect((await json<{ error: string }>(inUse)).error).toBe('ROLE_IN_USE');

    const salesRole = roles.find((r) => r.code === 'sales')!;
    expect((await req(adminCookie, '/api/users/' + member.id, { method: 'PUT', body: { roleId: salesRole.id } })).status).toBe(200);
    expect((await req(adminCookie, '/api/rbac/roles/' + role.id, { method: 'DELETE' })).status).toBe(200);
  });

  it('功能权限：只读角色可看报价但被拒绝写操作；成本字段按权限脱敏；权限变更即时生效', async () => {
    const depts = (await json<{ departments: { id: number; name: string }[] }>(await req(adminCookie, '/api/rbac/departments'))).departments;
    const dept = depts.find((d) => d.name === '外贸二部')!;
    const viewerRole = await createRole(adminCookie, {
      name: '只读报价测试',
      description: '仅查看客户与报价',
      dataScope: 'all',
      permissions: ['customers.view', 'quotes.view'],
    });
    const viewer = await createUser(adminCookie, { name: '只读测试', email: 'viewer@test.local', roleId: viewerRole.id, departmentId: dept.id });
    const cookie = await login('viewer@test.local', 'pass1234');

    const me = await json<{ user: { roleName: string; dataScope: string; permissions: string[] } }>(await req(cookie, '/api/auth/me'));
    expect(me.user).toMatchObject({ roleName: '只读报价测试', dataScope: 'all', permissions: ['customers.view', 'quotes.view'] });

    const listRes = await req(cookie, '/api/quotes');
    expect(listRes.status).toBe(200);
    const list = (await json<{ quotes: Record<string, unknown>[] }>(listRes)).quotes;
    expect(list.length).toBe(2);
    expect(list[0]).not.toHaveProperty('totalCost');
    expect(list[0]).not.toHaveProperty('totalProfit');
    expect(list[0]).not.toHaveProperty('markupOnCostPct');

    const detailRes = await req(cookie, '/api/quotes/1');
    expect(detailRes.status).toBe(200);
    const detail = (await json<{ quote: { canEdit: boolean; totals: Record<string, unknown>; items: Record<string, unknown>[] } }>(detailRes)).quote;
    expect(detail.canEdit).toBe(false);
    expect(detail.totals).not.toHaveProperty('totalCost');
    expect(detail.totals).not.toHaveProperty('totalProfit');
    expect(detail.items[0]).not.toHaveProperty('unitCost');
    expect(detail.items[0]).not.toHaveProperty('markupPct');
    expect(detail.items[0]).not.toHaveProperty('lineProfit');

    expect((await req(cookie, '/api/quotes/1', { method: 'PUT', body: { title: '越权改标题' } })).status).toBe(403);
    expect((await req(cookie, '/api/quotes/1/items', { method: 'POST', body: { productId: 1, qty: 1 } })).status).toBe(403);
    expect((await req(cookie, '/api/quotes/1/issue-version', { method: 'POST', body: {} })).status).toBe(403);
    expect((await req(cookie, '/api/quotes/1/proforma-invoices', { method: 'POST', body: {} })).status).toBe(403);
    expect((await req(cookie, '/api/products')).status).toBe(403);
    expect((await req(cookie, '/api/suppliers')).status).toBe(403);
    expect((await req(cookie, '/api/share-links')).status).toBe(403);

    const dash = await json<{ stats: Record<string, number> }>(await req(cookie, '/api/dashboard'));
    expect(dash.stats.products).toBe(0);
    expect(dash.stats.quotes).toBe(2);
    expect(dash.stats).not.toHaveProperty('monthProfit');

    // 给角色追加细粒度报价权限后，同一会话下一次请求立即生效
    const upd = await req(adminCookie, '/api/rbac/roles/' + viewerRole.id, {
      method: 'PUT',
      body: { name: '可编辑报价测试', description: '增加草稿创建/编辑/提交', dataScope: 'all', permissions: ['customers.view', 'quotes.view', 'quotes.create', 'quotes.edit', 'quotes.submit'] },
    });
    expect(upd.status).toBe(200);
    const me2 = await json<{ user: { roleName: string; permissions: string[] } }>(await req(cookie, '/api/auth/me'));
    expect(me2.user.roleName).toBe('可编辑报价测试');
    expect(me2.user.permissions).toContain('quotes.edit');
    const detail2 = (await json<{ quote: { canEdit: boolean; totals: Record<string, unknown> } }>(await req(cookie, '/api/quotes/1'))).quote;
    expect(detail2.canEdit).toBe(true);
    expect(detail2.totals).not.toHaveProperty('totalCost'); // 仍无 quotes.cost.view
    const rename = await req(cookie, '/api/quotes/1', { method: 'PUT', body: { title: '只读角色追加编辑后的标题' } });
    expect(rename.status).toBe(200);
    // 仅有创建/编辑仍不能改加点（需要 quotes.price.edit）、删除（quotes.delete）或生成版本（quotes.issue）
    expect((await req(cookie, '/api/quotes/1/items/1', { method: 'PUT', body: { markupPct: 99 } })).status).toBe(403);
    expect((await req(cookie, '/api/quotes/1/batch-markup', { method: 'POST', body: { markupPct: 99 } })).status).toBe(403);
    expect((await req(cookie, '/api/quotes/1', { method: 'DELETE' })).status).toBe(403);
    expect((await req(cookie, '/api/quotes/1/issue-version', { method: 'POST', body: {} })).status).toBe(403);
  });

  it('角色分配防越权：仅 users.manage 不能授予高于自身权限的角色或超级管理员', async () => {
    const hq = (await json<{ departments: { id: number }[] }>(await req(adminCookie, '/api/rbac/departments'))).departments[0]!;
    const roles = (await json<{ roles: { id: number; code: string }[] }>(await req(adminCookie, '/api/rbac/roles'))).roles;
    const superAdmin = roles.find((r) => r.code === 'super_admin')!;
    const salesRole = roles.find((r) => r.code === 'sales')!;

    const lowRole = await createRole(adminCookie, { name: '低权限查看', description: '', dataScope: 'self', permissions: ['customers.view'] });
    const hrRole = await createRole(adminCookie, { name: '成员管理员', description: '', dataScope: 'all', permissions: ['customers.view', 'users.manage'] });
    await createUser(adminCookie, { name: '成员管理员', email: 'hr@test.local', roleId: hrRole.id, departmentId: hq.id });
    const hrCookie = await login('hr@test.local', 'pass1234');
    expect((await req(hrCookie, '/api/users')).status).toBe(200);

    const escalateCreate = await req(hrCookie, '/api/users', {
      method: 'POST',
      body: { name: '越权管理员', email: 'escalate@test.local', password: 'pass1234', roleId: superAdmin.id, departmentId: hq.id },
    });
    expect(escalateCreate.status).toBe(403);
    expect((await json<{ error: string }>(escalateCreate)).error).toBe('ROLE_ESCALATION');
    expect((await req(hrCookie, '/api/users', { method: 'POST', body: { name: '越权销售', email: 'escalate-sales@test.local', password: 'pass1234', roleId: salesRole.id } })).status).toBe(403);

    const allowed = await createUser(hrCookie, { name: '低权限成员', email: 'hr-created@test.local', roleId: lowRole.id, departmentId: hq.id });
    const escalateUpdate = await req(hrCookie, '/api/users/' + allowed.id, { method: 'PUT', body: { roleId: superAdmin.id } });
    expect(escalateUpdate.status).toBe(403);
    expect((await json<{ error: string }>(escalateUpdate)).error).toBe('ROLE_ESCALATION');

    const hrMe = await json<{ user: { id: number } }>(await req(hrCookie, '/api/auth/me'));
    const selfChange = await req(hrCookie, '/api/users/' + hrMe.user.id, { method: 'PUT', body: { roleId: lowRole.id } });
    expect(selfChange.status).toBe(409);
    expect((await json<{ error: string }>(selfChange)).error).toBe('SELF_PROTECT');
  });

  it('数据范围：ALL / DEPARTMENT / SELF 在客户、报价、PI、短链、客户文档、暂存栏转报价中一致生效', async () => {
    const hq = (await json<{ departments: { id: number; name: string }[] }>(await req(adminCookie, '/api/rbac/departments'))).departments.find((d) => d.name === '总公司')!;
    const east = await createDept(adminCookie, '华东大区', hq.id);
    const east1 = await createDept(adminCookie, '华东一组', east.id);
    const south = await createDept(adminCookie, '华南大区', hq.id);

    const fullPerms = [
      'customers.view', 'customers.create', 'customers.edit', 'customers.delete', 'customers.export',
      'products.view', 'quotes.view', 'quotes.create', 'quotes.edit', 'quotes.delete', 'quotes.transfer', 'quotes.cost.view', 'quotes.price.edit',
      'quotes.submit', 'quotes.approve', 'quotes.issue', 'pi.issue', 'pi.win', 'share.manage', 'staging.use',
      'drive.public', 'drive.private', 'drive.manage',
    ];
    const selfRole = await createRole(adminCookie, { name: '范围-仅本人', description: '', dataScope: 'self', permissions: fullPerms });
    const deptRole = await createRole(adminCookie, { name: '范围-本部门', description: '', dataScope: 'department', permissions: fullPerms });
    const allRole = await createRole(adminCookie, { name: '范围-全公司', description: '', dataScope: 'all', permissions: fullPerms });

    await createUser(adminCookie, { name: '本人销售', email: 'self@test.local', roleId: selfRole.id, departmentId: east1.id });
    await createUser(adminCookie, { name: '华东主管', email: 'dept@test.local', roleId: deptRole.id, departmentId: east.id });
    await createUser(adminCookie, { name: '华南销售', email: 'other@test.local', roleId: selfRole.id, departmentId: south.id });
    await createUser(adminCookie, { name: '全公司助理', email: 'all@test.local', roleId: allRole.id, departmentId: south.id });
    const selfCookie = await login('self@test.local', 'pass1234');
    const deptCookie = await login('dept@test.local', 'pass1234');
    const otherCookie = await login('other@test.local', 'pass1234');
    const allCookie = await login('all@test.local', 'pass1234');

    async function newCustomer(cookie: string, name: string) {
      const res = await req(cookie, '/api/customers', { method: 'POST', body: { name, country: '中国', language: 'en' } });
      expect(res.status).toBe(201);
      return json<{ customer: { id: number; name: string; ownerId: number } }>(res).then((r) => r.customer);
    }
    const selfCustomer = await newCustomer(selfCookie, '本人客户');
    const deptCustomer = await newCustomer(deptCookie, '华东主管客户');
    const otherCustomer = await newCustomer(otherCookie, '华南客户');
    const allCustomer = await newCustomer(allCookie, '全公司助理客户');

    async function customerNames(cookie: string): Promise<string[]> {
      const res = await req(cookie, '/api/customers');
      expect(res.status).toBe(200);
      return (await json<{ customers: { name: string }[] }>(res)).customers.map((c) => c.name);
    }
    expect((await customerNames(selfCookie)).sort()).toEqual(['本人客户']);
    expect((await customerNames(deptCookie)).sort()).toEqual(['华东主管客户', '本人客户']);
    expect((await customerNames(otherCookie)).sort()).toEqual(['华南客户']);
    const allNames = await customerNames(allCookie);
    expect(allNames).toHaveLength(9);
    expect(allNames).toEqual(expect.arrayContaining(['华东主管客户', '全公司助理客户', '华南客户', '本人客户']));
    expect((await customerNames(adminCookie)).length).toBe(9);

    const totals: Record<string, number> = {};
    for (const [key, cookie] of Object.entries({ self: selfCookie, dept: deptCookie, other: otherCookie, all: allCookie })) {
      const board = await json<{ totals: { total: number } }>(await req(cookie, '/api/customers/board'));
      totals[key] = board.totals.total;
    }
    expect(totals).toEqual({ self: 1, dept: 2, other: 1, all: 9 });

    // 越权读 / 改 / 阶段 / 跟进 / 导出范围
    expect((await req(selfCookie, '/api/customers/' + otherCustomer.id)).status).toBe(404);
    expect((await req(deptCookie, '/api/customers/' + otherCustomer.id)).status).toBe(404);
    expect((await req(selfCookie, '/api/customers/' + otherCustomer.id, { method: 'PUT', body: { name: '篡改' } })).status).toBe(404);
    expect((await req(selfCookie, '/api/customers/' + otherCustomer.id + '/stage', { method: 'PATCH', body: { stage: 'won' } })).status).toBe(404);
    expect((await req(selfCookie, '/api/customers/' + otherCustomer.id + '/followups', { method: 'POST', body: { content: '越权' } })).status).toBe(404);
    expect((await req(deptCookie, '/api/customers/' + otherCustomer.id + '/stage', { method: 'PATCH', body: { stage: 'won' } })).status).toBe(404);
    const deptCsv = await req(deptCookie, '/api/customers/export');
    expect(deptCsv.status).toBe(200);
    const csvText = await deptCsv.text();
    expect(csvText).toContain('华东主管客户');
    expect(csvText).toContain('本人客户');
    expect(csvText).not.toContain('华南客户');
    expect(csvText).not.toContain('Agro Solar Solutions');

    async function newQuote(cookie: string, customerId: number, title: string) {
      const res = await req(cookie, '/api/quotes', { method: 'POST', body: { customerId, title } });
      expect(res.status).toBe(201);
      return json<{ quote: { id: number; title: string; ownerId: number } }>(res).then((r) => r.quote);
    }
    const selfQuote = await newQuote(selfCookie, selfCustomer.id, '本人报价');
    const deptQuote = await newQuote(deptCookie, deptCustomer.id, '华东主管报价');
    const otherQuote = await newQuote(otherCookie, otherCustomer.id, '华南报价');
    const allQuote = await newQuote(allCookie, allCustomer.id, '全公司助理报价');
    expect((await req(selfCookie, '/api/quotes', { method: 'POST', body: { customerId: otherCustomer.id } })).status).toBe(404);
    expect((await req(deptCookie, '/api/quotes', { method: 'POST', body: { customerId: otherCustomer.id } })).status).toBe(404);
    expect((await req(selfCookie, '/api/quotes/' + selfQuote.id, { method: 'PUT', body: { customerId: otherCustomer.id } })).status).toBe(404);

    async function quoteIds(cookie: string): Promise<number[]> {
      const res = await req(cookie, '/api/quotes');
      expect(res.status).toBe(200);
      return (await json<{ quotes: { id: number }[] }>(res)).quotes.map((q) => q.id).sort((a, b) => a - b);
    }
    expect(await quoteIds(selfCookie)).toEqual([selfQuote.id]);
    expect(await quoteIds(deptCookie)).toEqual([selfQuote.id, deptQuote.id].sort((a, b) => a - b));
    expect(await quoteIds(otherCookie)).toEqual([otherQuote.id]);
    expect(await quoteIds(allCookie)).toEqual([1, 2, selfQuote.id, deptQuote.id, otherQuote.id, allQuote.id].sort((a, b) => a - b));

    expect((await req(selfCookie, '/api/quotes/' + deptQuote.id)).status).toBe(404);
    expect((await req(selfCookie, '/api/quotes/' + deptQuote.id + '/print')).status).toBe(404);
    expect((await req(selfCookie, '/api/quotes/' + deptQuote.id + '/loading')).status).toBe(404);
    expect((await req(selfCookie, '/api/quotes/' + deptQuote.id + '/versions')).status).toBe(404);
    expect((await req(selfCookie, '/api/quotes/' + deptQuote.id, { method: 'PUT', body: { title: '越权' } })).status).toBe(404);
    expect((await req(selfCookie, '/api/quotes/' + deptQuote.id, { method: 'DELETE' })).status).toBe(404);
    expect((await req(deptCookie, '/api/quotes/' + otherQuote.id)).status).toBe(404);
    expect((await req(deptCookie, '/api/quotes/' + selfQuote.id)).status).toBe(200);
    expect((await req(deptCookie, '/api/quotes/' + selfQuote.id + '/print')).status).toBe(200);

    // 同客户下挂不同负责人的报价时，客户详情只显示范围内报价
    const mixed = await req(adminCookie, '/api/quotes', { method: 'POST', body: { customerId: selfCustomer.id, title: '管理员代建' } });
    expect(mixed.status).toBe(201);
    const mixedQuote = (await json<{ quote: { id: number } }>(mixed)).quote;
    const selfDetail = await json<{ quotes: { id: number }[] }>(await req(selfCookie, '/api/customers/' + selfCustomer.id));
    expect(selfDetail.quotes.map((q) => q.id)).toEqual([selfQuote.id]);
    const deptDetail = await json<{ quotes: { id: number }[] }>(await req(deptCookie, '/api/customers/' + selfCustomer.id));
    expect(deptDetail.quotes.map((q) => q.id)).toEqual([selfQuote.id]);
    const adminDetail = await json<{ quotes: { id: number }[] }>(await req(adminCookie, '/api/customers/' + selfCustomer.id));
    expect(adminDetail.quotes.map((q) => q.id).sort((a, b) => a - b)).toEqual([selfQuote.id, mixedQuote.id].sort((a, b) => a - b));

    // 给华东主管报价添加明细 → 发出 v1 → 签发 PI
    expect((await req(deptCookie, '/api/quotes/' + deptQuote.id + '/items', { method: 'POST', body: { productId: 1, qty: 10 } })).status).toBe(201);
    expect((await req(deptCookie, '/api/quotes/' + deptQuote.id + '/issue-version', { method: 'POST', body: {} })).status).toBe(201);
    const piRes = await req(deptCookie, '/api/quotes/' + deptQuote.id + '/proforma-invoices', { method: 'POST', body: {} });
    expect(piRes.status).toBe(201);
    const pi = (await json<{ pi: { id: number; piNo: string } }>(piRes)).pi;

    expect((await json<{ pis: unknown[] }>(await req(selfCookie, '/api/proforma-invoices'))).pis).toHaveLength(0);
    expect((await json<{ pis: { id: number }[] }>(await req(deptCookie, '/api/proforma-invoices'))).pis.map((p) => p.id)).toEqual([pi.id]);
    expect((await json<{ pis: { id: number }[] }>(await req(allCookie, '/api/proforma-invoices'))).pis.map((p) => p.id)).toContain(pi.id);
    expect((await req(selfCookie, '/api/proforma-invoices/' + pi.id)).status).toBe(404);
    expect((await req(selfCookie, '/api/proforma-invoices/' + pi.id + '/print')).status).toBe(404);
    expect((await req(selfCookie, '/api/proforma-invoices/' + pi.id + '/pdf')).status).toBe(404);
    expect((await req(deptCookie, '/api/proforma-invoices/' + pi.id)).status).toBe(200);
    expect((await req(selfCookie, '/api/proforma-invoices/' + pi.id + '/won', { method: 'POST', body: {} })).status).toBe(404);

    // 安全短链：列表按创建人范围，跨范围撤回 404，候选只列范围内文件
    const shareRes = await req(deptCookie, '/api/share-links', { method: 'POST', body: { docType: 'quotation', docId: deptQuote.id, versionNo: 1 } });
    expect(shareRes.status).toBe(201);
    const link = (await json<{ shareLink: { id: number } }>(shareRes)).shareLink;
    expect((await json<{ shareLinks: unknown[] }>(await req(selfCookie, '/api/share-links'))).shareLinks).toHaveLength(0);
    expect((await json<{ shareLinks: { id: number }[] }>(await req(deptCookie, '/api/share-links'))).shareLinks.map((l) => l.id)).toEqual([link.id]);
    expect((await json<{ shareLinks: { id: number }[] }>(await req(allCookie, '/api/share-links'))).shareLinks.map((l) => l.id)).toContain(link.id);
    expect((await req(selfCookie, '/api/share-links/' + link.id + '/revoke', { method: 'POST' })).status).toBe(404);
    expect((await req(selfCookie, '/api/share-links/' + link.id, { method: 'DELETE' })).status).toBe(404);
    expect((await json<{ candidates: unknown[] }>(await req(selfCookie, '/api/share-links/candidates'))).candidates).toHaveLength(0);
    expect((await json<{ candidates: { key: string }[] }>(await req(deptCookie, '/api/share-links/candidates'))).candidates.some((c) => c.key === 'quotation:' + deptQuote.id + ':1')).toBe(true);

    // 客户专属文档：department 可见范围内客户文档；范围外 404；self 不可见部门客户文档
    const form = new FormData();
    form.set('space', 'customer');
    form.set('customerId', String(deptCustomer.id));
    form.set('file', new File(['private customer doc'], 'contract.txt', { type: 'text/plain' }));
    const upload = await app.request('/api/drive/files', { method: 'POST', headers: { Cookie: deptCookie }, body: form });
    expect(upload.status).toBe(201);
    const uploaded = (await json<{ file: { id: number } }>(upload)).file;
    const selfDrive = await req(selfCookie, '/api/drive/files?space=customer&customerId=' + deptCustomer.id);
    expect(selfDrive.status).toBe(404);
    const deptDrive = await req(deptCookie, '/api/drive/files?space=customer&customerId=' + deptCustomer.id);
    expect(deptDrive.status).toBe(200);
    expect((await json<{ files: { id: number }[] }>(deptDrive)).files.map((f) => f.id)).toEqual([uploaded.id]);
    expect((await req(selfCookie, '/api/drive/files/' + uploaded.id + '/download')).status).toBe(404);
    expect((await req(selfCookie, '/api/drive/files/' + uploaded.id, { method: 'DELETE' })).status).toBe(404);

    // 暂存栏转报价：不能使用数据范围外的客户
    const addStaging = await req(deptCookie, '/api/staging/items', { method: 'POST', body: { productId: 1, qty: 2 } });
    expect(addStaging.status).toBe(201);
    expect((await req(deptCookie, '/api/staging/to-quote', { method: 'POST', body: { customerId: otherCustomer.id } })).status).toBe(404);
    const staged = await req(deptCookie, '/api/staging/to-quote', { method: 'POST', body: { customerId: deptCustomer.id, title: '部门暂存转报价' } });
    expect(staged.status).toBe(201);
  });
});

