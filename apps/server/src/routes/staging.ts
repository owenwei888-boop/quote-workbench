import { EngineError, resolveUnitCostCny, roundTo, type CostTier } from '@qw/core';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import * as schema from '../db/schema.js';
import { fail, hasPermission, nowIso, parseBody, parseId, requirePermission, type AppEnv } from '../lib/http.js';
import { packagingSpecToJson, packagingSummary, specForProduct } from '../services/packaging.js';
import { canAccessOwner } from '../services/rbac.js';
import {
  buildQuoteDetail,
  computeItemColumns,
  findLatestFx,
  mergedSpecsJson,
  nextQuoteNo,
  parseSpecs,
} from '../services/quotes.js';

const addItemSchema = z.object({
  productId: z.number().int().positive(),
  variantId: z.number().int().positive().nullable().optional(),
  qty: z.number().finite().positive().optional().default(1),
});

const updateQtySchema = z.object({
  qty: z.number().finite().positive('数量必须大于 0'),
});

const toQuoteSchema = z.object({
  customerId: z.number().int().positive(),
  title: z.string().trim().max(200).optional().default(''),
  language: z.enum(['zh', 'en']).optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
});

function dateOnlyAfter(days: number): string {
  const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/** 暂存栏视图：每条选品按当前包装规格计算件数 / CBM / 毛重，并给出 20GP / 40GP / 40HQ 对比。 */
function buildStagingPayload(db: AppDb, userId: number) {
  const rows = db
    .select()
    .from(schema.stagingItems)
    .where(eq(schema.stagingItems.userId, userId))
    .orderBy(asc(schema.stagingItems.createdAt), asc(schema.stagingItems.id))
    .all();
  const productRows = db.select().from(schema.products).all();
  const productMap = new Map(productRows.map((p) => [p.id, p]));
  const variantRows = db.select().from(schema.productVariants).all();
  const variantMap = new Map(variantRows.map((v) => [v.id, v]));
  const containerRows = db
    .select()
    .from(schema.containerSpecs)
    .where(eq(schema.containerSpecs.active, true))
    .orderBy(asc(schema.containerSpecs.id))
    .all();

  let totalPackages = 0;
  let totalVolume = 0;
  let totalWeight = 0;
  let totalQty = 0;
  let invalidCount = 0;

  const items = rows.map((row) => {
    const product = productMap.get(row.productId);
    totalQty += row.qty;
    if (!product) {
      invalidCount += 1;
      return {
        id: row.id,
        productId: row.productId,
        variantId: row.variantId ?? null,
        variantSku: '',
        sku: '',
        nameZh: '（产品已删除）',
        nameEn: '',
        specs: parseSpecs('{}'),
        unit: 'SET',
        qty: row.qty,
        packagingModel: 'carton_pack',
        packagingVerified: false,
        packagingOk: false,
        packageCount: null,
        packageUnit: '',
        volumeM3: null,
        weightKg: null,
        packagingError: '产品不存在',
        cartons: null,
      };
    }
    const variant = row.variantId !== null ? variantMap.get(row.variantId) : undefined;
    const spec = specForProduct(product);
    const pack = packagingSummary(spec, row.qty);
    if (pack.ok) {
      totalPackages += pack.result.totalPackages;
      totalVolume += pack.result.totalVolumeM3;
      totalWeight += pack.result.totalWeightKg;
    } else {
      invalidCount += 1;
    }
    const cartons =
      product.pcsPerCarton && product.pcsPerCarton > 0 ? Math.ceil(row.qty / product.pcsPerCarton) : null;
    return {
      id: row.id,
      productId: row.productId,
      variantId: row.variantId ?? null,
      variantSku: variant?.sku ?? '',
      sku: product.sku,
      nameZh: variant?.nameZh || product.nameZh,
      nameEn: variant?.nameEn || product.nameEn,
      specs: parseSpecs(mergedSpecsJson(product.specsJson, variant?.specsJson)),
      unit: variant?.unit || product.unit,
      qty: row.qty,
      packagingModel: product.packagingModel,
      packagingVerified: product.packagingVerified,
      packagingOk: pack.ok,
      packageCount: pack.ok ? pack.result.totalPackages : null,
      packageUnit: pack.ok ? pack.result.unitLabel : '',
      volumeM3: pack.ok ? pack.result.totalVolumeM3 : null,
      weightKg: pack.ok ? pack.result.totalWeightKg : null,
      packagingError: pack.ok ? null : pack.message,
      cartons,
    };
  });

  const totalVolumeRounded = roundTo(totalVolume, 6);
  const totalWeightRounded = roundTo(totalWeight, 3);

  const containers = containerRows.map((container) => {
    const usable = container.usableVolumeM3;
    const payload = container.maxPayloadKg;
    let containersNeeded = 0;
    let binding: 'volume' | 'weight' | 'none' = 'none';
    let volumeUtilizationPct = 0;
    let weightUtilizationPct = 0;
    if (totalPackages > 0) {
      const volRatio = totalVolume / usable;
      const wtRatio = totalWeight / payload;
      containersNeeded = Math.max(Math.ceil(volRatio), Math.ceil(wtRatio));
      binding = volRatio >= wtRatio ? 'volume' : 'weight';
      if (containersNeeded > 0) {
        volumeUtilizationPct = roundTo((totalVolume / (usable * containersNeeded)) * 100, 4);
        weightUtilizationPct = roundTo((totalWeight / (payload * containersNeeded)) * 100, 4);
      }
    }
    return {
      id: container.id,
      code: container.code,
      name: container.name,
      usableVolumeM3: usable,
      maxPayloadKg: payload,
      containersNeeded,
      volumeUtilizationPct,
      weightUtilizationPct,
      bindingConstraint: binding,
    };
  });

  return {
    items,
    totals: {
      itemCount: items.length,
      totalQty: roundTo(totalQty, 3),
      totalPackages,
      totalVolumeM3: totalVolumeRounded,
      totalWeightKg: totalWeightRounded,
      invalidCount,
    },
    containers,
  };
}

export function registerStagingRoutes(app: Hono<AppEnv>, db: AppDb): void {
  // 暂存栏是个人配单工作区，当前仅管理员（可制单角色）使用
  app.get('/api/staging', (c) => {
    const forbidden = requirePermission(c, 'staging.use');
    if (forbidden) return forbidden;
    return c.json({ staging: buildStagingPayload(db, c.get('user').id) });
  });

  app.post('/api/staging/items', async (c) => {
    const forbidden = requirePermission(c, 'staging.use');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, addItemSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const product = db.select().from(schema.products).where(eq(schema.products.id, data.productId)).get();
    if (!product) return fail(c, 404, 'NOT_FOUND', '产品不存在');
    if (!product.active) return fail(c, 409, 'PRODUCT_INACTIVE', '该产品已停用，不能加入待报单');
    const variantId = data.variantId ?? null;
    if (variantId !== null) {
      const variant = db.select().from(schema.productVariants).where(eq(schema.productVariants.id, variantId)).get();
      if (!variant || variant.productId !== product.id) return fail(c, 404, 'VARIANT_NOT_FOUND', '规格变体不存在或不属于该产品');
      if (!variant.active) return fail(c, 409, 'VARIANT_INACTIVE', '该规格变体已停用，不能加入待报单');
    }
    const userId = c.get('user').id;
    const now = nowIso();
    let status: 200 | 201 = 201;
    try {
      status = db.transaction((tx) => {
        const existing = tx
          .select()
          .from(schema.stagingItems)
          .where(
            and(
              eq(schema.stagingItems.userId, userId),
              eq(schema.stagingItems.productId, data.productId),
              variantId === null ? isNull(schema.stagingItems.variantId) : eq(schema.stagingItems.variantId, variantId),
            ),
          )
          .get();
        if (existing) {
          tx.update(schema.stagingItems)
            .set({ qty: existing.qty + data.qty, updatedAt: now })
            .where(eq(schema.stagingItems.id, existing.id))
            .run();
          return 200;
        }
        tx.insert(schema.stagingItems)
          .values({ userId, productId: data.productId, variantId, qty: data.qty, createdAt: now, updatedAt: now })
          .run();
        return 201;
      });
    } catch (error) {
      if (String(error).toUpperCase().includes('UNIQUE')) {
        return fail(c, 409, 'STAGING_DUPLICATE', '该商品正在被加入暂存栏，请稍后重试');
      }
      throw error;
    }
    return c.json({ staging: buildStagingPayload(db, userId) }, status);
  });

  app.put('/api/staging/items/:id', async (c) => {
    const forbidden = requirePermission(c, 'staging.use');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '暂存项 ID 不合法');
    const userId = c.get('user').id;
    const row = db
      .select()
      .from(schema.stagingItems)
      .where(and(eq(schema.stagingItems.id, id), eq(schema.stagingItems.userId, userId)))
      .get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '暂存项不存在');
    const parsed = await parseBody(c, updateQtySchema);
    if (!parsed.ok) return parsed.response;
    db.update(schema.stagingItems)
      .set({ qty: parsed.data.qty, updatedAt: nowIso() })
      .where(eq(schema.stagingItems.id, id))
      .run();
    return c.json({ staging: buildStagingPayload(db, userId) });
  });

  app.delete('/api/staging/items/:id', (c) => {
    const forbidden = requirePermission(c, 'staging.use');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '暂存项 ID 不合法');
    const userId = c.get('user').id;
    const row = db
      .select({ id: schema.stagingItems.id })
      .from(schema.stagingItems)
      .where(and(eq(schema.stagingItems.id, id), eq(schema.stagingItems.userId, userId)))
      .get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '暂存项不存在');
    db.delete(schema.stagingItems).where(eq(schema.stagingItems.id, id)).run();
    return c.json({ staging: buildStagingPayload(db, userId) });
  });

  app.delete('/api/staging', (c) => {
    const forbidden = requirePermission(c, 'staging.use');
    if (forbidden) return forbidden;
    const userId = c.get('user').id;
    db.delete(schema.stagingItems).where(eq(schema.stagingItems.userId, userId)).run();
    return c.json({ staging: buildStagingPayload(db, userId) });
  });

  // 暂存栏 → 生成商业报价单草稿（默认按成本加成 20%，可在报价编辑器继续调整）
  app.post('/api/staging/to-quote', async (c) => {
    const forbidden = requirePermission(c, 'staging.use');
    if (forbidden) return forbidden;
    const user = c.get('user');
    const parsed = await parseBody(c, toQuoteSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;

    const stagingRows = db
      .select()
      .from(schema.stagingItems)
      .where(eq(schema.stagingItems.userId, user.id))
      .orderBy(asc(schema.stagingItems.id))
      .all();
    if (stagingRows.length === 0) return fail(c, 400, 'EMPTY_STAGING', '暂存栏为空，请先从产品目录加入商品');

    const customer = db.select().from(schema.customers).where(eq(schema.customers.id, data.customerId)).get();
    if (!customer || !canAccessOwner(db, user, customer.ownerId)) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    const company =
      db.select().from(schema.companyProfiles).where(eq(schema.companyProfiles.isDefault, true)).get() ??
      db.select().from(schema.companyProfiles).orderBy(asc(schema.companyProfiles.id)).limit(1).get();
    const term =
      db.select().from(schema.termTemplates).where(eq(schema.termTemplates.isDefault, true)).get() ??
      db.select().from(schema.termTemplates).orderBy(asc(schema.termTemplates.id)).limit(1).get();
    const currency = data.currency ?? customer.defaultCurrency ?? 'USD';
    const fx = findLatestFx(db, currency);
    if (!fx) return fail(c, 400, 'MISSING_FX', '尚未录入 ' + currency + ' 汇率，请先到「基础资料 → 汇率」中添加。');

    const now = nowIso();
    const prepared: {
      row: schema.StagingItemRow;
      product: schema.ProductRow;
      variant: typeof schema.productVariants.$inferSelect | undefined;
      spec: ReturnType<typeof specForProduct>;
      unitCost: number;
      priceMode: 'percent' | 'manual';
      cols: ReturnType<typeof computeItemColumns>;
    }[] = [];
    for (const row of stagingRows) {
      const product = db.select().from(schema.products).where(eq(schema.products.id, row.productId)).get();
      if (!product) return fail(c, 409, 'PRODUCT_MISSING', '暂存栏中有产品已被删除，请移除后重试');
      if (!product.active) return fail(c, 409, 'PRODUCT_INACTIVE', '产品「' + product.nameZh + '」已停用，请移出暂存栏后重试');
      let variant: typeof schema.productVariants.$inferSelect | undefined;
      if (row.variantId !== null) {
        variant = db.select().from(schema.productVariants).where(eq(schema.productVariants.id, row.variantId)).get();
        if (!variant || variant.productId !== product.id) {
          return fail(c, 409, 'VARIANT_NOT_FOUND', '暂存栏中的规格变体不存在，请移出后重试');
        }
        if (!variant.active) return fail(c, 409, 'VARIANT_INACTIVE', '规格变体「' + variant.sku + '」已停用，请移出后重试');
      }
      const tiers: CostTier[] = db
        .select()
        .from(schema.supplierPrices)
        .where(
          and(
            eq(schema.supplierPrices.productId, product.id),
            eq(schema.supplierPrices.active, true),
            eq(schema.supplierPrices.currency, 'CNY'),
          ),
        )
        .all()
        .map((p) => ({ id: p.id, minQty: p.minQty, unitPriceCny: p.unitPrice, quoteDate: p.quoteDate }));
      if (variant?.unitCost == null && tiers.length === 0) {
        return fail(c, 400, 'NO_COST_TIER', '产品「' + product.nameZh + '」尚未录入采购底价，无法自动算价；请先在「产品与底价」中补充。');
      }
      try {
        const unitCost = resolveUnitCostCny(row.qty, variant?.unitCost ?? undefined, tiers).toNumber();
        const importDefaultPrice =
          hasPermission(user, 'quotes.price.edit') &&
          variant !== undefined &&
          variant.defaultPrice !== null &&
          variant.defaultCurrency === currency;
        const priceMode = importDefaultPrice ? 'manual' : 'percent';
        const manualUnitPrice = importDefaultPrice ? variant!.defaultPrice : null;
        const spec = specForProduct(product);
        const cols = computeItemColumns(fx.rate, {
          qty: row.qty,
          unitCost,
          priceMode,
          markupPct: priceMode === 'percent' ? 20 : null,
          fixedAddon: null,
          manualUnitPrice,
        });
        prepared.push({ row, product, variant, spec, unitCost, priceMode, cols });
      } catch (error) {
        if (error instanceof EngineError) return fail(c, 400, error.code, error.message);
        throw error;
      }
    }

    const quoteId = db.transaction((tx) => {
      const inserted = tx
        .insert(schema.quotes)
        .values({
          quoteNo: nextQuoteNo(db),
          title: data.title ?? '',
          customerId: customer.id,
          companyProfileId: company?.id ?? null,
          termTemplateId: term?.id ?? null,
          currency,
          fxRate: fx.rate,
          fxRateAt: fx.effectiveAt,
          language: data.language ?? customer.language ?? 'en',
          tradeTerm: customer.defaultTradeTerm || 'FOB',
          portLoading: '',
          portDischarge: '',
          validUntil: dateOnlyAfter(term?.validityDays ?? 30),
          paymentTermsOverride: null,
          status: 'draft',
          ownerId: user.id,
          note: '',
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      prepared.forEach((item, index) => {
        const p = item.product;
        tx.insert(schema.quoteItems)
          .values({
            quoteId: inserted.id,
            lineNo: index + 1,
            productId: p.id,
            variantId: item.variant?.id ?? null,
            skuSnapshot: item.variant?.sku || p.sku,
            nameSnapshot: item.variant?.nameZh || p.nameZh,
            nameEnSnapshot: item.variant?.nameEn || p.nameEn,
            descSnapshot: p.descZh,
            descEnSnapshot: p.descEn,
            specSnapshot: mergedSpecsJson(p.specsJson, item.variant?.specsJson),
            unit: item.variant?.unit || p.unit,
            qty: item.row.qty,
            costCurrency: 'CNY',
            unitCost: item.unitCost,
            priceMode: item.priceMode,
            markupPct: item.cols.markupPct,
            fixedAddon: item.cols.fixedAddon,
            unitPrice: item.cols.unitPrice,
            lineTotal: item.cols.lineTotal,
            cartonLCm: p.cartonLCm,
            cartonWCm: p.cartonWCm,
            cartonHCm: p.cartonHCm,
            pcsPerCarton: p.pcsPerCarton,
            grossWeightKg: p.grossWeightKg,
            packagingModel: p.packagingModel,
            packagingJson: packagingSpecToJson(item.spec),
          })
          .run();
      });
      tx.delete(schema.stagingItems).where(eq(schema.stagingItems.userId, user.id)).run();
      return inserted.id;
    });
    return c.json({ quote: buildQuoteDetail(db, quoteId, user) }, 201);
  });
}
