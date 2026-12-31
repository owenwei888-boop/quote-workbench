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

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
});
afterAll(() => sqlite.close());

describe('T-03 A2 产品包装人工核对', () => {
  it('标记/取消核对持久化、列表回显、sales 403；修改包装自动重置为未核对', async () => {
    const listRes = await req(adminCookie, '/api/products');
    const list = (await listRes.json()) as { products: Record<string, any>[] };
    const product = list.products.find((p) => p.packagingModel === 'carton_pack')!;
    const marked = await req(adminCookie, '/api/products/' + product.id + '/packing-verification', { method: 'POST', body: { verified: true } });
    expect(marked.status).toBe(200);
    expect((await marked.json()) as any).toMatchObject({ packagingVerified: true });
    const afterMark = (await (await req(adminCookie, '/api/products')).json()) as { products: Record<string, any>[] };
    expect(afterMark.products.find((p) => p.id === product.id)!.packagingVerified).toBe(true);

    expect((await req(salesCookie, '/api/products/' + product.id + '/packing-verification', { method: 'POST', body: { verified: false } })).status).toBe(403);

    const unmarked = await req(adminCookie, '/api/products/' + product.id + '/packing-verification', { method: 'POST', body: { verified: false } });
    expect(unmarked.status).toBe(200);
    expect((await unmarked.json()) as any).toMatchObject({ packagingVerified: false });
    await req(adminCookie, '/api/products/' + product.id + '/packing-verification', { method: 'POST', body: { verified: true } });

    // 通过产品编辑接口修改包装，packagingVerified 自动重置为 false
    const payload = {
      sku: product.sku, nameZh: product.nameZh, nameEn: product.nameEn, descZh: product.descZh, descEn: product.descEn,
      specs: product.specs, unit: product.unit, hsCode: product.hsCode, moq: product.moq,
      cartonLCm: (product.cartonLCm ?? 40) + 1, cartonWCm: product.cartonWCm ?? 30, cartonHCm: product.cartonHCm ?? 30,
      pcsPerCarton: product.pcsPerCarton ?? 1, grossWeightKg: product.grossWeightKg ?? 10, netWeightKg: product.netWeightKg,
      packagingModel: product.packagingModel, packaging: product.packaging, stackable: product.stackable, maxLayers: product.maxLayers, active: product.active,
      costTiers: product.costTiers ?? [],
    };
    const updated = await req(adminCookie, '/api/products/' + product.id, { method: 'PUT', body: payload });
    expect(updated.status, await updated.clone().text()).toBe(200);
    expect(await updated.json() as any).toMatchObject({ product: { packagingVerified: false } });
  });
});
