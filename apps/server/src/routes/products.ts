import { EngineError, packagingUnitsForQty, type PackagingModel, type PackagingSpec } from '@qw/core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, inArray, isNull, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { driveFiles, productCategories, productImages, products, productVariants, quoteItems, stagingItems, supplierPrices, suppliers, type ProductRow, type SupplierPriceRow } from '../db/schema.js';
import { fail, hasPermission, nowIso, parseBody, parseId, requirePermission, type AppEnv } from '../lib/http.js';
import { specForProduct } from '../services/packaging.js';
import { parseSpecs } from '../services/quotes.js';
import { csvCell } from '../lib/csv.js';
import { writeAudit } from '../services/audit.js';

const DRIVE_UPLOAD_DIR = process.env.QW_UPLOAD_DIR?.trim()
  ? path.resolve(process.env.QW_UPLOAD_DIR.trim())
  : fileURLToPath(new URL('../../../../data/uploads', import.meta.url));

const specsSchema = z.record(z.string(), z.union([z.string(), z.number()]));

const costTierInputSchema = z.object({
  supplierId: z.number().int().positive().nullable().optional(),
  minQty: z.number().finite().positive('起订量 must > 0'),
  unitPrice: z.number().finite().nonnegative('底价不能为负数'),
  quoteDate: z.string().trim().min(1, '报价日期必填').max(30),
  remark: z.string().trim().max(300).optional().default(''),
});

const optionalPositive = z.number().finite().positive('必须大于 0').nullable().optional();

export const productSchema = z.object({
  sku: z.string().trim().min(1, 'SKU 必填').max(80),
  categoryId: z.number().int().positive().nullable().optional(),
  nameZh: z.string().trim().min(1, '中文品名必填').max(200),
  nameEn: z.string().trim().max(200).optional().default(''),
  descZh: z.string().trim().max(2000).optional().default(''),
  descEn: z.string().trim().max(2000).optional().default(''),
  specs: specsSchema.optional(),
  unit: z.string().trim().min(1).max(20).optional().default('SET'),
  hsCode: z.string().trim().max(40).optional().default(''),
  moq: z.number().finite().nonnegative().nullable().optional(),
  cartonLCm: optionalPositive,
  cartonWCm: optionalPositive,
  cartonHCm: optionalPositive,
  pcsPerCarton: optionalPositive,
  grossWeightKg: optionalPositive,
  netWeightKg: optionalPositive,
  packagingModel: z.enum(['carton_pack', 'multi_box', 'pallet_stack', 'roll_length']).optional().default('carton_pack'),
  packaging: z.record(z.string(), z.unknown()).optional().default({}),
  packagingVerified: z.boolean().optional(),
  stackable: z.boolean().optional().default(true),
  maxLayers: z.number().int().positive().nullable().optional(),
  active: z.boolean().optional().default(true),
  costTiers: z.array(costTierInputSchema).max(50).optional().default([]),
});

export type ProductInput = z.infer<typeof productSchema>;

function parseTier(row: SupplierPriceRow) {
  return { id: row.id, supplierId: row.supplierId, minQty: row.minQty, unitPrice: row.unitPrice, quoteDate: row.quoteDate, remark: row.remark };
}

function productToJson(row: ProductRow, costTiers: ReturnType<typeof parseTier>[] | null) {
  return {
    id: row.id,
    categoryId: row.categoryId,
    sku: row.sku,
    nameZh: row.nameZh,
    nameEn: row.nameEn,
    descZh: row.descZh,
    descEn: row.descEn,
    specs: parseSpecs(row.specsJson),
    unit: row.unit,
    imagePath: row.imagePath,
    hsCode: row.hsCode,
    moq: row.moq,
    cartonLCm: row.cartonLCm,
    cartonWCm: row.cartonWCm,
    cartonHCm: row.cartonHCm,
    pcsPerCarton: row.pcsPerCarton,
    grossWeightKg: row.grossWeightKg,
    netWeightKg: row.netWeightKg,
    packagingModel: row.packagingModel,
    packaging: specForProduct(row),
    packagingVerified: row.packagingVerified,
    packagingVerifiedAt: row.packagingVerifiedAt,
    stackable: row.stackable,
    maxLayers: row.maxLayers,
    active: row.active,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(costTiers !== null ? { costTiers } : {}),
  };
}

/** 组织并校验包装规格；纸箱装完全留空时允许暂存（后续再补），其余情况必须是合法包装。 */
export function buildPackaging(data: ProductInput): { spec: PackagingSpec; json: string } {
  const model: PackagingModel = data.packagingModel;
  if (model === 'carton_pack') {
    const spec: PackagingSpec = {
      model,
      lengthCm: data.cartonLCm ?? undefined,
      widthCm: data.cartonWCm ?? undefined,
      heightCm: data.cartonHCm ?? undefined,
      pcsPerCarton: data.pcsPerCarton ?? undefined,
      grossWeightKg: data.grossWeightKg ?? undefined,
      netWeightKg: data.netWeightKg ?? undefined,
    };
    const hasAny = [data.cartonLCm, data.cartonWCm, data.cartonHCm, data.pcsPerCarton, data.grossWeightKg].some(
      (v) => v !== null && v !== undefined,
    );
    if (hasAny) packagingUnitsForQty(spec, 1);
    return { spec, json: '{}' };
  }
  const spec = { ...(data.packaging as Record<string, unknown>), model } as PackagingSpec;
  packagingUnitsForQty(spec, 1);
  return { spec, json: JSON.stringify(spec) };
}

export function productFields(
  data: ProductInput,
  spec: PackagingSpec,
  packagingJson: string,
  verified: { packagingVerified: boolean; packagingVerifiedAt: string | null; packagingVerifiedBy: number | null },
) {
  const specs = Object.fromEntries(Object.entries(data.specs ?? {}).map(([k, v]) => [k, String(v).trim().slice(0, 300)]));
  const isCarton = data.packagingModel === 'carton_pack';
  return {
    sku: data.sku,
    nameZh: data.nameZh,
    nameEn: data.nameEn,
    descZh: data.descZh,
    descEn: data.descEn,
    specsJson: JSON.stringify(specs),
    categoryId: data.categoryId ?? null,
    unit: data.unit,
    hsCode: data.hsCode,
    moq: data.moq ?? null,
    cartonLCm: isCarton ? (data.cartonLCm ?? null) : null,
    cartonWCm: isCarton ? (data.cartonWCm ?? null) : null,
    cartonHCm: isCarton ? (data.cartonHCm ?? null) : null,
    pcsPerCarton: isCarton ? (data.pcsPerCarton ?? null) : null,
    grossWeightKg: isCarton ? (data.grossWeightKg ?? null) : null,
    netWeightKg: isCarton ? (data.netWeightKg ?? null) : null,
    packagingModel: data.packagingModel,
    packagingJson,
    packagingVerified: verified.packagingVerified,
    packagingVerifiedAt: verified.packagingVerifiedAt,
    packagingVerifiedBy: verified.packagingVerifiedBy,
    stackable: data.stackable,
    maxLayers: data.maxLayers ?? null,
    active: data.active,
  };
  void spec;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

const variantSchema = z.object({
  sku: z.string().trim().min(1, '变体 SKU 必填').max(80),
  nameZh: z.string().trim().max(200).optional().default(''),
  nameEn: z.string().trim().max(200).optional().default(''),
  specs: specsSchema.optional().default({}),
  unit: z.string().trim().max(20).optional().default('SET'),
  moq: z.number().finite().nonnegative().nullable().optional(),
  unitCost: z.number().finite().nonnegative('采购底价不能为负数').nullable().optional(),
  defaultPrice: z.number().finite().nonnegative('参考售价不能为负数').nullable().optional(),
  defaultCurrency: z
    .union([z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, '参考币种为 3 位大写字母'), z.literal(''), z.null()])
    .optional()
    .transform((value) => (value ? value : null)),
  active: z.boolean().optional().default(true),
});

function variantToJson(row: typeof productVariants.$inferSelect, canSeeCost: boolean) {
  return {
    id: row.id,
    productId: row.productId,
    sku: row.sku,
    nameZh: row.nameZh,
    nameEn: row.nameEn,
    specs: parseSpecs(row.specsJson),
    unit: row.unit,
    moq: row.moq,
    defaultPrice: row.defaultPrice,
    defaultCurrency: row.defaultCurrency,
    ...(canSeeCost ? { unitCost: row.unitCost } : {}),
    active: row.active,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function registerProductRoutes(app: Hono<AppEnv>, db: AppDb): void {
  app.get('/api/products', (c) => {
    const forbidden = requirePermission(c, 'products.view');
    if (forbidden) return forbidden;
    const admin = hasPermission(c.get('user'), 'quotes.cost.view') || hasPermission(c.get('user'), 'products.manage');
    const rows = db.select().from(products).orderBy(asc(products.id)).all();
    const withVariants = c.req.query('withVariants') === '1';
    let tiersByProduct = new Map<number, ReturnType<typeof parseTier>[]>();
    if (admin) {
      const priceRows = db
        .select()
        .from(supplierPrices)
        .where(eq(supplierPrices.active, true))
        .orderBy(asc(supplierPrices.productId), asc(supplierPrices.minQty), desc(supplierPrices.quoteDate))
        .all();
      tiersByProduct = new Map();
      for (const row of priceRows) {
        const list = tiersByProduct.get(row.productId) ?? [];
        list.push(parseTier(row));
        tiersByProduct.set(row.productId, list);
      }
    }
    const variantsByProduct = new Map<number, ReturnType<typeof variantToJson>[]>();
    if (withVariants) {
      const variantRows = db
        .select()
        .from(productVariants)
        .where(eq(productVariants.active, true))
        .orderBy(asc(productVariants.productId), asc(productVariants.id))
        .all();
      for (const variant of variantRows) {
        const list = variantsByProduct.get(variant.productId) ?? [];
        list.push(variantToJson(variant, admin));
        variantsByProduct.set(variant.productId, list);
      }
    }
    return c.json({
      products: rows.map((row) => ({
        ...productToJson(row, admin ? (tiersByProduct.get(row.id) ?? []) : null),
        ...(withVariants ? { variants: variantsByProduct.get(row.id) ?? [] } : {}),
      })),
    });
  });

  app.post('/api/products', async (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, productSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const user = c.get('user');

    const existing = db.select({ id: products.id }).from(products).where(eq(products.sku, data.sku)).get();
    if (existing) return fail(c, 409, 'SKU_EXISTS', `SKU「${data.sku}」已存在`);
    if (data.categoryId) {
      const category = db.select({ id: productCategories.id }).from(productCategories).where(eq(productCategories.id, data.categoryId)).get();
      if (!category) return fail(c, 404, 'CATEGORY_NOT_FOUND', '产品品类不存在');
    }
    const supplierIds = [...new Set(data.costTiers.map((t) => t.supplierId).filter((x): x is number => typeof x === 'number'))];
    if (supplierIds.length > 0) {
      const found = db.select({ id: suppliers.id }).from(suppliers).where(inArray(suppliers.id, supplierIds)).all();
      if (found.length !== supplierIds.length) return fail(c, 400, 'SUPPLIER_NOT_FOUND', '底价档位关联的供应商不存在');
    }

    let packaging;
    try {
      packaging = buildPackaging(data);
    } catch (error) {
      if (error instanceof EngineError) return fail(c, 400, error.code, error.message);
      throw error;
    }
    const now = nowIso();
    const verified = data.packagingVerified === true;
    const verifiedFields = {
      packagingVerified: verified,
      packagingVerifiedAt: verified ? now : null,
      packagingVerifiedBy: verified ? user.id : null,
    };
    const createdId = db.transaction((tx) => {
      const inserted = tx
        .insert(products)
        .values({ ...productFields(data, packaging.spec, packaging.json, verifiedFields), createdAt: now, updatedAt: now })
        .returning()
        .get();
      for (const tier of data.costTiers) {
        tx.insert(supplierPrices)
          .values({
            productId: inserted.id,
            supplierId: tier.supplierId ?? null,
            currency: 'CNY',
            unitPrice: tier.unitPrice,
            minQty: tier.minQty,
            quoteDate: tier.quoteDate,
            remark: tier.remark,
            active: true,
          })
          .run();
      }
      return inserted.id;
    });

    const row = db.select().from(products).where(eq(products.id, createdId)).get()!;
    const tiers = db
      .select()
      .from(supplierPrices)
      .where(eq(supplierPrices.productId, createdId))
      .orderBy(asc(supplierPrices.minQty), desc(supplierPrices.quoteDate))
      .all()
      .map(parseTier);
    return c.json({ product: productToJson(row, tiers) }, 201);
  });

  app.put('/api/products/:id', async (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '产品 ID 不合法');
    const existing = db.select().from(products).where(eq(products.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '产品不存在');

    const parsed = await parseBody(c, productSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const user = c.get('user');

    const conflict = db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.sku, data.sku), ne(products.id, id)))
      .get();
    if (conflict) return fail(c, 409, 'SKU_EXISTS', `SKU「${data.sku}」已被其他产品使用`);
    if (data.categoryId) {
      const category = db.select({ id: productCategories.id }).from(productCategories).where(eq(productCategories.id, data.categoryId)).get();
      if (!category) return fail(c, 404, 'CATEGORY_NOT_FOUND', '产品品类不存在');
    }
    const supplierIds = [...new Set(data.costTiers.map((t) => t.supplierId).filter((x): x is number => typeof x === 'number'))];
    if (supplierIds.length > 0) {
      const found = db.select({ id: suppliers.id }).from(suppliers).where(inArray(suppliers.id, supplierIds)).all();
      if (found.length !== supplierIds.length) return fail(c, 400, 'SUPPLIER_NOT_FOUND', '底价档位关联的供应商不存在');
    }

    let packaging;
    try {
      packaging = buildPackaging(data);
    } catch (error) {
      if (error instanceof EngineError) return fail(c, 400, error.code, error.message);
      throw error;
    }
    const now = nowIso();
    const packagingChanged =
      existing.packagingModel !== data.packagingModel ||
      JSON.stringify(specForProduct(existing)) !== JSON.stringify(packaging.spec);
    let verified: boolean;
    if (packagingChanged) {
      verified = data.packagingVerified === true;
    } else {
      verified = data.packagingVerified !== undefined ? data.packagingVerified : existing.packagingVerified;
    }
    const verifiedFields = {
      packagingVerified: verified,
      packagingVerifiedAt: verified
        ? !existing.packagingVerified || packagingChanged
          ? now
          : existing.packagingVerifiedAt
        : null,
      packagingVerifiedBy: verified
        ? !existing.packagingVerified || packagingChanged
          ? user.id
          : existing.packagingVerifiedBy
        : null,
    };

    db.transaction((tx) => {
      tx.update(products)
        .set({ ...productFields(data, packaging.spec, packaging.json, verifiedFields), updatedAt: now })
        .where(eq(products.id, id))
        .run();
      // 旧档位保留为历史（active=false），新档位作为当前生效档位写入，便于调价历史追溯
      tx.update(supplierPrices).set({ active: false }).where(eq(supplierPrices.productId, id)).run();
      for (const tier of data.costTiers) {
        tx.insert(supplierPrices)
          .values({
            productId: id,
            supplierId: tier.supplierId ?? null,
            currency: 'CNY',
            unitPrice: tier.unitPrice,
            minQty: tier.minQty,
            quoteDate: tier.quoteDate,
            remark: tier.remark,
            active: true,
          })
          .run();
      }
    });

    const row = db.select().from(products).where(eq(products.id, id)).get()!;
    const tiers = db
      .select()
      .from(supplierPrices)
      .where(eq(supplierPrices.productId, id))
      .orderBy(asc(supplierPrices.minQty), desc(supplierPrices.quoteDate))
      .all()
      .map(parseTier);
    return c.json({ product: productToJson(row, tiers) });
  });

  app.delete('/api/products/:id', (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '产品 ID 不合法');
    const existing = db.select().from(products).where(eq(products.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '产品不存在');
    const referenced = db.select({ id: quoteItems.id }).from(quoteItems).where(eq(quoteItems.productId, id)).limit(1).get();
    if (referenced) {
      db.update(products).set({ active: false, updatedAt: nowIso() }).where(eq(products.id, id)).run();
      return c.json({ ok: true, deactivated: true });
    }
    db.delete(products).where(eq(products.id, id)).run();
    return c.json({ ok: true, deleted: true });
  });

  app.post('/api/products/:id/packing-verification', async (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '产品 ID 不合法');
    const existing = db.select().from(products).where(eq(products.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '产品不存在');
    const parsed = await parseBody(c, z.object({ verified: z.boolean() }));
    if (!parsed.ok) return parsed.response;
    const user = c.get('user');
    const now = nowIso();
    const verified = parsed.data.verified;
    db.update(products).set({ packagingVerified: verified, packagingVerifiedAt: verified ? now : null, packagingVerifiedBy: verified ? user.id : null, updatedAt: now }).where(eq(products.id, id)).run();
    writeAudit(db, user.id, 'PACKING_VERIFICATION', 'product', id, { verified });
    const row = db.select().from(products).where(eq(products.id, id)).get()!;
    const tiers = db.select().from(supplierPrices).where(and(eq(supplierPrices.productId, id), eq(supplierPrices.active, true))).all().map(parseTier);
    return c.json({ product: productToJson(row, tiers), packagingVerified: row.packagingVerified, packagingVerifiedAt: row.packagingVerifiedAt });
  });

  // ---- 产品 CSV 导出 / 导入（只含主数据，不含采购底价） ----
  app.get('/api/products/export', (c) => {
    const forbidden = requirePermission(c, 'products.view');
    if (forbidden) return forbidden;
    const cats = new Map(db.select().from(productCategories).all().map((cat) => [cat.id, cat.name]));
    const headers = ['sku', 'nameZh', 'nameEn', 'descZh', 'descEn', 'category', 'unit', 'hsCode', 'moq', 'packagingModel', 'cartonLCm', 'cartonWCm', 'cartonHCm', 'pcsPerCarton', 'grossWeightKg', 'netWeightKg', 'specsJson', 'packagingJson', 'active'];
    const lines: string[] = [headers.join(',')];
    const rows = db.select().from(products).orderBy(asc(products.id)).all();
    for (const row of rows) {
      const values: unknown[] = [
        row.sku, row.nameZh, row.nameEn, row.descZh, row.descEn, row.categoryId ? (cats.get(row.categoryId) ?? '') : '', row.unit, row.hsCode, row.moq,
        row.packagingModel, row.cartonLCm, row.cartonWCm, row.cartonHCm, row.pcsPerCarton, row.grossWeightKg, row.netWeightKg,
        row.specsJson, row.packagingJson, row.active ? 'true' : 'false',
      ];
      lines.push(values.map(csvCell).join(','));
    }
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', 'attachment; filename="products-' + new Date().toISOString().slice(0, 10) + '.csv"');
    return c.body('\uFEFF' + lines.join('\r\n') + '\r\n', 200);
  });

  app.post('/api/products/import', async (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    let body: Record<string, unknown>;
    try { body = await c.req.parseBody(); } catch { return fail(c, 400, 'INVALID_FORM', '导入表单解析失败'); }
    const raw = body.file;
    if (!raw || typeof raw === 'string' || Array.isArray(raw) || typeof (raw as { text?: unknown }).text !== 'function') return fail(c, 400, 'NO_FILE', '请选择 CSV 文件');
    const file = raw as File;
    if (file.size > 5 * 1024 * 1024) return fail(c, 400, 'FILE_TOO_LARGE', 'CSV 文件不能超过 5MB');
    const rows = parseCsv(await file.text());
    if (rows.length < 2) return fail(c, 400, 'EMPTY_CSV', 'CSV 至少需要表头和一行产品数据');
    const headers = rows[0]!.map((h) => h.trim());
    const col = (name: string) => headers.indexOf(name);
    if (col('sku') < 0 || col('nameZh') < 0) return fail(c, 400, 'INVALID_HEADER', 'CSV 必须包含 sku 与 nameZh 列');
    const cats = db.select().from(productCategories).all();
    const findCat = (name: string) => cats.find((cat) => cat.name.toLowerCase() === name.toLowerCase() || (cat.nameEn && cat.nameEn.toLowerCase() === name.toLowerCase()));
    let created = 0;
    let updated = 0;
    const errors: { row: number; sku: string; message: string }[] = [];
    for (let i = 1; i < rows.length; i += 1) {
      const row = rows[i]!;
      const get = (name: string) => { const idx = col(name); return idx >= 0 ? (row[idx] ?? '').trim() : ''; };
      const sku = get('sku');
      const numOrNull = (name: string) => { const v = get(name); if (v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : Number.NaN; };
      try {
        if (!sku) throw new Error('sku 不能为空');
        const categoryName = get('category');
        const cat = categoryName ? findCat(categoryName) : undefined;
        if (categoryName && !cat) throw new Error('品类不存在：' + categoryName);
        let specs: Record<string, string> = {};
        const specsText = get('specsJson');
        if (specsText) {
          const parsedSpecs = JSON.parse(specsText) as unknown;
          if (!parsedSpecs || typeof parsedSpecs !== 'object' || Array.isArray(parsedSpecs)) throw new Error('specsJson 需为 JSON 对象');
          specs = Object.fromEntries(Object.entries(parsedSpecs as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]));
        }
        const packagingModel = (get('packagingModel') || 'carton_pack') as ProductInput['packagingModel'];
        if (!['carton_pack', 'multi_box', 'pallet_stack', 'roll_length'].includes(packagingModel)) throw new Error('packagingModel 不合法：' + packagingModel);
        let packaging: Record<string, unknown> = {};
        const pkgText = get('packagingJson');
        if (pkgText) {
          const parsedPkg = JSON.parse(pkgText) as unknown;
          if (!parsedPkg || typeof parsedPkg !== 'object' || Array.isArray(parsedPkg)) throw new Error('packagingJson 需为 JSON 对象');
          packaging = parsedPkg as Record<string, unknown>;
        }
        const activeText = get('active').toLowerCase();
        const candidate = {
          sku, categoryId: cat?.id ?? null, nameZh: get('nameZh'), nameEn: get('nameEn'), descZh: get('descZh'), descEn: get('descEn'),
          specs, unit: get('unit') || 'SET', hsCode: get('hsCode'), moq: numOrNull('moq'),
          packagingModel, packaging,
          cartonLCm: numOrNull('cartonLCm'), cartonWCm: numOrNull('cartonWCm'), cartonHCm: numOrNull('cartonHCm'),
          pcsPerCarton: numOrNull('pcsPerCarton'), grossWeightKg: numOrNull('grossWeightKg'), netWeightKg: numOrNull('netWeightKg'),
          active: activeText === '' ? true : !/^(false|0|no|否)$/i.test(activeText),
        };
        if (Object.values(candidate).some((v) => typeof v === 'number' && Number.isNaN(v))) throw new Error('数量 / 尺寸 / 重量字段必须为有效数字');
        const parsed = productSchema.safeParse(candidate);
        if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '字段校验失败');
        const data = parsed.data;
        const built = buildPackaging(data);
        const existing = db.select().from(products).where(eq(products.sku, sku)).get();
        if (existing) {
          const changed = existing.packagingModel !== data.packagingModel || JSON.stringify(specForProduct(existing)) !== JSON.stringify(built.spec);
          const verified = changed ? false : existing.packagingVerified;
          db.update(products).set({
            ...productFields(data, built.spec, built.json, {
              packagingVerified: verified,
              packagingVerifiedAt: changed ? null : existing.packagingVerifiedAt,
              packagingVerifiedBy: changed ? null : existing.packagingVerifiedBy,
            }),
            updatedAt: nowIso(),
          }).where(eq(products.id, existing.id)).run();
          updated += 1;
        } else {
          const now = nowIso();
          db.insert(products).values({
            ...productFields(data, built.spec, built.json, { packagingVerified: false, packagingVerifiedAt: null, packagingVerifiedBy: null }),
            createdAt: now, updatedAt: now,
          }).run();
          created += 1;
        }
      } catch (error) {
        errors.push({ row: i + 1, sku, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return c.json({ total: rows.length - 1, created, updated, failed: errors.length, errors: errors.slice(0, 100) });
  });

  // ---- SKU 规格变体 ----
  app.get('/api/products/:id/variants', (c) => {
    const forbidden = requirePermission(c, 'products.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '产品 ID 不合法');
    const canSeeCost = hasPermission(c.get('user'), 'quotes.cost.view') || hasPermission(c.get('user'), 'products.manage');
    const rows = db.select().from(productVariants).where(eq(productVariants.productId, id)).orderBy(asc(productVariants.id)).all();
    return c.json({ variants: rows.map((row) => variantToJson(row, canSeeCost)) });
  });

  app.post('/api/products/:id/variants', async (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '产品 ID 不合法');
    if (!db.select({ id: products.id }).from(products).where(eq(products.id, id)).get()) return fail(c, 404, 'NOT_FOUND', '产品不存在');
    const parsed = await parseBody(c, variantSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    if (db.select({ id: productVariants.id }).from(productVariants).where(eq(productVariants.sku, data.sku)).get() || db.select({ id: products.id }).from(products).where(eq(products.sku, data.sku)).get()) {
      return fail(c, 409, 'SKU_EXISTS', 'SKU「' + data.sku + '」已存在');
    }
    const specs = Object.fromEntries(Object.entries(data.specs).map(([k, v]) => [k, String(v).trim().slice(0, 300)]));
    const now = nowIso();
    const canSeeCost = hasPermission(c.get('user'), 'quotes.cost.view') || hasPermission(c.get('user'), 'products.manage');
    const row = db
      .insert(productVariants)
      .values({
        productId: id,
        sku: data.sku,
        nameZh: data.nameZh,
        nameEn: data.nameEn,
        specsJson: JSON.stringify(specs),
        unit: data.unit,
        moq: data.moq ?? null,
        unitCost: canSeeCost ? (data.unitCost ?? null) : null,
        defaultPrice: data.defaultPrice ?? null,
        defaultCurrency: data.defaultCurrency ?? null,
        active: data.active,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    return c.json({ variant: variantToJson(row, canSeeCost) }, 201);
  });

  app.put('/api/products/:id/variants/:variantId', async (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    const variantId = parseId(c.req.param('variantId'));
    if (id === null || variantId === null) return fail(c, 400, 'INVALID_ID', 'ID 不合法');
    const existing = db.select().from(productVariants).where(and(eq(productVariants.id, variantId), eq(productVariants.productId, id))).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '规格变体不存在');
    const parsed = await parseBody(c, variantSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const skuConflict = db.select({ id: productVariants.id }).from(productVariants).where(and(eq(productVariants.sku, data.sku), ne(productVariants.id, variantId))).get();
    const prodConflict = db.select({ id: products.id }).from(products).where(eq(products.sku, data.sku)).get();
    if (skuConflict || prodConflict) return fail(c, 409, 'SKU_EXISTS', 'SKU「' + data.sku + '」已存在');
    const specs = Object.fromEntries(Object.entries(data.specs).map(([k, v]) => [k, String(v).trim().slice(0, 300)]));
    const canSeeCost = hasPermission(c.get('user'), 'quotes.cost.view') || hasPermission(c.get('user'), 'products.manage');
    const row = db
      .update(productVariants)
      .set({
        sku: data.sku,
        nameZh: data.nameZh,
        nameEn: data.nameEn,
        specsJson: JSON.stringify(specs),
        unit: data.unit,
        moq: data.moq ?? null,
        ...(canSeeCost && data.unitCost !== undefined ? { unitCost: data.unitCost } : {}),
        ...(data.defaultPrice !== undefined ? { defaultPrice: data.defaultPrice } : {}),
        ...(data.defaultCurrency !== undefined ? { defaultCurrency: data.defaultCurrency } : {}),
        active: data.active,
        updatedAt: nowIso(),
      })
      .where(eq(productVariants.id, variantId))
      .returning()
      .get();
    return c.json({ variant: variantToJson(row, canSeeCost) });
  });

  app.delete('/api/products/:id/variants/:variantId', (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    const variantId = parseId(c.req.param('variantId'));
    if (id === null || variantId === null) return fail(c, 400, 'INVALID_ID', 'ID 不合法');
    const existing = db.select().from(productVariants).where(and(eq(productVariants.id, variantId), eq(productVariants.productId, id))).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '规格变体不存在');
    const result = db.transaction((tx) => {
      const referenced = tx
        .select({ id: quoteItems.id })
        .from(quoteItems)
        .where(eq(quoteItems.variantId, variantId))
        .limit(1)
        .get();
      if (referenced) {
        tx.update(productVariants).set({ active: false, updatedAt: nowIso() }).where(eq(productVariants.id, variantId)).run();
        return { ok: true, deactivated: true, softDeleted: true } as const;
      }
      // 0019 对 staging_items.variant_id 落库为 NO ACTION；硬删变体前在同一事务内先清理暂存栏引用。
      tx.delete(stagingItems).where(eq(stagingItems.variantId, variantId)).run();
      tx.delete(productVariants).where(eq(productVariants.id, variantId)).run();
      return { ok: true, deleted: true } as const;
    });
    return c.json(result);
  });

  // ---- 产品多图图库（引用云盘公共空间图片） ----
  app.get('/api/products/drive-images', (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const rows = db.select({ id: driveFiles.id, name: driveFiles.name, mimeType: driveFiles.mimeType, sizeBytes: driveFiles.sizeBytes })
      .from(driveFiles)
      .where(and(eq(driveFiles.space, 'public'), isNull(driveFiles.deletedAt), inArray(driveFiles.mimeType, ['image/png', 'image/jpeg', 'image/webp', 'image/gif'])))
      .orderBy(desc(driveFiles.createdAt)).all();
    return c.json({ images: rows });
  });

  function listProductImages(productId: number) {
    const rows = db.select({ id: productImages.id, driveFileId: productImages.driveFileId, caption: productImages.caption, sortOrder: productImages.sortOrder, createdAt: productImages.createdAt, name: driveFiles.name, mimeType: driveFiles.mimeType, sizeBytes: driveFiles.sizeBytes })
      .from(productImages).innerJoin(driveFiles, eq(productImages.driveFileId, driveFiles.id))
      .where(and(eq(productImages.productId, productId), eq(driveFiles.space, 'public'), isNull(driveFiles.deletedAt)))
      .orderBy(asc(productImages.sortOrder), asc(productImages.id)).all()
      .map((r) => ({ ...r, url: '/api/product-images/' + r.id }));
    return rows;
  }

  app.get('/api/products/:id/images', (c) => {
    const forbidden = requirePermission(c, 'products.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '产品 ID 不合法');
    return c.json({ images: listProductImages(id) });
  });

  app.post('/api/products/:id/images', async (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '产品 ID 不合法');
    if (!db.select({ id: products.id }).from(products).where(eq(products.id, id)).get()) return fail(c, 404, 'NOT_FOUND', '产品不存在');
    const parsed = await parseBody(c, z.object({ driveFileId: z.number().int().positive(), caption: z.string().trim().max(200).optional().default('') }));
    if (!parsed.ok) return parsed.response;
    const file = db.select().from(driveFiles).where(eq(driveFiles.id, parsed.data.driveFileId)).get();
    if (!file || file.deletedAt || file.space !== 'public') return fail(c, 404, 'DRIVE_FILE_NOT_FOUND', '可用的云盘公共图片不存在');
    if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.mimeType)) return fail(c, 400, 'NOT_IMAGE', '只能从云盘公共空间选择 PNG / JPEG / WebP / GIF 图片');
    if (db.select({ id: productImages.id }).from(productImages).where(and(eq(productImages.productId, id), eq(productImages.driveFileId, file.id))).get()) return fail(c, 409, 'IMAGE_EXISTS', '该图片已关联到此产品');
    const maxOrder = db.select({ sortOrder: productImages.sortOrder }).from(productImages).where(eq(productImages.productId, id)).orderBy(desc(productImages.sortOrder)).limit(1).get()?.sortOrder ?? 0;
    const row = db.insert(productImages).values({ productId: id, driveFileId: file.id, caption: parsed.data.caption, sortOrder: maxOrder + 1, createdAt: nowIso() }).returning().get();
    return c.json({ image: { id: row.id, driveFileId: row.driveFileId, caption: row.caption, name: file.name, mimeType: file.mimeType, url: '/api/product-images/' + row.id } }, 201);
  });

  app.put('/api/product-images/:imageId', async (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const imageId = parseId(c.req.param('imageId'));
    if (imageId === null) return fail(c, 400, 'INVALID_ID', '图片 ID 不合法');
    const parsed = await parseBody(
      c,
      z
        .object({
          caption: z.string().trim().max(200, '图注不能超过 200 字').optional(),
          direction: z.enum(['up', 'down']).optional(),
        })
        .refine((value) => value.caption !== undefined || value.direction !== undefined, {
          message: 'caption 与 direction 至少提供一个',
        }),
    );
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const existing = db.select().from(productImages).where(eq(productImages.id, imageId)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '产品图片不存在');
    db.transaction((tx) => {
      if (data.caption !== undefined) {
        tx.update(productImages).set({ caption: data.caption }).where(eq(productImages.id, imageId)).run();
      }
      if (data.direction) {
        const rows = tx
          .select({ id: productImages.id, sortOrder: productImages.sortOrder })
          .from(productImages)
          .innerJoin(driveFiles, eq(productImages.driveFileId, driveFiles.id))
          .where(
            and(
              eq(productImages.productId, existing.productId),
              eq(driveFiles.space, 'public'),
              isNull(driveFiles.deletedAt),
            ),
          )
          .orderBy(asc(productImages.sortOrder), asc(productImages.id))
          .all();
        const index = rows.findIndex((row) => row.id === imageId);
        const neighborIndex = data.direction === 'up' ? index - 1 : index + 1;
        if (index >= 0 && neighborIndex >= 0 && neighborIndex < rows.length) {
          const current = rows[index]!;
          const neighbor = rows[neighborIndex]!;
          if (current.sortOrder === neighbor.sortOrder) {
            rows.forEach((row, orderIndex) => {
              tx.update(productImages).set({ sortOrder: orderIndex + 1 }).where(eq(productImages.id, row.id)).run();
            });
          } else {
            tx.update(productImages).set({ sortOrder: neighbor.sortOrder }).where(eq(productImages.id, current.id)).run();
            tx.update(productImages).set({ sortOrder: current.sortOrder }).where(eq(productImages.id, neighbor.id)).run();
          }
        }
      }
    });
    const images = listProductImages(existing.productId);
    return c.json({ image: images.find((image) => image.id === imageId) ?? null, images });
  });

  app.delete('/api/product-images/:imageId', (c) => {
    const forbidden = requirePermission(c, 'products.manage');
    if (forbidden) return forbidden;
    const imageId = parseId(c.req.param('imageId'));
    if (imageId === null) return fail(c, 400, 'INVALID_ID', '图片 ID 不合法');
    if (!db.select({ id: productImages.id }).from(productImages).where(eq(productImages.id, imageId)).get()) return fail(c, 404, 'NOT_FOUND', '产品图片不存在');
    db.delete(productImages).where(eq(productImages.id, imageId)).run();
    return c.json({ ok: true });
  });

  app.get('/api/product-images/:imageId', (c) => {
    const forbidden = requirePermission(c, 'products.view');
    if (forbidden) return forbidden;
    const imageId = parseId(c.req.param('imageId'));
    if (imageId === null) return fail(c, 400, 'INVALID_ID', '图片 ID 不合法');
    const row = db.select({ image: productImages, file: driveFiles }).from(productImages).innerJoin(driveFiles, eq(productImages.driveFileId, driveFiles.id)).where(eq(productImages.id, imageId)).get();
    if (!row || row.file.deletedAt || row.file.space !== 'public') return fail(c, 404, 'NOT_FOUND', '产品图片不存在');
    const filePath = path.join(DRIVE_UPLOAD_DIR, row.file.storedName);
    if (!fs.existsSync(filePath)) return fail(c, 404, 'FILE_MISSING', '图片文件已不在存储中');
    c.header('Content-Type', row.file.mimeType);
    c.header('Content-Disposition', 'inline; filename="product-' + row.image.id + path.extname(row.file.storedName) + '"');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'private, max-age=300');
    return c.body(new Uint8Array(fs.readFileSync(filePath)), 200);
  });

  // ---- 调价历史（含当前与历史档位，带供应商名称） ----
  app.get('/api/products/:id/price-history', (c) => {
    const user = c.get('user');
    if (!hasPermission(user, 'products.manage') && !hasPermission(user, 'quotes.cost.view')) return fail(c, 403, 'FORBIDDEN', '没有查看采购底价的权限');
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '产品 ID 不合法');
    if (!db.select({ id: products.id }).from(products).where(eq(products.id, id)).get()) return fail(c, 404, 'NOT_FOUND', '产品不存在');
    const supplierMap = new Map(db.select({ id: suppliers.id, name: suppliers.name }).from(suppliers).all().map((s) => [s.id, s.name]));
    const rows = db.select().from(supplierPrices).where(eq(supplierPrices.productId, id)).orderBy(desc(supplierPrices.quoteDate), desc(supplierPrices.id)).all();
    return c.json({ history: rows.map((r) => ({ ...parseTier(r), supplierName: r.supplierId ? (supplierMap.get(r.supplierId) ?? '') : '', currency: r.currency, active: r.active, createdAt: r.createdAt })) });
  });
}
