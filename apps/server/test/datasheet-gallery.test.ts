import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import * as schema from '../src/db/schema.js';
import { closePdfBrowser } from '../src/documents/pdf.js';
import { renderDatasheetHtml } from '../src/documents/datasheet.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let tmpDir = '';
let previousUploadDir: string | undefined;
let productA = 0;
let productB = 0;
let productC = 0;
let productD = 0;
let seq = 0;
let warnSpy: ReturnType<typeof vi.spyOn>;

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const GIF_1PX = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');

async function login(): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@demo.local', password: 'admin123' }),
  });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

function req(cookie: string | null, pathname: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(pathname, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  }));
}

async function createProduct(prefix: string, nameZh: string, nameEn: string, specs: Record<string, string>): Promise<number> {
  seq += 1;
  const sku = prefix + '-' + seq;
  const res = await req(adminCookie, '/api/products', {
    method: 'POST',
    body: {
      sku,
      nameZh,
      nameEn,
      descZh: nameZh + ' 描述',
      descEn: nameEn + ' description',
      specs,
      unit: 'SET',
      packagingModel: 'carton_pack',
      packaging: {},
      active: true,
      costTiers: [{ minQty: 1, unitPrice: 99, quoteDate: '2026-12-27', remark: '' }],
    },
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { product: { id: number } }).product.id;
}

function attachImage(productId: number, sortOrder: number, caption: string, options: { space?: 'public' | 'private'; deleted?: boolean; mimeType?: string; buffer?: Buffer | null; storedName?: string; sizeBytes?: number; fileName?: string } = {}): number {
  const name = options.fileName ?? 'gallery-' + productId + '-' + sortOrder + '-detail.png';
  const storedName = options.storedName ?? ('00000000-0000-4000-8000-' + String(seq).padStart(12, '0') + '-' + sortOrder + '.png');
  const buffer = options.buffer === undefined ? PNG_1PX : options.buffer;
  if (buffer) fs.writeFileSync(path.join(tmpDir, storedName), buffer);
  seq += 1;
  const file = db
    .insert(schema.driveFiles)
    .values({
      space: options.space ?? 'public',
      name,
      storedName,
      mimeType: options.mimeType ?? 'image/png',
      sizeBytes: options.sizeBytes ?? buffer?.length ?? 0,
      deletedAt: options.deleted ? new Date().toISOString() : null,
    })
    .returning()
    .get();
  db.insert(schema.productImages).values({ productId, driveFileId: file.id, caption, sortOrder }).run();
  return file.id;
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-datasheet-gallery-'));
  previousUploadDir = process.env.QW_UPLOAD_DIR;
  process.env.QW_UPLOAD_DIR = tmpDir;
  fs.mkdirSync(path.join(tmpDir, 'products'), { recursive: true });
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  const opened = openDb(':memory:');
  db = opened.db;
  sqlite = opened.sqlite;
  runMigrations(db);
  seedContainers(db);
  seedDemoData(db);
  seedRbac(db);
  app = createApp(db);
  adminCookie = await login();

  productA = await createProduct('DS-A', '多图旗舰泵', 'Gallery Flagship Pump', { power: '210', head: '65' });
  productB = await createProduct('DS-B', '无主图回退泵', 'No Primary Image Pump', { power: '110' });
  productC = await createProduct('DS-C', '仅主图泵', 'Main Image Only Pump', { power: '90' });
  productD = await createProduct('DS-D', '无图占位泵', 'No Image Fallback Pump', { power: '50' });

  const mainA = '11111111-1111-4111-8111-111111111111.png';
  const mainC = '22222222-2222-4222-8222-222222222222.png';
  fs.writeFileSync(path.join(tmpDir, 'products', mainA), PNG_1PX);
  fs.writeFileSync(path.join(tmpDir, 'products', mainC), PNG_1PX);
  db.update(schema.products).set({ imagePath: mainA }).where(eq(schema.products.id, productA)).run();
  db.update(schema.products).set({ imagePath: mainC }).where(eq(schema.products.id, productC)).run();

  // 产品 A：主图 + 4 张有效图库图，中间穿插 GIF / 超大 / 私有 / 回收站 / 缺失 / 伪造 MIME。
  db.delete(schema.productImages).where(eq(schema.productImages.productId, productA)).run();
  attachImage(productA, 1, '正视图');
  attachImage(productA, 2, 'GIF 应跳过', { buffer: GIF_1PX, mimeType: 'image/gif' });
  const huge = Buffer.alloc(5 * 1024 * 1024 + 1);
  PNG_1PX.copy(huge, 0);
  attachImage(productA, 3, '超大应跳过', { buffer: huge, sizeBytes: huge.length });
  attachImage(productA, 4, '侧面细节');
  attachImage(productA, 5, '私有应跳过', { space: 'private' });
  attachImage(productA, 6, '回收站应跳过', { deleted: true });
  attachImage(productA, 7, '缺失文件应跳过', { buffer: null, storedName: '33333333-3333-4333-8333-333333333333.png' });
  attachImage(productA, 8, '接口特写');
  attachImage(productA, 9, '包装细节');
  attachImage(productA, 10, '伪造图片应跳过', { buffer: Buffer.from('not an image') });

  db.delete(schema.productImages).where(eq(schema.productImages.productId, productB)).run();
  attachImage(productB, 1, 'B 第一张回退主图');
  attachImage(productB, 2, 'B 接口图');
});

afterAll(async () => {
  await closePdfBrowser();
  sqlite.close();
  warnSpy.mockRestore();
  if (previousUploadDir === undefined) delete process.env.QW_UPLOAD_DIR;
  else process.env.QW_UPLOAD_DIR = previousUploadDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('T-06 规格书统一服务、多图聚合护栏与公开短链', () => {
  it('gallery=1 按 ids 顺序输出 1 主图+最多3缩略图，跳过非法图片并保留标题与无主图回退', async () => {
    const ids = [productB, productA, productC, productD].join(',');
    const res = await req(adminCookie, '/api/datasheets/preview?ids=' + ids + '&lang=en&brand=official&paper=Letter&title=2026+Selection&gallery=1');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('2026 Selection');
    expect(html).toContain('size: Letter');
    expect(html).toContain('class="media-thumbs"');
    expect(html).toContain('B 接口图');
    const firstCard = html.slice(html.indexOf('<article class="card">'), html.indexOf('<article class="card">', html.indexOf('<article class="card">') + 1));
    expect(firstCard).toContain('alt="No Primary Image Pump"');
    expect(firstCard).not.toContain('img-fallback');
    expect(html).toContain('正视图');
    expect(html).toContain('侧面细节');
    expect(html).toContain('接口特写');
    expect(html).not.toContain('包装细节');
    expect(html).not.toContain('GIF 应跳过');
    expect(html).not.toContain('超大应跳过');
    expect(html).not.toContain('私有应跳过');
    expect(html).not.toContain('回收站应跳过');
    expect(html).not.toContain('缺失文件应跳过');
    expect(html).not.toContain('伪造图片应跳过');
    expect((html.match(/data:image\/png;base64,/g) ?? [])).toHaveLength(7);
    expect((html.match(/class="media-thumbs"/g) ?? [])).toHaveLength(2);
    expect((html.match(/class="img-fallback"/g) ?? [])).toHaveLength(1);
    expect(html.indexOf('DS-B-2')).toBeLessThan(html.indexOf('DS-A-1'));
    expect(html.indexOf('DS-A-1')).toBeLessThan(html.indexOf('DS-C-3'));
    expect(html.indexOf('DS-C-3')).toBeLessThan(html.indexOf('DS-D-4'));
    expect(html).not.toContain('/api/product-images/');
    expect(html).not.toContain('unitCost');
    expect(html).not.toContain('costTiers');
    expect(html).toContain('height:112px');
    expect(html).toContain('height:46px');
    expect(html).toContain('break-inside:avoid');
    const warnings = warnSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(warnings).toContain('unsupported mime');
    expect(warnings).toContain('non-public space');
    expect(warnings).toContain('deleted drive file');
    expect(warnings).toContain('>5MB');
    expect(warnings).toContain('missing file');
    expect(warnings).toContain('invalid image content');
  });

  it('gallery=0 回退单图封面；A4 与 Letter 参数可切换', async () => {
    const res = await req(adminCookie, '/api/datasheets/preview?ids=' + [productB, productA, productC, productD].join(',') + '&lang=zh&brand=neutral&paper=A4&gallery=0');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('size: A4');
    expect(html).not.toContain('class="media-thumbs"');
    expect(html).not.toContain('正视图');
    expect(html).not.toContain('B 接口图');
    expect(html).toContain('专业制造合作伙伴');
    expect((html.match(/data:image\/png;base64,/g) ?? [])).toHaveLength(3);
    expect((html.match(/class="img-fallback"/g) ?? [])).toHaveLength(1);
  });

  it('v0.22.2 P2-7 英文规格书默认键标准英文标签，值与单位去重不重复拼接', () => {
    const html = renderDatasheetHtml({
      language: 'en',
      paper: 'A4',
      brand: 'neutral',
      gallery: false,
      company: { nameZh: '', nameEn: '', addressZh: '', addressEn: '', phone: '', email: '', website: '' },
      products: [{
        id: 1,
        sku: 'SPEC-EN-1',
        nameZh: '测试泵',
        nameEn: 'Spec Test Pump',
        descZh: '',
        descEn: 'English spec test',
        unit: 'SET',
        hsCode: '',
        moq: null,
        specs: {
          series: '3SP',
          powerSupply: 'DC',
          outlet: '25mm',
          power: '220V/50Hz',
          packagingSpeed: '120',
        },
        fields: [
          { key: 'series', label: '系列' },
          { key: 'powerSupply', label: '供电方式' },
          { key: 'outlet', label: '出水口', unit: 'mm' },
          { key: 'power', label: '功率', unit: 'V' },
          { key: 'packagingSpeed', label: '包装速度', unit: 'pcs/min' },
        ],
        imageDataUrl: null,
        galleryItems: [],
        categoryName: '',
      }],
    });
    expect(html).toContain('<span>Series</span><b>3SP</b>');
    expect(html).toContain('<span>Power Supply</span><b>DC</b>');
    expect(html).toContain('<span>Outlet</span><b>25mm</b>');
    expect(html).toContain('<span>Power</span><b>220V/50Hz</b>');
    expect(html).toContain('<span>Packaging Speed</span><b>120 pcs/min</b>');
    expect(html).not.toContain('220V/50Hz V');
    expect(html).not.toContain('25mm mm');
    expect(html).not.toContain('<span>powerSupply</span>');
    expect(html).not.toContain('供电方式');
    expect(html).not.toContain('包装速度');
  });

  it('规格书短链冻结多图 HTML，未登录可看下载条与 PDF；关闭下载只显示在线预览', async () => {
    const createdRes = await req(adminCookie, '/api/share-links', {
      method: 'POST',
      body: { docType: 'datasheet', productIds: [productA, productB], language: 'zh', brand: 'neutral', paper: 'Letter', title: '冻结规格书', gallery: true, allowDownload: true },
    });
    expect(createdRes.status, await createdRes.clone().text()).toBe(201);
    const created = ((await createdRes.json()) as { shareLink: { token: string } }).shareLink;
    const snapshot = sqlite.prepare('select snapshot_json from share_links where token = ?').get(created.token) as { snapshot_json: string };
    const stored = JSON.parse(snapshot.snapshot_json) as Record<string, unknown>;
    expect(stored).toMatchObject({ __html: true, title: '冻结规格书', productCount: 2, paper: 'Letter' });
    expect(typeof stored.html).toBe('string');

    const publicRes = await req(null, '/s/' + created.token);
    expect(publicRes.status).toBe(200);
    const firstHtml = await publicRes.text();
    expect(firstHtml).toContain('<div class="public-bar">');
    expect(firstHtml).toContain('产品技术规格书 · Technical Datasheet');
    expect(firstHtml).toContain('.public-bar .pb-title { font-weight: 700; color: #0f172a; white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis; }');
    expect(firstHtml).toContain('.public-bar > :last-child { flex: none; }');
    expect(firstHtml).toContain('共 2 款产品 · Letter');
    expect(firstHtml).toContain('href="/s/' + created.token + '/pdf"');
    expect(firstHtml).toContain('下载 PDF / Download');
    expect(firstHtml).toContain('data:image/png;base64,');
    expect(firstHtml).toContain('正视图');
    expect(firstHtml).toContain('侧面细节');
    expect(firstHtml).not.toContain('/api/product-images/');
    expect(firstHtml).toContain('@media print');

    const pdfRes = await req(null, '/s/' + created.token + '/pdf');
    expect(pdfRes.status, await pdfRes.clone().text()).toBe(200);
    expect(pdfRes.headers.get('content-type') ?? '').toContain('application/pdf');
    expect(Buffer.from(await pdfRes.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-');

    const viewOnlyRes = await req(adminCookie, '/api/share-links', {
      method: 'POST',
      body: { docType: 'datasheet', productIds: [productB], language: 'en', brand: 'official', paper: 'A4', gallery: false, allowDownload: false },
    });
    expect(viewOnlyRes.status).toBe(201);
    const viewOnly = ((await viewOnlyRes.json()) as { shareLink: { token: string } }).shareLink;
    const viewHtml = await (await req(null, '/s/' + viewOnly.token)).text();
    expect(viewHtml).toContain('在线预览 · 不提供下载 / View only');
    expect(viewHtml).not.toContain('href="/s/' + viewOnly.token + '/pdf"');
    expect(viewHtml).not.toContain('class="media-thumbs"');

    // 快照冻结：生成后修改图库，旧短链内容逐字节不变。
    db.delete(schema.productImages).where(eq(schema.productImages.productId, productA)).run();
    db.delete(schema.productImages).where(eq(schema.productImages.productId, productB)).run();
    expect(await (await req(null, '/s/' + created.token)).text()).toBe(firstHtml);
  });
});
