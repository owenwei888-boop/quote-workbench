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
const createdFileIds: number[] = [];
const createdProductIds: number[] = [];
const BUYER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 BuyerBrowser/126.0';

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
});

afterAll(async () => {
  for (const id of createdProductIds) await req(adminCookie, '/api/products/' + id, { method: 'DELETE' });
  for (const id of createdFileIds) {
    await req(adminCookie, '/api/drive/files/' + id, { method: 'DELETE' });
    await req(adminCookie, '/api/drive/files/' + id + '/purge', { method: 'DELETE' });
  }
  await closePdfBrowser();
  sqlite.close();
});

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
function req(cookie: string | null, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(path, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
}
async function uploadDrive(name: string, bytes: Buffer, type: string, space = 'public'): Promise<{ id: number; mimeType: string }> {
  const form = new FormData();
  form.set('space', space);
  form.set('file', new File([new Uint8Array(bytes)], name, { type }));
  const res = await app.request('/api/drive/files', { method: 'POST', headers: { Cookie: adminCookie }, body: form });
  expect(res.status).toBe(201);
  const file = ((await res.json()) as { file: { id: number; mimeType: string } }).file;
  createdFileIds.push(file.id);
  return file;
}
function publicGet(path: string, ua: string): Promise<Response> {
  return Promise.resolve(app.request(path, { headers: { 'User-Agent': ua } }));
}

describe('第一批：短链营销增强', () => {
  it('外部 URL 拼接 UTM、OG 卡片元信息、只读预览不计统计、立即失效', async () => {
    const created = await req(adminCookie, '/api/share-links', {
      method: 'POST',
      body: {
        docType: 'external_url', targetUrl: 'https://example.com/landing?ref=abc', title: '展会落地页',
        utm: { source: 'whatsapp', medium: 'social', campaign: 'fair-2026', term: '', content: 'banner' },
        password: 'secret9', ogTitle: '卡片标题', ogDescription: '卡片简介',
      },
    });
    expect(created.status).toBe(201);
    const link = ((await created.json()) as { shareLink: { id: number; token: string; targetUrl: string; ogTitle: string; ogDescription: string } }).shareLink;
    expect(link.targetUrl).toContain('ref=abc');
    expect(link.targetUrl).toContain('utm_source=whatsapp');
    expect(link.targetUrl).toContain('utm_medium=social');
    expect(link.targetUrl).toContain('utm_campaign=fair-2026');
    expect(link.targetUrl).toContain('utm_content=banner');
    expect(link.targetUrl).not.toContain('utm_term');
    expect(link.ogTitle).toBe('卡片标题');

    // 只读预览：绕过密码、不增加统计；sales 无权限
    expect((await req(salesCookie, '/api/share-links/' + link.id + '/preview')).status).toBe(403);
    const preview = await req(adminCookie, '/api/share-links/' + link.id + '/preview');
    expect(preview.status).toBe(200);
    const previewHtml = await preview.text();
    expect(previewHtml).toContain('只读预览');
    expect(previewHtml).toContain('https://example.com/landing');
    const listed = (await (await req(adminCookie, '/api/share-links')).json()) as { shareLinks: { id: number; stats: { views: number } }[] };
    expect(listed.shareLinks.find((l) => l.id === link.id)?.stats.views).toBe(0);

    // 正常公开访问是 302 跳转，目标带 UTM
    const unlock = await app.request('/s/' + link.token + '/unlock', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': BUYER_UA }, body: 'password=secret9' });
    expect(unlock.status).toBe(303);
    const accessCookie = (unlock.headers.get('set-cookie') ?? '').split(';')[0]!;
    const jump = await Promise.resolve(app.request('/s/' + link.token, { headers: { Cookie: accessCookie, 'User-Agent': BUYER_UA } }));
    expect(jump.status).toBe(302);
    expect(jump.headers.get('location')).toContain('utm_source=whatsapp');
    // 立即失效后只显示中性失效页
    const expired = await req(adminCookie, '/api/share-links/' + link.id + '/expire', { method: 'POST' });
    expect(expired.status).toBe(200);
    expect(((await expired.json()) as { shareLink: { expiresAt: string | null } }).shareLink.expiresAt).toBeTruthy();
    const gone = await publicGet('/s/' + link.token, BUYER_UA);
    expect(gone.status).toBe(200);
    expect(await gone.text()).toContain('链接已失效');
    await req(adminCookie, '/api/share-links/' + link.id, { method: 'DELETE' });
  });

  it('规范书/资料页注入 OG 标签，且 OG 信息可自定义', async () => {
    const file = await uploadDrive('OG 画册.txt', Buffer.from('og test content'), 'text/plain');
    const created = await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'drive_asset', docId: file.id, title: '产品画册', ogTitle: 'OG 画册标题', ogDescription: 'OG 画册简介' } });
    expect(created.status).toBe(201);
    const link = ((await created.json()) as { shareLink: { id: number; token: string } }).shareLink;
    const page = await publicGet('/s/' + link.token, BUYER_UA);
    const html = await page.text();
    expect(html).toContain('<meta property="og:title" content="OG 画册标题" />');
    expect(html).toContain('<meta property="og:description" content="OG 画册简介" />');
    expect(html).toContain('<meta name="twitter:card" content="summary" />');
    await req(adminCookie, '/api/share-links/' + link.id, { method: 'DELETE' });
  });
});

describe('第一批：产品主数据深度', () => {
  it('SKU 规格变体 CRUD 与 SKU 唯一校验', async () => {
    const res = await req(adminCookie, '/api/products/1/variants', { method: 'POST', body: { sku: 'VAR-B1-TEST', nameZh: '变体 A', nameEn: 'Variant A', specs: { voltage: '220V' }, unit: 'SET' } });
    expect(res.status).toBe(201);
    const variant = ((await res.json()) as { variant: { id: number; sku: string; specs: Record<string, string> } }).variant;
    expect(variant.specs.voltage).toBe('220V');
    // 与主产品 SKU 冲突
    const existingProd = (await (await req(adminCookie, '/api/products')).json()) as { products: { sku: string }[] };
    const dup = await req(adminCookie, '/api/products/1/variants', { method: 'POST', body: { sku: existingProd.products[0]!.sku, nameZh: 'dup' } });
    expect(dup.status).toBe(409);
    const updated = await req(adminCookie, '/api/products/1/variants/' + variant.id, { method: 'PUT', body: { sku: 'VAR-B1-TEST2', nameZh: '变体 B', specs: { voltage: '380V' }, unit: 'SET', active: false } });
    expect(updated.status).toBe(200);
    const list = (await (await req(salesCookie, '/api/products/1/variants')).json()) as { variants: { sku: string; active: boolean }[] };
    expect(list.variants.some((v) => v.sku === 'VAR-B1-TEST2' && v.active === false)).toBe(true);
    expect((await req(adminCookie, '/api/products/1/variants/' + variant.id, { method: 'DELETE' })).status).toBe(200);
  });

  it('多图图库：只能关联云盘公共图片，代理返回图片，移出不影响云盘文件', async () => {
    const magic = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-png-body')]);
    const pub = await uploadDrive('产品细节.png', magic, 'image/png');
    const priv = await uploadDrive('机密图片.png', magic, 'image/png', 'private');
    expect((await req(adminCookie, '/api/products/1/images', { method: 'POST', body: { driveFileId: priv.id } })).status).toBe(404);
    const attached = await req(adminCookie, '/api/products/1/images', { method: 'POST', body: { driveFileId: pub.id, caption: '正面实拍' } });
    expect(attached.status).toBe(201);
    const image = ((await attached.json()) as { image: { id: number; url: string } }).image;
    const content = await req(salesCookie, image.url);
    expect(content.status).toBe(200);
    expect(content.headers.get('content-type')).toContain('image/png');
    expect(Buffer.from(await content.arrayBuffer()).subarray(0, 4).toString('hex')).toBe('89504e47');
    const list = (await (await req(salesCookie, '/api/products/1/images')).json()) as { images: { id: number; caption: string }[] };
    expect(list.images.some((i) => i.id === image.id && i.caption === '正面实拍')).toBe(true);
    expect((await req(adminCookie, '/api/product-images/' + image.id, { method: 'DELETE' })).status).toBe(200);
    // 云盘原文件不受影响
    expect((await req(adminCookie, '/api/drive/files/' + pub.id + '/download')).status).toBe(200);
  });

  it('供应商关联与调价历史：保留旧档位并返回供应商名称', async () => {
    const suppliers = (await (await req(adminCookie, '/api/suppliers?type=factory')).json()) as { suppliers: { id: number; name: string }[] };
    const factory = suppliers.suppliers[0]!;
    const base = { sku: 'HIST-B1-TEST', nameZh: '调价历史测试', unit: 'SET', packagingModel: 'carton_pack', active: true };
    const created = await req(adminCookie, '/api/products', { method: 'POST', body: { ...base, costTiers: [{ supplierId: factory.id, minQty: 1, unitPrice: 10, quoteDate: '2026-12-01', remark: '旧价' }] } });
    expect(created.status).toBe(201);
    const product = ((await created.json()) as { product: { id: number; costTiers: { supplierId: number | null }[] } }).product;
    createdProductIds.push(product.id);
    expect(product.costTiers[0]?.supplierId).toBe(factory.id);
    const updated = await req(adminCookie, '/api/products/' + product.id, { method: 'PUT', body: { ...base, nameZh: '调价历史测试-改', costTiers: [{ supplierId: factory.id, minQty: 1, unitPrice: 12, quoteDate: '2026-12-10', remark: '新价' }] } });
    expect(updated.status).toBe(200);
    const history = (await (await req(adminCookie, '/api/products/' + product.id + '/price-history')).json()) as { history: { unitPrice: number; active: boolean; supplierName: string; remark: string }[] };
    expect(history.history).toHaveLength(2);
    const old = history.history.find((h) => h.remark === '旧价')!;
    const latest = history.history.find((h) => h.remark === '新价')!;
    expect(old.active).toBe(false);
    expect(old.supplierName).toBe(factory.name);
    expect(latest.active).toBe(true);
    expect(latest.unitPrice).toBe(12);
    // 不存在的供应商
    const bad = await req(adminCookie, '/api/products', { method: 'POST', body: { ...base, sku: 'HIST-B1-BAD', costTiers: [{ supplierId: 999999, minQty: 1, unitPrice: 1, quoteDate: '2026-12-01' }] } });
    expect(bad.status).toBe(400);
  });

  it('产品 CSV 导出与导入（新增 + 更新 + 出错行报告）', async () => {
    const exp = await req(adminCookie, '/api/products/export');
    expect(exp.status).toBe(200);
    expect(exp.headers.get('content-type')).toContain('text/csv');
    const csvText = await exp.text();
    expect(csvText).toContain('sku,nameZh');
    expect(csvText).not.toContain('unitPrice');
    const csv = '\uFEFFsku,nameZh,nameEn,category,unit,packagingModel,cartonLCm,cartonWCm,cartonHCm,pcsPerCarton,grossWeightKg,specsJson,active\r\nCSV-B1-TEST,CSV 导入测试,CSV Import Test,,PCS,carton_pack,30,20,10,4,5,\"{\"\"head\"\":\"\"50m\"\"}\",true\r\nBAD-B1-TEST,,Missing Name,,SET,carton_pack,,,,,,,true\r\n';
    const form = new FormData();
    form.set('file', new File([csv], 'products.csv', { type: 'text/csv' }));
    const first = await app.request('/api/products/import', { method: 'POST', headers: { Cookie: adminCookie }, body: form });
    expect(first.status).toBe(200);
    const result1 = (await first.json()) as { created: number; updated: number; failed: number; errors: { row: number; message: string }[] };
    expect(result1.created).toBe(1);
    expect(result1.updated).toBe(0);
    expect(result1.failed).toBe(1);
    expect(result1.errors[0]?.row).toBe(3);
    const list1 = (await (await req(adminCookie, '/api/products')).json()) as { products: { id: number; sku: string; nameEn: string; specs: Record<string, string> }[] };
    const imported = list1.products.find((p) => p.sku === 'CSV-B1-TEST')!;
    expect(imported.nameEn).toBe('CSV Import Test');
    expect(imported.specs.head).toBe('50m');
    createdProductIds.push(imported.id);
    // 再次导入同一 SKU：更新
    const csv2 = 'sku,nameZh,nameEn,unit,packagingModel,cartonLCm,cartonWCm,cartonHCm,pcsPerCarton,grossWeightKg,specsJson,active\r\nCSV-B1-TEST,CSV 导入测试-改,CSV Import Test 2,PCS,carton_pack,30,20,10,4,5,,true\r\n';
    const form2 = new FormData();
    form2.set('file', new File([csv2], 'products2.csv', { type: 'text/csv' }));
    const second = await app.request('/api/products/import', { method: 'POST', headers: { Cookie: adminCookie }, body: form2 });
    const result2 = (await second.json()) as { created: number; updated: number; failed: number };
    expect(result2.created).toBe(0);
    expect(result2.updated).toBe(1);
    expect(result2.failed).toBe(0);
    const list2 = (await (await req(adminCookie, '/api/products')).json()) as { products: { sku: string; nameZh: string }[] };
    expect(list2.products.find((p) => p.sku === 'CSV-B1-TEST')?.nameZh).toBe('CSV 导入测试-改');
  });
});

