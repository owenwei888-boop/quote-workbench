import { and, asc, desc, eq, like } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import * as schema from '../db/schema.js';
import { nowIso, parseJsonArray, parseJsonObject } from '../lib/http.js';
import { calcForItems, EMPTY_BANK, EMPTY_CONTACT, missingCostFxCurrencies, parseSpecs, type BankInfo, type Contact } from '../services/quotes.js';
import { getTemplateOptions } from '../services/quoteTemplates.js';
import type {
  DocBankInfo,
  DocCompany,
  DocCustomer,
  DocItem,
  DocLanguage,
  DocTemplate,
  DocTermTemplate,
  DocTemplateOptions,
  DocType,
  DocumentSnapshot,
} from './types.js';

export interface VersionItemInternal {
  productId: number | null;
  variantId: number | null;
  skuSnapshot: string;
  nameSnapshot: string;
  nameEnSnapshot: string;
  descSnapshot: string;
  descEnSnapshot: string;
  specSnapshot: string;
  unit: string;
  qty: number;
  costCurrency: string;
  unitCost: number;
  priceMode: 'percent' | 'fixed' | 'manual';
  markupPct: number | null;
  fixedAddon: number | null;
  unitPrice: number;
  lineTotal: number;
  cartonLCm: number | null;
  cartonWCm: number | null;
  cartonHCm: number | null;
  pcsPerCarton: number | null;
  grossWeightKg: number | null;
  packagingModel?: 'carton_pack' | 'multi_box' | 'pallet_stack' | 'roll_length';
  packagingJson?: string;
}

export interface VersionInternal {
  title: string;
  customerId: number;
  companyProfileId: number | null;
  bankAccountId: number | null;
  termTemplateId: number | null;
  language: DocLanguage;
  tradeTerm: string;
  portLoading: string;
  portDischarge: string;
  validUntil: string | null;
  paymentTermsOverride: string | null;
  note: string;
  currency: string;
  fxRate: number;
  fxRateAt: string;
  items: VersionItemInternal[];
}

/** quote_versions.snapshot_json 的结构：doc 为客户视角快照；internal 用于派生新版本时恢复底价与加点设置。 */
export interface VersionSnapshot {
  doc: DocumentSnapshot;
  internal: VersionInternal;
}

export function parseVersionSnapshot(json: string): VersionSnapshot {
  return JSON.parse(json) as VersionSnapshot;
}

function buildDocItems(
  db: AppDb,
  quote: schema.QuoteRow,
  itemRows: schema.QuoteItemRow[],
): { items: DocItem[]; totalQty: number; totalAmount: number } {
  const calc = calcForItems(itemRows, quote.fxRate, db);
  const missingFx = missingCostFxCurrencies(db, itemRows).length > 0;
  const productIds = [...new Set(itemRows.map((i) => i.productId).filter((id): id is number => id !== null))];
  const productMap = new Map<number, schema.ProductRow>();
  for (const id of productIds) {
    const row = db.select().from(schema.products).where(eq(schema.products.id, id)).get();
    if (row) productMap.set(id, row);
  }

  const items: DocItem[] = itemRows.map((item, index) => {
    const product = item.productId !== null ? productMap.get(item.productId) : undefined;
    const calcLine = calc.lines[index]!;
    const snapshotSpecs = parseSpecs(item.specSnapshot);
    return {
      lineNo: item.lineNo,
      sku: item.skuSnapshot || product?.sku || '',
      nameZh: item.nameSnapshot || product?.nameZh || '',
      nameEn: item.nameEnSnapshot || product?.nameEn || '',
      descZh: item.descSnapshot || product?.descZh || '',
      descEn: item.descEnSnapshot || product?.descEn || '',
      specs: Object.keys(snapshotSpecs).length > 0 ? snapshotSpecs : parseSpecs(product?.specsJson),
      unit: item.unit,
      qty: item.qty,
      unitPrice: missingFx ? item.unitPrice : calcLine.unitPrice,
      lineTotal: missingFx ? item.lineTotal : calcLine.lineTotal,
    };
  });
  const storedTotal = Math.round((itemRows.reduce((sum, item) => sum + item.lineTotal, 0) + Number.EPSILON) * 1_000_000) / 1_000_000;
  return { items, totalQty: calc.totalQty, totalAmount: missingFx ? storedTotal : calc.totalAmount };
}

function getCompanyDoc(db: AppDb, companyProfileId: number | null, bankAccountId: number | null = null): DocCompany | null {
  if (companyProfileId === null) return null;
  const row = db.select().from(schema.companyProfiles).where(eq(schema.companyProfiles.id, companyProfileId)).get();
  if (!row) return null;
  let bank = parseJsonObject<BankInfo>(row.bankInfoJson, { ...EMPTY_BANK });
  if (bankAccountId !== null) {
    const account = db
      .select()
      .from(schema.bankAccounts)
      .where(and(eq(schema.bankAccounts.id, bankAccountId), eq(schema.bankAccounts.companyProfileId, companyProfileId)))
      .get();
    if (account) {
      bank = {
        beneficiary: account.beneficiary || bank.beneficiary,
        bankName: account.bankName || bank.bankName,
        bankAddress: account.bankAddress || bank.bankAddress,
        accountNo: account.accountNo || bank.accountNo,
        swiftCode: account.swiftCode || bank.swiftCode,
      };
    }
  }
  const bankInfo: DocBankInfo = {
    beneficiary: bank.beneficiary,
    bankName: bank.bankName,
    bankAddress: bank.bankAddress,
    accountNo: bank.accountNo,
    swiftCode: bank.swiftCode,
  };
  return {
    nameZh: row.nameZh,
    nameEn: row.nameEn,
    addressZh: row.addressZh,
    addressEn: row.addressEn,
    phone: row.phone,
    email: row.email,
    website: row.website,
    bankInfo,
  };
}

function getCustomerDoc(db: AppDb, customerId: number): DocCustomer | null {
  const row = db.select().from(schema.customers).where(eq(schema.customers.id, customerId)).get();
  if (!row) return null;
  const contacts = parseJsonArray<Contact>(row.contactsJson, [{ ...EMPTY_CONTACT }]);
  return {
    name: row.name,
    country: row.country,
    contacts: contacts.map((c) => ({ name: c.name ?? '', email: c.email ?? '', phone: c.phone ?? '' })),
  };
}

function getTermDoc(db: AppDb, termTemplateId: number | null): DocTermTemplate | null {
  if (termTemplateId === null) return null;
  const row = db.select().from(schema.termTemplates).where(eq(schema.termTemplates.id, termTemplateId)).get();
  if (!row) return null;
  return {
    name: row.name,
    tradeTerm: row.tradeTerm,
    paymentTermsZh: row.paymentTermsZh,
    paymentTermsEn: row.paymentTermsEn,
    deliveryTermsZh: row.deliveryTermsZh,
    deliveryTermsEn: row.deliveryTermsEn,
    warrantyZh: row.warrantyZh,
    warrantyEn: row.warrantyEn,
    validityDays: row.validityDays,
    extraTerms: parseJsonArray<string>(row.extraTermsJson, []),
  };
}

export interface LiveDocOptions {
  language?: DocLanguage;
  templateCode?: DocTemplate;
  docType?: DocType;
  docNo?: string;
  versionLabel?: string;
  issuedAt?: string;
}

/** 用当前报价数据生成客户视角快照（草稿预览 / 生成版本时使用）。 */
export function buildLiveDocument(db: AppDb, quoteId: number, opts: LiveDocOptions = {}): DocumentSnapshot | null {
  const quote = db.select().from(schema.quotes).where(eq(schema.quotes.id, quoteId)).get();
  if (!quote) return null;
  const itemRows = db
    .select()
    .from(schema.quoteItems)
    .where(eq(schema.quoteItems.quoteId, quoteId))
    .orderBy(asc(schema.quoteItems.lineNo), asc(schema.quoteItems.id))
    .all();
  const itemsCalc = buildDocItems(db, quote, itemRows);
  let salesperson: DocumentSnapshot['salesperson'] = null;
  if (quote.salespersonJson) {
    try {
      const parsed = JSON.parse(quote.salespersonJson) as Partial<NonNullable<DocumentSnapshot['salesperson']>>;
      salesperson = { name: String(parsed.name ?? ''), jobTitle: String(parsed.jobTitle ?? ''), mobile: String(parsed.mobile ?? ''), whatsapp: String(parsed.whatsapp ?? ''), wechat: String(parsed.wechat ?? '') };
    } catch { salesperson = null; }
  }
  const templateOptions = getTemplateOptions(db, opts.templateCode ?? quote.templateCode ?? 'classic');
  return {
    docType: opts.docType ?? 'quotation',
    docNo: opts.docNo ?? quote.quoteNo,
    versionLabel: opts.versionLabel ?? 'DRAFT',
    issuedAt: opts.issuedAt ?? nowIso(),
    validUntil: quote.validUntil,
    language: opts.language ?? quote.language,
    templateCode: templateOptions.code,
    templateOptions,
    currency: quote.currency,
    tradeTerm: quote.tradeTerm,
    portLoading: quote.portLoading,
    portDischarge: quote.portDischarge,
    paymentTermsOverride: quote.paymentTermsOverride,
    company: getCompanyDoc(db, quote.companyProfileId, quote.bankAccountId),
    customer: getCustomerDoc(db, quote.customerId),
    ...(salesperson ? { salesperson } : {}),
    termTemplate: getTermDoc(db, quote.termTemplateId),
    items: itemsCalc.items,
    totals: { totalQty: itemsCalc.totalQty, totalAmount: itemsCalc.totalAmount },
  };
}

/** 生成可存储的版本快照：doc（对外） + internal（派生新版本时恢复工作底稿）。 */
export function buildVersionSnapshot(
  db: AppDb,
  quoteId: number,
  opts: { versionNo: number; language?: DocLanguage; templateCode?: DocTemplate },
): VersionSnapshot | null {
  const quote = db.select().from(schema.quotes).where(eq(schema.quotes.id, quoteId)).get();
  if (!quote) return null;
  const itemRows = db
    .select()
    .from(schema.quoteItems)
    .where(eq(schema.quoteItems.quoteId, quoteId))
    .orderBy(asc(schema.quoteItems.lineNo), asc(schema.quoteItems.id))
    .all();
  const language = opts.language ?? quote.language;
  const templateCode = opts.templateCode ?? quote.templateCode ?? 'classic';
  const now = nowIso();
  const doc = buildLiveDocument(db, quoteId, {
    language,
    templateCode,
    docType: 'quotation',
    docNo: quote.quoteNo,
    versionLabel: 'v' + opts.versionNo,
    issuedAt: now,
  });
  if (!doc) return null;
  const internal: VersionInternal = {
    title: quote.title,
    customerId: quote.customerId,
    companyProfileId: quote.companyProfileId,
    bankAccountId: quote.bankAccountId,
    termTemplateId: quote.termTemplateId,
    language,
    tradeTerm: quote.tradeTerm,
    portLoading: quote.portLoading,
    portDischarge: quote.portDischarge,
    validUntil: quote.validUntil,
    paymentTermsOverride: quote.paymentTermsOverride,
    note: quote.note,
    currency: quote.currency,
    fxRate: quote.fxRate,
    fxRateAt: quote.fxRateAt,
    items: itemRows.map((item) => ({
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
    })),
  };
  return { doc, internal };
}

export function getLatestVersionRow(db: AppDb, quoteId: number): schema.QuoteVersionRow | undefined {
  return db
    .select()
    .from(schema.quoteVersions)
    .where(eq(schema.quoteVersions.quoteId, quoteId))
    .orderBy(desc(schema.quoteVersions.versionNo))
    .limit(1)
    .get();
}

export function getVersionRow(db: AppDb, quoteId: number, versionNo: number): schema.QuoteVersionRow | undefined {
  return db
    .select()
    .from(schema.quoteVersions)
    .where(eq(schema.quoteVersions.quoteId, quoteId))
    .orderBy(desc(schema.quoteVersions.versionNo))
    .all()
    .find((row) => row.versionNo === versionNo);
}

/** 由报价版本生成 PI 的客户视角快照（不可变；不含任何成本/利润字段）。 */
export function buildPiDocument(
  versionDoc: DocumentSnapshot,
  opts: { piNo: string; issuedAt: string; language?: DocLanguage; templateCode?: DocTemplate; templateOptions?: DocTemplateOptions },
): DocumentSnapshot {
  const sourceLabel = versionDoc.docNo + ' ' + versionDoc.versionLabel;
  return {
    ...versionDoc,
    docType: 'proforma_invoice',
    docNo: opts.piNo,
    versionLabel: sourceLabel,
    issuedAt: opts.issuedAt,
    language: opts.language ?? versionDoc.language,
    templateCode: opts.templateCode ?? versionDoc.templateCode,
    templateOptions: opts.templateOptions ?? versionDoc.templateOptions,
  };
}

/** 生成当日 PI 编号：PI-YYYYMMDD-###。 */
export function nextPiNo(db: AppDb, date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const prefix = 'PI-' + y + m + d + '-';
  const rows = db
    .select({ piNo: schema.proformaInvoices.piNo })
    .from(schema.proformaInvoices)
    .where(like(schema.proformaInvoices.piNo, prefix + '%'))
    .all();
  let max = 0;
  for (const row of rows) {
    const n = Number(row.piNo.slice(prefix.length));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return prefix + String(max + 1).padStart(3, '0');
}
