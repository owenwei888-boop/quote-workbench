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

interface ProductLike {
  id: number;
  sku: string;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  specs: { series: string; powerSupply: string; outlet: string; power: string };
  unit: string;
  hsCode: string;
  moq: number | null;
  cartonLCm: number | null;
  cartonWCm: number | null;
  cartonHCm: number | null;
  pcsPerCarton: number | null;
  grossWeightKg: number | null;
  netWeightKg: number | null;
  stackable: boolean;
  maxLayers: number | null;
  active: boolean;
  costTiers: { minQty: number; unitPrice: number; quoteDate: string; remark?: string }[];
}

interface StagingLike {
  items: {
    id: number;
    productId: number;
    qty: number;
    packagingModel: string;
    packagingVerified: boolean;
    packagingOk: boolean;
    packageCount: number | null;
    packageUnit: string;
    volumeM3: number | null;
    weightKg: number | null;
    packagingError: string | null;
  }[];
  totals: { itemCount: number; totalQty: number; totalPackages: number; totalVolumeM3: number; totalWeightKg: number; invalidCount: number };
  containers: {
    code: string;
    containersNeeded: number;
    volumeUtilizationPct: number;
    weightUtilizationPct: number;
    bindingConstraint: string;
  }[];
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

afterAll(async () => {
  await closePdfBrowser();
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

async function getProducts(cookie: string): Promise<ProductLike[]> {
  const res = await req(cookie, '/api/products');
  expect(res.status).toBe(200);
  return ((await res.json()) as { products: ProductLike[] }).products;
}

function productPayload(p: ProductLike, overrides: Record<string, unknown> = {}) {
  return {
    sku: p.sku,
    nameZh: p.nameZh,
    nameEn: p.nameEn,
    descZh: p.descZh,
    descEn: p.descEn,
    specs: p.specs,
    unit: p.unit,
    hsCode: p.hsCode,
    moq: p.moq,
    cartonLCm: p.cartonLCm,
    cartonWCm: p.cartonWCm,
    cartonHCm: p.cartonHCm,
    pcsPerCarton: p.pcsPerCarton,
    grossWeightKg: p.grossWeightKg,
    netWeightKg: p.netWeightKg,
    stackable: p.stackable,
    maxLayers: p.maxLayers,
    active: p.active,
    costTiers: p.costTiers.map((t) => ({ minQty: t.minQty, unitPrice: t.unitPrice, quoteDate: t.quoteDate, remark: t.remark ?? '' })),
    ...overrides,
  };
}

function container(staging: StagingLike, code: string) {
  return staging.containers.find((c) => c.code === code)!;
}

describe('待报单配单暂存栏（Staging Deck）', () => {
  it('权限：仅管理员可用；sales 访问返回 403', async () => {
    expect((await req(salesCookie, '/api/staging')).status).toBe(403);
    expect((await req(salesCookie, '/api/staging/items', { method: 'POST', body: { productId: 1 } })).status).toBe(403);
    expect((await req(salesCookie, '/api/staging/to-quote', { method: 'POST', body: { customerId: 1 } })).status).toBe(403);
    const empty = await req(adminCookie, '/api/staging');
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as { staging: StagingLike }).staging.items).toEqual([]);
  });

  it('纸箱装产品加入暂存栏：数量累加、改数量、删行、三柜型对比与截图算例一致', async () => {
    await req(adminCookie, '/api/staging', { method: 'DELETE' });
    const products = await getProducts(adminCookie);
    const pump = products.find((p) => p.sku === '3SP1.8-65-D24')!;

    const add1 = await req(adminCookie, '/api/staging/items', { method: 'POST', body: { productId: pump.id, qty: 1 } });
    expect(add1.status).toBe(201);
    let staging = ((await add1.json()) as { staging: StagingLike }).staging;
    expect(staging.items).toHaveLength(1);
    expect(staging.items[0]).toMatchObject({ qty: 1, packagingModel: 'carton_pack', packagingOk: true, packageCount: 1, packageUnit: '箱' });
    expect(staging.items[0]!.volumeM3).toBeCloseTo(0.037896, 9);
    expect(staging.items[0]!.weightKg).toBeCloseTo(16.16, 6);
    expect(staging.totals).toMatchObject({ itemCount: 1, totalQty: 1, totalPackages: 1, invalidCount: 0 });

    // 同一产品再次加入 → 数量累加
    const add2 = await req(adminCookie, '/api/staging/items', { method: 'POST', body: { productId: pump.id, qty: 2 } });
    expect(add2.status).toBe(200);
    staging = ((await add2.json()) as { staging: StagingLike }).staging;
    expect(staging.items).toHaveLength(1);
    expect(staging.items[0]!.qty).toBe(3);
    expect(staging.items[0]!.packageCount).toBe(3);
    expect(staging.totals.totalVolumeM3).toBeCloseTo(0.113688, 9);
    expect(staging.totals.totalWeightKg).toBeCloseTo(48.48, 6);
    const hq = container(staging, '40HQ');
    expect(hq.containersNeeded).toBe(1);
    expect(hq.volumeUtilizationPct).toBeCloseTo(0.1672, 4);
    expect(hq.weightUtilizationPct).toBeCloseTo(0.1829, 4);
    expect(hq.bindingConstraint).toBe('weight');
    expect(container(staging, '20GP').containersNeeded).toBe(1);
    expect(staging.containers.map((c) => c.code)).toEqual(['20GP', '40GP', '40HQ', '45HQ']);

    // 改数量
    const itemId = staging.items[0]!.id;
    const put = await req(adminCookie, '/api/staging/items/' + itemId, { method: 'PUT', body: { qty: 10 } });
    expect(put.status).toBe(200);
    staging = ((await put.json()) as { staging: StagingLike }).staging;
    expect(staging.items[0]!.qty).toBe(10);
    expect(staging.totals.totalPackages).toBe(10);
    expect(staging.totals.totalVolumeM3).toBeCloseTo(0.37896, 9);
    expect(staging.totals.totalWeightKg).toBeCloseTo(161.6, 6);

    // 参数校验
    expect((await req(adminCookie, '/api/staging/items/' + itemId, { method: 'PUT', body: { qty: 0 } })).status).toBe(400);
    expect((await req(adminCookie, '/api/staging/items', { method: 'POST', body: { productId: 99999, qty: 1 } })).status).toBe(404);

    // 删行
    const del = await req(adminCookie, '/api/staging/items/' + itemId, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(((await del.json()) as { staging: StagingLike }).staging.items).toEqual([]);
  });

  it('多包装模型：托盘堆叠 + 多箱装 → 统一折算体积/毛重，生成报价单后固化为快照并支持装柜试算', async () => {
    await req(adminCookie, '/api/staging', { method: 'DELETE' });
    const products = await getProducts(adminCookie);
    const pump = products.find((p) => p.sku === '3SP1.8-65-D24')!;
    const mppt = products.find((p) => p.sku === 'MPPT-CTRL-60A')!;

    // 1) 泵改成托盘堆叠模型并人工核对
    const palletUpdate = await req(adminCookie, '/api/products/' + pump.id, {
      method: 'PUT',
      body: productPayload(pump, {
        packagingModel: 'pallet_stack',
        packaging: { palletLengthCm: 120, palletWidthCm: 100, palletHeightCm: 150, pcsPerPallet: 10, grossWeightKg: 350 },
        packagingVerified: true,
      }),
    });
    expect(palletUpdate.status).toBe(200);
    const palletProduct = ((await palletUpdate.json()) as { product: ProductLike & { packagingModel: string; packagingVerified: boolean; packagingVerifiedAt: string | null; packaging: Record<string, unknown> } }).product;
    expect(palletProduct.packagingModel).toBe('pallet_stack');
    expect(palletProduct.packagingVerified).toBe(true);
    expect(palletProduct.packagingVerifiedAt).toBeTruthy();
    expect(palletProduct.packaging).toMatchObject({ model: 'pallet_stack', palletLengthCm: 120, palletWidthCm: 100, palletHeightCm: 150, pcsPerPallet: 10, grossWeightKg: 350 });

    // 修改包装数据但未重新核对 → 核对状态自动重置为 false
    const unverifiedUpdate = await req(adminCookie, '/api/products/' + pump.id, {
      method: 'PUT',
      body: productPayload(palletProduct, {
        packagingModel: 'pallet_stack',
        packaging: { palletLengthCm: 120, palletWidthCm: 100, palletHeightCm: 151, pcsPerPallet: 10, grossWeightKg: 350 },
      }),
    });
    expect(unverifiedUpdate.status).toBe(200);
    expect(((await unverifiedUpdate.json()) as { product: { packagingVerified: boolean } }).product.packagingVerified).toBe(false);
    // 恢复高度 150 并重新核对
    const reverify = await req(adminCookie, '/api/products/' + pump.id, {
      method: 'PUT',
      body: productPayload(palletProduct, {
        packagingModel: 'pallet_stack',
        packaging: { palletLengthCm: 120, palletWidthCm: 100, palletHeightCm: 150, pcsPerPallet: 10, grossWeightKg: 350 },
        packagingVerified: true,
      }),
    });
    expect(reverify.status).toBe(200);
    expect(((await reverify.json()) as { product: { packagingVerified: boolean } }).product.packagingVerified).toBe(true);

    // 2) MPPT 控制器改成多箱装（主机箱 ×1 + 配件箱 ×2）
    const multiUpdate = await req(adminCookie, '/api/products/' + mppt.id, {
      method: 'PUT',
      body: productPayload(mppt, {
        packagingModel: 'multi_box',
        packaging: {
          boxes: [
            { name: '主机箱', lengthCm: 45, widthCm: 35, heightCm: 25, grossWeightKg: 7, qtyPerSet: 1 },
            { name: '配件箱', lengthCm: 30, widthCm: 20, heightCm: 10, grossWeightKg: 1.5, qtyPerSet: 2 },
          ],
        },
        packagingVerified: true,
      }),
    });
    expect(multiUpdate.status).toBe(200);
    const multiProduct = ((await multiUpdate.json()) as { product: ProductLike & { packagingModel: string; packaging: Record<string, unknown> } }).product;
    expect(multiProduct.packagingModel).toBe('multi_box');
    expect(multiProduct.packagingVerified).toBe(true);

    // 非法包装被拒绝
    const badPack = await req(adminCookie, '/api/products/' + mppt.id, {
      method: 'PUT',
      body: productPayload(mppt, { packagingModel: 'roll_length', packaging: { rollWidthCm: 50 } }),
    });
    expect(badPack.status).toBe(400);
    expect(((await badPack.json()) as { error: string }).error).toBe('INVALID_PACKAGING_SPEC');

    // 3) 加入暂存栏：泵 25 件（3 托） + 控制器 10 件（30 箱）
    const addPump = await req(adminCookie, '/api/staging/items', { method: 'POST', body: { productId: pump.id, qty: 25 } });
    expect(addPump.status).toBe(201);
    const addMppt = await req(adminCookie, '/api/staging/items', { method: 'POST', body: { productId: mppt.id, qty: 10 } });
    expect(addMppt.status).toBe(201);
    let staging = ((await addMppt.json()) as { staging: StagingLike }).staging;
    const linePump = staging.items.find((i) => i.productId === pump.id)!;
    const lineMppt = staging.items.find((i) => i.productId === mppt.id)!;
    expect(linePump).toMatchObject({ packagingModel: 'pallet_stack', packagingVerified: true, packagingOk: true, packageCount: 3, packageUnit: '托' });
    expect(linePump.volumeM3).toBeCloseTo(5.4, 9);
    expect(linePump.weightKg).toBeCloseTo(1050, 9);
    expect(lineMppt).toMatchObject({ packagingModel: 'multi_box', packagingVerified: true, packagingOk: true, packageCount: 30, packageUnit: '件' });
    expect(lineMppt.volumeM3).toBeCloseTo(0.51375, 9);
    expect(lineMppt.weightKg).toBeCloseTo(100, 9);
    expect(staging.totals).toMatchObject({ itemCount: 2, totalQty: 35, totalPackages: 33, invalidCount: 0 });
    expect(staging.totals.totalVolumeM3).toBeCloseTo(5.91375, 6);
    expect(staging.totals.totalWeightKg).toBeCloseTo(1150, 6);
    const hq = container(staging, '40HQ');
    expect(hq.containersNeeded).toBe(1);
    expect(hq.volumeUtilizationPct).toBeCloseTo(8.6967, 3);
    expect(hq.weightUtilizationPct).toBeCloseTo(4.3396, 3);
    expect(hq.bindingConstraint).toBe('volume');

    // 4) 暂存栏生成商业报价单草稿：默认 20% 加成，快照保留包装模型；暂存栏清空
    const toQuote = await req(adminCookie, '/api/staging/to-quote', {
      method: 'POST',
      body: { customerId: 1, title: '混装配单报价（托盘 + 多箱）' },
    });
    expect(toQuote.status).toBe(201);
    const quote = ((await toQuote.json()) as { quote: { id: number; status: string; items: Record<string, unknown>[]; totals: { totalAmount: number } } }).quote;
    expect(quote.status).toBe('draft');
    expect(quote.items).toHaveLength(2);
    const qPump = quote.items.find((i) => i.productId === pump.id)!;
    const qMppt = quote.items.find((i) => i.productId === mppt.id)!;
    expect(qPump).toMatchObject({ qty: 25, packagingModel: 'pallet_stack', unitCost: 9.6, unitPrice: 1.59, packageCount: 3, packageUnit: '托' });
    expect(qMppt).toMatchObject({ qty: 10, packagingModel: 'multi_box', packageCount: 30, packageUnit: '件', unitCost: 55, unitPrice: 9.12 });
    // 25 × 1.59 = 39.75；10 × 9.12 = 91.2；合计 130.95
    expect(quote.totals.totalAmount).toBe(130.95);
    const after = (await (await req(adminCookie, '/api/staging')).json()) as { staging: StagingLike };
    expect(after.staging.items).toEqual([]);

    // 5) 新报价单的装柜试算同样支持混合包装模型；快照隔离：之后再改产品包装不影响本单
    const loadingRes = await req(adminCookie, '/api/quotes/' + quote.id + '/loading?container=40HQ');
    expect(loadingRes.status).toBe(200);
    const loading = ((await loadingRes.json()) as { loading: { result: { containersNeeded: number; totalVolumeM3: number; totalWeightKg: number; totalCartons: number; volumeUtilizationPct: number; bindingConstraint: string }; skipped: unknown[] } }).loading;
    expect(loading.skipped).toEqual([]);
    expect(loading.result.containersNeeded).toBe(1);
    expect(loading.result.totalCartons).toBe(33);
    expect(loading.result.totalVolumeM3).toBeCloseTo(5.91375, 5);
    expect(loading.result.totalWeightKg).toBeCloseTo(1150, 2);
    expect(loading.result.volumeUtilizationPct).toBeCloseTo(8.6967, 3);
    expect(loading.result.bindingConstraint).toBe('volume');

    // 删除新生成的测试草稿（不影响演示报价）
    expect((await req(adminCookie, '/api/quotes/' + quote.id, { method: 'DELETE' })).status).toBe(200);
  });

  it('边界：空暂存栏不能生成报价；缺底价产品给出明确错误', async () => {
    await req(adminCookie, '/api/staging', { method: 'DELETE' });
    const empty = await req(adminCookie, '/api/staging/to-quote', { method: 'POST', body: { customerId: 1 } });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: string }).error).toBe('EMPTY_STAGING');

    const products = await getProducts(adminCookie);
    const pump = products.find((p) => p.sku === '3SP2.0-80-D48')!;
    const noCost = await req(adminCookie, '/api/products/' + pump.id, {
      method: 'PUT',
      body: productPayload(pump, { costTiers: [] }),
    });
    expect(noCost.status).toBe(200);
    const add = await req(adminCookie, '/api/staging/items', { method: 'POST', body: { productId: pump.id, qty: 2 } });
    expect(add.status).toBe(201);
    const toQuote = await req(adminCookie, '/api/staging/to-quote', { method: 'POST', body: { customerId: 1 } });
    expect(toQuote.status).toBe(400);
    expect(((await toQuote.json()) as { error: string }).error).toBe('NO_COST_TIER');
    // 失败后暂存栏保留，便于补充底价后重试
    const staging = ((await (await req(adminCookie, '/api/staging')).json()) as { staging: StagingLike }).staging;
    expect(staging.items).toHaveLength(1);
    await req(adminCookie, '/api/staging', { method: 'DELETE' });
  });
});
