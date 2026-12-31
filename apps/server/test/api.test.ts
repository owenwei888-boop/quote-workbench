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
  expect(seedDemoData(db)).toBe(true);
  expect(seedDemoData(db)).toBe(false); // 幂等：第二次不再写入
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
  const setCookie = res.headers.get('set-cookie') ?? '';
  expect(setCookie).toContain('qw_session=');
  expect(setCookie.toLowerCase()).toContain('httponly');
  return setCookie.split(';')[0]!;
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

interface QuoteDetailLike {
  id: number;
  quoteNo: string;
  status: string;
  currency: string;
  fxRate: number;
  items: Record<string, unknown>[];
  totals: Record<string, number | null>;
}

async function getDemoQuote(cookie: string, suffix: '001' | '002'): Promise<QuoteDetailLike> {
  const listRes = await req(cookie, '/api/quotes');
  const list = (await listRes.json()) as { quotes: { id: number; quoteNo: string }[] };
  const summary = list.quotes.find((q) => q.quoteNo.endsWith(suffix));
  expect(summary, `缺少演示报价 ${suffix}`).toBeDefined();
  const res = await req(cookie, `/api/quotes/${summary!.id}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { quote: QuoteDetailLike }).quote;
}

describe('认证与访问控制', () => {
  it('health 公开；未登录访问业务接口返回 401', async () => {
    const health = await req(null, '/api/health');
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as { ok: boolean; version: string };
    expect(healthBody.ok).toBe(true);
    expect(healthBody.version).toBe('0.25.1');

    for (const path of ['/api/products', '/api/customers', '/api/quotes', '/api/settings', '/api/dashboard']) {
      const res = await req(null, path);
      expect(res.status, path).toBe(401);
    }
    const me = await req(null, '/api/auth/me');
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: unknown }).user).toBeNull();
  });

  it('错误密码返回 401', async () => {
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@demo.local', password: 'wrong-password' }),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe('INVALID_CREDENTIALS');
  });

  it('登录后可取当前用户；登出会清除 Cookie', async () => {
    const me = await req(adminCookie, '/api/auth/me');
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { role: string; email: string } }).user).toMatchObject({
      role: 'admin',
      email: 'admin@demo.local',
    });

    const tempCookie = await login('sales@demo.local', 'sales123');
    const logout = await req(tempCookie, '/api/auth/logout', { method: 'POST' });
    expect(logout.status).toBe(200);
    expect(logout.headers.get('set-cookie') ?? '').toContain('qw_session=');
  });
});

describe('演示数据（默认样例）', () => {
  it('5 个产品、5 个客户、2 张草稿报价、4 个默认柜型', async () => {
    const productsRes = await req(adminCookie, '/api/products');
    const products = (await productsRes.json()) as { products: { sku: string; costTiers: unknown[] }[] };
    expect(products.products).toHaveLength(5);
    expect(products.products.find((p) => p.sku === '3SP1.8-65-D24')!.costTiers).toHaveLength(3);

    const customersRes = await req(adminCookie, '/api/customers');
    expect(((await customersRes.json()) as { customers: unknown[] }).customers).toHaveLength(5);

    const settingsRes = await req(adminCookie, '/api/settings');
    const settings = (await settingsRes.json()) as {
      containers: { code: string; usableVolumeM3: number; maxPayloadKg: number }[];
      latestFx: Record<string, { rate: number }>;
      termTemplates: unknown[];
    };
    expect(settings.containers.map((c) => c.code)).toEqual(['20GP', '40GP', '40HQ', '45HQ']);
    expect(settings.containers.find((c) => c.code === '40HQ')).toMatchObject({ usableVolumeM3: 68, maxPayloadKg: 26500 });
    expect(settings.latestFx.USD!.rate).toBe(7.235);
    expect(settings.termTemplates.length).toBeGreaterThanOrEqual(2);
  });

  it('演示报价 001 与截图算例一致：4.98 / 4.15 / 0.83 / 20.1% / 16.7%', async () => {
    const q = await getDemoQuote(adminCookie, '001');
    expect(q.currency).toBe('USD');
    expect(q.fxRate).toBe(7.235);
    expect(q.items).toHaveLength(3);
    expect(q.items[0]).toMatchObject({ unitCost: 10, unitPrice: 1.66, lineTotal: 1.66, markupPct: 20 });
    expect(q.totals.totalAmount).toBe(4.98);
    expect(q.totals.totalCost).toBe(4.15);
    expect(q.totals.totalProfit).toBe(0.83);
    expect(q.totals.markupOnCostPct).toBeCloseTo(20.1009, 2);
    expect(q.totals.grossMarginPct).toBeCloseTo(16.7367, 2);
  });
});

describe('销售角色脱敏（服务端）', () => {
  const SENSITIVE_KEYS = [
    'unitCost',
    'unitCostQuote',
    'costCurrency',
    'markupPct',
    'fixedAddon',
    'manualUnitPrice',
    'lineCost',
    'lineProfit',
    'totalCost',
    'totalProfit',
    'markupOnCostPct',
    'grossMarginPct',
  ];

  it('产品接口不返回 costTiers', async () => {
    const res = await req(salesCookie, '/api/products');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { products: Record<string, unknown>[] };
    expect(body.products).toHaveLength(5);
    for (const product of body.products) {
      expect(Object.keys(product)).not.toContain('costTiers');
      expect(Object.keys(product)).not.toContain('unitCost');
    }
  });

  it('报价列表不返回成本/利润字段', async () => {
    const res = await req(salesCookie, '/api/quotes');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { quotes: Record<string, unknown>[] };
    expect(body.quotes.length).toBeGreaterThanOrEqual(2);
    for (const summary of body.quotes) {
      for (const key of SENSITIVE_KEYS) expect(Object.keys(summary)).not.toContain(key);
      expect(typeof summary.totalAmount).toBe('number');
    }
  });

  it('报价详情：明细、合计中均无任何敏感字段', async () => {
    const res = await req(salesCookie, '/api/quotes');
    const list = (await res.json()) as { quotes: { id: number }[] };
    const detailRes = await req(salesCookie, `/api/quotes/${list.quotes[0]!.id}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { quote: QuoteDetailLike & { canEdit: boolean } };
    expect(detail.quote.canEdit).toBe(false);
    for (const item of detail.quote.items) {
      for (const key of SENSITIVE_KEYS) expect(Object.keys(item), key).not.toContain(key);
      expect(item.unitPrice).toBeDefined();
      expect(item.lineTotal).toBeDefined();
    }
    for (const key of SENSITIVE_KEYS) expect(Object.keys(detail.quote.totals)).not.toContain(key);
    expect(detail.quote.totals.totalAmount).toBeGreaterThan(0);
  });

  it('销售不能修改数据：新建报价 / 改产品 / 批量加点均为 403', async () => {
    const customer = (await (await req(salesCookie, '/api/customers')).json()) as { customers: { id: number }[] };
    const createQuote = await req(salesCookie, '/api/quotes', {
      method: 'POST',
      body: { customerId: customer.customers[0]!.id },
    });
    expect(createQuote.status).toBe(403);

    const product = (await (await req(salesCookie, '/api/products')).json()) as { products: { id: number }[] };
    const putProduct = await req(salesCookie, `/api/products/${product.products[0]!.id}`, { method: 'PUT', body: {} });
    expect(putProduct.status).toBe(403);

    const salesList = (await (await req(salesCookie, '/api/quotes')).json()) as { quotes: { id: number }[] };
    const batch = await req(salesCookie, `/api/quotes/${salesList.quotes[0]!.id}/batch-markup`, {
      method: 'POST',
      body: { markupPct: 99 },
    });
    expect(batch.status).toBe(403);
  });
});

describe('管理员报价闭环（建单 → 加产品 → 阶梯价 → 批量加点 → 汇率重算 → 复制）', () => {
  it('新建报价 → 添加三行 → 改数量/底价/加点 → 汇率重算 → 复制 → 删除', async () => {
    const customers = (await (await req(adminCookie, '/api/customers')).json()) as {
      customers: { id: number; name: string }[];
    };
    const agro = customers.customers.find((c) => c.name === 'Agro Solar Solutions LLC')!;
    const created = await req(adminCookie, '/api/quotes', {
      method: 'POST',
      body: { customerId: agro.id, title: '接口测试报价' },
    });
    expect(created.status).toBe(201);
    let quote = ((await created.json()) as { quote: QuoteDetailLike }).quote;
    expect(quote.quoteNo).toMatch(/^QW-\d{8}-\d{3}$/);
    expect(quote.status).toBe('draft');
    expect(quote.fxRate).toBe(7.235);
    expect(quote.totals.totalAmount).toBe(0);
    expect(quote.totals.totalCost).toBe(0);

    const products = (await (await req(adminCookie, '/api/products')).json()) as {
      products: { id: number; sku: string }[];
    };
    const pump = products.products.find((p) => p.sku === '3SP1.8-65-D24')!;

    for (let i = 0; i < 3; i++) {
      const added = await req(adminCookie, `/api/quotes/${quote.id}/items`, {
        method: 'POST',
        body: { productId: pump.id, qty: 1, priceMode: 'percent', markupPct: 20 },
      });
      expect(added.status).toBe(201);
      quote = ((await added.json()) as { quote: QuoteDetailLike }).quote;
    }
    expect(quote.items).toHaveLength(3);
    expect(quote.items[0]).toMatchObject({ unitCost: 10, unitPrice: 1.66, lineTotal: 1.66, priceMode: 'percent', markupPct: 20 });
    expect(quote.totals.totalAmount).toBe(4.98);
    expect(quote.totals.totalCost).toBe(4.15);
    expect(quote.totals.totalProfit).toBe(0.83);
    expect(quote.totals.markupOnCostPct).toBeCloseTo(20.1009, 2);

    // 数量 10 + 刷新底价 → 命中 9.60 档
    const firstId = Number(quote.items[0]!.id);
    const updated = await req(adminCookie, `/api/quotes/${quote.id}/items/${firstId}`, {
      method: 'PUT',
      body: { qty: 10, refreshCost: true },
    });
    expect(updated.status).toBe(200);
    quote = ((await updated.json()) as { quote: QuoteDetailLike }).quote;
    // 9.60 / 7.235 * 1.20 = 1.59226... -> 1.59；× 10 = 15.90
    expect(quote.items[0]).toMatchObject({ qty: 10, unitCost: 9.6, unitPrice: 1.59, lineTotal: 15.9 });

    // 固定加价模式：折币成本 + 2.00
    const fixedUpdate = await req(adminCookie, `/api/quotes/${quote.id}/items/${firstId}`, {
      method: 'PUT',
      body: { priceMode: 'fixed', fixedAddon: 2 },
    });
    expect(fixedUpdate.status).toBe(200);
    quote = ((await fixedUpdate.json()) as { quote: QuoteDetailLike }).quote;
    // 9.6 / 7.235 = 1.32688... + 2 = 3.32688... -> 3.33；× 10 = 33.30
    expect(quote.items[0]).toMatchObject({ priceMode: 'fixed', fixedAddon: 2, markupPct: null, unitPrice: 3.33, lineTotal: 33.3 });

    // 批量加点 30% → 全部转为 percent 30%
    const batch = await req(adminCookie, `/api/quotes/${quote.id}/batch-markup`, {
      method: 'POST',
      body: { markupPct: 30 },
    });
    expect(batch.status).toBe(200);
    quote = ((await batch.json()) as { quote: QuoteDetailLike }).quote;
    for (const item of quote.items) {
      expect(item.priceMode).toBe('percent');
      expect(item.markupPct).toBe(30);
    }
    // 第一行 9.6 / 7.235 * 1.30 = 1.72493 -> 1.72；×10 = 17.20；其余两行 10 / 7.235 * 1.3 = 1.79682 -> 1.80
    expect(quote.items[0]).toMatchObject({ unitPrice: 1.72, lineTotal: 17.2 });
    expect(quote.items[1]).toMatchObject({ unitPrice: 1.8, lineTotal: 1.8 });
    expect(quote.totals.totalAmount).toBe(20.8);

    // 修改汇率 7.0 → 已固化底价不变，单价随汇率重算
    const header = await req(adminCookie, `/api/quotes/${quote.id}`, {
      method: 'PUT',
      body: { fxRate: 7, portLoading: 'Ningbo, China', portDischarge: 'Los Angeles, USA' },
    });
    expect(header.status).toBe(200);
    quote = ((await header.json()) as { quote: QuoteDetailLike }).quote;
    // 第一行 9.6 / 7.0 * 1.30 = 1.782857 -> 1.78；×10 = 17.80；其余 10 / 7.0 * 1.3 = 1.85714 -> 1.86
    expect(quote.fxRate).toBe(7);
    expect(quote.items[0]).toMatchObject({ unitCost: 9.6, unitPrice: 1.78, lineTotal: 17.8 });
    expect(quote.items[1]).toMatchObject({ unitCost: 10, unitPrice: 1.86, lineTotal: 1.86 });

    // 删除一行 → 汇总跟着变
    const deleteItem = await req(adminCookie, `/api/quotes/${quote.id}/items/${firstId}`, { method: 'DELETE' });
    expect(deleteItem.status).toBe(200);
    quote = ((await deleteItem.json()) as { quote: QuoteDetailLike }).quote;
    expect(quote.items).toHaveLength(2);

    // 复制 → 新草稿，单号不同，明细保留
    const duplicated = await req(adminCookie, `/api/quotes/${quote.id}/duplicate`, { method: 'POST' });
    expect(duplicated.status).toBe(201);
    const copy = ((await duplicated.json()) as { quote: QuoteDetailLike }).quote;
    expect(copy.id).not.toBe(quote.id);
    expect(copy.quoteNo).not.toBe(quote.quoteNo);
    expect(copy.items).toHaveLength(2);
    expect(copy.totals.totalAmount).toBe(quote.totals.totalAmount);

    // 删除自己新建的两张草稿
    const delCopy = await req(adminCookie, `/api/quotes/${copy.id}`, { method: 'DELETE' });
    expect(delCopy.status).toBe(200);
    const delOrig = await req(adminCookie, `/api/quotes/${quote.id}`, { method: 'DELETE' });
    expect(delOrig.status).toBe(200);
    const gone = await req(adminCookie, `/api/quotes/${quote.id}`);
    expect(gone.status).toBe(404);
  });

  it('参数校验：负数数量 / 缺少固定加价 / 未知产品', async () => {
    const q = await getDemoQuote(adminCookie, '001');
    const itemId = Number(q.items[0]!.id);

    const badQty = await req(adminCookie, `/api/quotes/${q.id}/items/${itemId}`, { method: 'PUT', body: { qty: 0 } });
    expect(badQty.status).toBe(400);
    expect(((await badQty.json()) as { error: string }).error).toBe('VALIDATION');

    const badMode = await req(adminCookie, `/api/quotes/${q.id}/items/${itemId}`, {
      method: 'PUT',
      body: { priceMode: 'fixed' },
    });
    expect(badMode.status).toBe(400);
    expect(((await badMode.json()) as { error: string }).error).toBe('INVALID_FIXED_ADDON');

    const badProduct = await req(adminCookie, `/api/quotes/${q.id}/items`, {
      method: 'POST',
      body: { productId: 99999, qty: 1 },
    });
    expect(badProduct.status).toBe(404);
  });

  it('装柜 L1 接口：演示报价 002 装 40HQ → 1 柜、36.886m³、54.24%、重量受限', async () => {
    const q2 = await getDemoQuote(adminCookie, '002');
    const res = await req(adminCookie, `/api/quotes/${q2.id}/loading?container=40HQ`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      loading: {
        container: { code: string };
        result: {
          containersNeeded: number;
          totalCartons: number;
          totalVolumeM3: number;
          totalWeightKg: number;
          volumeUtilizationPct: number;
          weightUtilizationPct: number;
          bindingConstraint: string;
          warnings: unknown[];
        };
        skipped: unknown[];
      };
    };
    expect(body.loading.container.code).toBe('40HQ');
    expect(body.loading.skipped).toEqual([]);
    const r = body.loading.result;
    expect(r.containersNeeded).toBe(1);
    expect(r.totalCartons).toBe(400 + 300 + 200 + 25);
    expect(r.totalVolumeM3).toBeCloseTo(36.885975, 5);
    expect(r.totalWeightKg).toBeCloseTo(15669, 2);
    expect(r.volumeUtilizationPct).toBeCloseTo(54.2441, 3);
    expect(r.weightUtilizationPct).toBeCloseTo(59.1283, 3);
    expect(r.bindingConstraint).toBe('weight');
    expect(r.warnings).toEqual([]);
  });
});
