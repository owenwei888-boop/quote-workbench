import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { EngineError, resolveUnitCostCny, roundTo, type CostTier, type PriceMode } from '@qw/core';
import type { AppDb } from '../db/index.js';
import {
  companyProfiles,
  bankAccounts,
  customers,
  departments,
  proformaInvoices,
  products,
  productVariants,
  quoteItems,
  quoteTemplates,
  quotes,
  shareLinks,
  supplierPrices,
  termTemplates,
  users,
  type QuoteItemRow,
  type QuoteRow,
} from '../db/schema.js';
import {
  fail,
  hasPermission,
  nowIso,
  parseBody,
  parseId,
  requirePermission,
  type AppContext,
  type AppEnv,
} from '../lib/http.js';
import {
  buildQuoteDetail,
  costFxRate,
  computeItemColumns,
  computeLoadingForQuote,
  expireDueQuotes,
  findLatestFx,
  listQuoteSummaries,
  mergedSpecsJson,
  nextQuoteNo,
  recalcStoredItems,
} from '../services/quotes.js';
import { templateExists } from '../services/quoteTemplates.js';
import { packagingSpecToJson, specForProduct } from '../services/packaging.js';
import { canAccessOwner } from '../services/rbac.js';
import { writeAudit } from '../services/audit.js';

const createQuoteSchema = z.object({
  customerId: z.number().int().positive(),
  title: z.string().trim().max(200).optional().default(''),
  language: z.enum(['zh', 'en']).optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, '币种为 3 位字母').optional(),
  templateCode: z.string().trim().max(80).nullable().optional(),
});

const updateQuoteSchema = z.object({
  title: z.string().trim().max(200).optional(),
  customerId: z.number().int().positive().optional(),
  companyProfileId: z.number().int().positive().nullable().optional(),
  bankAccountId: z.number().int().positive().nullable().optional(),
  termTemplateId: z.number().int().positive().nullable().optional(),
  language: z.enum(['zh', 'en']).optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, '币种为 3 位字母').optional(),
  fxRate: z.number().finite().positive('汇率必须大于 0').optional(),
  tradeTerm: z.string().trim().max(20).optional(),
  portLoading: z.string().trim().max(100).optional(),
  portDischarge: z.string().trim().max(100).optional(),
  validUntil: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, '有效期格式 YYYY-MM-DD')
    .nullable()
    .optional(),
  paymentTermsOverride: z.string().trim().max(2000).nullable().optional(),
  note: z.string().trim().max(2000).optional(),
  templateCode: z.string().trim().max(80).nullable().optional(),
});

const createItemSchema = z.object({
  productId: z.number().int().positive(),
  costCurrency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, '成本币种为 3 位字母').optional().default('CNY'),
  variantId: z.number().int().positive().nullable().optional(),
  qty: z.number().finite().positive('数量必须大于 0').optional().default(1),
  priceMode: z.enum(['percent', 'fixed', 'manual']).optional().default('percent'),
  markupPct: z.number().finite().min(-100, '加点率不能低于 -100%').nullable().optional(),
  fixedAddon: z.number().finite().nullable().optional(),
  manualUnitPrice: z.number().finite().nonnegative('单价不能为负数').nullable().optional(),
});

const updateItemSchema = z.object({
  qty: z.number().finite().positive('数量必须大于 0').optional(),
  priceMode: z.enum(['percent', 'fixed', 'manual']).optional(),
  markupPct: z.number().finite().min(-100, '加点率不能低于 -100%').nullable().optional(),
  fixedAddon: z.number().finite().nullable().optional(),
  manualUnitPrice: z.number().finite().nonnegative('单价不能为负数').nullable().optional(),
  refreshCost: z.boolean().optional(),
});

const batchMarkupSchema = z.object({
  markupPct: z.number().finite().min(-100, '加点率不能低于 -100%'),
  itemIds: z.array(z.number().int().positive()).optional(),
});

const transferSchema = z.object({
  ownerId: z.number().int().positive('请选择新的负责人'),
});

function dateOnlyAfter(days: number): string {
  const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function engineFail(c: AppContext, error: unknown): Response {
  if (error instanceof EngineError) return fail(c, 400, error.code, error.message);
  throw error;
}

function loadCostTiers(db: AppDb, productId: number, currency = 'CNY'): CostTier[] {
  return db
    .select()
    .from(supplierPrices)
    .where(
      and(
        eq(supplierPrices.productId, productId),
        eq(supplierPrices.active, true),
        eq(supplierPrices.currency, currency),
      ),
    )
    .all()
    .map((row) => ({
      id: row.id,
      minQty: row.minQty,
      unitPriceCny: row.unitPrice,
      quoteDate: row.quoteDate,
    }));
}

function checkDraftEditable(db: AppDb, c: AppContext, quote: QuoteRow): Response | null {
  const forbidden = requirePermission(c, 'quotes.edit');
  if (forbidden) return forbidden;
  if (!canAccessOwner(db, c.get('user'), quote.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
  if (quote.status !== 'draft') {
    return fail(c, 409, 'QUOTE_NOT_EDITABLE', '仅草稿状态的报价单可编辑；已发送/已批准的报价请复制为新报价后再改');
  }
  return null;
}

export function registerQuoteRoutes(app: Hono<AppEnv>, db: AppDb): void {
  // 列表
  app.get('/api/quotes', (c) => {
    const forbidden = requirePermission(c, 'quotes.view');
    if (forbidden) return forbidden;
    expireDueQuotes(db);
    const user = c.get('user');
    const status = c.req.query('status');
    const search = c.req.query('search');
    return c.json({ quotes: listQuoteSummaries(db, user, { status, search }) });
  });

  // 新建草稿
  app.post('/api/quotes', async (c) => {
    const forbidden = requirePermission(c, 'quotes.create');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, createQuoteSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const user = c.get('user');

    if (data.templateCode && !templateExists(db, data.templateCode)) return fail(c, 400, 'INVALID_TEMPLATE', '打印模板不存在');

    const customer = db.select().from(customers).where(eq(customers.id, data.customerId)).get();
    if (!customer) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    if (!canAccessOwner(db, user, customer.ownerId)) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    const company =
      db.select().from(companyProfiles).where(eq(companyProfiles.isDefault, true)).get() ??
      db.select().from(companyProfiles).orderBy(asc(companyProfiles.id)).limit(1).get();
    const defaultBank = company
      ? (db.select().from(bankAccounts).where(and(eq(bankAccounts.companyProfileId, company.id), eq(bankAccounts.active, true))).orderBy(desc(bankAccounts.isDefault), asc(bankAccounts.id)).limit(1).get() ?? null)
      : null;
    const defaultQuoteTemplate = db
      .select()
      .from(quoteTemplates)
      .where(and(eq(quoteTemplates.active, true), eq(quoteTemplates.isDefault, true)))
      .get();
    const templateTerm = defaultQuoteTemplate?.defaultTermTemplateId
      ? db.select().from(termTemplates).where(eq(termTemplates.id, defaultQuoteTemplate.defaultTermTemplateId)).get()
      : undefined;
    const term =
      templateTerm ??
      db.select().from(termTemplates).where(eq(termTemplates.isDefault, true)).get() ??
      db.select().from(termTemplates).orderBy(asc(termTemplates.id)).limit(1).get();

    const currency = data.currency ?? customer.defaultCurrency ?? 'USD';
    const fx = findLatestFx(db, currency);
    if (!fx) {
      return fail(c, 400, 'MISSING_FX', `尚未录入 ${currency} 汇率，请先到「基础资料 → 汇率」中添加。`);
    }
    const profileUser = db.select().from(users).where(eq(users.id, user.id)).get();
    const salespersonJson = JSON.stringify({
      name: user.name,
      jobTitle: profileUser?.jobTitle ?? '',
      mobile: profileUser?.mobile ?? '',
      whatsapp: profileUser?.whatsapp ?? '',
      wechat: profileUser?.wechat ?? '',
    });
    const now = nowIso();
    const inserted = db
      .insert(quotes)
      .values({
        quoteNo: nextQuoteNo(db),
        title: data.title ?? '',
        customerId: customer.id,
        companyProfileId: company?.id ?? null,
        bankAccountId: defaultBank?.id ?? null,
        termTemplateId: term?.id ?? null,
        currency,
        fxRate: roundTo(fx.rate, 6),
        fxRateAt: fx.effectiveAt,
        templateCode: data.templateCode ?? null,
        salespersonJson,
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
    return c.json({ quote: buildQuoteDetail(db, inserted.id, user) }, 201);
  });

  // 详情（按角色脱敏）
  app.get('/api/quotes/:id', (c) => {
    const forbidden = requirePermission(c, 'quotes.view');
    if (forbidden) return forbidden;
    expireDueQuotes(db);
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const detail = buildQuoteDetail(db, id, c.get('user'));
    if (!detail) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    return c.json({ quote: detail });
  });

  // 复制为新草稿
  app.post('/api/quotes/:id/duplicate', (c) => {
    const forbidden = requirePermission(c, 'quotes.create');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const original = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!original) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (!canAccessOwner(db, c.get('user'), original.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const originalItems = db
      .select()
      .from(quoteItems)
      .where(eq(quoteItems.quoteId, id))
      .orderBy(asc(quoteItems.lineNo), asc(quoteItems.id))
      .all();
    const profileUser = db.select().from(users).where(eq(users.id, c.get('user').id)).get();
    const duplicateSalesperson = JSON.stringify({
      name: c.get('user').name,
      jobTitle: profileUser?.jobTitle ?? '',
      mobile: profileUser?.mobile ?? '',
      whatsapp: profileUser?.whatsapp ?? '',
      wechat: profileUser?.wechat ?? '',
    });
    const now = nowIso();
    const created = db.transaction((tx) => {
      const inserted = tx
        .insert(quotes)
        .values({
          quoteNo: nextQuoteNo(db),
          title: original.title ? `${original.title}（副本）` : '报价单（副本）',
          customerId: original.customerId,
          companyProfileId: original.companyProfileId,
          termTemplateId: original.termTemplateId,
          currency: original.currency,
          fxRate: original.fxRate,
          fxRateAt: original.fxRateAt,
          templateCode: original.templateCode && templateExists(db, original.templateCode) ? original.templateCode : null,
          salespersonJson: duplicateSalesperson,
          language: original.language,
          tradeTerm: original.tradeTerm,
          portLoading: original.portLoading,
          portDischarge: original.portDischarge,
          validUntil: original.validUntil,
          paymentTermsOverride: original.paymentTermsOverride,
          status: 'draft',
          ownerId: c.get('user').id,
          note: original.note,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      for (const item of originalItems) {
        tx.insert(quoteItems)
          .values({
            quoteId: inserted.id,
            lineNo: item.lineNo,
            productId: item.productId,
            variantId: item.variantId ?? null,
            skuSnapshot: item.skuSnapshot,
            nameSnapshot: item.nameSnapshot,
            nameEnSnapshot: item.nameEnSnapshot,
            descSnapshot: item.descSnapshot,
            descEnSnapshot: item.descEnSnapshot,
            specSnapshot: item.specSnapshot,
            unit: item.unit,
            qty: item.qty,
            costCurrency: item.costCurrency,
            unitCost: item.unitCost,
            priceMode: item.priceMode,
            markupPct: item.markupPct,
            fixedAddon: item.fixedAddon,
            unitPrice: item.unitPrice,
            lineTotal: item.lineTotal,
            cartonLCm: item.cartonLCm,
            cartonWCm: item.cartonWCm,
            cartonHCm: item.cartonHCm,
            pcsPerCarton: item.pcsPerCarton,
            grossWeightKg: item.grossWeightKg,
            packagingModel: item.packagingModel,
            packagingJson: item.packagingJson,
          })
          .run();
      }
      return inserted;
    });
    return c.json({ quote: buildQuoteDetail(db, created.id, c.get('user')) }, 201);
  });

  app.get('/api/quote-transfer-targets', (c) => {
    const forbidden = requirePermission(c, 'quotes.transfer');
    if (forbidden) return forbidden;
    const rows = db
      .select({ id: users.id, name: users.name, departmentName: departments.name })
      .from(users)
      .leftJoin(departments, eq(users.departmentId, departments.id))
      .where(eq(users.active, true))
      .orderBy(asc(users.id))
      .all();
    return c.json({ users: rows });
  });

  // 转交报价负责人（数据范围内 + quotes.transfer）
  app.post('/api/quotes/:id/transfer', async (c) => {
    const forbidden = requirePermission(c, 'quotes.transfer');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const actor = c.get('user');
    if (!canAccessOwner(db, actor, quote.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (quote.status === 'pending_approval') return fail(c, 409, 'QUOTE_PENDING_APPROVAL', '报价审批中不能转交；请先撤回或完成审批');
    const parsed = await parseBody(c, transferSchema);
    if (!parsed.ok) return parsed.response;
    if (parsed.data.ownerId === quote.ownerId) return fail(c, 400, 'SAME_OWNER', '目标负责人与当前负责人相同');
    const target = db.select({ id: users.id, name: users.name, active: users.active }).from(users).where(eq(users.id, parsed.data.ownerId)).get();
    if (!target || !target.active) return fail(c, 404, 'OWNER_NOT_FOUND', '目标成员不存在或已停用');
    db.update(quotes).set({ ownerId: target.id, updatedAt: nowIso() }).where(eq(quotes.id, id)).run();
    writeAudit(db, actor.id, 'QUOTE_TRANSFER', 'quote', id, {
      quoteNo: quote.quoteNo,
      fromOwnerId: quote.ownerId,
      fromOwnerName: actor.name,
      toOwnerId: target.id,
      toOwnerName: target.name,
    });
    return c.json({ ok: true, ownerId: target.id, ownerName: target.name });
  });

  // 更新表头（仅 admin + 草稿）
  app.put('/api/quotes/:id', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const guard = checkDraftEditable(db, c, quote);
    if (guard) return guard;
    const parsed = await parseBody(c, updateQuoteSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;

    if (data.customerId !== undefined) {
      const customer = db.select({ id: customers.id, ownerId: customers.ownerId }).from(customers).where(eq(customers.id, data.customerId)).get();
      if (!customer || !canAccessOwner(db, c.get('user'), customer.ownerId)) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    }
    if (data.companyProfileId !== undefined && data.companyProfileId !== null) {
      const company = db
        .select({ id: companyProfiles.id })
        .from(companyProfiles)
        .where(eq(companyProfiles.id, data.companyProfileId))
        .get();
      if (!company) return fail(c, 404, 'NOT_FOUND', '公司抬头不存在');
    }
    if (data.termTemplateId !== undefined && data.termTemplateId !== null) {
      const term = db.select({ id: termTemplates.id }).from(termTemplates).where(eq(termTemplates.id, data.termTemplateId)).get();
      if (!term) return fail(c, 404, 'NOT_FOUND', '条款模板不存在');
    }
    if (data.templateCode && !templateExists(db, data.templateCode)) return fail(c, 400, 'INVALID_TEMPLATE', '打印模板不存在');

    const nextCompanyId = data.companyProfileId !== undefined ? data.companyProfileId : quote.companyProfileId;
    let nextBankAccountId = quote.bankAccountId;
    if (data.bankAccountId !== undefined) {
      if (data.bankAccountId !== null) {
        const account = db.select().from(bankAccounts).where(eq(bankAccounts.id, data.bankAccountId)).get();
        if (!account) return fail(c, 404, 'NOT_FOUND', '收款银行账户不存在');
        if (nextCompanyId !== account.companyProfileId) return fail(c, 400, 'BANK_ACCOUNT_MISMATCH', '收款银行账户不属于所选外销主体');
      }
      nextBankAccountId = data.bankAccountId;
    } else if (data.companyProfileId !== undefined) {
      const fallbackBank = nextCompanyId !== null
        ? db.select().from(bankAccounts).where(and(eq(bankAccounts.companyProfileId, nextCompanyId), eq(bankAccounts.active, true))).orderBy(desc(bankAccounts.isDefault), asc(bankAccounts.id)).limit(1).get()
        : undefined;
      nextBankAccountId = fallbackBank?.id ?? null;
    }

    const now = nowIso();
    const updates: Partial<typeof quotes.$inferInsert> = { updatedAt: now };
    if (data.title !== undefined) updates.title = data.title;
    if (data.customerId !== undefined) updates.customerId = data.customerId;
    if (data.companyProfileId !== undefined) updates.companyProfileId = data.companyProfileId;
    updates.bankAccountId = nextBankAccountId;
    if (data.termTemplateId !== undefined) updates.termTemplateId = data.termTemplateId;
    if (data.language !== undefined) updates.language = data.language;
    if (data.currency !== undefined) updates.currency = data.currency;
    if (data.tradeTerm !== undefined) updates.tradeTerm = data.tradeTerm;
    if (data.portLoading !== undefined) updates.portLoading = data.portLoading;
    if (data.portDischarge !== undefined) updates.portDischarge = data.portDischarge;
    if (data.validUntil !== undefined) updates.validUntil = data.validUntil;
    if (data.paymentTermsOverride !== undefined) updates.paymentTermsOverride = data.paymentTermsOverride;
    if (data.note !== undefined) updates.note = data.note;
    if (data.templateCode !== undefined) updates.templateCode = data.templateCode;
    const nextCurrency = data.currency ?? quote.currency;
    let effectiveFx = data.fxRate !== undefined ? roundTo(data.fxRate, 6) : undefined;
    if (effectiveFx === undefined && nextCurrency !== quote.currency) {
      const latest = findLatestFx(db, nextCurrency);
      if (!latest) return fail(c, 400, 'MISSING_FX', '尚未录入 ' + nextCurrency + ' 汇率');
      effectiveFx = roundTo(latest.rate, 6);
      updates.fxRateAt = latest.effectiveAt;
    }
    const fxChanged = effectiveFx !== undefined && effectiveFx !== quote.fxRate;
    if (effectiveFx !== undefined) {
      updates.fxRate = effectiveFx;
      if (fxChanged && data.fxRate !== undefined) updates.fxRateAt = now;
    }
    const oldFx = quote.fxRate;
    db.update(quotes).set(updates).where(eq(quotes.id, id)).run();
    if (fxChanged && effectiveFx !== undefined) {
      db.transaction((tx) => {
        const rows = tx.select().from(quoteItems).where(eq(quoteItems.quoteId, id)).all();
        for (const item of rows) {
          if (item.priceMode !== 'manual') continue;
          const scaled = roundTo(item.unitPrice * oldFx / effectiveFx, 6);
          const costCny = item.unitCost * (costFxRate(db, item.costCurrency) ?? 1);
          const cols = computeItemColumns(effectiveFx, {
            qty: item.qty, unitCost: costCny, priceMode: 'manual', markupPct: null, fixedAddon: null, manualUnitPrice: scaled,
          });
          tx.update(quoteItems).set({ unitPrice: cols.unitPrice, lineTotal: cols.lineTotal }).where(eq(quoteItems.id, item.id)).run();
        }
      });
      recalcStoredItems(db, id, effectiveFx);
    }
    return c.json({ quote: buildQuoteDetail(db, id, c.get('user')) });
  });

  // 删除报价单（仅 admin；存在有效或已赢单 PI 时禁止；草稿/已发送/已作废 PI 关联的版本一并级联删除）
  app.delete('/api/quotes/:id', (c) => {
    const forbidden = requirePermission(c, 'quotes.delete');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (!canAccessOwner(db, c.get('user'), quote.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const activePi = db
      .select({ id: proformaInvoices.id })
      .from(proformaInvoices)
      .where(and(eq(proformaInvoices.quoteId, id), inArray(proformaInvoices.status, ['issued', 'won'])))
      .limit(1)
      .get();
    if (activePi) {
      return fail(c, 409, 'PI_ACTIVE', '该报价存在有效或已赢单的 PI，不能删除；如确需删除请先作废 PI');
    }
    // 删除报价时同步撤回其未撤回的分享短链（报价版本链接 + 作废 PI 链接）
    const now = nowIso();
    db.update(shareLinks)
      .set({ status: 'revoked', revokedAt: now })
      .where(and(eq(shareLinks.docType, 'quotation'), eq(shareLinks.docId, id), inArray(shareLinks.status, ['active', 'paused'])))
      .run();
    const piIds = db.select({ id: proformaInvoices.id }).from(proformaInvoices).where(eq(proformaInvoices.quoteId, id)).all();
    if (piIds.length > 0) {
      db.update(shareLinks)
        .set({ status: 'revoked', revokedAt: now })
        .where(
          and(
            eq(shareLinks.docType, 'proforma_invoice'),
            inArray(shareLinks.docId, piIds.map((p) => p.id)),
            inArray(shareLinks.status, ['active', 'paused']),
          ),
        )
        .run();
    }
    db.delete(quotes).where(eq(quotes.id, id)).run();
    return c.json({ ok: true });
  });

  // 添加明细行
  app.post('/api/quotes/:id/items', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const guard = checkDraftEditable(db, c, quote);
    if (guard) return guard;
    const parsed = await parseBody(c, createItemSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;

    const usesOnlyDefaultPercent =
      data.priceMode === 'percent' &&
      (data.markupPct === undefined || data.markupPct === 20) &&
      data.fixedAddon === undefined &&
      data.manualUnitPrice === undefined;
    if (!usesOnlyDefaultPercent) {
      const forbidCost = requirePermission(c, 'quotes.price.edit');
      if (forbidCost) return forbidCost;
    }

    const product = db.select().from(products).where(eq(products.id, data.productId)).get();
    if (!product) return fail(c, 404, 'NOT_FOUND', '产品不存在');
    if (!product.active) return fail(c, 409, 'PRODUCT_INACTIVE', '该产品已停用，不能添加到新报价');

    let variant: typeof productVariants.$inferSelect | undefined;
    if (data.variantId !== undefined && data.variantId !== null) {
      const candidate = db.select().from(productVariants).where(eq(productVariants.id, data.variantId)).get();
      if (!candidate || candidate.productId !== product.id) {
        return fail(c, 404, 'VARIANT_NOT_FOUND', '规格变体不存在或不属于该产品');
      }
      if (!candidate.active) return fail(c, 409, 'VARIANT_INACTIVE', '该规格变体已停用，不能添加到新报价');
      variant = candidate;
    }

    const costCurrency = variant?.unitCost != null ? 'CNY' : data.costCurrency;
    const costRate = costFxRate(db, costCurrency);
    if (costRate === null) return fail(c, 400, 'COST_FX_MISSING', '缺少成本币种 ' + costCurrency + ' 兑 CNY 的有效汇率，无法自动算价');
    const tiers = loadCostTiers(db, product.id, costCurrency);
    if (variant?.unitCost == null && tiers.length === 0) {
      return fail(c, 400, 'NO_COST_TIER', '该产品尚未录入采购底价，无法自动算价；请先在「产品与底价」中补充底价。');
    }
    let unitCost: number;
    try {
      unitCost = resolveUnitCostCny(data.qty, variant?.unitCost ?? undefined, tiers).toNumber();
    } catch (error) {
      return engineFail(c, error);
    }

    const canEditPrice = hasPermission(c.get('user'), 'quotes.price.edit');
    const importDefaultPrice =
      usesOnlyDefaultPercent &&
      canEditPrice &&
      variant !== undefined &&
      variant.defaultPrice !== null &&
      variant.defaultCurrency === quote.currency;
    const mode: PriceMode = importDefaultPrice ? 'manual' : data.priceMode;
    let markupPct: number | null = null;
    let fixedAddon: number | null = null;
    let manualUnitPrice: number | null = null;
    if (importDefaultPrice) {
      manualUnitPrice = variant!.defaultPrice;
    } else if (mode === 'percent') {
      markupPct = data.markupPct ?? 20;
    } else if (mode === 'fixed') {
      if (data.fixedAddon === undefined || data.fixedAddon === null) {
        return fail(c, 400, 'INVALID_FIXED_ADDON', '固定加价模式需要提供 fixedAddon');
      }
      fixedAddon = data.fixedAddon;
    } else {
      if (data.manualUnitPrice === undefined || data.manualUnitPrice === null) {
        return fail(c, 400, 'INVALID_MANUAL_PRICE', '直接定价模式需要提供 manualUnitPrice');
      }
      manualUnitPrice = data.manualUnitPrice;
    }

    let cols: { unitPrice: number; lineTotal: number; markupPct: number | null; fixedAddon: number | null };
    try {
      cols = computeItemColumns(quote.fxRate, {
        qty: data.qty,
        unitCost: roundTo(unitCost * (costRate ?? 1), 6),
        priceMode: mode,
        markupPct,
        fixedAddon,
        manualUnitPrice,
      });
    } catch (error) {
      return engineFail(c, error);
    }

    const last = db
      .select({ lineNo: quoteItems.lineNo })
      .from(quoteItems)
      .where(eq(quoteItems.quoteId, id))
      .orderBy(desc(quoteItems.lineNo))
      .limit(1)
      .get();
    const lineNo = (last?.lineNo ?? 0) + 1;
    const now = nowIso();
    db.insert(quoteItems)
      .values({
        quoteId: id,
        lineNo,
        productId: product.id,
        variantId: variant?.id ?? null,
        skuSnapshot: variant?.sku || product.sku,
        nameSnapshot: variant?.nameZh || product.nameZh,
        nameEnSnapshot: variant?.nameEn || product.nameEn,
        descSnapshot: product.descZh,
        descEnSnapshot: product.descEn,
        specSnapshot: mergedSpecsJson(product.specsJson, variant?.specsJson),
        unit: variant?.unit || product.unit,
        qty: data.qty,
        costCurrency,
        unitCost,
        priceMode: mode,
        markupPct: cols.markupPct,
        fixedAddon: cols.fixedAddon,
        unitPrice: cols.unitPrice,
        lineTotal: cols.lineTotal,
        cartonLCm: product.cartonLCm,
        cartonWCm: product.cartonWCm,
        cartonHCm: product.cartonHCm,
        pcsPerCarton: product.pcsPerCarton,
        grossWeightKg: product.grossWeightKg,
        packagingModel: product.packagingModel,
        packagingJson: packagingSpecToJson(specForProduct(product)),
      })
      .run();
    db.update(quotes).set({ updatedAt: now }).where(eq(quotes.id, id)).run();
    return c.json({ quote: buildQuoteDetail(db, id, c.get('user')) }, 201);
  });

  // 修改明细行（数量 / 加点方式 / 加点值 / 刷新底价）
  app.put('/api/quotes/:id/items/:itemId', async (c) => {
    const id = parseId(c.req.param('id'));
    const itemId = parseId(c.req.param('itemId'));
    if (id === null || itemId === null) return fail(c, 400, 'INVALID_ID', '报价单或明细 ID 不合法');
    const quote = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const guard = checkDraftEditable(db, c, quote);
    if (guard) return guard;
    const item = db
      .select()
      .from(quoteItems)
      .where(and(eq(quoteItems.id, itemId), eq(quoteItems.quoteId, id)))
      .get();
    if (!item) return fail(c, 404, 'NOT_FOUND', '明细行不存在');
    const parsed = await parseBody(c, updateItemSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    if (['priceMode', 'markupPct', 'fixedAddon', 'manualUnitPrice', 'refreshCost'].some((k) => k in data)) {
      const forbidCost = requirePermission(c, 'quotes.price.edit');
      if (forbidCost) return forbidCost;
    }

    const qty = data.qty ?? item.qty;
    const mode: PriceMode = data.priceMode ?? item.priceMode;

    let unitCost = item.unitCost;
    let costCurrency = item.costCurrency || 'CNY';
    let costRate = costFxRate(db, costCurrency) ?? 1;
    if (data.refreshCost && item.productId !== null) {
      const variant = item.variantId !== null ? db.select().from(productVariants).where(eq(productVariants.id, item.variantId)).get() : undefined;
      if (variant?.unitCost != null) {
        unitCost = variant.unitCost;
        costCurrency = 'CNY';
        costRate = 1;
      } else {
        const resolvedRate = costFxRate(db, costCurrency);
        if (resolvedRate === null) return fail(c, 400, 'COST_FX_MISSING', '缺少成本币种 ' + costCurrency + ' 兑 CNY 的有效汇率，无法刷新底价');
        costRate = resolvedRate;
      }
      const tiers = variant?.unitCost != null ? [] : loadCostTiers(db, item.productId, costCurrency);
      if (variant?.unitCost == null && tiers.length === 0) {
        return fail(c, 400, 'NO_COST_TIER', '该产品尚未录入采购底价，无法刷新底价');
      }
      try {
        if (variant?.unitCost == null) unitCost = resolveUnitCostCny(qty, undefined, tiers).toNumber();
      } catch (error) {
        return engineFail(c, error);
      }
    }

    const markupPct: number | null = data.markupPct !== undefined ? data.markupPct : item.markupPct;
    const fixedAddon: number | null = data.fixedAddon !== undefined ? data.fixedAddon : item.fixedAddon;
    const manualUnitPrice: number | null =
      data.manualUnitPrice !== undefined
        ? data.manualUnitPrice
        : item.priceMode === 'manual'
          ? item.unitPrice
          : null;

    if (mode !== 'manual' && costRate === 1 && costCurrency !== 'CNY' && costFxRate(db, costCurrency) === null) {
      return fail(c, 400, 'COST_FX_MISSING', '缺少成本币种 ' + costCurrency + ' 兑 CNY 的有效汇率，无法准确算价');
    }

    if (mode === 'percent' && (markupPct === null || markupPct === undefined)) {
      return fail(c, 400, 'INVALID_MARKUP', '按百分比加点需要提供加点率');
    }
    if (mode === 'fixed' && (fixedAddon === null || fixedAddon === undefined)) {
      return fail(c, 400, 'INVALID_FIXED_ADDON', '固定加价模式需要提供加价金额');
    }
    if (mode === 'manual' && (manualUnitPrice === null || manualUnitPrice === undefined)) {
      return fail(c, 400, 'INVALID_MANUAL_PRICE', '直接定价模式需要提供单价');
    }

    let cols: { unitPrice: number; lineTotal: number; markupPct: number | null; fixedAddon: number | null };
    try {
      cols = computeItemColumns(quote.fxRate, {
        qty,
        unitCost: unitCost * costRate,
        priceMode: mode,
        markupPct: mode === 'percent' ? markupPct : null,
        fixedAddon: mode === 'fixed' ? fixedAddon : null,
        manualUnitPrice: mode === 'manual' ? manualUnitPrice : null,
      });
    } catch (error) {
      return engineFail(c, error);
    }

    db.update(quoteItems)
      .set({
        qty,
        unitCost,
        costCurrency,
        priceMode: mode,
        markupPct: cols.markupPct,
        fixedAddon: cols.fixedAddon,
        unitPrice: cols.unitPrice,
        lineTotal: cols.lineTotal,
      })
      .where(eq(quoteItems.id, itemId))
      .run();
    db.update(quotes).set({ updatedAt: nowIso() }).where(eq(quotes.id, id)).run();
    return c.json({ quote: buildQuoteDetail(db, id, c.get('user')) });
  });

  // 删除明细行
  app.delete('/api/quotes/:id/items/:itemId', (c) => {
    const id = parseId(c.req.param('id'));
    const itemId = parseId(c.req.param('itemId'));
    if (id === null || itemId === null) return fail(c, 400, 'INVALID_ID', '报价单或明细 ID 不合法');
    const quote = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const guard = checkDraftEditable(db, c, quote);
    if (guard) return guard;
    const item = db
      .select({ id: quoteItems.id })
      .from(quoteItems)
      .where(and(eq(quoteItems.id, itemId), eq(quoteItems.quoteId, id)))
      .get();
    if (!item) return fail(c, 404, 'NOT_FOUND', '明细行不存在');
    db.delete(quoteItems).where(eq(quoteItems.id, itemId)).run();
    db.update(quotes).set({ updatedAt: nowIso() }).where(eq(quotes.id, id)).run();
    return c.json({ quote: buildQuoteDetail(db, id, c.get('user')) });
  });

  // 批量加点（应用全部或选中行）
  app.post('/api/quotes/:id/batch-markup', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const guard = checkDraftEditable(db, c, quote);
    if (guard) return guard;
    const forbidCost = requirePermission(c, 'quotes.price.edit');
    if (forbidCost) return forbidCost;
    const parsed = await parseBody(c, batchMarkupSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;

    const allItems = db
      .select()
      .from(quoteItems)
      .where(eq(quoteItems.quoteId, id))
      .orderBy(asc(quoteItems.lineNo), asc(quoteItems.id))
      .all();
    const idSet = data.itemIds && data.itemIds.length > 0 ? new Set(data.itemIds) : null;
    const targets = idSet ? allItems.filter((item) => idSet.has(item.id)) : allItems;
    const missingCostCurrencies = targets.filter((item) => item.costCurrency !== 'CNY' && costFxRate(db, item.costCurrency) === null).map((item) => item.costCurrency);
    if (missingCostCurrencies.length > 0) return fail(c, 400, 'COST_FX_MISSING', '缺少成本币种 ' + [...new Set(missingCostCurrencies)].join('、') + ' 兑 CNY 的有效汇率，无法批量调整加点');
    db.transaction((tx) => {
      for (const item of targets) {
        let cols: { unitPrice: number; lineTotal: number };
        try {
          cols = computeItemColumns(quote.fxRate, {
            qty: item.qty,
            unitCost: item.unitCost * (costFxRate(db, item.costCurrency) ?? 1),
            priceMode: 'percent',
            markupPct: data.markupPct,
            fixedAddon: null,
            manualUnitPrice: null,
          });
        } catch (error) {
          if (error instanceof EngineError) throw error;
          throw error;
        }
        tx.update(quoteItems)
          .set({
            priceMode: 'percent',
            markupPct: data.markupPct,
            fixedAddon: null,
            unitPrice: cols.unitPrice,
            lineTotal: cols.lineTotal,
          })
          .where(eq(quoteItems.id, item.id))
          .run();
      }
      tx.update(quotes).set({ updatedAt: nowIso() }).where(eq(quotes.id, id)).run();
    });
    return c.json({ quote: buildQuoteDetail(db, id, c.get('user')) });
  });

  // 装柜试算（L1）
  app.get('/api/quotes/:id/loading', (c) => {
    const forbidden = requirePermission(c, 'quotes.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quoteRow = db.select({ ownerId: quotes.ownerId }).from(quotes).where(eq(quotes.id, id)).get();
    if (!quoteRow) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (!canAccessOwner(db, c.get('user'), quoteRow.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const code = (c.req.query('container') ?? '40HQ').trim() || '40HQ';
    const loading = computeLoadingForQuote(db, id, code);
    if (!loading) return fail(c, 404, 'NOT_FOUND', '报价单或柜型不存在');
    return c.json({ loading });
  });
}
