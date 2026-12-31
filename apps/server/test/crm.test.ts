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

function todayQuoteNo(seq: string): string {
  const d = new Date();
  return `QW-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${seq}`;
}

interface CustomerLike {
  id: number;
  name: string;
  country: string;
  stage: string;
  stageUpdatedAt: string | null;
  language: 'zh' | 'en';
  defaultCurrency: string;
  defaultTradeTerm: string;
  defaultPaymentTerms: string;
  creditLimit: number | null;
  note: string;
  contacts: { name: string; email: string; phone: string }[];
}

interface BoardLike {
  stages: { key: string; label: string; en: string; customers: (CustomerLike & { quoteCount: number; lastQuoteAmount: number | null; lastQuoteNo: string | null; nextFollowAt: string | null })[] }[];
  totals: { total: number; active: number; won: number; dormant: number };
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

async function getBoard(cookie: string): Promise<BoardLike> {
  const res = await req(cookie, '/api/customers/board');
  expect(res.status).toBe(200);
  return (await res.json()) as BoardLike;
}

async function getCustomers(cookie: string): Promise<CustomerLike[]> {
  const res = await req(cookie, '/api/customers');
  expect(res.status).toBe(200);
  return ((await res.json()) as { customers: CustomerLike[] }).customers;
}

describe('客户跟进看板（6 阶段）', () => {
  it('演示客户按阶段分布，admin 与 sales 都可查看看板与报价摘要', async () => {
    for (const cookie of [adminCookie, salesCookie]) {
      const board = await getBoard(cookie);
      expect(board.stages.map((s) => s.key)).toEqual(['new_inquiry', 'qualifying', 'quoted', 'sample_or_pi', 'won', 'dormant']);
      expect(board.stages.map((s) => s.label)).toEqual(['新询盘', '需求确认', '已报价', '打样 / PI', '已赢单', '沉睡']);
      const byKey = new Map(board.stages.map((s) => [s.key, s.customers]));
      expect(byKey.get('new_inquiry')!.map((c) => c.name)).toEqual(['EuroGreen Import GmbH']);
      expect(byKey.get('qualifying')!.map((c) => c.name)).toEqual(['Pacific Home Goods Inc.']);
      expect(byKey.get('quoted')!.map((c) => c.name)).toEqual(['Agro Solar Solutions LLC']);
      expect(byKey.get('sample_or_pi')!.map((c) => c.name)).toEqual(['Sunrise Irrigation Ltd.']);
      expect(byKey.get('won')!).toEqual([]);
      expect(byKey.get('dormant')!.map((c) => c.name)).toEqual(['Andes Energy SpA']);
      expect(board.totals).toEqual({ total: 5, active: 4, won: 0, dormant: 1 });

      const agro = byKey.get('quoted')![0]!;
      expect(agro).toMatchObject({ quoteCount: 1, lastQuoteNo: todayQuoteNo('001'), lastQuoteAmount: 4.98 });
      expect(agro.nextFollowAt).toBeTruthy();
      const sunrise = byKey.get('sample_or_pi')![0]!;
      expect(sunrise).toMatchObject({ quoteCount: 1, lastQuoteNo: todayQuoteNo('002'), lastQuoteAmount: 2315 });
      expect(sunrise.nextFollowAt).toBeNull();
    }
  });

  it('更新阶段：销售也可移动客户；阶段时间与看板同步；非法阶段 / 不存在的客户被拒绝', async () => {
    const customers = await getCustomers(adminCookie);
    const euro = customers.find((c) => c.name === 'EuroGreen Import GmbH')!;
    const moved = await req(salesCookie, '/api/customers/' + euro.id + '/stage', { method: 'PATCH', body: { stage: 'qualifying' } });
    expect(moved.status).toBe(200);
    const movedCustomer = ((await moved.json()) as { customer: CustomerLike }).customer;
    expect(movedCustomer.stage).toBe('qualifying');
    expect(movedCustomer.stageUpdatedAt).toBeTruthy();

    let board = await getBoard(salesCookie);
    expect(board.stages.find((s) => s.key === 'new_inquiry')!.customers).toHaveLength(0);
    expect(board.stages.find((s) => s.key === 'qualifying')!.customers.map((c) => c.name)).toContain('EuroGreen Import GmbH');
    expect(board.totals).toEqual({ total: 5, active: 4, won: 0, dormant: 1 });

    // 无效阶段
    const bad = await req(adminCookie, '/api/customers/' + euro.id + '/stage', { method: 'PATCH', body: { stage: 'bogus' } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe('VALIDATION');
    // 不存在的客户
    expect((await req(adminCookie, '/api/customers/99999/stage', { method: 'PATCH', body: { stage: 'won' } })).status).toBe(404);
    // 未登录
    expect((await req(null, '/api/customers/board')).status).toBe(401);
  });

  it('编辑客户资料不传 stage 时保留原阶段；传 stage 时更新阶段', async () => {
    const customers = await getCustomers(adminCookie);
    const euro = customers.find((c) => c.name === 'EuroGreen Import GmbH')!;
    expect(euro.stage).toBe('qualifying');
    const basePayload = {
      name: euro.name,
      country: euro.country,
      contacts: euro.contacts,
      language: euro.language,
      defaultCurrency: euro.defaultCurrency,
      defaultTradeTerm: euro.defaultTradeTerm,
      defaultPaymentTerms: euro.defaultPaymentTerms,
      creditLimit: euro.creditLimit,
      note: '备注已更新',
    };
    // drizzle PUT schema 需要 stage 可缺省
    const put1 = await req(adminCookie, '/api/customers/' + euro.id, { method: 'PUT', body: basePayload });
    expect(put1.status).toBe(200);
    const after1 = ((await put1.json()) as { customer: CustomerLike }).customer;
    expect(after1.stage).toBe('qualifying');
    expect(after1.note).toBe('备注已更新');

    const put2 = await req(adminCookie, '/api/customers/' + euro.id, { method: 'PUT', body: { ...basePayload, stage: 'quoted' } });
    expect(put2.status).toBe(200);
    const after2 = ((await put2.json()) as { customer: CustomerLike }).customer;
    expect(after2.stage).toBe('quoted');
    const board = await getBoard(adminCookie);
    expect(board.stages.find((s) => s.key === 'quoted')!.customers.map((c) => c.name)).toContain('EuroGreen Import GmbH');
  });

  it('建档查重：标准化邮箱完全相同或手机号后 7 位相同即提示；支持排除自身', async () => {
    const byEmail = (await (await req(adminCookie, '/api/customers/check-duplicate?email=' + encodeURIComponent('  JOHN@AgroSolar.example '))).json()) as {
      duplicates: { id: number; name: string; matchedBy: string[] }[];
    };
    expect(byEmail.duplicates).toHaveLength(1);
    expect(byEmail.duplicates[0]).toMatchObject({ name: 'Agro Solar Solutions LLC', matchedBy: ['email'] });

    // 同样的号码，不同分隔符 / 国际区号格式 → 仍命中后 7 位 5550142
    const byPhone = (await (await req(adminCookie, '/api/customers/check-duplicate?phone=' + encodeURIComponent('+1 (555) 0142'))).json()) as {
      duplicates: { name: string; matchedBy: string[] }[];
    };
    expect(byPhone.duplicates.map((d) => d.name)).toContain('Agro Solar Solutions LLC');
    expect(byPhone.duplicates.find((d) => d.name === 'Agro Solar Solutions LLC')!.matchedBy).toEqual(['phone']);

    // 同时匹配邮箱与手机号；排除自身后不提示
    const both = (await (await req(adminCookie, '/api/customers/check-duplicate?email=john@agrosolar.example&phone=1-555-0142')).json()) as {
      duplicates: { name: string; matchedBy: string[] }[];
    };
    expect(both.duplicates.find((d) => d.name === 'Agro Solar Solutions LLC')!.matchedBy).toEqual(['email', 'phone']);
    const agro = (await getCustomers(adminCookie)).find((c) => c.name === 'Agro Solar Solutions LLC')!;
    const excluded = (await (await req(adminCookie, '/api/customers/check-duplicate?email=john@agrosolar.example&excludeId=' + agro.id)).json()) as {
      duplicates: unknown[];
    };
    expect(excluded.duplicates).toEqual([]);
    // 空查询、过短号码不产生误报
    const empty = (await (await req(adminCookie, '/api/customers/check-duplicate')).json()) as { duplicates: unknown[] };
    expect(empty.duplicates).toEqual([]);
    const shortPhone = (await (await req(adminCookie, '/api/customers/check-duplicate?phone=12345')).json()) as { duplicates: unknown[] };
    expect(shortPhone.duplicates).toEqual([]);
  });

  it('新建客户默认进入「新询盘」，可指定阶段；无引用客户可删除', async () => {
    const created = await req(salesCookie, '/api/customers', {
      method: 'POST',
      body: {
        name: 'E2E 新建客户',
        country: 'Canada',
        contacts: [{ name: 'Test Buyer', email: 'buyer@example.test', phone: '+1-604-555-0111' }],
        language: 'en',
        defaultCurrency: 'USD',
        defaultTradeTerm: 'FOB',
        defaultPaymentTerms: 'T/T',
      },
    });
    expect(created.status).toBe(201);
    const customer = ((await created.json()) as { customer: CustomerLike }).customer;
    expect(customer.stage).toBe('new_inquiry');
    expect(customer.stageUpdatedAt).toBeTruthy();
    let board = await getBoard(salesCookie);
    expect(board.stages.find((s) => s.key === 'new_inquiry')!.customers.map((c) => c.name)).toContain('E2E 新建客户');
    expect(board.totals.total).toBe(6);

    const createdQualified = await req(salesCookie, '/api/customers', {
      method: 'POST',
      body: {
        name: '指定阶段客户',
        contacts: [{ name: '', email: '', phone: '' }],
        stage: 'sample_or_pi',
      },
    });
    expect(createdQualified.status).toBe(201);
    const qualified = ((await createdQualified.json()) as { customer: CustomerLike }).customer;
    expect(qualified.stage).toBe('sample_or_pi');
    board = await getBoard(adminCookie);
    expect(board.stages.find((s) => s.key === 'sample_or_pi')!.customers.map((c) => c.name)).toContain('指定阶段客户');

    // 清理测试客户（无报价引用，admin 可删）
    expect((await req(adminCookie, '/api/customers/' + customer.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/customers/' + qualified.id, { method: 'DELETE' })).status).toBe(200);
    board = await getBoard(adminCookie);
    expect(board.totals.total).toBe(5);
  });
});
