import { and, asc, desc, eq, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import {
  companyProfiles,
  bankAccounts,
  quoteTemplates,
  containerSpecs,
  fxRates,
  termTemplates,
  quotes,
  type CompanyProfileRow,
  type TermTemplateRow,
} from '../db/schema.js';
import {
  fail,
  hasPermission,
  nowIso,
  parseBody,
  parseId,
  parseJsonArray,
  parseJsonObject,
  requirePermission,
  type AppEnv,
} from '../lib/http.js';
import { EMPTY_BANK, type BankInfo } from '../services/quotes.js';
import { ALL_TEMPLATE_FIELDS, listQuoteTemplates, normalizeVisibleFields } from '../services/quoteTemplates.js';

const bankSchema = z
  .object({
    beneficiary: z.string().trim().max(200).optional().default(''),
    bankName: z.string().trim().max(200).optional().default(''),
    bankAddress: z.string().trim().max(300).optional().default(''),
    accountNo: z.string().trim().max(100).optional().default(''),
    swiftCode: z.string().trim().max(40).optional().default(''),
  })
  .optional();

const companySchema = z.object({
  nameZh: z.string().trim().min(1, '中文名称必填').max(200),
  nameEn: z.string().trim().max(200).optional().default(''),
  addressZh: z.string().trim().max(300).optional().default(''),
  addressEn: z.string().trim().max(300).optional().default(''),
  phone: z.string().trim().max(60).optional().default(''),
  email: z.string().trim().max(200).optional().default(''),
  website: z.string().trim().max(200).optional().default(''),
  taxId: z.string().trim().max(100).optional().default(''),
  customsCode: z.string().trim().max(100).optional().default(''),
  defaultLanguage: z.enum(['zh', 'en']).optional().default('zh'),
  isDefault: z.boolean().optional().default(false),
  active: z.boolean().optional().default(true),
  bankInfo: bankSchema,
});

const bankAccountSchema = z.object({
  companyProfileId: z.number().int().positive('请选择外销主体'),
  name: z.string().trim().min(1, '账户名称必填').max(120),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, '币种为 3 位字母').optional().default('USD'),
  beneficiary: z.string().trim().max(200).optional().default(''),
  bankName: z.string().trim().max(200).optional().default(''),
  bankAddress: z.string().trim().max(300).optional().default(''),
  accountNo: z.string().trim().max(100).optional().default(''),
  swiftCode: z.string().trim().max(40).optional().default(''),
  isDefault: z.boolean().optional().default(false),
  active: z.boolean().optional().default(true),
});

const quoteTemplateSchema = z.object({
  name: z.string().trim().min(1, '模板名称必填').max(80),
  language: z.enum(['zh', 'en']).optional().default('en'),
  headerStyle: z.enum(['classic', 'modern']).optional().default('classic'),
  layout: z.enum(['standard', 'single']).optional().default('standard'),
  paper: z.enum(['A4', 'Letter']).optional().default('A4'),
  accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, '强调色需为 #RRGGBB').optional().default('#2563eb'),
  visibleFields: z.array(z.enum(['sku', 'specs', 'desc', 'terms', 'bank', 'signatures', 'stamp'])).max(20).optional().default([...ALL_TEMPLATE_FIELDS]),
  defaultTermTemplateId: z.number().int().positive().nullable().optional(),
  isDefault: z.boolean().optional().default(false),
  active: z.boolean().optional().default(true),
});

const termSchema = z.object({
  name: z.string().trim().min(1, '模板名称必填').max(100),
  tradeTerm: z.string().trim().max(20).optional().default('FOB'),
  paymentTermsZh: z.string().trim().max(1000).optional().default(''),
  paymentTermsEn: z.string().trim().max(1000).optional().default(''),
  deliveryTermsZh: z.string().trim().max(1000).optional().default(''),
  deliveryTermsEn: z.string().trim().max(1000).optional().default(''),
  warrantyZh: z.string().trim().max(1000).optional().default(''),
  warrantyEn: z.string().trim().max(1000).optional().default(''),
  validityDays: z.number().int().min(1).max(365).optional().default(30),
  extraTerms: z.array(z.string().trim().min(1).max(500)).max(20).optional().default([]),
  isDefault: z.boolean().optional().default(false),
});

const containerSchema = z.object({
  name: z.string().trim().min(1).max(50),
  usableVolumeM3: z.number().finite().positive('可用容积必须大于 0'),
  maxPayloadKg: z.number().finite().positive('限重必须大于 0'),
  note: z.string().trim().max(500).optional().default(''),
  active: z.boolean().optional().default(true),
});

const fxSchema = z.object({
  quoteCurrency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, '币种为 3 位字母').optional().default('USD'),
  rate: z.number().finite().positive('汇率必须大于 0'),
  effectiveAt: z.string().trim().optional(),
  source: z.string().trim().max(100).optional().default('manual'),
});

function companyToJson(row: CompanyProfileRow) {
  return {
    id: row.id,
    nameZh: row.nameZh,
    nameEn: row.nameEn,
    addressZh: row.addressZh,
    addressEn: row.addressEn,
    phone: row.phone,
    email: row.email,
    website: row.website,
    taxId: row.taxId,
    customsCode: row.customsCode,
    logoPath: row.logoPath,
    bankInfo: parseJsonObject<BankInfo>(row.bankInfoJson, { ...EMPTY_BANK }),
    defaultLanguage: row.defaultLanguage,
    isDefault: row.isDefault,
    active: row.active,
  };
}

function termToJson(row: TermTemplateRow) {
  return {
    id: row.id,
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
    isDefault: row.isDefault,
  };
}

function bankAccountToJson(row: typeof bankAccounts.$inferSelect) {
  return {
    id: row.id,
    companyProfileId: row.companyProfileId,
    name: row.name,
    currency: row.currency,
    beneficiary: row.beneficiary,
    bankName: row.bankName,
    bankAddress: row.bankAddress,
    accountNo: row.accountNo,
    swiftCode: row.swiftCode,
    isDefault: row.isDefault,
    active: row.active,
    createdAt: row.createdAt,
  };
}

export function registerSettingsRoutes(app: Hono<AppEnv>, db: AppDb): void {
  // 基础资料一次性下发（admin / sales 都可读）
  app.get('/api/settings', (c) => {
    const companies = db.select().from(companyProfiles).orderBy(asc(companyProfiles.id)).all();
    const accounts = db.select().from(bankAccounts).orderBy(desc(bankAccounts.isDefault), asc(bankAccounts.id)).all();
    const terms = db.select().from(termTemplates).orderBy(asc(termTemplates.id)).all();
    const containers = db.select().from(containerSpecs).orderBy(asc(containerSpecs.id)).all();
    const history = db
      .select()
      .from(fxRates)
      .orderBy(desc(fxRates.effectiveAt), desc(fxRates.id))
      .limit(30)
      .all();
    const latestFx: Record<string, (typeof history)[number]> = {};
    for (const row of history) {
      if (!latestFx[row.quoteCurrency]) latestFx[row.quoteCurrency] = row;
    }
    return c.json({
      companyProfiles: companies.map(companyToJson),
      bankAccounts: accounts.map(bankAccountToJson),
      termTemplates: terms.map(termToJson),
      containers,
      fxHistory: history,
      latestFx,
    });
  });

  // ---- 公司抬头 ----
  app.post('/api/company-profiles', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, companySchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const now = nowIso();
    const created = db.transaction((tx) => {
      const hasExisting = Boolean(tx.select({ id: companyProfiles.id }).from(companyProfiles).limit(1).get());
      const isDefault = data.isDefault || !hasExisting;
      if (isDefault) tx.update(companyProfiles).set({ isDefault: false }).run();
      const bankInfo: BankInfo = { ...EMPTY_BANK, ...(data.bankInfo ?? {}) };
      return tx
        .insert(companyProfiles)
        .values({
          nameZh: data.nameZh,
          nameEn: data.nameEn,
          addressZh: data.addressZh,
          addressEn: data.addressEn,
          phone: data.phone,
          email: data.email,
          website: data.website,
          taxId: data.taxId,
          customsCode: data.customsCode,
          logoPath: null,
          bankInfoJson: JSON.stringify(bankInfo),
          defaultLanguage: data.defaultLanguage,
          isDefault,
          active: data.active,
          createdAt: now,
        })
        .returning()
        .get();
    });
    return c.json({ companyProfile: companyToJson(created) }, 201);
  });

  app.put('/api/company-profiles/:id', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '公司 ID 不合法');
    const existing = db.select().from(companyProfiles).where(eq(companyProfiles.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '公司抬头不存在');
    const parsed = await parseBody(c, companySchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    if (data.active === false) {
      if (existing.isDefault) return fail(c, 409, 'DEFAULT_COMPANY', '默认公司主体不可停用；请先把其他主体设为默认');
      const activeBank = db.select({ id: bankAccounts.id }).from(bankAccounts).where(and(eq(bankAccounts.companyProfileId, id), eq(bankAccounts.active, true))).limit(1).get();
      if (activeBank) return fail(c, 409, 'ENTITY_HAS_ACTIVE_BANKS', '该外销主体下仍有启用中的收款银行账户，请先停用或迁移关联账户');
    }
    const bank: BankInfo = {
      beneficiary: data.bankInfo?.beneficiary ?? '',
      bankName: data.bankInfo?.bankName ?? '',
      bankAddress: data.bankInfo?.bankAddress ?? '',
      accountNo: data.bankInfo?.accountNo ?? '',
      swiftCode: data.bankInfo?.swiftCode ?? '',
    };
    const updated = db.transaction((tx) => {
      if (data.isDefault) {
        tx.update(companyProfiles).set({ isDefault: false }).where(ne(companyProfiles.id, id)).run();
      }
      return tx
        .update(companyProfiles)
        .set({
          nameZh: data.nameZh,
          nameEn: data.nameEn,
          addressZh: data.addressZh,
          addressEn: data.addressEn,
          phone: data.phone,
          email: data.email,
          website: data.website,
          taxId: data.taxId,
          customsCode: data.customsCode,
          defaultLanguage: data.defaultLanguage,
          isDefault: data.isDefault,
          active: data.active,
          bankInfoJson: JSON.stringify(bank),
        })
        .where(eq(companyProfiles.id, id))
        .returning()
        .get();
    });
    return c.json({ companyProfile: companyToJson(updated) });
  });

  app.delete('/api/company-profiles/:id', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '公司 ID 不合法');
    const existing = db.select().from(companyProfiles).where(eq(companyProfiles.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '公司抬头不存在');
    if (existing.isDefault) return fail(c, 409, 'DEFAULT_COMPANY', '默认公司主体不可删除；请先把其他主体设为默认');
    const referenced = db.select({ id: quotes.id }).from(quotes).where(eq(quotes.companyProfileId, id)).limit(1).get();
    if (referenced) return fail(c, 409, 'COMPANY_IN_USE', '该主体已被报价单引用，不能删除；可停用或保留备用');
    db.delete(companyProfiles).where(eq(companyProfiles.id, id)).run();
    return c.json({ ok: true });
  });

  // ---- 收款银行账户（多主体多币种） ----
  app.post('/api/bank-accounts', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, bankAccountSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const company = db.select({ id: companyProfiles.id, active: companyProfiles.active }).from(companyProfiles).where(eq(companyProfiles.id, data.companyProfileId)).get();
    if (!company) return fail(c, 404, 'COMPANY_NOT_FOUND', '所属公司主体不存在');
    if (data.active && !company.active) return fail(c, 409, 'ENTITY_INACTIVE', '所属外销主体已停用，不能启用银行账户');
    const now = nowIso();
    const created = db.transaction((tx) => {
      if (data.isDefault) tx.update(bankAccounts).set({ isDefault: false }).where(eq(bankAccounts.companyProfileId, data.companyProfileId)).run();
      return tx
        .insert(bankAccounts)
        .values({
          companyProfileId: data.companyProfileId,
          name: data.name,
          currency: data.currency,
          beneficiary: data.beneficiary,
          bankName: data.bankName,
          bankAddress: data.bankAddress,
          accountNo: data.accountNo,
          swiftCode: data.swiftCode,
          isDefault: data.isDefault,
          active: data.active,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
    });
    return c.json({ bankAccount: bankAccountToJson(created) }, 201);
  });

  app.put('/api/bank-accounts/:id', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '银行账户 ID 不合法');
    const existing = db.select().from(bankAccounts).where(eq(bankAccounts.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '银行账户不存在');
    const parsed = await parseBody(c, bankAccountSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const company = db.select({ id: companyProfiles.id, active: companyProfiles.active }).from(companyProfiles).where(eq(companyProfiles.id, data.companyProfileId)).get();
    if (!company) return fail(c, 404, 'COMPANY_NOT_FOUND', '所属公司主体不存在');
    if ((data.active || data.isDefault) && !company.active) return fail(c, 409, 'ENTITY_INACTIVE', '所属外销主体已停用，不能启用或设为默认银行账户');
    const updated = db.transaction((tx) => {
      if (data.isDefault) tx.update(bankAccounts).set({ isDefault: false }).where(eq(bankAccounts.companyProfileId, data.companyProfileId)).run();
      return tx
        .update(bankAccounts)
        .set({
          companyProfileId: data.companyProfileId,
          name: data.name,
          currency: data.currency,
          beneficiary: data.beneficiary,
          bankName: data.bankName,
          bankAddress: data.bankAddress,
          accountNo: data.accountNo,
          swiftCode: data.swiftCode,
          isDefault: data.isDefault,
          active: data.active,
          updatedAt: nowIso(),
        })
        .where(eq(bankAccounts.id, id))
        .returning()
        .get();
    });
    return c.json({ bankAccount: bankAccountToJson(updated) });
  });

  app.delete('/api/bank-accounts/:id', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '银行账户 ID 不合法');
    const existing = db.select().from(bankAccounts).where(eq(bankAccounts.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '银行账户不存在');
    const referenced = db.select({ id: quotes.id }).from(quotes).where(eq(quotes.bankAccountId, id)).limit(1).get();
    if (referenced) return fail(c, 409, 'BANK_ACCOUNT_IN_USE', '该银行账户已被报价单引用，不能删除；可改为停用');
    db.delete(bankAccounts).where(eq(bankAccounts.id, id)).run();
    return c.json({ ok: true });
  });

  // ---- 条款模板 ----
  app.post('/api/term-templates', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, termSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const now = nowIso();
    const created = db.transaction((tx) => {
      if (data.isDefault) tx.update(termTemplates).set({ isDefault: false }).run();
      return tx
        .insert(termTemplates)
        .values({
          name: data.name,
          tradeTerm: data.tradeTerm,
          paymentTermsZh: data.paymentTermsZh,
          paymentTermsEn: data.paymentTermsEn,
          deliveryTermsZh: data.deliveryTermsZh,
          deliveryTermsEn: data.deliveryTermsEn,
          warrantyZh: data.warrantyZh,
          warrantyEn: data.warrantyEn,
          validityDays: data.validityDays,
          extraTermsJson: JSON.stringify(data.extraTerms),
          isDefault: data.isDefault,
          createdAt: now,
        })
        .returning()
        .get();
    });
    return c.json({ termTemplate: termToJson(created) }, 201);
  });

  app.put('/api/term-templates/:id', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '模板 ID 不合法');
    const existing = db.select().from(termTemplates).where(eq(termTemplates.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '条款模板不存在');
    const parsed = await parseBody(c, termSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const updated = db.transaction((tx) => {
      if (data.isDefault) tx.update(termTemplates).set({ isDefault: false }).where(ne(termTemplates.id, id)).run();
      return tx
        .update(termTemplates)
        .set({
          name: data.name,
          tradeTerm: data.tradeTerm,
          paymentTermsZh: data.paymentTermsZh,
          paymentTermsEn: data.paymentTermsEn,
          deliveryTermsZh: data.deliveryTermsZh,
          deliveryTermsEn: data.deliveryTermsEn,
          warrantyZh: data.warrantyZh,
          warrantyEn: data.warrantyEn,
          validityDays: data.validityDays,
          extraTermsJson: JSON.stringify(data.extraTerms),
          isDefault: data.isDefault,
        })
        .where(eq(termTemplates.id, id))
        .returning()
        .get();
    });
    return c.json({ termTemplate: termToJson(updated) });
  });

  app.delete('/api/term-templates/:id', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '模板 ID 不合法');
    const existing = db.select({ id: termTemplates.id }).from(termTemplates).where(eq(termTemplates.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '条款模板不存在');
    try {
      db.delete(termTemplates).where(eq(termTemplates.id, id)).run();
      return c.json({ ok: true });
    } catch {
      return fail(c, 409, 'TERM_IN_USE', '该条款模板已被报价单引用，不能删除');
    }
  });

  // ---- 柜型规格 ----
  app.put('/api/containers/:id', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '柜型 ID 不合法');
    const existing = db.select().from(containerSpecs).where(eq(containerSpecs.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '柜型不存在');
    const parsed = await parseBody(c, containerSchema);
    if (!parsed.ok) return parsed.response;
    const updated = db
      .update(containerSpecs)
      .set({
        name: parsed.data.name,
        usableVolumeM3: parsed.data.usableVolumeM3,
        maxPayloadKg: parsed.data.maxPayloadKg,
        note: parsed.data.note,
        active: parsed.data.active,
      })
      .where(eq(containerSpecs.id, id))
      .returning()
      .get();
    return c.json({ container: updated });
  });

  // ---- 汇率 ----
  app.post('/api/fx-rates', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, fxSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    let effectiveAt = nowIso();
    if (data.effectiveAt) {
      const d = new Date(data.effectiveAt);
      if (Number.isNaN(d.getTime())) return fail(c, 400, 'INVALID_DATE', '生效时间格式不正确');
      effectiveAt = d.toISOString();
    }
    const user = c.get('user');
    const inserted = db
      .insert(fxRates)
      .values({
        quoteCurrency: data.quoteCurrency,
        baseCurrency: 'CNY',
        rate: data.rate,
        source: data.source,
        effectiveAt,
        createdBy: user.id,
        createdAt: nowIso(),
      })
      .returning()
      .get();
    return c.json({ fxRate: inserted }, 201);
  });

  // ---- 报价 / PI 打印模板 ----
  app.get('/api/quote-templates', (c) => {
    const activeOnly = c.req.query('active') === '1';
    return c.json({ templates: listQuoteTemplates(db, activeOnly) });
  });

  app.post('/api/quote-templates', async (c) => {
    const user = c.get('user');
    const canManage = hasPermission(user, 'settings.manage');
    if (!canManage && !hasPermission(user, 'quotes.edit')) return fail(c, 403, 'FORBIDDEN', '没有创建打印模板的权限');
    const parsed = await parseBody(c, quoteTemplateSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    if (data.isDefault && !canManage) return fail(c, 403, 'FORBIDDEN', '仅管理员可设默认打印模板');
    if (data.defaultTermTemplateId) {
      const term = db.select({ id: termTemplates.id }).from(termTemplates).where(eq(termTemplates.id, data.defaultTermTemplateId)).get();
      if (!term) return fail(c, 404, 'TERM_NOT_FOUND', '默认条款模板不存在');
    }
    const code = 'tpl_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const now = nowIso();
    const created = db.transaction((tx) => {
      if (data.isDefault) tx.update(quoteTemplates).set({ isDefault: false }).run();
      return tx
        .insert(quoteTemplates)
        .values({
          code,
          name: data.name,
          language: data.language,
          headerStyle: data.headerStyle,
          layout: data.layout,
          paper: data.paper,
          accentColor: data.accentColor,
          visibleFieldsJson: JSON.stringify(normalizeVisibleFields(data.visibleFields)),
          defaultTermTemplateId: data.defaultTermTemplateId ?? null,
          isDefault: data.isDefault,
          active: data.active,
          createdBy: user.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
    });
    return c.json({ template: { ...created, visibleFields: normalizeVisibleFields(data.visibleFields), isSystem: false } }, 201);
  });

  app.put('/api/quote-templates/:id', async (c) => {
    const user = c.get('user');
    const canManage = hasPermission(user, 'settings.manage');
    if (!canManage && !hasPermission(user, 'quotes.edit')) return fail(c, 403, 'FORBIDDEN', '没有编辑打印模板的权限');
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '模板 ID 不合法');
    const existing = db.select().from(quoteTemplates).where(eq(quoteTemplates.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '模板不存在或为内置模板（内置模板不可修改）');
    if (!canManage && (existing.createdBy !== user.id || existing.isDefault)) return fail(c, 403, 'FORBIDDEN', '仅模板创建人或管理员可维护非默认自定义模板');
    const parsed = await parseBody(c, quoteTemplateSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    if ((data.isDefault || existing.isDefault) && !canManage) return fail(c, 403, 'FORBIDDEN', '仅管理员可设默认打印模板');
    if (data.defaultTermTemplateId) {
      const term = db.select({ id: termTemplates.id }).from(termTemplates).where(eq(termTemplates.id, data.defaultTermTemplateId)).get();
      if (!term) return fail(c, 404, 'TERM_NOT_FOUND', '默认条款模板不存在');
    }
    const updated = db.transaction((tx) => {
      if (data.isDefault) tx.update(quoteTemplates).set({ isDefault: false }).where(ne(quoteTemplates.id, id)).run();
      return tx
        .update(quoteTemplates)
        .set({
          name: data.name,
          language: data.language,
          headerStyle: data.headerStyle,
          layout: data.layout,
          paper: data.paper,
          accentColor: data.accentColor,
          visibleFieldsJson: JSON.stringify(normalizeVisibleFields(data.visibleFields)),
          defaultTermTemplateId: data.defaultTermTemplateId ?? null,
          isDefault: data.isDefault,
          active: data.active,
          updatedAt: nowIso(),
        })
        .where(eq(quoteTemplates.id, id))
        .returning()
        .get();
    });
    return c.json({ template: { ...updated, visibleFields: normalizeVisibleFields(data.visibleFields), isSystem: false } });
  });

  app.delete('/api/quote-templates/:id', (c) => {
    const user = c.get('user');
    const canManage = hasPermission(user, 'settings.manage');
    if (!canManage && !hasPermission(user, 'quotes.edit')) return fail(c, 403, 'FORBIDDEN', '没有删除打印模板的权限');
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '模板 ID 不合法');
    const existing = db.select().from(quoteTemplates).where(eq(quoteTemplates.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '模板不存在或为内置模板（内置模板不可删除）');
    if (!canManage && (existing.createdBy !== user.id || existing.isDefault)) return fail(c, 403, 'FORBIDDEN', '仅模板创建人或管理员可维护非默认自定义模板');
    const inUse = db.select({ id: quotes.id }).from(quotes).where(eq(quotes.templateCode, existing.code)).limit(1).get();
    if (inUse) return fail(c, 409, 'TEMPLATE_IN_USE', '该打印模板已被报价单引用，不能删除');
    db.delete(quoteTemplates).where(eq(quoteTemplates.id, id)).run();
    return c.json({ ok: true });
  });
}
