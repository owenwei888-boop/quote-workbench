import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { roles, users } from '../src/db/schema.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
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
  db = opened.db;
  sqlite = opened.sqlite;
  runMigrations(db);
  seedContainers(db);
  seedDemoData(db);
  seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
});
afterAll(() => sqlite.close());

describe('多外销主体与多银行账户', () => {
  it('支持多主体 / 多币种银行账户 CRUD、默认账户切换、引用保护；报价与 PI 可选择主体和账户', async () => {
    const initial = await json<{ companyProfiles: { id: number; nameZh: string }[]; bankAccounts: { id: number; companyProfileId: number; name: string; isDefault: boolean }[] }>(await req(adminCookie, '/api/settings'));
    expect(initial.companyProfiles).toHaveLength(1);
    expect(initial.bankAccounts).toHaveLength(1);
    expect(initial.bankAccounts[0]).toMatchObject({ companyProfileId: initial.companyProfiles[0]!.id, isDefault: true });
    const oldBankId = initial.bankAccounts[0]!.id;

    // 新增第二个外销主体
    const newCompanyRes = await req(adminCookie, '/api/company-profiles', {
      method: 'POST',
      body: {
        nameZh: '精英香港贸易有限公司', nameEn: 'Elite HK Trading Limited', addressZh: '香港', addressEn: 'Hong Kong',
        phone: '+852-1234', email: 'hk@elite.example', website: '', taxId: 'HK-TAX-001', customsCode: 'HK-CUS-002',
        defaultLanguage: 'en', isDefault: false,
        bankInfo: { beneficiary: '', bankName: '', bankAddress: '', accountNo: '', swiftCode: '' },
      },
    });
    expect(newCompanyRes.status).toBe(201);
    const newCompany = (await json<{ companyProfile: { id: number; nameEn: string; taxId: string; customsCode: string } }>(newCompanyRes)).companyProfile;
    expect(newCompany).toMatchObject({ nameEn: 'Elite HK Trading Limited', taxId: 'HK-TAX-001', customsCode: 'HK-CUS-002' });

    // 给新主体新增两个账户，并验证默认账户切换
    const eurRes = await req(adminCookie, '/api/bank-accounts', {
      method: 'POST',
      body: { companyProfileId: newCompany.id, name: 'HSBC HK · EUR', currency: 'EUR', beneficiary: 'Elite HK Trading Limited', bankName: 'HSBC Hong Kong', bankAddress: 'Central, Hong Kong', accountNo: '848-EUR-001', swiftCode: 'HSBCHKHHHKH', isDefault: true, active: true },
    });
    expect(eurRes.status).toBe(201);
    const eurBank = (await json<{ bankAccount: { id: number; isDefault: boolean } }>(eurRes)).bankAccount;
    const usdRes = await req(adminCookie, '/api/bank-accounts', {
      method: 'POST',
      body: { companyProfileId: newCompany.id, name: 'HSBC HK · USD', currency: 'USD', beneficiary: 'Elite HK Trading Limited', bankName: 'HSBC Hong Kong', bankAddress: 'Central, Hong Kong', accountNo: '848-USD-002', swiftCode: 'HSBCHKHHHKH', isDefault: true, active: true },
    });
    expect(usdRes.status).toBe(201);
    const usdBank = (await json<{ bankAccount: { id: number } }>(usdRes)).bankAccount;
    let accounts = (await json<{ bankAccounts: { id: number; isDefault: boolean; companyProfileId: number }[] }>(await req(adminCookie, '/api/settings'))).bankAccounts;
    expect(accounts.find((a) => a.id === eurBank.id)!.isDefault).toBe(false);
    expect(accounts.find((a) => a.id === usdBank.id)!.isDefault).toBe(true);

    // 管理员代建报价：默认主体 + USD 账户
    const quoteRes = await req(adminCookie, '/api/quotes', { method: 'POST', body: { customerId: 1, title: '多主体测试报价' } });
    expect(quoteRes.status).toBe(201);
    const quote = (await json<{ quote: { id: number; bankAccountId: number; companyProfileId: number } }>(quoteRes)).quote;
    expect(quote.companyProfileId).toBe(initial.companyProfiles[0]!.id);
    expect(quote.bankAccountId).toBe(oldBankId);
    expect((await req(adminCookie, '/api/quotes/' + quote.id + '/items', { method: 'POST', body: { productId: 1, qty: 10 } })).status).toBe(201);

    // 跨主体选择账户应被拒绝
    const mismatch = await req(adminCookie, '/api/quotes/' + quote.id, { method: 'PUT', body: { companyProfileId: newCompany.id, bankAccountId: oldBankId } });
    expect(mismatch.status).toBe(400);
    expect((await json<{ error: string }>(mismatch)).error).toBe('BANK_ACCOUNT_MISMATCH');

    // 切换主体且不指定账户：自动选择新主体默认账户
    const switched = await req(adminCookie, '/api/quotes/' + quote.id, { method: 'PUT', body: { companyProfileId: newCompany.id } });
    expect(switched.status).toBe(200);
    expect((await json<{ quote: { companyProfileId: number; bankAccountId: number } }>(switched)).quote).toMatchObject({ companyProfileId: newCompany.id, bankAccountId: usdBank.id });

    // 再手动切换到 EUR 账户，正式打印应使用所选主体与账户
    expect((await req(adminCookie, '/api/quotes/' + quote.id, { method: 'PUT', body: { bankAccountId: eurBank.id } })).status).toBe(200);
    const printHtml = await (await req(adminCookie, '/api/quotes/' + quote.id + '/print?lang=en&template=classic')).text();
    expect(printHtml).toContain('Elite HK Trading Limited');
    expect(printHtml).toContain('HSBC Hong Kong');
    expect(printHtml).toContain('848-EUR-001');
    expect(printHtml).toContain('HSBCHKHHHKH');

    // 生成正式版本后快照保留所选账户；后续改默认账户不影响历史版本
    const issue = await req(adminCookie, '/api/quotes/' + quote.id + '/issue-version', { method: 'POST', body: { language: 'en', templateCode: 'classic' } });
    expect(issue.status).toBe(201);
    expect((await req(adminCookie, '/api/bank-accounts/' + eurBank.id, { method: 'PUT', body: { companyProfileId: newCompany.id, name: 'HSBC HK · EUR 新名', currency: 'EUR', beneficiary: 'Elite HK Trading Limited', bankName: 'HSBC Hong Kong', bankAddress: 'Central, Hong Kong', accountNo: '848-EUR-999', swiftCode: 'HSBCHKHHHKH', isDefault: false, active: true } })).status).toBe(200);
    const versionHtml = await (await req(adminCookie, '/api/quotes/' + quote.id + '/print?version=1&lang=en&template=classic')).text();
    expect(versionHtml).toContain('848-EUR-001');
    expect(versionHtml).not.toContain('848-EUR-999');

    // 引用保护：被报价引用的账户 / 主体不可删；默认主体不可删
    expect((await req(adminCookie, '/api/bank-accounts/' + eurBank.id, { method: 'DELETE' })).status).toBe(409);
    expect((await req(adminCookie, '/api/company-profiles/' + newCompany.id, { method: 'DELETE' })).status).toBe(409);
    expect((await req(adminCookie, '/api/company-profiles/' + initial.companyProfiles[0]!.id, { method: 'DELETE' })).status).toBe(409);

    // 清理测试报价后，可删新主体（级联删除其银行账户）
    expect((await req(adminCookie, '/api/quotes/' + quote.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/company-profiles/' + newCompany.id, { method: 'DELETE' })).status).toBe(200);
    accounts = (await json<{ bankAccounts: { id: number }[] }>(await req(adminCookie, '/api/settings'))).bankAccounts;
    expect(accounts.some((a) => a.id === eurBank.id || a.id === usdBank.id)).toBe(false);
  });
});

describe('v0.22.2 P1-1 公司主体创建', () => {
  it('空库首个主体自动设为默认，bankInfo 五字段落库；后续主体缺省 bankInfo 补 EMPTY_BANK', async () => {
    const isolated = openDb(':memory:');
    try {
      runMigrations(isolated.db);
      seedRbac(isolated.db);
      const superAdmin = isolated.db.select().from(roles).where(eq(roles.code, 'super_admin')).get();
      expect(superAdmin).toBeTruthy();
      isolated.db
        .insert(users)
        .values({
          name: '冷启动管理员',
          email: 'clean-admin@test.local',
          passwordHash: hashPassword('admin123'),
          role: 'admin',
          roleId: superAdmin!.id,
          active: true,
        })
        .run();
      const isolatedApp = createApp(isolated.db);
      const loginRes = await isolatedApp.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'clean-admin@test.local', password: 'admin123' }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      const call = (path: string, init: { method?: string; body?: unknown } = {}) =>
        Promise.resolve(
          isolatedApp.request(path, {
            method: init.method ?? 'GET',
            headers: { Cookie: cookie, ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
            ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
          }),
        );

      const bankInfo = {
        beneficiary: 'Clean Export Co., Ltd.',
        bankName: 'Bank of Clean',
        bankAddress: '100 Clean Road',
        accountNo: 'CLEAN-USD-001',
        swiftCode: 'CLEANSHH',
      };
      const firstRes = await call('/api/company-profiles', {
        method: 'POST',
        body: { nameZh: '冷启动外销主体', nameEn: 'Clean Export Co., Ltd.', bankInfo },
      });
      expect(firstRes.status).toBe(201);
      const first = (await json<{ companyProfile: { id: number; isDefault: boolean; bankInfo: typeof bankInfo } }>(firstRes)).companyProfile;
      expect(first.isDefault).toBe(true);
      expect(first.bankInfo).toEqual(bankInfo);

      const secondRes = await call('/api/company-profiles', {
        method: 'POST',
        body: { nameZh: '第二主体', isDefault: false },
      });
      expect(secondRes.status).toBe(201);
      const second = (await json<{ companyProfile: { isDefault: boolean; bankInfo: Record<string, string> } }>(secondRes)).companyProfile;
      expect(second.isDefault).toBe(false);
      expect(second.bankInfo).toEqual({ beneficiary: '', bankName: '', bankAddress: '', accountNo: '', swiftCode: '' });

      const settings = await json<{ companyProfiles: { id: number; isDefault: boolean }[] }>(await call('/api/settings'));
      expect(settings.companyProfiles.map((c) => [c.id, c.isDefault])).toEqual([[first.id, true], [expect.any(Number), false]]);
    } finally {
      isolated.sqlite.close();
    }
  });
});

