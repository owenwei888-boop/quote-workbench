import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { computeQuote } from '@qw/core';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import * as schema from '../src/db/schema.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;
let editorCookie: string;
let customerId: number;
let seq = 0;

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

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
  return Promise.resolve(app.request(path, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  }));
}

async function body<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function nextSuffix(): string {
  seq += 1;
  return String(seq).padStart(3, '0');
}

interface ProductLike {
  id: number;
  sku: string;
  specs: Record<string, string>;
  costTiers?: { minQty: number; unitPrice: number }[];
  variants?: VariantLike[];
}
interface VariantLike {
  id: number;
  productId: number;
  sku: string;
  nameZh: string;
  nameEn: string;
  specs: Record<string, string>;
  unit: string;
  moq: number | null;
  unitCost?: number | null;
  defaultPrice?: number | null;
  defaultCurrency?: string | null;
  active: boolean;
}
interface QuoteLike {
  id: number;
  quoteNo: string;
  currency: string;
  fxRate: number;
  items: Record<string, any>[];
  totals: Record<string, number | null>;
}

async function createProduct(prefix: string, costTiers: { minQty: number; unitPrice: number }[] = []): Promise<ProductLike> {
  const sku = prefix + '-' + nextSuffix();
  const res = await req(adminCookie, '/api/products', {
    method: 'POST',
    body: {
      sku,
      nameZh: '测试主产品 ' + sku,
      nameEn: 'Base Product ' + sku,
      descZh: '主产品中文描述',
      descEn: 'Base product English description',
      specs: { series: 'BaseSeries', voltage: '110V', material: 'ABS' },
      unit: 'SET',
      packagingModel: 'carton_pack',
      packaging: {},
      active: true,
      costTiers: costTiers.map((tier) => ({ ...tier, quoteDate: '2026-12-27', remark: '' })),
    },
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await body<{ product: ProductLike }>(res)).product;
}

async function createVariant(productId: number, input: Record<string, unknown>): Promise<VariantLike> {
  const sku = String(input.sku ?? 'VAR-' + nextSuffix());
  const res = await req(adminCookie, '/api/products/' + productId + '/variants', {
    method: 'POST',
    body: { nameZh: '', nameEn: '', specs: {}, unit: 'SET', active: true, ...input, sku },
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await body<{ variant: VariantLike }>(res)).variant;
}

async function createQuote(cookie = adminCookie, currency = 'USD'): Promise<QuoteLike> {
  const res = await req(cookie, '/api/quotes', { method: 'POST', body: { customerId, currency, title: 'v0.22 测试报价' } });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await body<{ quote: QuoteLike }>(res)).quote;
}

async function addItem(quoteId: number, payload: Record<string, unknown>, cookie = adminCookie): Promise<Response> {
  return req(cookie, '/api/quotes/' + quoteId + '/items', { method: 'POST', body: payload });
}

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db;
  sqlite = opened.sqlite;
  runMigrations(db);
  seedContainers(db);
  expect(seedDemoData(db)).toBe(true);
  seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');

  const role = db
    .insert(schema.roles)
    .values({
      code: 'quote_editor_no_price',
      name: '可编辑报价但不可改价',
      description: '测试角色',
      dataScope: 'all',
      permissionsJson: JSON.stringify(['customers.view', 'products.view', 'quotes.view', 'quotes.create', 'quotes.edit']),
      isSystem: false,
    })
    .returning()
    .get();
  const editor = db
    .insert(schema.users)
    .values({
      name: '报价员无改价权限',
      email: 'editor-no-price@test.local',
      passwordHash: hashPassword('editor123'),
      role: 'sales',
      roleId: role.id,
      departmentId: 1,
      active: true,
    })
    .returning()
    .get();
  db.insert(schema.userRoles).values({ userId: editor.id, roleId: role.id }).run();
  editorCookie = await login('editor-no-price@test.local', 'editor123');
  const customers = await body<{ customers: { id: number }[] }>(await req(adminCookie, '/api/customers'));
  customerId = customers.customers[0]!.id;
});

afterAll(() => {
  sqlite.close();
});

describe('T-01 0019 迁移与 staging 表达式唯一索引', () => {
  it('空库全量迁移后 NULL 与不同 variant_id 可共存，两个 NULL 变体行被唯一约束拦截', () => {
    const isolated = openDb(':memory:');
    try {
      runMigrations(isolated.db);
      seedContainers(isolated.db);
      seedDemoData(isolated.db);
      seedRbac(isolated.db);
      const admin = isolated.sqlite.prepare('select id from users where email = ?').get('admin@demo.local') as { id: number };
      const product = isolated.sqlite.prepare('select id from products limit 1').get() as { id: number };
      const now = new Date().toISOString();
      const v1 = isolated.sqlite
        .prepare('insert into product_variants (product_id, sku, name_zh, name_en, specs_json, unit, active, created_at, updated_at) values (?,?,?,?,?,?,?,?,?)')
        .run(product.id, 'MIG-V1', '', '', '{}', 'SET', 1, now, now).lastInsertRowid as number;
      const v2 = isolated.sqlite
        .prepare('insert into product_variants (product_id, sku, name_zh, name_en, specs_json, unit, active, created_at, updated_at) values (?,?,?,?,?,?,?,?,?)')
        .run(product.id, 'MIG-V2', '', '', '{}', 'SET', 1, now, now).lastInsertRowid as number;
      const insertStaging = isolated.sqlite.prepare(
        'insert into staging_items (user_id, product_id, variant_id, qty, created_at, updated_at) values (?,?,?,?,?,?)',
      );
      insertStaging.run(admin.id, product.id, null, 1, now, now);
      insertStaging.run(admin.id, product.id, v1, 1, now, now);
      insertStaging.run(admin.id, product.id, v2, 1, now, now);
      expect(() => insertStaging.run(admin.id, product.id, null, 1, now, now)).toThrow(/UNIQUE/i);
      const indexes = isolated.sqlite.prepare("select name from sqlite_master where type='index' and tbl_name='staging_items'").all() as { name: string }[];
      expect(indexes.map((row) => row.name)).toContain('uq_staging_user_variant');
      expect(indexes.map((row) => row.name)).not.toContain('uq_staging_user_product');
    } finally {
      isolated.sqlite.close();
    }
  });
});

describe('T-02 变体读写、脱敏、删除保护、图库排序与开放接口', () => {
  it('admin 创建/刷新保留新字段；sales 全链路无 unitCost；删除保护正确分支', async () => {
    const product = await createProduct('VAR-API', [{ minQty: 1, unitPrice: 50 }]);
    const created = await createVariant(product.id, {
      sku: 'API-V1',
      nameZh: '变体甲',
      nameEn: 'Variant Alpha',
      specs: { plug: 'EU', voltage: '220V' },
      unit: 'PCS',
      moq: 50,
      unitCost: 42.5,
      defaultPrice: 9.99,
      defaultCurrency: 'usd',
    });
    expect(created).toMatchObject({ moq: 50, unitCost: 42.5, defaultPrice: 9.99, defaultCurrency: 'USD', active: true });

    const adminList = await body<{ variants: VariantLike[] }>(await req(adminCookie, '/api/products/' + product.id + '/variants'));
    expect(adminList.variants[0]).toMatchObject({ moq: 50, unitCost: 42.5, defaultPrice: 9.99, defaultCurrency: 'USD' });

    const adminProducts = await body<{ products: ProductLike[] }>(await req(adminCookie, '/api/products?withVariants=1'));
    expect(adminProducts.products.find((p) => p.id === product.id)?.variants?.[0]?.unitCost).toBe(42.5);
    const plain = await body<{ products: Record<string, unknown>[] }>(await req(adminCookie, '/api/products'));
    expect(plain.products.find((p) => p.id === product.id)).not.toHaveProperty('variants');

    const salesProductsRes = await req(salesCookie, '/api/products?withVariants=1');
    const salesProductsText = await salesProductsRes.text();
    expect(salesProductsRes.status).toBe(200);
    expect(salesProductsText).toContain('API-V1');
    expect(salesProductsText).toContain('"defaultPrice":9.99');
    expect(salesProductsText).not.toContain('unitCost');
    expect(salesProductsText).not.toContain('unit_cost');
    expect(salesProductsText).not.toContain('costTiers');
    const salesVariantsRes = await req(salesCookie, '/api/products/' + product.id + '/variants');
    const salesVariantsText = await salesVariantsRes.text();
    expect(salesVariantsText).toContain('API-V1');
    expect(salesVariantsText).not.toContain('unitCost');
    expect(salesVariantsText).not.toContain('costTiers');

    const unpref = await createVariant(product.id, { sku: 'API-DEL', nameZh: '可删变体' });
    const deleted = await body<{ ok: boolean; deleted?: boolean }>(await req(adminCookie, '/api/products/' + product.id + '/variants/' + unpref.id, { method: 'DELETE' }));
    expect(deleted).toEqual({ ok: true, deleted: true });

    const quote = await createQuote();
    expect((await addItem(quote.id, { productId: product.id, variantId: created.id, qty: 1 })).status).toBe(201);
    const beforeDelete = sqlite.prepare('select * from quote_items where quote_id = ?').get(quote.id) as Record<string, unknown>;
    const soft = await body<{ ok: boolean; deactivated?: boolean; softDeleted?: boolean }>(
      await req(adminCookie, '/api/products/' + product.id + '/variants/' + created.id, { method: 'DELETE' }),
    );
    expect(soft).toEqual({ ok: true, deactivated: true, softDeleted: true });
    expect(sqlite.prepare('select active from product_variants where id = ?').get(created.id)).toEqual({ active: 0 });
    expect(sqlite.prepare('select * from quote_items where quote_id = ?').get(quote.id)).toEqual(beforeDelete);
  });

  it('仅被暂存栏引用的变体硬删成功并显式清理 staging_items 行', async () => {
    await req(adminCookie, '/api/staging', { method: 'DELETE' });
    const product = await createProduct('VAR-STAGE-DEL', [{ minQty: 1, unitPrice: 50 }]);
    const variant = await createVariant(product.id, { sku: 'STAGE-ONLY-' + nextSuffix(), unitCost: 50 });
    const staged = await req(adminCookie, '/api/staging/items', { method: 'POST', body: { productId: product.id, variantId: variant.id, qty: 2 } });
    expect(staged.status).toBe(201);
    expect(sqlite.prepare('select count(*) as n from staging_items where variant_id = ?').get(variant.id)).toEqual({ n: 1 });

    const res = await req(adminCookie, '/api/products/' + product.id + '/variants/' + variant.id, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await body<Record<string, unknown>>(res)).toEqual({ ok: true, deleted: true });
    expect(sqlite.prepare('select count(*) as n from product_variants where id = ?').get(variant.id)).toEqual({ n: 0 });
    expect(sqlite.prepare('select count(*) as n from staging_items where variant_id = ?').get(variant.id)).toEqual({ n: 0 });
  });

  it('图库 caption 与 direction 按 (sortOrder,id) 持久化；首尾越界无副作用', async () => {
    const product = await createProduct('IMG-API');
    db.delete(schema.productImages).where(eq(schema.productImages.productId, product.id)).run();
    const files = [1, 2, 3].map((n) =>
      db
        .insert(schema.driveFiles)
        .values({ name: 'gallery-' + n + '.png', storedName: 'gallery-' + n + '.png', mimeType: 'image/png', sizeBytes: PNG_1PX.length, space: 'public' })
        .returning()
        .get(),
    );
    const rows = files.map((file, index) =>
      db
        .insert(schema.productImages)
        .values({ productId: product.id, driveFileId: file.id, caption: '图' + (index + 1), sortOrder: (index + 1) * 10 })
        .returning()
        .get(),
    );
    const initial = await body<{ images: { id: number; caption: string }[] }>(await req(adminCookie, '/api/products/' + product.id + '/images'));
    expect(initial.images.map((image) => image.id)).toEqual(rows.map((row) => row.id));

    const captionRes = await req(adminCookie, '/api/product-images/' + rows[1]!.id, { method: 'PUT', body: { caption: '侧面细节' } });
    expect(captionRes.status).toBe(200);
    const captioned = await body<{ image: { id: number; caption: string }; images: { id: number; caption: string }[] }>(captionRes);
    expect(captioned.image).toMatchObject({ id: rows[1]!.id, caption: '侧面细节' });
    expect(captioned.images.map((image) => image.id)).toEqual(rows.map((row) => row.id));

    const up = await body<{ images: { id: number }[] }>(await req(adminCookie, '/api/product-images/' + rows[2]!.id, { method: 'PUT', body: { direction: 'up' } }));
    expect(up.images.map((image) => image.id)).toEqual([rows[0]!.id, rows[2]!.id, rows[1]!.id]);
    const down = await body<{ images: { id: number }[] }>(await req(adminCookie, '/api/product-images/' + rows[2]!.id, { method: 'PUT', body: { direction: 'down' } }));
    expect(down.images.map((image) => image.id)).toEqual([rows[0]!.id, rows[1]!.id, rows[2]!.id]);

    const noopTop = await body<{ images: { id: number }[] }>(await req(adminCookie, '/api/product-images/' + rows[0]!.id, { method: 'PUT', body: { direction: 'up' } }));
    expect(noopTop.images.map((image) => image.id)).toEqual(rows.map((row) => row.id));
    const noopBottom = await body<{ images: { id: number }[] }>(await req(adminCookie, '/api/product-images/' + rows[2]!.id, { method: 'PUT', body: { direction: 'down' } }));
    expect(noopBottom.images.map((image) => image.id)).toEqual(rows.map((row) => row.id));
    expect((await req(adminCookie, '/api/product-images/' + rows[0]!.id, { method: 'PUT', body: {} })).status).toBe(400);
    expect((await req(salesCookie, '/api/product-images/' + rows[0]!.id, { method: 'PUT', body: { caption: 'x' } })).status).toBe(403);
  });

  it('开放接口导出始终带参考价，unit_cost 仅授权 Key 归属员工可见', async () => {
    const product = await createProduct('OPENAPI-VAR');
    await createVariant(product.id, { sku: 'OA-V1-' + nextSuffix(), unitCost: 33.3, defaultPrice: 8.8, defaultCurrency: 'EUR' });
    const owners = await body<{ owners: { id: number; email: string }[] }>(await req(adminCookie, '/api/api-keys'));
    const salesOwner = owners.owners.find((owner) => owner.email === 'sales@demo.local')!;
    const createKey = async (name: string, ownerId?: number): Promise<string> => {
      const res = await req(adminCookie, '/api/api-keys', { method: 'POST', body: { name, profile: 'product_export_v1', ...(ownerId ? { ownerId } : {}) } });
      expect(res.status).toBe(201);
      return (await body<{ plaintext: string }>(res)).plaintext;
    };
    const adminKey = await createKey('v022 管理员导出');
    const salesKey = await createKey('v022 销售导出', salesOwner.id);
    const fetchExport = async (key: string) => {
      const res = await app.request('/api/v1/products:export?limit=200', { headers: { Authorization: 'Bearer ' + key } });
      expect(res.status).toBe(200);
      return (await res.json()) as { items: { id: number; variants: Record<string, unknown>[] }[] };
    };
    const adminExport = await fetchExport(adminKey);
    const adminVariant = adminExport.items.find((item) => item.id === product.id)!.variants[0]!;
    expect(adminVariant).toMatchObject({ default_price: 8.8, default_currency: 'EUR', unit_cost: 33.3 });
    const salesExport = await fetchExport(salesKey);
    const salesVariant = salesExport.items.find((item) => item.id === product.id)!.variants[0]!;
    expect(salesVariant).toMatchObject({ default_price: 8.8, default_currency: 'EUR' });
    expect(salesVariant).not.toHaveProperty('unit_cost');
  });
});

describe('T-03 报价明细变体定价、权限闸与刷新底价', () => {
  it('独立底价、参考价带入、币种门槛、无 price.edit 不走默认价、主产品与多变体共存、刷新两路径', async () => {
    const product = await createProduct('QUOTE-VAR', [
      { minQty: 1, unitPrice: 40 },
      { minQty: 100, unitPrice: 30 },
      { minQty: 1000, unitPrice: 20 },
    ]);
    const v1 = await createVariant(product.id, { sku: 'Q-V1-' + nextSuffix(), nameZh: '', nameEn: 'Q Variant One', specs: { voltage: '220V', plug: 'EU' }, unit: 'PCS', unitCost: 50 });
    const v2 = await createVariant(product.id, { sku: 'Q-V2-' + nextSuffix(), nameZh: '报价变体二', nameEn: 'Quote Variant Two', unitCost: 30, defaultPrice: 12, defaultCurrency: 'USD' });
    const vEur = await createVariant(product.id, { sku: 'Q-VEUR-' + nextSuffix(), unitCost: 31, defaultPrice: 9, defaultCurrency: 'EUR' });
    const vFallback = await createVariant(product.id, { sku: 'Q-VF-' + nextSuffix(), specs: { voltage: '240V' } });
    const inactive = await createVariant(product.id, { sku: 'Q-OFF-' + nextSuffix(), active: false });
    const other = await createProduct('QUOTE-OTHER');

    const quote = await createQuote();
    const resV1 = await addItem(quote.id, { productId: product.id, variantId: v1.id, qty: 1, priceMode: 'percent', markupPct: 20 });
    expect(resV1.status).toBe(201);
    let detail = (await body<{ quote: QuoteLike }>(resV1)).quote;
    let itemV1 = detail.items.find((item) => item.variantId === v1.id)!;
    expect(itemV1).toMatchObject({ variantId: v1.id, sku: v1.sku, nameZh: product.sku ? expect.any(String) : '', nameEn: 'Q Variant One', unit: 'PCS', unitCost: 50, priceMode: 'percent', markupPct: 20 });
    expect(itemV1.specs).toEqual({ series: 'BaseSeries', voltage: '220V', material: 'ABS', plug: 'EU' });
    const expectedV1 = computeQuote({ fxRate: quote.fxRate, lines: [{ qty: 1, unitCostCny: 50, priceMode: 'percent', markupPct: 20 }] }).lines[0]!;
    expect(itemV1.unitPrice).toBe(expectedV1.unitPrice);

    const resV2 = await addItem(quote.id, { productId: product.id, variantId: v2.id, qty: 2, priceMode: 'percent', markupPct: 20 });
    expect(resV2.status).toBe(201);
    detail = (await body<{ quote: QuoteLike }>(resV2)).quote;
    const itemV2 = detail.items.find((item) => item.variantId === v2.id)!;
    expect(itemV2).toMatchObject({ priceMode: 'manual', manualUnitPrice: 12, unitPrice: 12, unitCost: 30 });
    const expectedV2 = computeQuote({ fxRate: quote.fxRate, lines: [{ qty: 2, unitCostCny: 30, priceMode: 'manual', manualUnitPrice: 12 }] }).lines[0]!;
    expect(itemV2.lineProfit).toBeCloseTo(expectedV2.lineProfit, 6);

    const resEur = await addItem(quote.id, { productId: product.id, variantId: vEur.id, qty: 1 });
    expect(resEur.status).toBe(201);
    detail = (await body<{ quote: QuoteLike }>(resEur)).quote;
    expect(detail.items.find((item) => item.variantId === vEur.id)).toMatchObject({ priceMode: 'percent', markupPct: 20 });

    const resMain = await addItem(quote.id, { productId: product.id, qty: 1 });
    expect(resMain.status).toBe(201);
    detail = (await body<{ quote: QuoteLike }>(resMain)).quote;
    expect(detail.items.find((item) => item.variantId === null && item.productId === product.id)).toMatchObject({ unitCost: 40, priceMode: 'percent', markupPct: 20 });
    expect(detail.items.filter((item) => item.productId === product.id)).toHaveLength(4);

    expect((await addItem(quote.id, { productId: other.id, variantId: v1.id })).status).toBe(404);
    const inactiveRes = await addItem(quote.id, { productId: product.id, variantId: inactive.id });
    expect(inactiveRes.status).toBe(409);
    expect((await body<{ error: string }>(inactiveRes)).error).toBe('VARIANT_INACTIVE');

    const resFallback = await addItem(quote.id, { productId: product.id, variantId: vFallback.id, qty: 1 });
    expect(resFallback.status).toBe(201);
    detail = (await body<{ quote: QuoteLike }>(resFallback)).quote;
    const fallbackItem = detail.items.find((item) => item.variantId === vFallback.id)!;
    expect(fallbackItem.unitCost).toBe(40);
    expect(fallbackItem.specs).toEqual({ series: 'BaseSeries', voltage: '240V', material: 'ABS' });

    const refreshedV1 = await req(adminCookie, '/api/quotes/' + quote.id + '/items/' + itemV1.id, { method: 'PUT', body: { qty: 5000, refreshCost: true } });
    expect(refreshedV1.status).toBe(200);
    detail = (await body<{ quote: QuoteLike }>(refreshedV1)).quote;
    expect(detail.items.find((item) => item.id === itemV1.id)?.unitCost).toBe(50);
    const refreshedFallback = await req(adminCookie, '/api/quotes/' + quote.id + '/items/' + fallbackItem.id, { method: 'PUT', body: { qty: 5000, refreshCost: true } });
    expect(refreshedFallback.status).toBe(200);
    detail = (await body<{ quote: QuoteLike }>(refreshedFallback)).quote;
    expect(detail.items.find((item) => item.id === fallbackItem.id)?.unitCost).toBe(20);

    const noTierProduct = await createProduct('QUOTE-NOTIER');
    const vCostOnly = await createVariant(noTierProduct.id, { sku: 'Q-ONLY-' + nextSuffix(), unitCost: 25 });
    const resCostOnly = await addItem(quote.id, { productId: noTierProduct.id, variantId: vCostOnly.id });
    expect(resCostOnly.status).toBe(201);
    expect((await body<{ quote: QuoteLike }>(resCostOnly)).quote.items.find((item) => item.variantId === vCostOnly.id)?.unitCost).toBe(25);

    const editorQuote = await createQuote(editorCookie);
    const editorAdd = await addItem(editorQuote.id, { productId: product.id, variantId: v2.id, qty: 1, priceMode: 'percent', markupPct: 20 }, editorCookie);
    expect(editorAdd.status).toBe(201);
    const adminView = (await body<{ quote: QuoteLike }>(await req(adminCookie, '/api/quotes/' + editorQuote.id))).quote;
    const restrictedItem = adminView.items[0]!;
    expect(restrictedItem).toMatchObject({ variantId: v2.id, unitCost: 30, priceMode: 'percent', markupPct: 20 });
    const expectedRestricted = computeQuote({ fxRate: editorQuote.fxRate, lines: [{ qty: 1, unitCostCny: 30, priceMode: 'percent', markupPct: 20 }] }).lines[0]!;
    expect(restrictedItem.unitPrice).toBe(expectedRestricted.unitPrice);
    expect(restrictedItem.unitPrice).not.toBe(12);
  });
});

describe('T-04 快照优先、动态规格、复制、修订、PI 与公开短链', () => {
  it('发行后修改主产品并软停用变体，旧版本/PI/短链不变；duplicate/revise 保留全部快照与包装参数', async () => {
    const product = await createProduct('SNAP', [{ minQty: 1, unitPrice: 20 }]);
    const variant = await createVariant(product.id, {
      sku: 'SNAP-V1-' + nextSuffix(),
      nameZh: '快照变体中文',
      nameEn: 'Snapshot Variant EN',
      specs: { voltage: '230V', plug: 'UK', customKey: 'CustomValue' },
      unit: 'PCS',
      unitCost: 20,
      defaultPrice: 18,
      defaultCurrency: 'USD',
    });
    const quote = await createQuote();
    expect((await addItem(quote.id, { productId: product.id, variantId: variant.id, qty: 2 })).status).toBe(201);
    const issued = await req(adminCookie, '/api/quotes/' + quote.id + '/issue-version', { method: 'POST', body: { language: 'en' } });
    expect(issued.status, await issued.clone().text()).toBe(201);
    const sourceItems = sqlite.prepare('select * from quote_items where quote_id = ?').all(quote.id) as Record<string, any>[];
    const source = sourceItems[0]!;
    expect(source).toMatchObject({ variant_id: variant.id, name_en_snapshot: 'Snapshot Variant EN', desc_en_snapshot: 'Base product English description', packaging_model: 'carton_pack' });

    const share = await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'quotation', docId: quote.id, versionNo: 1, allowDownload: true } });
    expect(share.status).toBe(201);
    const shareLink = (await body<{ shareLink: { token: string } }>(share)).shareLink;

    const piRes = await req(adminCookie, '/api/quotes/' + quote.id + '/proforma-invoices', { method: 'POST', body: { versionNo: 1 } });
    expect(piRes.status, await piRes.clone().text()).toBe(201);
    const pi = (await body<{ pi: { id: number } }>(piRes)).pi;

    db.update(schema.products)
      .set({ nameZh: '已修改主产品名称', nameEn: 'Changed Base Name', descZh: '主产品中文描述', descEn: 'Changed Base Description', specsJson: JSON.stringify({ series: 'ChangedSeries', voltage: '999V' }) })
      .where(eq(schema.products.id, product.id))
      .run();
    const soft = await req(adminCookie, '/api/products/' + product.id + '/variants/' + variant.id, { method: 'DELETE' });
    expect((await body<{ softDeleted?: boolean }>(soft)).softDeleted).toBe(true);

    const liveDetail = (await body<{ quote: QuoteLike }>(await req(adminCookie, '/api/quotes/' + quote.id))).quote;
    expect(liveDetail.items[0]).toMatchObject({ variantId: variant.id, sku: variant.sku, nameZh: '快照变体中文', nameEn: 'Snapshot Variant EN' });
    expect(liveDetail.items[0]!.specs).toMatchObject({ series: 'BaseSeries', voltage: '230V', customKey: 'CustomValue' });

    const versionHtml = await (await req(adminCookie, '/api/quotes/' + quote.id + '/print?version=1')).text();
    expect(versionHtml).toContain(variant.sku);
    expect(versionHtml).toContain('Snapshot Variant EN');
    expect(versionHtml).toContain('230V');
    expect(versionHtml).toContain('CustomValue');
    expect(versionHtml).not.toContain('Changed Base Name');

    const piHtml = await (await req(adminCookie, '/api/proforma-invoices/' + pi.id + '/print')).text();
    expect(piHtml).toContain(variant.sku);
    expect(piHtml).toContain('Snapshot Variant EN');
    expect(piHtml).toContain('CustomValue');
    expect(piHtml).not.toContain('Changed Base Name');
    const publicHtml = await (await req(null, '/s/' + shareLink.token)).text();
    expect(publicHtml).toContain(variant.sku);
    expect(publicHtml).toContain('Snapshot Variant EN');
    expect(publicHtml).toContain('CustomValue');
    expect(publicHtml).not.toContain('Changed Base Description');

    const duplicateRes = await req(adminCookie, '/api/quotes/' + quote.id + '/duplicate', { method: 'POST' });
    expect(duplicateRes.status).toBe(201);
    const duplicate = (await body<{ quote: QuoteLike }>(duplicateRes)).quote;
    const duplicatedRow = sqlite.prepare('select * from quote_items where quote_id = ?').get(duplicate.id) as Record<string, any>;
    for (const key of ['variant_id', 'sku_snapshot', 'name_snapshot', 'name_en_snapshot', 'desc_en_snapshot', 'spec_snapshot', 'packaging_model', 'packaging_json']) {
      expect(duplicatedRow[key], key).toEqual(source[key]);
    }

    const cancelPi = await req(adminCookie, '/api/proforma-invoices/' + pi.id + '/cancel', { method: 'POST', body: { reason: '测试修订' } });
    expect(cancelPi.status).toBe(200);
    const reviseRes = await req(adminCookie, '/api/quotes/' + quote.id + '/revise', { method: 'POST' });
    expect(reviseRes.status, await reviseRes.clone().text()).toBe(200);
    const revisedRow = sqlite.prepare('select * from quote_items where quote_id = ?').get(quote.id) as Record<string, any>;
    for (const key of ['variant_id', 'sku_snapshot', 'name_snapshot', 'name_en_snapshot', 'desc_en_snapshot', 'spec_snapshot', 'packaging_model', 'packaging_json']) {
      expect(revisedRow[key], key).toEqual(source[key]);
    }
  });

  it('v0.21 形态旧版本快照缺新字段时 revise 不崩并落默认空值，渲染回退实时产品', async () => {
    const product = await createProduct('LEGACY', [{ minQty: 1, unitPrice: 10 }]);
    const quote = await createQuote();
    expect((await addItem(quote.id, { productId: product.id, qty: 1, priceMode: 'manual', manualUnitPrice: 20 })).status).toBe(201);
    expect((await req(adminCookie, '/api/quotes/' + quote.id + '/issue-version', { method: 'POST', body: {} })).status).toBe(201);
    const version = sqlite.prepare('select snapshot_json from quote_versions where quote_id = ? order by version_no desc limit 1').get(quote.id) as { snapshot_json: string };
    const snapshot = JSON.parse(version.snapshot_json) as { internal: { items: Record<string, unknown>[] } };
    for (const item of snapshot.internal.items) {
      delete item.variantId;
      delete item.nameEnSnapshot;
      delete item.descEnSnapshot;
    }
    sqlite.prepare('update quote_versions set snapshot_json = ? where quote_id = ?').run(JSON.stringify(snapshot), quote.id);
    const revise = await req(adminCookie, '/api/quotes/' + quote.id + '/revise', { method: 'POST' });
    expect(revise.status, await revise.clone().text()).toBe(200);
    const row = sqlite.prepare('select variant_id, name_en_snapshot, desc_en_snapshot from quote_items where quote_id = ?').get(quote.id) as Record<string, unknown>;
    expect(row).toEqual({ variant_id: null, name_en_snapshot: '', desc_en_snapshot: '' });
    const detail = (await body<{ quote: QuoteLike }>(await req(adminCookie, '/api/quotes/' + quote.id))).quote;
    expect(detail.items[0]).toMatchObject({ variantId: null, nameEn: product.sku ? expect.any(String) : '', descEn: 'Base product English description' });
  });
});

describe('T-05 暂存栏同品多变体与转报价', () => {
  it('主产品与两个变体共存、同变体累加，转报价后快照完整并清空暂存栏', async () => {
    await req(adminCookie, '/api/staging', { method: 'DELETE' });
    const product = await createProduct('STAGE', [{ minQty: 1, unitPrice: 40 }]);
    const v1 = await createVariant(product.id, { sku: 'ST-V1-' + nextSuffix(), nameZh: '', nameEn: 'Staging V1', specs: { voltage: '220V', plug: 'EU' }, unit: 'PCS', unitCost: 50 });
    const v2 = await createVariant(product.id, { sku: 'ST-V2-' + nextSuffix(), nameZh: '暂存变体二', nameEn: 'Staging V2', unitCost: 30, defaultPrice: 12, defaultCurrency: 'USD' });
    const addStaging = (variantId: number | null, qty: number) => req(adminCookie, '/api/staging/items', { method: 'POST', body: { productId: product.id, variantId, qty } });
    expect((await addStaging(null, 1)).status).toBe(201);
    expect((await addStaging(v1.id, 2)).status).toBe(201);
    expect((await addStaging(v2.id, 1)).status).toBe(201);
    const afterSecondV1 = await addStaging(v1.id, 1);
    expect(afterSecondV1.status).toBe(200);
    const staged = (await body<{ staging: { items: Record<string, any>[]; totals: { itemCount: number; totalQty: number } } }>(afterSecondV1)).staging;
    expect(staged.items).toHaveLength(3);
    expect(staged.totals).toMatchObject({ itemCount: 3, totalQty: 5 });
    const stagedV1 = staged.items.find((item) => item.variantId === v1.id)!;
    const stagedV2 = staged.items.find((item) => item.variantId === v2.id)!;
    const stagedMain = staged.items.find((item) => item.variantId === null)!;
    expect(stagedV1).toMatchObject({ variantId: v1.id, variantSku: v1.sku, nameEn: 'Staging V1', unit: 'PCS', qty: 3 });
    expect(stagedV1.specs).toEqual({ series: 'BaseSeries', voltage: '220V', material: 'ABS', plug: 'EU' });
    expect(stagedV2).toMatchObject({ variantId: v2.id, variantSku: v2.sku, nameZh: '暂存变体二' });
    expect(stagedMain).toMatchObject({ variantId: null, variantSku: '', nameZh: product.sku ? expect.any(String) : '' });

    const converted = await req(adminCookie, '/api/staging/to-quote', { method: 'POST', body: { customerId, currency: 'USD', title: '暂存转报价' } });
    expect(converted.status, await converted.clone().text()).toBe(201);
    const quote = (await body<{ quote: QuoteLike }>(converted)).quote;
    expect(quote.items).toHaveLength(3);
    expect(quote.items.find((item) => item.variantId === v1.id)).toMatchObject({ sku: v1.sku, unitCost: 50, priceMode: 'percent', markupPct: 20 });
    expect(quote.items.find((item) => item.variantId === v2.id)).toMatchObject({ sku: v2.sku, unitCost: 30, priceMode: 'manual', manualUnitPrice: 12 });
    const rows = sqlite.prepare('select * from quote_items where quote_id = ?').all(quote.id) as Record<string, any>[];
    const v1Row = rows.find((row) => row.variant_id === v1.id)!;
    expect(v1Row).toMatchObject({ name_en_snapshot: 'Staging V1', desc_en_snapshot: 'Base product English description', packaging_model: 'carton_pack' });
    expect(JSON.parse(v1Row.spec_snapshot as string)).toEqual({ series: 'BaseSeries', voltage: '220V', material: 'ABS', plug: 'EU' });
    const empty = await body<{ staging: { items: unknown[] } }>(await req(adminCookie, '/api/staging'));
    expect(empty.staging.items).toHaveLength(0);
  });

  it('暂存项对应变体在转单前被停用则 409 VARIANT_INACTIVE', async () => {
    await req(adminCookie, '/api/staging', { method: 'DELETE' });
    const product = await createProduct('STAGE-OFF', [{ minQty: 1, unitPrice: 20 }]);
    const variant = await createVariant(product.id, { sku: 'ST-OFF-' + nextSuffix(), unitCost: 20 });
    expect((await req(adminCookie, '/api/staging/items', { method: 'POST', body: { productId: product.id, variantId: variant.id } })).status).toBe(201);
    const disable = await req(adminCookie, '/api/products/' + product.id + '/variants/' + variant.id, {
      method: 'PUT',
      body: { sku: variant.sku, nameZh: variant.nameZh, nameEn: variant.nameEn, specs: variant.specs, unit: variant.unit, moq: variant.moq, unitCost: variant.unitCost, defaultPrice: variant.defaultPrice, defaultCurrency: variant.defaultCurrency, active: false },
    });
    expect(disable.status).toBe(200);
    const blocked = await req(adminCookie, '/api/staging/to-quote', { method: 'POST', body: { customerId, currency: 'USD' } });
    expect(blocked.status).toBe(409);
    expect((await body<{ error: string }>(blocked)).error).toBe('VARIANT_INACTIVE');
    await req(adminCookie, '/api/staging', { method: 'DELETE' });
  });
});
