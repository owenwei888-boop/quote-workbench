import { and, asc, desc, eq, inArray, isNotNull, like } from 'drizzle-orm';
import {
  EngineError,
  computeQuote,
  estimateLoading,
  roundTo,
  type LoadingResult,
  type PriceMode,
  type QuoteCalc,
} from '@qw/core';
import type { AppDb } from '../db/index.js';
import * as schema from '../db/schema.js';
import { hasPermission, nowIso, parseJsonArray, parseJsonObject, type AuthUser } from '../lib/http.js';
import { packagingSummary, specForQuoteItem } from './packaging.js';
import { canAccessOwner, getScopedOwnerIds } from './rbac.js';
import { approvalToJson, evaluateApproval, getApprovalSettings, getLatestQuoteApproval } from './approval.js';
import { writeAudit } from './audit.js';

export type ProductSpecs = Record<string, string>;

export const EMPTY_SPECS: ProductSpecs = {};

export function parseSpecs(text: string | null | undefined): ProductSpecs {
  const raw = parseJsonObject<Record<string, unknown>>(text, {});
  return Object.fromEntries(
    Object.entries(raw)
      .map(([key, value]) => [key, String(value ?? '').trim()] as const)
      .filter(([, value]) => value !== ''),
  );
}

/** 主产品规格 + 变体规格差异（同名键覆盖，空值剔除）。 */
export function mergedSpecsJson(productSpecsJson: string | null | undefined, variantSpecsJson?: string | null): string {
  return JSON.stringify({ ...parseSpecs(productSpecsJson), ...parseSpecs(variantSpecsJson) });
}

export interface Contact {
  name: string;
  email: string;
  phone: string;
}

export const EMPTY_CONTACT: Contact = { name: '', email: '', phone: '' };

export interface BankInfo {
  beneficiary: string;
  bankName: string;
  bankAddress: string;
  accountNo: string;
  swiftCode: string;
}

export const EMPTY_BANK: BankInfo = {
  beneficiary: '',
  bankName: '',
  bankAddress: '',
  accountNo: '',
  swiftCode: '',
};

type QuoteItemRow = schema.QuoteItemRow;

/** 用引擎重算整张单（明细行上的 unitPrice/lineTotal 是写入时的快照，这里按同一口径复算用于汇总）。 */
export function costFxRate(db: AppDb, currency: string): number | null {
  const code = (currency || 'CNY').trim().toUpperCase();
  if (code === 'CNY') return 1;
  const rate = db.select({ rate: schema.fxRates.rate }).from(schema.fxRates).where(eq(schema.fxRates.quoteCurrency, code)).orderBy(desc(schema.fxRates.effectiveAt), desc(schema.fxRates.id)).limit(1).get();
  return rate && rate.rate > 0 ? rate.rate : null;
}

export function missingCostFxCurrencies(db: AppDb, items: Pick<QuoteItemRow, 'costCurrency'>[]): string[] {
  const missing = new Set<string>();
  for (const item of items) {
    const code = (item.costCurrency || 'CNY').toUpperCase();
    if (code !== 'CNY' && costFxRate(db, code) === null) missing.add(code);
  }
  return [...missing];
}

export function calcForItems(
  items: Pick<QuoteItemRow, 'qty' | 'unitCost' | 'costCurrency' | 'priceMode' | 'markupPct' | 'fixedAddon' | 'unitPrice'>[],
  fxRate: number,
  db?: AppDb,
): QuoteCalc {
  return computeQuote({
    fxRate,
    lines: items.map((item) => {
      const code = (item.costCurrency || 'CNY').toUpperCase();
      const costRate = code === 'CNY' ? 1 : (db ? (costFxRate(db, code) ?? 1) : 1);
      const unitCostCny = item.unitCost * costRate;
      if (item.priceMode === 'fixed') {
        return {
          qty: item.qty,
          unitCostCny,
          priceMode: 'fixed' as const,
          fixedAddon: item.fixedAddon ?? 0,
        };
      }
      if (item.priceMode === 'manual') {
        return {
          qty: item.qty,
          unitCostCny,
          priceMode: 'manual' as const,
          manualUnitPrice: item.unitPrice,
        };
      }
      return {
        qty: item.qty,
        unitCostCny,
        priceMode: 'percent' as const,
        markupPct: item.markupPct ?? 0,
      };
    }),
  });
}

export function calcQuoteItems(
  db: AppDb,
  items: Pick<QuoteItemRow, 'qty' | 'unitCost' | 'costCurrency' | 'priceMode' | 'markupPct' | 'fixedAddon' | 'unitPrice'>[],
  fxRate: number,
): { calc: QuoteCalc; missingCurrencies: string[] } {
  return { calc: calcForItems(items, fxRate, db), missingCurrencies: missingCostFxCurrencies(db, items) };
}

export interface LinePricingParams {
  qty: number;
  unitCost: number;
  priceMode: PriceMode;
  markupPct: number | null;
  fixedAddon: number | null;
  manualUnitPrice: number | null;
}

/** 单行算价：写库前用；返回舍入后的单价/小计与完整 calc。 */
export function calcSingleLine(
  fxRate: number,
  params: LinePricingParams,
): { unitPrice: number; lineTotal: number; calc: QuoteCalc } {
  const line =
    params.priceMode === 'fixed'
      ? {
          qty: params.qty,
          unitCostCny: params.unitCost,
          priceMode: 'fixed' as const,
          fixedAddon: params.fixedAddon ?? 0,
        }
      : params.priceMode === 'manual'
        ? {
            qty: params.qty,
            unitCostCny: params.unitCost,
            priceMode: 'manual' as const,
            manualUnitPrice: params.manualUnitPrice ?? 0,
          }
        : {
            qty: params.qty,
            unitCostCny: params.unitCost,
            priceMode: 'percent' as const,
            markupPct: params.markupPct ?? 0,
          };
  const calc = computeQuote({ fxRate, lines: [line] });
  const first = calc.lines[0]!;
  return { unitPrice: first.unitPrice, lineTotal: first.lineTotal, calc };
}

/** 把 quote_items 写回数据库所需的各列（含引擎算出的 unitPrice / lineTotal）。 */
export function computeItemColumns(
  fxRate: number,
  params: LinePricingParams,
): { unitPrice: number; lineTotal: number; markupPct: number | null; fixedAddon: number | null } {
  const { unitPrice, lineTotal } = calcSingleLine(fxRate, params);
  return {
    unitPrice,
    lineTotal,
    markupPct: params.priceMode === 'percent' ? params.markupPct : null,
    fixedAddon: params.priceMode === 'fixed' ? params.fixedAddon : null,
  };
}

/** 报价单详情：按角色组装；sales 的响应不包含任何成本、加点、利润字段。 */
export function buildQuoteDetail(db: AppDb, quoteId: number, user: AuthUser) {
  const quote = db.select().from(schema.quotes).where(eq(schema.quotes.id, quoteId)).get();
  if (!quote) return null;
  if (!canAccessOwner(db, user, quote.ownerId)) return null;
  const admin = hasPermission(user, 'quotes.cost.view') || hasPermission(user, 'products.manage');

  const customer = db.select().from(schema.customers).where(eq(schema.customers.id, quote.customerId)).get();
  const company = quote.companyProfileId
    ? db.select().from(schema.companyProfiles).where(eq(schema.companyProfiles.id, quote.companyProfileId)).get()
    : undefined;
  const term = quote.termTemplateId
    ? db.select().from(schema.termTemplates).where(eq(schema.termTemplates.id, quote.termTemplateId)).get()
    : undefined;
  const owner = quote.ownerId
    ? db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(eq(schema.users.id, quote.ownerId)).get()
    : undefined;

  const itemRows = db
    .select()
    .from(schema.quoteItems)
    .where(eq(schema.quoteItems.quoteId, quoteId))
    .orderBy(asc(schema.quoteItems.lineNo), asc(schema.quoteItems.id))
    .all();
  const { calc, missingCurrencies } = calcQuoteItems(db, itemRows, quote.fxRate);
  const profitUnavailable = admin && missingCurrencies.length > 0;

  const productIds = [...new Set(itemRows.map((i) => i.productId).filter((id): id is number => id !== null))];
  const productRows = productIds.length
    ? db.select().from(schema.products).where(inArray(schema.products.id, productIds)).all()
    : [];
  const productMap = new Map(productRows.map((p) => [p.id, p]));

  const items = itemRows.map((item, index) => {
    const c = calc.lines[index]!;
    const product = item.productId !== null ? productMap.get(item.productId) : undefined;
    const snapshotSpecs = parseSpecs(item.specSnapshot);
    const pack = packagingSummary(specForQuoteItem(item), item.qty);
    const packagingFields = pack.ok
      ? {
          packagingModel: item.packagingModel,
          packageCount: pack.result.totalPackages,
          packageUnit: pack.result.unitLabel,
          packageVolumeM3: pack.result.totalVolumeM3,
          packageWeightKg: pack.result.totalWeightKg,
          packagingError: null,
        }
      : {
          packagingModel: item.packagingModel,
          packageCount: null,
          packageUnit: '',
          packageVolumeM3: null,
          packageWeightKg: null,
          packagingError: pack.message,
        };
    const base = {
      id: item.id,
      lineNo: item.lineNo,
      productId: item.productId,
      variantId: item.variantId ?? null,
      sku: item.skuSnapshot || product?.sku || '',
      nameZh: item.nameSnapshot || product?.nameZh || '',
      nameEn: item.nameEnSnapshot || product?.nameEn || '',
      descZh: item.descSnapshot || product?.descZh || '',
      descEn: item.descEnSnapshot || product?.descEn || '',
      specs: Object.keys(snapshotSpecs).length > 0 ? snapshotSpecs : parseSpecs(product?.specsJson),
      imagePath: product?.imagePath ?? null,
      unit: item.unit,
      qty: item.qty,
      unitPrice: profitUnavailable ? item.unitPrice : c.unitPrice,
      lineTotal: profitUnavailable ? item.lineTotal : c.lineTotal,
      cartons: item.pcsPerCarton && item.pcsPerCarton > 0 ? Math.ceil(item.qty / item.pcsPerCarton) : null,
      cartonLCm: item.cartonLCm,
      cartonWCm: item.cartonWCm,
      cartonHCm: item.cartonHCm,
      pcsPerCarton: item.pcsPerCarton,
      grossWeightKg: item.grossWeightKg,
      ...packagingFields,
    };
    if (!admin) return base;
    return {
      ...base,
      costCurrency: item.costCurrency,
      unitCost: item.unitCost,
      unitCostQuote: profitUnavailable ? null : c.unitCostQuote,
      priceMode: item.priceMode,
      markupPct: c.markupPct,
      fixedAddon: c.fixedAddon,
      manualUnitPrice: c.manualUnitPrice,
      lineCost: profitUnavailable ? null : c.lineCost,
      lineProfit: profitUnavailable ? null : c.lineProfit,
    };
  });

  const storedTotalAmount = Math.round((itemRows.reduce((sum, item) => sum + item.lineTotal, 0) + Number.EPSILON) * 1_000_000) / 1_000_000;
  const totals: Record<string, number | null> = {
    totalQty: calc.totalQty,
    totalAmount: profitUnavailable ? storedTotalAmount : calc.totalAmount,
  };
  if (admin) {
    totals.totalCost = profitUnavailable ? null : calc.totalCost;
    totals.totalProfit = profitUnavailable ? null : calc.totalProfit;
    totals.markupOnCostPct = profitUnavailable ? null : calc.markupOnCostPct;
    totals.grossMarginPct = profitUnavailable || calc.grossMarginPct === null ? null : roundTo(calc.grossMarginPct, 4);
  }

  const approvalSettings = getApprovalSettings(db);
  const approvalEval = profitUnavailable ? { required: true, reasons: ['成本币种缺少有效汇率：' + missingCurrencies.join('、')] } : evaluateApproval({
    itemCount: itemRows.length,
    totalAmount: calc.totalAmount,
    totalCost: calc.totalCost,
    totalProfit: calc.totalProfit,
    grossMarginPct: calc.grossMarginPct,
  }, approvalSettings.minGrossMarginPct);
  const latestApprovalRow = getLatestQuoteApproval(db, quoteId);
  let latestApproval: ReturnType<typeof approvalToJson> | null = null;
  if (latestApprovalRow) {
    const userRows = db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).all();
    latestApproval = approvalToJson(latestApprovalRow, new Map(userRows.map((u) => [u.id, u.name])), false);
  }
  const id = quote.id;
  const canIssueVersion =
    hasPermission(user, 'quotes.issue') &&
    itemRows.length > 0 &&
    (quote.status === 'approved' || (quote.status === 'draft' && !approvalEval.required));
  const approvalSelfBlocked =
    quote.status === 'pending_approval' &&
    approvalSettings.blockSelfApproval &&
    latestApprovalRow?.status === 'pending' &&
    latestApprovalRow.requestedBy === user.id;

  return {
    id: quote.id,
    quoteNo: quote.quoteNo,
    title: quote.title,
    status: quote.status,
    currency: quote.currency,
    fxRate: roundTo(quote.fxRate, 6),
    fxRateAt: quote.fxRateAt,
    language: quote.language,
    tradeTerm: quote.tradeTerm,
    portLoading: quote.portLoading,
    portDischarge: quote.portDischarge,
    validUntil: quote.validUntil,
    paymentTermsOverride: quote.paymentTermsOverride,
    note: quote.note,
    customerId: quote.customerId,
    companyProfileId: quote.companyProfileId,
    bankAccountId: quote.bankAccountId,
    termTemplateId: quote.termTemplateId,
    ownerId: quote.ownerId,
    createdAt: quote.createdAt,
    updatedAt: quote.updatedAt,
    canEdit: hasPermission(user, 'quotes.edit') && quote.status === 'draft',
    canDelete: hasPermission(user, 'quotes.delete') && ['draft', 'pending_approval', 'approved'].includes(quote.status),
    canSubmitApproval: hasPermission(user, 'quotes.submit') && quote.status === 'draft' && itemRows.length > 0,
    canWithdrawApproval: hasPermission(user, 'quotes.submit') && quote.status === 'pending_approval',
    canApprove: hasPermission(user, 'quotes.approve') && quote.status === 'pending_approval' && !approvalSelfBlocked,
    canIssueVersion,
    approvalRequired: approvalEval.required,
    approvalRuleReasons: approvalEval.reasons,
    approvalMinGrossMarginPct: approvalSettings.minGrossMarginPct,
    approvalBlockSelfApproval: approvalSettings.blockSelfApproval,
    approvalSelfBlocked,
    latestApproval,
    customer: customer
      ? {
          id: customer.id,
          name: customer.name,
          country: customer.country,
          contacts: parseJsonArray<Contact>(customer.contactsJson, []),
          language: customer.language,
          defaultCurrency: customer.defaultCurrency,
          defaultTradeTerm: customer.defaultTradeTerm,
          defaultPaymentTerms: customer.defaultPaymentTerms,
        }
      : null,
    companyProfile: company
      ? {
          id: company.id,
          nameZh: company.nameZh,
          nameEn: company.nameEn,
          addressZh: company.addressZh,
          addressEn: company.addressEn,
          phone: company.phone,
          email: company.email,
          website: company.website,
          logoPath: company.logoPath,
          bankInfo: parseJsonObject<BankInfo>(company.bankInfoJson, { ...EMPTY_BANK }),
        }
      : null,
    termTemplate: term
      ? {
          id: term.id,
          name: term.name,
          tradeTerm: term.tradeTerm,
          paymentTermsZh: term.paymentTermsZh,
          paymentTermsEn: term.paymentTermsEn,
          deliveryTermsZh: term.deliveryTermsZh,
          deliveryTermsEn: term.deliveryTermsEn,
          warrantyZh: term.warrantyZh,
          warrantyEn: term.warrantyEn,
          validityDays: term.validityDays,
          extraTerms: parseJsonArray<string>(term.extraTermsJson, []),
        }
      : null,
    owner: owner ?? null,
    items,
    totals,
    ...(profitUnavailable ? { profitUnavailableReason: 'COST_FX_MISSING' } : {}),
  };
}

export interface QuoteListFilters {
  status?: string;
  search?: string;
}

/** 惰性过期：已发送 / 已批准 / 待审批且超过有效期的报价自动转为 expired，并关闭待审批申请。 */
export function expireDueQuotes(db: AppDb): number {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const rows = db
    .select()
    .from(schema.quotes)
    .where(and(inArray(schema.quotes.status, ['pending_approval', 'approved', 'sent']), isNotNull(schema.quotes.validUntil)))
    .all()
    .filter((q) => q.validUntil !== null && q.validUntil < today);
  if (rows.length === 0) return 0;
  const stamp = nowIso();
  db.transaction((tx) => {
    for (const q of rows) {
      if (q.status === 'pending_approval') {
        const pending = tx
          .select()
          .from(schema.quoteApprovals)
          .where(and(eq(schema.quoteApprovals.quoteId, q.id), eq(schema.quoteApprovals.status, 'pending')))
          .all();
        for (const a of pending) {
          tx.update(schema.quoteApprovals)
            .set({ status: 'withdrawn', decidedAt: stamp, decisionNote: '报价已过期，审批自动关闭' })
            .where(eq(schema.quoteApprovals.id, a.id))
            .run();
        }
      }
      tx.update(schema.quotes).set({ status: 'expired', updatedAt: stamp }).where(eq(schema.quotes.id, q.id)).run();
    }
  });
  for (const q of rows) {
    writeAudit(db, null, 'QUOTE_EXPIRED', 'quote', q.id, { quoteNo: q.quoteNo, validUntil: q.validUntil, fromStatus: q.status });
  }
  return rows.length;
}

/** 报价列表：汇总金额按引擎复算；sales 不返回成本/利润字段。 */
export function listQuoteSummaries(db: AppDb, user: AuthUser, filters: QuoteListFilters = {}) {
  const admin = hasPermission(user, 'quotes.cost.view') || hasPermission(user, 'products.manage');
  const scopeIds = getScopedOwnerIds(db, user);
  const allRows = db.select().from(schema.quotes).orderBy(desc(schema.quotes.updatedAt), desc(schema.quotes.id)).all();
  const rows = scopeIds === null ? allRows : allRows.filter((q) => q.ownerId !== null && scopeIds.includes(q.ownerId));
  const customerRows = db.select({ id: schema.customers.id, name: schema.customers.name }).from(schema.customers).all();
  const customerMap = new Map(customerRows.map((c) => [c.id, c.name]));
  const ownerRows = db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).all();
  const ownerMap = new Map(ownerRows.map((u) => [u.id, u.name]));
  const itemRows = rows.length
    ? db.select().from(schema.quoteItems).where(inArray(schema.quoteItems.quoteId, rows.map((r) => r.id))).all()
    : [];
  const itemsByQuote = new Map<number, QuoteItemRow[]>();
  for (const item of itemRows) {
    const list = itemsByQuote.get(item.quoteId) ?? [];
    list.push(item);
    itemsByQuote.set(item.quoteId, list);
  }

  const statusFilter = filters.status && filters.status !== 'all' ? filters.status : null;
  const keyword = filters.search?.trim().toLowerCase() ?? '';

  const summaries = rows.map((quote) => {
    const items = itemsByQuote.get(quote.id) ?? [];
    const { calc, missingCurrencies } = calcQuoteItems(db, items, quote.fxRate);
    const profitUnavailable = admin && missingCurrencies.length > 0;
    const customerName = customerMap.get(quote.customerId) ?? '';
    const summary: Record<string, unknown> = {
      id: quote.id,
      quoteNo: quote.quoteNo,
      title: quote.title,
      customerId: quote.customerId,
      customerName,
      status: quote.status,
      currency: quote.currency,
      fxRate: roundTo(quote.fxRate, 6),
      language: quote.language,
      tradeTerm: quote.tradeTerm,
      itemCount: items.length,
      totalQty: calc.totalQty,
      totalAmount: profitUnavailable ? Math.round((items.reduce((sum, item) => sum + item.lineTotal, 0) + Number.EPSILON) * 1_000_000) / 1_000_000 : calc.totalAmount,
      ownerName: quote.ownerId !== null ? (ownerMap.get(quote.ownerId) ?? '') : '',
      createdAt: quote.createdAt,
      updatedAt: quote.updatedAt,
    };
    if (admin) {
      summary.totalCost = profitUnavailable ? null : calc.totalCost;
      summary.totalProfit = profitUnavailable ? null : calc.totalProfit;
      summary.markupOnCostPct = profitUnavailable ? null : calc.markupOnCostPct;
      summary.grossMarginPct = profitUnavailable || calc.grossMarginPct === null ? null : roundTo(calc.grossMarginPct, 4);
      if (profitUnavailable) summary.profitUnavailableReason = 'COST_FX_MISSING';
    }
    return summary;
  });

  return summaries.filter((summary) => {
    if (statusFilter && summary.status !== statusFilter) return false;
    if (!keyword) return true;
    const haystack = `${String(summary.quoteNo)} ${String(summary.title)} ${String(summary.customerName)}`.toLowerCase();
    return haystack.includes(keyword);
  });
}

/** 生成当日报价单号：QW-YYYYMMDD-###。 */
export function nextQuoteNo(db: AppDb, date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const prefix = `QW-${y}${m}${d}-`;
  const rows = db
    .select({ quoteNo: schema.quotes.quoteNo })
    .from(schema.quotes)
    .where(like(schema.quotes.quoteNo, `${prefix}%`))
    .all();
  let max = 0;
  for (const row of rows) {
    const n = Number(row.quoteNo.slice(prefix.length));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

/** 汇率变动后，用已固化的底价重算每行单价与小计并写回。 */
export function recalcStoredItems(db: AppDb, quoteId: number, fxRate: number): void {
  const items = db.select().from(schema.quoteItems).where(eq(schema.quoteItems.quoteId, quoteId)).all();
  for (const item of items) {
    const resolvedCostRate = costFxRate(db, item.costCurrency);
    // 缺失第三币种汇率时不按 1:1 重算该行，保留原单价/小计，避免失真。
    if (resolvedCostRate === null && item.priceMode !== 'manual') continue;
    const costRate = resolvedCostRate ?? 1;
    const cols = computeItemColumns(fxRate, {
      qty: item.qty,
      unitCost: item.unitCost * costRate,
      priceMode: item.priceMode,
      markupPct: item.markupPct,
      fixedAddon: item.fixedAddon,
      manualUnitPrice: item.priceMode === 'manual' ? item.unitPrice : null,
    });
    db.update(schema.quoteItems)
      .set({ unitPrice: cols.unitPrice, lineTotal: cols.lineTotal })
      .where(eq(schema.quoteItems.id, item.id))
      .run();
  }
}

export function findLatestFx(db: AppDb, quoteCurrency: string) {
  return db
    .select()
    .from(schema.fxRates)
    .where(eq(schema.fxRates.quoteCurrency, quoteCurrency))
    .orderBy(desc(schema.fxRates.effectiveAt), desc(schema.fxRates.id))
    .get();
}

export interface LoadingResponse {
  container: { code: string; name: string; usableVolumeM3: number; maxPayloadKg: number };
  result: LoadingResult;
  skipped: { itemId: number; name: string; reason: string }[];
}

/** 报价单装柜 L1：用明细行固化的包装参数逐行估算；缺少箱规的行跳过并说明原因。 */
export function computeLoadingForQuote(db: AppDb, quoteId: number, containerCode: string): LoadingResponse | null {
  const quote = db.select().from(schema.quotes).where(eq(schema.quotes.id, quoteId)).get();
  if (!quote) return null;
  const container = db
    .select()
    .from(schema.containerSpecs)
    .where(and(eq(schema.containerSpecs.code, containerCode), eq(schema.containerSpecs.active, true)))
    .get();
  if (!container) return null;

  const items = db
    .select()
    .from(schema.quoteItems)
    .where(eq(schema.quoteItems.quoteId, quoteId))
    .orderBy(asc(schema.quoteItems.lineNo), asc(schema.quoteItems.id))
    .all();

  const skipped: LoadingResponse['skipped'] = [];
  const inputLines: Parameters<typeof estimateLoading>[0]['lines'] = [];
  for (const item of items) {
    const pack = packagingSummary(specForQuoteItem(item), item.qty);
    if (!pack.ok) {
      skipped.push({
        itemId: item.id,
        name: item.nameSnapshot || item.skuSnapshot,
        reason: pack.message,
      });
      continue;
    }
    for (const unit of pack.result.units) {
      inputLines.push({
        id: String(item.id),
        qty: unit.count,
        pcsPerCarton: 1,
        cartonLengthCm: unit.lengthCm,
        cartonWidthCm: unit.widthCm,
        cartonHeightCm: unit.heightCm,
        grossWeightKg: unit.grossWeightKg,
      });
    }
  }

  let result: LoadingResult;
  try {
    result = estimateLoading({
      container: {
        code: container.code,
        name: container.name,
        usableVolumeM3: container.usableVolumeM3,
        maxPayloadKg: container.maxPayloadKg,
      },
      lines: inputLines,
    });
  } catch (error) {
    if (error instanceof EngineError) {
      return {
        container: {
          code: container.code,
          name: container.name,
          usableVolumeM3: container.usableVolumeM3,
          maxPayloadKg: container.maxPayloadKg,
        },
        result: estimateLoading({
          container: {
            code: container.code,
            name: container.name,
            usableVolumeM3: container.usableVolumeM3,
            maxPayloadKg: container.maxPayloadKg,
          },
          lines: [],
        }),
        skipped: [...skipped, { itemId: 0, name: '全部明细', reason: error.message }],
      };
    }
    throw error;
  }

  return {
    container: {
      code: container.code,
      name: container.name,
      usableVolumeM3: container.usableVolumeM3,
      maxPayloadKg: container.maxPayloadKg,
    },
    result,
    skipped,
  };
}

export { nowIso };
