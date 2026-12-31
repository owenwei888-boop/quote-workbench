import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { closePdfBrowser } from '../src/documents/pdf.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
function req(cookie: string | null, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined && !(init.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(path, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: init.body instanceof FormData ? init.body : JSON.stringify(init.body) } : {}) }));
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
  salesCookie = await login('sales@demo.local', 'sales123');
});
afterAll(async () => { await closePdfBrowser(); sqlite.close(); });

describe('产品动态品类、图片与规格书', () => {
  it('动态品类模板 + 产品规格 + 图片上传校验 + 规格书 HTML / PDF', async () => {
    const catRes = await req(adminCookie, '/api/product-categories', {
      method: 'POST',
      body: { name: '灌溉水泵', nameEn: 'Irrigation Pumps', defaultPackagingModel: 'carton_pack', specFields: [{ key: 'power', label: '额定功率', unit: 'W' }, { key: 'head', label: '最大扬程', unit: 'm' }] },
    });
    expect(catRes.status).toBe(201);
    const category = (await json<{ category: { id: number; specFields: { key: string }[] } }>(catRes)).category;
    expect(category.specFields.map((f) => f.key)).toEqual(['power', 'head']);
    expect((await req(salesCookie, '/api/product-categories', { method: 'POST', body: { name: '越权' } })).status).toBe(403);

    const prodRes = await req(adminCookie, '/api/products', {
      method: 'POST',
      body: {
        sku: 'DS-TEST-210', categoryId: category.id, nameZh: '测试太阳能水泵 210W', nameEn: 'Test Solar Pump 210W', descZh: '高效直流泵', descEn: 'High efficiency DC pump',
        specs: { power: '210', head: '65' }, unit: 'SET', hsCode: '8413709990', moq: 10, packagingModel: 'carton_pack',
        packaging: {}, active: true, costTiers: [{ minQty: 1, unitPrice: 100, quoteDate: '2026-12-27', remark: '' }],
      },
    });
    expect(prodRes.status).toBe(201);
    const product = (await json<{ product: { id: number; categoryId: number; specs: Record<string, string> } }>(prodRes)).product;
    expect(product.categoryId).toBe(category.id);
    expect(product.specs).toMatchObject({ power: '210', head: '65' });
    expect((await req(adminCookie, '/api/product-categories/' + category.id, { method: 'DELETE' })).status).toBe(409);

    // 图片：销售不可上传；真实 PNG 可上传；伪装文本被拒绝
    const form = new FormData();
    form.set('file', new File([PNG_1PX], 'pump.png', { type: 'image/png' }));
    expect((await req(salesCookie, '/api/products/' + product.id + '/image', { method: 'POST', body: form })).status).toBe(403);
    const okUpload = await req(adminCookie, '/api/products/' + product.id + '/image', { method: 'POST', body: form });
    expect(okUpload.status).toBe(200);
    const imagePath = (await json<{ imagePath: string }>(okUpload)).imagePath;
    const img = await req(null, '/uploads/products/' + imagePath);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    const badForm = new FormData();
    badForm.set('file', new File(['not an image'], 'fake.png', { type: 'image/png' }));
    expect((await req(adminCookie, '/api/products/' + product.id + '/image', { method: 'POST', body: badForm })).status).toBe(400);

    // 规格书预览：中性品牌不露公司名、不露价格/成本，含动态规格与图片
    const preview = await req(adminCookie, '/api/datasheets/preview?ids=' + product.id + '&lang=en&brand=neutral&paper=A4');
    expect(preview.status).toBe(200);
    const html = await preview.text();
    expect(html).toContain('Test Solar Pump 210W');
    expect(html).toContain('DS-TEST-210');
    expect(html).toContain('Irrigation Pumps');
    expect(html).toContain('210');
    expect(html).toContain('W');
    expect(html).toContain('65');
    expect(html).toContain('data:image/png;base64,');
    expect(html).not.toContain('Elite Pump Industry');
    expect(html).not.toContain('100.00');
    expect(html).not.toContain('采购底价');

    const official = await (await req(adminCookie, '/api/datasheets/preview?ids=' + product.id + '&lang=zh&brand=official&paper=Letter')).text();
    expect(official).toContain('精英泵业有限公司');
    expect(official).toContain('size: Letter');
    expect(official).toContain('产品技术规格书');

    const pdf = await req(adminCookie, '/api/datasheets/pdf?ids=' + product.id + '&lang=en&brand=official&paper=A4');
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type') ?? '').toContain('application/pdf');
    const buf = Buffer.from(await pdf.arrayBuffer());
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(buf.length).toBeGreaterThan(12000);
  });
});

