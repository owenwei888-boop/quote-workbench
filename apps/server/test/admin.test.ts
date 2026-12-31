import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;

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

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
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

async function upload(cookie: string, space: string, name: string, content: string, customerId?: number): Promise<Response> {
  const form = new FormData();
  form.set('space', space);
  if (customerId !== undefined) form.set('customerId', String(customerId));
  form.set('file', new File([content], name, { type: 'text/plain' }));
  return Promise.resolve(app.request('/api/drive/files', { method: 'POST', headers: { Cookie: cookie }, body: form }));
}

describe('供应商（供货工厂 / 物流货代）', () => {
  it('仅管理员可用；演示数据含工厂与货代；支持新增 / 筛选 / 编辑 / 删除', async () => {
    expect((await req(salesCookie, '/api/suppliers')).status).toBe(403);
    expect((await req(salesCookie, '/api/suppliers', { method: 'POST', body: {} })).status).toBe(403);

    const seeded = (await (await req(adminCookie, '/api/suppliers')).json()) as {
      suppliers: { id: number; name: string; supplierType: string; specialty: string; active: boolean }[];
      counts: { all: number; factory: number; forwarder: number };
    };
    expect(seeded.counts).toEqual({ all: 2, factory: 1, forwarder: 1 });
    expect(seeded.suppliers.find((s) => s.supplierType === 'forwarder')).toMatchObject({ name: '宁波远洋国际物流有限公司（演示）', active: true });

    const created = await req(adminCookie, '/api/suppliers', {
      method: 'POST',
      body: { name: '上海欧线货代（测试）', supplierType: 'forwarder', country: '中国 · 上海', specialty: '欧地线 / 40HQ', contact: '张经理 021-0000', note: '测试货代' },
    });
    expect(created.status).toBe(201);
    const supplier = ((await created.json()) as { supplier: { id: number; name: string; supplierType: string; active: boolean } }).supplier;
    expect(supplier).toMatchObject({ name: '上海欧线货代（测试）', supplierType: 'forwarder', active: true });

    const forwarders = (await (await req(adminCookie, '/api/suppliers?type=forwarder')).json()) as { suppliers: { id: number }[] };
    expect(forwarders.suppliers.map((s) => s.id)).toContain(supplier.id);

    const updated = await req(adminCookie, '/api/suppliers/' + supplier.id, {
      method: 'PUT',
      body: { name: '上海欧线货代（已更新）', supplierType: 'forwarder', country: '中国 · 上海', specialty: '欧地线 / 美东', contact: '张经理', note: '更新', active: true },
    });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { supplier: { name: string; specialty: string } }).supplier).toMatchObject({
      name: '上海欧线货代（已更新）',
      specialty: '欧地线 / 美东',
    });

    // 新建的未引用供应商可以物理删除
    const deleted = await req(adminCookie, '/api/suppliers/' + supplier.id, { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    expect(((await deleted.json()) as { deleted?: boolean }).deleted).toBe(true);

    // 已被底价引用的演示工厂：删除改为停用，保留历史可追溯
    const factory = seeded.suppliers.find((s) => s.supplierType === 'factory')!;
    const soft = await req(adminCookie, '/api/suppliers/' + factory.id, { method: 'DELETE' });
    expect(soft.status).toBe(200);
    expect(((await soft.json()) as { deactivated?: boolean }).deactivated).toBe(true);
    const after = (await (await req(adminCookie, '/api/suppliers?type=factory')).json()) as { suppliers: { id: number; active: boolean }[] };
    expect(after.suppliers.find((s) => s.id === factory.id)!.active).toBe(false);
    // 恢复供后续测试使用
    await req(adminCookie, '/api/suppliers/' + factory.id, {
      method: 'PUT',
      body: { name: factory.name, supplierType: 'factory', country: '中国 · 浙江台州', specialty: '太阳能水泵、MPPT 控制器', contact: '王经理 · 138-0000-0000', note: '演示', active: true },
    });
  });
});

describe('企业云盘（公共 / 私有 / 客户专属文档）', () => {
  it('上传、列表、下载权限与删除：sales 只能读公共空间，私有与客户文档仅管理员可见', async () => {
    // 销售无权访问非公共空间与上传
    expect((await req(salesCookie, '/api/drive/files?space=private')).status).toBe(403);
    expect((await req(salesCookie, '/api/drive/files?space=customer&customerId=1')).status).toBe(403);
    expect((await req(salesCookie, '/api/drive/files?space=public')).status).toBe(200);
    const salesUpload = await upload(salesCookie, 'public', 'sales.txt', 'nope');
    expect(salesUpload.status).toBe(403);

    const pub = await upload(adminCookie, 'public', '产品画册-2026.txt', 'hello drive public');
    expect(pub.status).toBe(201);
    const pubFile = ((await pub.json()) as { file: { id: number; space: string; name: string; sizeBytes: number; uploadedByName: string } }).file;
    expect(pubFile).toMatchObject({ space: 'public', name: '产品画册-2026.txt', sizeBytes: 18, uploadedByName: '管理员' });

    const priv = await upload(adminCookie, 'private', '成本底价表.txt', 'top secret cost');
    expect(priv.status).toBe(201);
    const privFile = ((await priv.json()) as { file: { id: number } }).file;

    const cust = await upload(adminCookie, 'customer', '客户合同- Agro.txt', 'contract for customer', 1);
    expect(cust.status).toBe(201);
    const custFile = ((await cust.json()) as { file: { id: number; space: string; customerId: number } }).file;
    expect(custFile).toMatchObject({ space: 'customer', customerId: 1 });

    // 参数校验
    expect((await upload(adminCookie, 'customer', '无客户.txt', 'x')).status).toBe(400);
    expect((await upload(adminCookie, 'customer', '不存在客户.txt', 'x', 99999)).status).toBe(404);
    expect((await upload(adminCookie, 'weird', 'x.txt', 'x')).status).toBe(400);
    expect((await upload(adminCookie, 'public', 'empty.txt', '')).status).toBe(400);

    // 列表：公共文件销售可见；客户文档按 customerId 归档
    const salesPublic = (await (await req(salesCookie, '/api/drive/files?space=public')).json()) as { files: { id: number; name: string }[] };
    expect(salesPublic.files.map((f) => f.id)).toContain(pubFile.id);
    expect(salesPublic.files.map((f) => f.id)).not.toContain(privFile.id);
    const adminCustomer = (await (await req(adminCookie, '/api/drive/files?space=customer&customerId=1')).json()) as { files: { id: number }[] };
    expect(adminCustomer.files.map((f) => f.id)).toEqual([custFile.id]);
    const searched = (await (await req(adminCookie, '/api/drive/files?space=public&search=' + encodeURIComponent('画册'))).json()) as { files: { id: number }[] };
    expect(searched.files.map((f) => f.id)).toEqual([pubFile.id]);

    // 下载权限：public 销售可下；private 销售 403、管理员 200
    const salesPubDl = await req(salesCookie, '/api/drive/files/' + pubFile.id + '/download');
    expect(salesPubDl.status).toBe(200);
    expect(await salesPubDl.text()).toBe('hello drive public');
    expect(salesPubDl.headers.get('content-disposition') ?? '').toContain('filename*=UTF-8');
    expect((await req(salesCookie, '/api/drive/files/' + privFile.id + '/download')).status).toBe(403);
    expect((await req(salesCookie, '/api/drive/files/' + custFile.id + '/download')).status).toBe(403);
    const adminPrivDl = await req(adminCookie, '/api/drive/files/' + privFile.id + '/download');
    expect(adminPrivDl.status).toBe(200);
    expect(await adminPrivDl.text()).toBe('top secret cost');
    expect(adminPrivDl.headers.get('x-content-type-options')).toBe('nosniff');

    // 删除：sales 不可删；管理员删除后列表与下载都消失
    expect((await req(salesCookie, '/api/drive/files/' + pubFile.id, { method: 'DELETE' })).status).toBe(403);
    expect((await req(adminCookie, '/api/drive/files/' + pubFile.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/files/' + pubFile.id + '/download')).status).toBe(404);
    // 清理私有与客户文档，不留测试文件
    expect((await req(adminCookie, '/api/drive/files/' + privFile.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/files/' + custFile.id, { method: 'DELETE' })).status).toBe(200);
    expect(((await (await req(salesCookie, '/api/drive/files?space=public')).json()) as { files: unknown[] }).files).toEqual([]);
  });
});

describe('团队成员管理（账号生命周期）与审计日志', () => {
  it('管理员可新建成员、停用（旧会话立即失效）、重置密码、改角色；有自我保护与最后管理员保护', async () => {
    expect((await req(salesCookie, '/api/users')).status).toBe(403);
    const before = (await (await req(adminCookie, '/api/users')).json()) as { users: Record<string, unknown>[] };
    expect(before.users).toHaveLength(2);
    for (const u of before.users) expect(Object.keys(u)).not.toContain('passwordHash');

    const created = await req(adminCookie, '/api/users', {
      method: 'POST',
      body: { name: '新销售小林', email: 'NewSales@Demo.Local', password: 'secret1', role: 'sales' },
    });
    expect(created.status).toBe(201);
    const newUser = ((await created.json()) as { user: { id: number; email: string; role: string; active: boolean } }).user;
    expect(newUser).toMatchObject({ email: 'newsales@demo.local', role: 'sales', active: true });
    expect((await req(adminCookie, '/api/users', { method: 'POST', body: { name: '重复', email: 'newsales@demo.local', password: 'secret1' } })).status).toBe(409);
    expect((await req(adminCookie, '/api/users', { method: 'POST', body: { name: '短密码', email: 'short@demo.local', password: '123' } })).status).toBe(400);

    // 新成员可登录
    let newCookie = await login('newsales@demo.local', 'secret1');
    expect((await req(newCookie, '/api/auth/me')).status).toBe(200);

    // 停用后旧会话立即失效
    const disable = await req(adminCookie, '/api/users/' + newUser.id, { method: 'PUT', body: { active: false } });
    expect(disable.status).toBe(200);
    expect(((await disable.json()) as { user: { active: boolean } }).user.active).toBe(false);
    expect((await req(newCookie, '/api/products')).status).toBe(401);

    // 重置密码并重新启用：旧密码失效，新密码可登录，新会话有效
    const reset = await req(adminCookie, '/api/users/' + newUser.id, { method: 'PUT', body: { active: true, password: 'newpass2', role: 'admin', name: '新主管' } });
    expect(reset.status).toBe(200);
    expect(((await reset.json()) as { user: { role: string; name: string } }).user).toMatchObject({ role: 'admin', name: '新主管' });
    const oldLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'newsales@demo.local', password: 'secret1' }),
    });
    expect(oldLogin.status).toBe(401);
    newCookie = await login('newsales@demo.local', 'newpass2');
    expect((await req(newCookie, '/api/auth/me')).status).toBe(200);

    // 自我保护：当前登录管理员不能停用或降级自己
    const me = (await (await req(adminCookie, '/api/auth/me')).json()) as { user: { id: number } };
    expect((await req(adminCookie, '/api/users/' + me.user.id, { method: 'PUT', body: { active: false } })).status).toBe(409);
    expect((await req(adminCookie, '/api/users/' + me.user.id, { method: 'PUT', body: { role: 'sales' } })).status).toBe(409);

    // 新管理员可以停用/降级另一个管理员（原 admin），随后再恢复（保留最后管理员保护）
    expect((await req(newCookie, '/api/users/' + me.user.id, { method: 'PUT', body: { role: 'sales' } })).status).toBe(200);
    // 此时新管理员是唯一启用中的管理员，不能降级自己
    expect((await req(newCookie, '/api/users/' + newUser.id, { method: 'PUT', body: { role: 'sales' } })).status).toBe(409);
    // 恢复原 admin 角色
    expect((await req(newCookie, '/api/users/' + me.user.id, { method: 'PUT', body: { role: 'admin' } })).status).toBe(200);
    adminCookie = await login('admin@demo.local', 'admin123');
  });

  it('审计日志：管理员可查，sales 403；记录供应商/云盘/成员/客户/单据等关键动作，不泄露密码', async () => {
    expect((await req(salesCookie, '/api/audit-logs')).status).toBe(403);
    const res = await req(adminCookie, '/api/audit-logs?limit=300');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { logs: { action: string; entity: string; actorName: string; detail: Record<string, unknown>; createdAt: string }[] };
    expect(body.logs.length).toBeGreaterThan(8);
    const actions = new Set(body.logs.map((l) => l.action));
    for (const expected of ['SUPPLIER_CREATE', 'SUPPLIER_UPDATE', 'SUPPLIER_DELETE', 'DRIVE_UPLOAD', 'DRIVE_DELETE', 'USER_CREATE', 'USER_UPDATE']) {
      expect(actions.has(expected), '缺少审计动作 ' + expected).toBe(true);
    }
    const serialized = JSON.stringify(body.logs);
    expect(serialized.includes('passwordHash')).toBe(false);
    expect(serialized.includes('newpass2')).toBe(false);
    const userUpdate = body.logs.find((l) => l.action === 'USER_UPDATE' && l.detail.passwordReset === true);
    expect(userUpdate).toBeTruthy();
    expect(body.logs.every((l) => l.actorName && l.createdAt)).toBe(true);
    const filtered = (await (await req(adminCookie, '/api/audit-logs?entity=supplier')).json()) as { logs: { entity: string }[] };
    expect(filtered.logs.length).toBeGreaterThan(0);
    expect(filtered.logs.every((l) => l.entity === 'supplier')).toBe(true);
  });
});

describe('客户 CSV 导出', () => {
  it('仅管理员可导出；含中文表头、阶段中文名、UTF-8 BOM，并防公式注入', async () => {
    expect((await req(salesCookie, '/api/customers/export')).status).toBe(403);

    const danger = await req(adminCookie, '/api/customers', {
      method: 'POST',
      body: {
        name: '=HYPERLINK("http://evil.example","x")',
        country: 'Testland',
        contacts: [{ name: 'Alice, "A"', email: 'alice@example.test', phone: '+1-555-0000' }],
        note: '+SUM(A1:A2)',
      },
    });
    expect(danger.status).toBe(201);
    const dangerId = ((await danger.json()) as { customer: { id: number } }).customer.id;

    const res = await req(adminCookie, '/api/customers/export');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/csv');
    expect(res.headers.get('content-disposition') ?? '').toContain('customers-');
    const buf = Buffer.from(await res.arrayBuffer());
    // UTF-8 BOM：EF BB BF（fetch Response.text() 会吞掉 BOM，所以检查原始字节）
    expect([buf[0], buf[1], buf[2]]).toEqual([0xef, 0xbb, 0xbf]);
    const csv = buf.subarray(3).toString('utf8');
    expect(csv).toContain('客户名称,国家,跟进阶段,默认币种,贸易术语,联系人,邮箱,电话,信用额度,备注,创建时间');
    expect(csv).toContain('Agro Solar Solutions LLC,United States,已报价,USD,FOB');
    expect(csv).toContain('Sunrise Irrigation Ltd.,Kenya,打样 / PI');
    // 公式注入：= 与 + 开头的内容前加单引号；含逗号和引号的单元格按 CSV 规则转义
    expect(csv).toContain('"\'=HYPERLINK(""http://evil.example"",""x"")"');
    expect(csv).toContain('"Alice, ""A"""');
    expect(csv).toContain("'+SUM(A1:A2)");

    expect((await req(adminCookie, '/api/customers/' + dangerId, { method: 'DELETE' })).status).toBe(200);
  });
});
