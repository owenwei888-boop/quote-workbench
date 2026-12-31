import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { fxRates, quotes, supplierPrices } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;

function req(cookie: string | null, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(path, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
}
async function json<T>(res: Response): Promise<T> { return (await res.json()) as T; }
async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
async function setEurRate(rate: number): Promise<void> {
  const res = await req(adminCookie, '/api/fx-rates', { method: 'POST', body: { quoteCurrency: 'EUR', rate, source: 'test' } });
  expect(res.status).toBe(201);
}
async function createQuote(fxRate = 8): Promise<number> {
  const created = await req(adminCookie, '/api/quotes', { method: 'POST', body: { customerId: 1, title: 'FX test' } });
  expect(created.status).toBe(201);
  const id = (await json<{ quote: { id: number } }>(created)).quote.id;
  if (fxRate !== 7.235) {
    const updated = await req(adminCookie, '/api/quotes/' + id, { method: 'PUT', body: { fxRate } });
    expect(updated.status).toBe(200);
  }
  return id;
}

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
  db.delete(fxRates).where(eq(fxRates.quoteCurrency, 'EUR')).run();
  // 给产品 1 增加 EUR 采购阶梯价（仅测试币种换算，不改既有 CNY 阶梯）
  db.insert(supplierPrices).values({ productId: 1, currency: 'EUR', unitPrice: 10, minQty: 1, quoteDate: '2026-12-28', remark: 'fx', active: true, createdAt: '2026-12-28T00:00:00.000Z' }).run();
});
afterAll(() => sqlite.close());

describe('T-02 A1 第三币种成本毛利保护与精度', () => {
  it('缺 EUR 汇率：添加明细 400 COST_FX_MISSING', async () => {
    const quoteId = await createQuote(8);
    const res = await req(adminCookie, '/api/quotes/' + quoteId + '/items', { method: 'POST', body: { productId: 1, qty: 10, costCurrency: 'EUR' } });
    expect(res.status).toBe(400);
    expect((await json<{ error: string }>(res)).error).toBe('COST_FX_MISSING');
  });

  it('有 EUR 汇率：成本按率换算，毛利率 4 位精度；fxRate 落库 6 位', async () => {
    await setEurRate(7.8);
    const quoteId = await createQuote(8);
    const added = await req(adminCookie, '/api/quotes/' + quoteId + '/items', { method: 'POST', body: { productId: 1, qty: 10, costCurrency: 'EUR' } });
    expect(added.status).toBe(201);
    const q = (await json<{ quote: { totals: Record<string, number | null>; items: Record<string, unknown>[] } }>(added)).quote;
    expect(q.items[0]).toMatchObject({ unitCost: 10, costCurrency: 'EUR', unitCostQuote: 9.75, unitPrice: 11.7, lineTotal: 117, lineCost: 97.5, lineProfit: 19.5 });
    expect(q.totals).toMatchObject({ totalAmount: 117, totalCost: 97.5, totalProfit: 19.5, markupOnCostPct: 20, grossMarginPct: 16.6667 });

    const precise = await req(adminCookie, '/api/quotes/' + quoteId, { method: 'PUT', body: { fxRate: 7.123456789 } });
    expect(precise.status).toBe(200);
    const body = await json<{ quote: { fxRate: number } }>(precise);
    expect(body.quote.fxRate).toBe(7.123457);
    expect(db.select().from(quotes).where(eq(quotes.id, quoteId)).get()!.fxRate).toBe(7.123457);
  });

  it('缺汇率后详情/列表隐藏成本利润并返回 reason；审批与签发 409；sales 零成本字段', async () => {
    const quoteId = await createQuote(8);
    const added = await req(adminCookie, '/api/quotes/' + quoteId + '/items', { method: 'POST', body: { productId: 1, qty: 10, costCurrency: 'EUR' } });
    expect(added.status).toBe(201);
    db.delete(fxRates).where(and(eq(fxRates.quoteCurrency, 'EUR'), eq(fxRates.baseCurrency, 'CNY'))).run();

    const detail = await json<{ quote: { totals: Record<string, number | null>; items: Record<string, unknown>[]; profitUnavailableReason?: string } }>(await req(adminCookie, '/api/quotes/' + quoteId));
    expect(detail.quote.profitUnavailableReason).toBe('COST_FX_MISSING');
    expect(detail.quote.totals.totalCost).toBeNull();
    expect(detail.quote.totals.totalProfit).toBeNull();
    expect(detail.quote.totals.markupOnCostPct).toBeNull();
    expect(detail.quote.totals.grossMarginPct).toBeNull();
    expect(detail.quote.items[0]).toMatchObject({ lineCost: null, lineProfit: null, unitCostQuote: null });

    const list = await json<{ quotes: Record<string, unknown>[] }>(await req(adminCookie, '/api/quotes'));
    expect(list.quotes.find((q) => q.id === quoteId)).toMatchObject({ profitUnavailableReason: 'COST_FX_MISSING', totalCost: null, totalProfit: null, markupOnCostPct: null, grossMarginPct: null });

    const salesDetail = await json<{ quote: { items: Record<string, unknown>[]; totals: Record<string, unknown> } }>(await req(salesCookie, '/api/quotes/' + quoteId));
    for (const key of ['unitCost', 'unitCostQuote', 'costCurrency', 'lineCost', 'lineProfit']) expect(Object.keys(salesDetail.quote.items[0]!)).not.toContain(key);
    for (const key of ['totalCost', 'totalProfit', 'markupOnCostPct', 'grossMarginPct']) expect(Object.keys(salesDetail.quote.totals)).not.toContain(key);

    const submit = await req(adminCookie, '/api/quotes/' + quoteId + '/submit-approval', { method: 'POST', body: {} });
    expect(submit.status).toBe(409);
    const submitText = await submit.text();
    expect(JSON.parse(submitText)).toMatchObject({ error: 'PROFIT_UNAVAILABLE' });
    expect(submitText).toContain('EUR');
    const issue = await req(adminCookie, '/api/quotes/' + quoteId + '/issue-version', { method: 'POST', body: {} });
    expect(issue.status).toBe(409);
    expect((await json<{ error: string }>(issue)).error).toBe('PROFIT_UNAVAILABLE');

    // 恢复汇率供后续用例
    await setEurRate(7.8);
  });

  it('manual 明细随 quote fxRate 变更按 oldFx/newFx 精确换算', async () => {
    await setEurRate(7.8);
    const quoteId = await createQuote(7);
    const added = await req(adminCookie, '/api/quotes/' + quoteId + '/items', { method: 'POST', body: { productId: 1, qty: 1, priceMode: 'manual', manualUnitPrice: 10 } });
    expect(added.status).toBe(201);
    const changed = await req(adminCookie, '/api/quotes/' + quoteId, { method: 'PUT', body: { fxRate: 8 } });
    expect(changed.status).toBe(200);
    const q = (await json<{ quote: { items: { unitPrice: number; lineTotal: number }[] } }>(changed)).quote;
    expect(q.items[0]!.unitPrice).toBe(8.75);
    expect(q.items[0]!.lineTotal).toBe(8.75);
  });

  it('历史版本列表在缺汇率时同样屏蔽成本利润（admin），sales 不含字段', async () => {
    await setEurRate(7.8);
    const quoteId = await createQuote(8);
    const added = await req(adminCookie, '/api/quotes/' + quoteId + '/items', { method: 'POST', body: { productId: 1, qty: 1, costCurrency: 'EUR', markupPct: 80 } });
    expect(added.status).toBe(201);
    const issued = await req(adminCookie, '/api/quotes/' + quoteId + '/issue-version', { method: 'POST', body: { language: 'en', templateCode: 'classic' } });
    expect(issued.status, await issued.clone().text()).toBe(201);
    db.delete(fxRates).where(and(eq(fxRates.quoteCurrency, 'EUR'), eq(fxRates.baseCurrency, 'CNY'))).run();
    const adminVersions = await json<{ versions: Record<string, unknown>[] }>(await req(adminCookie, '/api/quotes/' + quoteId + '/versions'));
    expect(adminVersions.versions[0]).toMatchObject({ totalCost: null, totalProfit: null, profitUnavailableReason: 'COST_FX_MISSING' });
    const salesVersions = await json<{ versions: Record<string, unknown>[] }>(await req(salesCookie, '/api/quotes/' + quoteId + '/versions'));
    expect(Object.keys(salesVersions.versions[0]!)).not.toContain('totalCost');
    await setEurRate(7.8);
  });
});
