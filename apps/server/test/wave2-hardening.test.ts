import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { roles, users } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { csvCell } from '../src/lib/csv.js';
import { closePdfBrowser } from '../src/documents/pdf.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let managerCookie: string;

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
  const role = db.select().from(roles).where(eq(roles.code, 'sales_manager')).get()!;
  db.insert(users).values({
    name: '模板经理论', email: 'manager@test.local', passwordHash: hashPassword('manager123'), role: 'sales', roleId: role.id, departmentId: 1, active: true,
  }).run();
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  managerCookie = await login('manager@test.local', 'manager123');
});
afterAll(async () => { await closePdfBrowser(); sqlite.close(); });

describe('T-04 A3 模板权限 / 引用保护 / PI 冻结', () => {
  it('非本人不可改删他人模板、仅管理员设默认；被引用删除 409；PI 忽略 ?template= 且不随模板改色', async () => {
    const adminTplRes = await req(adminCookie, '/api/quote-templates', { method: 'POST', body: { name: '管理员模板', headerStyle: 'classic', accentColor: '#112233' } });
    expect(adminTplRes.status).toBe(201);
    const adminTpl = (await json<{ template: { id: number; code: string; createdBy: number } }>(adminTplRes)).template;
    expect(adminTpl.createdBy).toBeTypeOf('number');

    expect((await req(managerCookie, '/api/quote-templates/' + adminTpl.id, { method: 'PUT', body: { name: '偷改', headerStyle: 'classic', accentColor: '#112233' } })).status).toBe(403);
    expect((await req(managerCookie, '/api/quote-templates/' + adminTpl.id, { method: 'DELETE' })).status).toBe(403);
    expect((await req(managerCookie, '/api/quote-templates', { method: 'POST', body: { name: '偷默认', isDefault: true } })).status).toBe(403);

    const ownRes = await req(managerCookie, '/api/quote-templates', { method: 'POST', body: { name: '经理模板', headerStyle: 'classic', accentColor: '#445566' } });
    expect(ownRes.status).toBe(201);
    const own = (await json<{ template: { id: number; code: string } }>(ownRes)).template;
    expect((await req(managerCookie, '/api/quote-templates/' + own.id, { method: 'PUT', body: { name: '经理模板2', headerStyle: 'classic', accentColor: '#445566', isDefault: true } })).status).toBe(403);
    expect((await req(managerCookie, '/api/quote-templates/' + own.id, { method: 'PUT', body: { name: '经理模板2', headerStyle: 'classic', accentColor: '#445566' } })).status).toBe(200);
    expect((await req(adminCookie, '/api/quote-templates/' + adminTpl.id, { method: 'PUT', body: { name: '管理员模板', headerStyle: 'classic', accentColor: '#112233', isDefault: true } })).status).toBe(200);

    const quoteRes = await req(adminCookie, '/api/quotes', { method: 'POST', body: { customerId: 1, title: '模板引用', templateCode: adminTpl.code } });
    expect(quoteRes.status).toBe(201);
    const quoteId = (await json<{ quote: { id: number } }>(quoteRes)).quote.id;
    const delUsed = await req(adminCookie, '/api/quote-templates/' + adminTpl.id, { method: 'DELETE' });
    expect(delUsed.status).toBe(409);
    expect((await json<{ error: string }>(delUsed)).error).toBe('TEMPLATE_IN_USE');

    // 报价绑定模板 + 生成正式版本 + 签发 PI
    const tplRes = await req(adminCookie, '/api/quote-templates', { method: 'POST', body: { name: '冻结模板', headerStyle: 'modern', accentColor: '#ff0000' } });
    const tpl = (await json<{ template: { id: number; code: string } }>(tplRes)).template;
    const frozenQuoteRes = await req(adminCookie, '/api/quotes', { method: 'POST', body: { customerId: 1, title: 'PI 冻结', templateCode: tpl.code } });
    expect(frozenQuoteRes.status).toBe(201);
    const frozenQuoteId = (await json<{ quote: { id: number } }>(frozenQuoteRes)).quote.id;
    expect((await req(adminCookie, '/api/quotes/' + frozenQuoteId + '/items', { method: 'POST', body: { productId: 1, qty: 1, markupPct: 80 } })).status).toBe(201);
    const issued = await req(adminCookie, '/api/quotes/' + frozenQuoteId + '/issue-version', { method: 'POST', body: { language: 'en' } });
    expect(issued.status, await issued.clone().text()).toBe(201);
    const issuedBody = await json<{ version: { templateCode: string } }>(issued);
    expect(issuedBody.version.templateCode).toBe(tpl.code);
    const piRes = await req(adminCookie, '/api/quotes/' + frozenQuoteId + '/proforma-invoices', { method: 'POST', body: { language: 'en' } });
    expect(piRes.status).toBe(201);
    const piId = (await json<{ pi: { id: number } }>(piRes)).pi.id;

    // 模板后续改色，不影响已签发 PI 冻结快照
    expect((await req(adminCookie, '/api/quote-templates/' + tpl.id, { method: 'PUT', body: { name: '冻结模板', headerStyle: 'modern', accentColor: '#00ff00' } })).status).toBe(200);
    const piHtmlRes = await req(adminCookie, '/api/proforma-invoices/' + piId + '/print?lang=en&template=classic');
    expect(piHtmlRes.status).toBe(200);
    const html = await piHtmlRes.text();
    expect(html).toContain('tpl-modern');
    expect(html).toContain('#ff0000');
    expect(html).not.toContain('#00ff00');
    expect(html).not.toContain('class="tpl-classic');
  });
});

describe('T-04 A4 主体与银行账户联动', () => {
  it('有启用账户时禁止停用主体；停用主体后禁止启用/设默认账户', async () => {
    const companyRes = await req(adminCookie, '/api/company-profiles', { method: 'POST', body: { nameZh: '联动测试主体', isDefault: false } });
    expect(companyRes.status).toBe(201);
    const company = (await json<{ companyProfile: { id: number } }>(companyRes)).companyProfile;
    const bankRes = await req(adminCookie, '/api/bank-accounts', { method: 'POST', body: { companyProfileId: company.id, name: '联动测试账户', currency: 'USD', active: true, isDefault: true } });
    expect(bankRes.status).toBe(201);
    const bank = (await json<{ bankAccount: { id: number } }>(bankRes)).bankAccount;

    const blockDisable = await req(adminCookie, '/api/company-profiles/' + company.id, { method: 'PUT', body: { nameZh: '联动测试主体', active: false, isDefault: false } });
    expect(blockDisable.status).toBe(409);
    expect((await json<{ error: string }>(blockDisable)).error).toBe('ENTITY_HAS_ACTIVE_BANKS');

    const bankPayload = { companyProfileId: company.id, name: '联动测试账户', currency: 'USD', beneficiary: '', bankName: '', bankAddress: '', accountNo: '', swiftCode: '', isDefault: true, active: false };
    expect((await req(adminCookie, '/api/bank-accounts/' + bank.id, { method: 'PUT', body: bankPayload })).status).toBe(200);
    const disableCompany = await req(adminCookie, '/api/company-profiles/' + company.id, { method: 'PUT', body: { nameZh: '联动测试主体', active: false, isDefault: false } });
    expect(disableCompany.status).toBe(200);
    expect((await json<{ companyProfile: { active: boolean } }>(disableCompany)).companyProfile.active).toBe(false);

    const enableBank = await req(adminCookie, '/api/bank-accounts/' + bank.id, { method: 'PUT', body: { ...bankPayload, active: true } });
    expect(enableBank.status).toBe(409);
    expect((await json<{ error: string }>(enableBank)).error).toBe('ENTITY_INACTIVE');
    const defaultBank = await req(adminCookie, '/api/bank-accounts/' + bank.id, { method: 'PUT', body: { ...bankPayload, active: false, isDefault: true } });
    expect(defaultBank.status).toBe(409);
  });
});

describe('T-04 A5 CSV 公式注入防护', () => {
  it('前导空白/控制字符后的 = + - @ 均前缀单引号并引号转义；普通内容不变', () => {
    expect(csvCell(' =1+1')).toBe("' =1+1");
    expect(csvCell('\n=cmd()')).toBe("\"'\n=cmd()\"");
    expect(csvCell('@x')).toBe("'@x");
    expect(csvCell('\t-1+2')).toBe("'\t-1+2");
    expect(csvCell('+SUM(A1)')).toBe("'+SUM(A1)");
    expect(csvCell('normal')).toBe('normal');
  });

  it('客户导出对 @ 开头名称实际输出前缀单引号', async () => {
    const created = await req(adminCookie, '/api/customers', { method: 'POST', body: { name: '@evil' } });
    expect(created.status).toBe(201);
    const csvRes = await req(adminCookie, '/api/customers/export');
    expect(csvRes.status).toBe(200);
    const csv = await csvRes.text();
    expect(csv).toContain("'@evil");
  });
});
