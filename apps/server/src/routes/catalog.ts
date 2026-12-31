import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asc, count, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { productCategories, products } from '../db/schema.js';
import { htmlToPdf } from '../documents/pdf.js';
import type { DatasheetSpecField } from '../documents/datasheet.js';
import { fail, nowIso, parseBody, parseId, parseJsonArray, requirePermission, type AppEnv } from '../lib/http.js';
import { buildDatasheetHtml } from '../services/datasheets.js';

const BASE_UPLOAD_DIR = process.env.QW_UPLOAD_DIR?.trim()
  ? path.resolve(process.env.QW_UPLOAD_DIR.trim())
  : fileURLToPath(new URL('../../../../data/uploads', import.meta.url));
const PRODUCT_IMAGE_DIR = path.join(BASE_UPLOAD_DIR, 'products');
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const categorySchema = z.object({
  name: z.string().trim().min(1, '品类名称必填').max(80),
  nameEn: z.string().trim().max(80).optional().default(''),
  defaultPackagingModel: z.enum(['carton_pack', 'multi_box', 'pallet_stack', 'roll_length']).optional().default('carton_pack'),
  specFields: z.array(z.object({
    key: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, '字段 key 需以字母开头，仅含字母数字下划线'),
    label: z.string().trim().min(1, '字段名称必填').max(60),
    unit: z.string().trim().max(20).optional().default(''),
  })).max(30).optional().default([]),
});

function categoryToJson(row: typeof productCategories.$inferSelect, productCount: number) {
  return {
    id: row.id,
    name: row.name,
    nameEn: row.nameEn,
    defaultPackagingModel: row.defaultPackagingModel,
    specFields: parseJsonArray<DatasheetSpecField>(row.specFieldsJson, []),
    productCount,
    createdAt: row.createdAt,
  };
}

function normalizeFields(fields: DatasheetSpecField[]): DatasheetSpecField[] {
  const seen = new Set<string>();
  return fields.map((f) => ({ key: f.key.trim(), label: f.label.trim(), unit: f.unit?.trim() ?? '' })).filter((f) => {
    if (seen.has(f.key)) throw new Error('DUPLICATE_FIELD_KEY');
    seen.add(f.key);
    return true;
  });
}

function looksLikeAllowedImage(buffer: Buffer): 'png' | 'jpeg' | 'webp' | null {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

function imageMimeByExt(file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

export function registerCatalogRoutes(app: Hono<AppEnv>, db: AppDb): void {
  // ---------------- 动态品类与规格模板 ----------------
  app.get('/api/product-categories', (c) => {
    const forbidden = requirePermission(c, 'products.view');
    if (forbidden) return forbidden;
    const rows = db.select().from(productCategories).orderBy(asc(productCategories.id)).all();
    const counts = new Map<number, number>();
    for (const p of db.select({ categoryId: products.categoryId }).from(products).all()) {
      if (p.categoryId !== null) counts.set(p.categoryId, (counts.get(p.categoryId) ?? 0) + 1);
    }
    return c.json({ categories: rows.map((r) => categoryToJson(r, counts.get(r.id) ?? 0)) });
  });

  app.post('/api/product-categories', async (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, categorySchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    let fields: DatasheetSpecField[];
    try { fields = normalizeFields(data.specFields); } catch { return fail(c, 400, 'DUPLICATE_FIELD_KEY', '规格字段 key 不能重复'); }
    const now = nowIso();
    const created = db
      .insert(productCategories)
      .values({ name: data.name, nameEn: data.nameEn, defaultPackagingModel: data.defaultPackagingModel, specFieldsJson: JSON.stringify(fields), createdAt: now, updatedAt: now })
      .returning()
      .get();
    return c.json({ category: categoryToJson(created, 0) }, 201);
  });

  app.put('/api/product-categories/:id', async (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '品类 ID 不合法');
    const existing = db.select().from(productCategories).where(eq(productCategories.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '品类不存在');
    const parsed = await parseBody(c, categorySchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    let fields: DatasheetSpecField[];
    try { fields = normalizeFields(data.specFields); } catch { return fail(c, 400, 'DUPLICATE_FIELD_KEY', '规格字段 key 不能重复'); }
    const updated = db
      .update(productCategories)
      .set({ name: data.name, nameEn: data.nameEn, defaultPackagingModel: data.defaultPackagingModel, specFieldsJson: JSON.stringify(fields), updatedAt: nowIso() })
      .where(eq(productCategories.id, id))
      .returning()
      .get();
    const used = db.select({ n: count() }).from(products).where(eq(products.categoryId, id)).get()?.n ?? 0;
    return c.json({ category: categoryToJson(updated, used) });
  });

  app.delete('/api/product-categories/:id', (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '品类 ID 不合法');
    const existing = db.select().from(productCategories).where(eq(productCategories.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '品类不存在');
    const used = db.select({ n: count() }).from(products).where(eq(products.categoryId, id)).get()?.n ?? 0;
    if (used > 0) return fail(c, 409, 'CATEGORY_IN_USE', '仍有 ' + used + ' 个产品使用该品类，请先调整产品品类');
    db.delete(productCategories).where(eq(productCategories.id, id)).run();
    return c.json({ ok: true });
  });

  // ---------------- 产品图片（≤5MB，PNG / JPEG / WebP 真实内容校验） ----------------
  app.post('/api/products/:id/image', async (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '产品 ID 不合法');
    const product = db.select().from(products).where(eq(products.id, id)).get();
    if (!product) return fail(c, 404, 'NOT_FOUND', '产品不存在');
    let body: Record<string, unknown>;
    try { body = await c.req.parseBody(); } catch { return fail(c, 400, 'INVALID_FORM', '上传表单解析失败'); }
    const raw = body.file;
    if (!raw || typeof raw === 'string' || Array.isArray(raw) || typeof (raw as { arrayBuffer?: unknown }).arrayBuffer !== 'function') {
      return fail(c, 400, 'NO_FILE', '请选择产品图片');
    }
    const file = raw as File;
    if (file.size <= 0) return fail(c, 400, 'EMPTY_FILE', '不能上传空文件');
    if (file.size > MAX_IMAGE_BYTES) return fail(c, 400, 'FILE_TOO_LARGE', '产品图片不能超过 5MB');
    const buffer = Buffer.from(await file.arrayBuffer());
    const kind = looksLikeAllowedImage(buffer);
    if (!kind) return fail(c, 400, 'INVALID_IMAGE', '仅支持真实的 PNG / JPEG / WebP 图片');
    fs.mkdirSync(PRODUCT_IMAGE_DIR, { recursive: true });
    const ext = kind === 'jpeg' ? '.jpg' : '.' + kind;
    const storedName = randomUUID() + ext;
    fs.writeFileSync(path.join(PRODUCT_IMAGE_DIR, storedName), buffer);
    if (product.imagePath && /^[a-f0-9-]+\.(png|jpg|jpeg|webp)$/i.test(product.imagePath)) {
      try { fs.unlinkSync(path.join(PRODUCT_IMAGE_DIR, product.imagePath)); } catch { /* ignore */ }
    }
    db.update(products).set({ imagePath: storedName, updatedAt: nowIso() }).where(eq(products.id, id)).run();
    return c.json({ imagePath: storedName });
  });

  app.delete('/api/products/:id/image', (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '产品 ID 不合法');
    const product = db.select().from(products).where(eq(products.id, id)).get();
    if (!product) return fail(c, 404, 'NOT_FOUND', '产品不存在');
    if (product.imagePath && /^[a-f0-9-]+\.(png|jpg|jpeg|webp)$/i.test(product.imagePath)) {
      try { fs.unlinkSync(path.join(PRODUCT_IMAGE_DIR, product.imagePath)); } catch { /* ignore */ }
    }
    db.update(products).set({ imagePath: null, updatedAt: nowIso() }).where(eq(products.id, id)).run();
    return c.json({ ok: true });
  });

  app.get('/uploads/products/:name', (c) => {
    const name = c.req.param('name');
    if (!/^[a-f0-9-]+\.(png|jpg|jpeg|webp)$/i.test(name)) return fail(c, 404, 'NOT_FOUND', '图片不存在');
    const filePath = path.join(PRODUCT_IMAGE_DIR, name);
    if (!fs.existsSync(filePath)) return fail(c, 404, 'NOT_FOUND', '图片不存在');
    c.header('Content-Type', imageMimeByExt(name));
    c.header('Cache-Control', 'public, max-age=86400');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(new Uint8Array(fs.readFileSync(filePath)), 200);
  });

  // ---------------- 产品规格书（HTML / PDF） ----------------
  function buildDatasheet(query: { ids?: string; lang?: string; brand?: string; paper?: string; title?: string; gallery?: string }) {
    const ids = (query.ids ?? '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0).slice(0, 60);
    return buildDatasheetHtml(db, {
      ids,
      lang: query.lang,
      brand: query.brand,
      paper: query.paper,
      title: query.title?.trim() || undefined,
      gallery: query.gallery !== '0',
    });
  }

  app.get('/api/datasheets/preview', (c) => {
    const forbidden = requirePermission(c, 'products.view');
    if (forbidden) return forbidden;
    return c.html(buildDatasheet({ ids: c.req.query('ids'), lang: c.req.query('lang'), brand: c.req.query('brand'), paper: c.req.query('paper'), title: c.req.query('title'), gallery: c.req.query('gallery') }));
  });

  app.get('/api/datasheets/pdf', async (c) => {
    const forbidden = requirePermission(c, 'products.view');
    if (forbidden) return forbidden;
    try {
      const pdf = await htmlToPdf(buildDatasheet({ ids: c.req.query('ids'), lang: c.req.query('lang'), brand: c.req.query('brand'), paper: c.req.query('paper'), title: c.req.query('title'), gallery: c.req.query('gallery') }));
      c.header('Content-Type', 'application/pdf');
      c.header('Content-Disposition', 'attachment; filename="datasheet-' + new Date().toISOString().slice(0, 10) + '.pdf"');
      c.header('Cache-Control', 'no-store');
      return c.body(new Uint8Array(pdf), 200);
    } catch (error) {
      console.error('[qw-server] datasheet PDF failed:', error);
      return fail(c, 500, 'PDF_FAILED', '规格书 PDF 生成失败');
    }
  });
}

