import { sql } from 'drizzle-orm';
import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------------------
// 账号与权限
// ---------------------------------------------------------------------------
export const departments = sqliteTable('departments', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  parentId: integer('parent_id'),
  leaderId: integer('leader_id'),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
  updatedAt: text('updated_at').notNull().default(sql`(CURRENT_TIMESTAMP)`),
});

export const roles = sqliteTable('roles', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  /** 数据范围：all 全公司 / department 本部门及所有下级部门 / self 仅本人负责 */
  dataScope: text('data_scope', { enum: ['all', 'department', 'self'] }).notNull().default('self'),
  /** 功能权限 key 数组（JSON） */
  permissionsJson: text('permissions_json').notNull().default('[]'),
  isSystem: integer('is_system', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
  updatedAt: text('updated_at').notNull().default(sql`(CURRENT_TIMESTAMP)`),
});

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  /** 可空登录用户名；唯一性由手写迁移 0020 的部分唯一索引 uq_users_username 保证 */
  username: text('username'),
  passwordHash: text('password_hash').notNull(),
  /** admin 可见底价/利润；sales 的接口响应会剔除敏感字段 */
  role: text('role', { enum: ['admin', 'sales'] }).notNull().default('sales'),
  roleId: integer('role_id').references(() => roles.id),
  departmentId: integer('department_id').references(() => departments.id),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  feishuOpenId: text('feishu_open_id'),
  jobTitle: text('job_title').notNull().default(''),
  mobile: text('mobile').notNull().default(''),
  whatsapp: text('whatsapp').notNull().default(''),
  wechat: text('wechat').notNull().default(''),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
});

/** 服务端会话：payload 带 sid；token_hash 仅存 sha256 供比对，绝不存明文 Cookie。 */
export const userSessions = sqliteTable(
  'user_sessions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    sid: text('sid').notNull().unique(),
    tokenHash: text('token_hash').notNull(),
    userAgent: text('user_agent').notNull().default(''),
    ip: text('ip').notNull().default(''),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
    lastSeenAt: text('last_seen_at').notNull().$defaultFn(nowIso),
    revokedAt: text('revoked_at'),
    revokeReason: text('revoke_reason').notNull().default(''),
  },
  (t) => [index('idx_user_sessions_user_revoked').on(t.userId, t.revokedAt)],
);

/** 用户-角色多对多：一个用户可同时拥有多个角色，权限取并集，数据范围取最高档。 */
export const userRoles = sqliteTable(
  'user_roles',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: integer('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [uniqueIndex('uq_user_roles_user_role').on(t.userId, t.roleId), index('idx_user_roles_user').on(t.userId)],
);

// ---------------------------------------------------------------------------
// 基础资料
// ---------------------------------------------------------------------------
export const companyProfiles = sqliteTable('company_profiles', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  nameZh: text('name_zh').notNull(),
  nameEn: text('name_en').notNull().default(''),
  addressZh: text('address_zh').notNull().default(''),
  addressEn: text('address_en').notNull().default(''),
  phone: text('phone').notNull().default(''),
  email: text('email').notNull().default(''),
  website: text('website').notNull().default(''),
  taxId: text('tax_id').notNull().default(''),
  customsCode: text('customs_code').notNull().default(''),
  logoPath: text('logo_path'),
  /** JSON：收款银行信息（行名、账号、SWIFT、地址等） */
  bankInfoJson: text('bank_info_json').notNull().default('{}'),
  defaultLanguage: text('default_language', { enum: ['zh', 'en'] }).notNull().default('zh'),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
});

/** 多币种收款银行账户：挂在外销主体下，可在报价 / PI 上选择。 */
export const bankAccounts = sqliteTable(
  'bank_accounts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    companyProfileId: integer('company_profile_id')
      .notNull()
      .references(() => companyProfiles.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    currency: text('currency').notNull().default('USD'),
    beneficiary: text('beneficiary').notNull().default(''),
    bankName: text('bank_name').notNull().default(''),
    bankAddress: text('bank_address').notNull().default(''),
    accountNo: text('account_no').notNull().default(''),
    swiftCode: text('swift_code').notNull().default(''),
    isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
    updatedAt: text('updated_at').notNull().default(sql`(CURRENT_TIMESTAMP)`),
  },
  (t) => [index('idx_bank_accounts_company').on(t.companyProfileId)],
);

/** 报价 / PI 打印模板：纸张、版式、页眉风格、强调色与可见字段。 */
export const quoteTemplates = sqliteTable('quote_templates', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  language: text('language', { enum: ['zh', 'en'] }).notNull().default('en'),
  headerStyle: text('header_style', { enum: ['classic', 'modern'] }).notNull().default('classic'),
  layout: text('layout', { enum: ['standard', 'single'] }).notNull().default('standard'),
  paper: text('paper', { enum: ['A4', 'Letter'] }).notNull().default('A4'),
  accentColor: text('accent_color').notNull().default('#2563eb'),
  visibleFieldsJson: text('visible_fields_json').notNull().default('["sku","specs","desc","terms","bank","signatures","stamp"]'),
  defaultTermTemplateId: integer('default_term_template_id').references(() => termTemplates.id),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  /** 模板归属；普通整数列无 FK，存量 NULL 视为管理员可管 */
  createdBy: integer('created_by'),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
  updatedAt: text('updated_at').notNull().default(sql`(CURRENT_TIMESTAMP)`),
});

export const termTemplates = sqliteTable('term_templates', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  tradeTerm: text('trade_term').notNull().default('FOB'),
  paymentTermsZh: text('payment_terms_zh').notNull().default(''),
  paymentTermsEn: text('payment_terms_en').notNull().default(''),
  deliveryTermsZh: text('delivery_terms_zh').notNull().default(''),
  deliveryTermsEn: text('delivery_terms_en').notNull().default(''),
  warrantyZh: text('warranty_zh').notNull().default(''),
  warrantyEn: text('warranty_en').notNull().default(''),
  validityDays: integer('validity_days').notNull().default(30),
  extraTermsJson: text('extra_terms_json').notNull().default('[]'),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
});

// ---------------------------------------------------------------------------
// 客户（轻量 CRM）
// ---------------------------------------------------------------------------
export const customers = sqliteTable('customers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  country: text('country').notNull().default(''),
  /** JSON：联系人列表 */
  contactsJson: text('contacts_json').notNull().default('[]'),
  language: text('language', { enum: ['zh', 'en'] }).notNull().default('en'),
  defaultCurrency: text('default_currency').notNull().default('USD'),
  defaultTradeTerm: text('default_trade_term').notNull().default('FOB'),
  defaultPaymentTerms: text('default_payment_terms').notNull().default(''),
  creditLimit: real('credit_limit'),
  /** 商机跟进阶段：新询盘 → 需求确认 → 已报价 → 打样/PI → 已赢单；暂时搁置进入沉睡 */
  stage: text('stage', {
    enum: ['new_inquiry', 'qualifying', 'quoted', 'sample_or_pi', 'won', 'dormant'],
  })
    .notNull()
    .default('new_inquiry'),
  stageUpdatedAt: text('stage_updated_at'),
  ownerId: integer('owner_id').references(() => users.id),
  note: text('note').notNull().default(''),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
  updatedAt: text('updated_at').notNull().default(sql`(CURRENT_TIMESTAMP)`),
});

export const customerFollowups = sqliteTable(
  'customer_followups',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    customerId: integer('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    quoteId: integer('quote_id'),
    content: text('content').notNull(),
    /** 沟通渠道：note 备注 / email 邮件 / whatsapp / phone / other */
    channel: text('channel', { enum: ['note', 'email', 'whatsapp', 'phone', 'other'] }).notNull().default('note'),
    /** 沟通方向：outbound 我方发出 / inbound 客户回复 */
    direction: text('direction', { enum: ['outbound', 'inbound'] }).notNull().default('outbound'),
    subject: text('subject').notNull().default(''),
    nextFollowAt: text('next_follow_at'),
    /** 飞书到期提醒发送时间；为空表示尚未提醒 */
    reminderSentAt: text('reminder_sent_at'),
    createdBy: integer('created_by').references(() => users.id),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_followups_customer').on(t.customerId)],
);

// ---------------------------------------------------------------------------
// 产品、供应商与底价
// ---------------------------------------------------------------------------
export const productCategories = sqliteTable('product_categories', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  nameEn: text('name_en').notNull().default(''),
  /** JSON：[{ key, label, unit? }] 动态规格字段定义 */
  specFieldsJson: text('spec_fields_json').notNull().default('[]'),
  defaultPackagingModel: text('default_packaging_model', { enum: ['carton_pack', 'multi_box', 'pallet_stack', 'roll_length'] }).notNull().default('carton_pack'),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
  updatedAt: text('updated_at').notNull().default(sql`(CURRENT_TIMESTAMP)`),
});

export const products = sqliteTable('products', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  categoryId: integer('category_id').references(() => productCategories.id),
  sku: text('sku').notNull().unique(),
  nameZh: text('name_zh').notNull(),
  nameEn: text('name_en').notNull().default(''),
  descZh: text('desc_zh').notNull().default(''),
  descEn: text('desc_en').notNull().default(''),
  /** JSON：系列/供电/功率/出水口等规格参数 */
  specsJson: text('specs_json').notNull().default('{}'),
  unit: text('unit').notNull().default('SET'),
  imagePath: text('image_path'),
  hsCode: text('hs_code').notNull().default(''),
  moq: real('moq'),
  // 包装参数：装柜 L1 估算的数据来源
  cartonLCm: real('carton_l_cm'),
  cartonWCm: real('carton_w_cm'),
  cartonHCm: real('carton_h_cm'),
  pcsPerCarton: real('pcs_per_carton'),
  grossWeightKg: real('gross_weight_kg'),
  netWeightKg: real('net_weight_kg'),
  stackable: integer('stackable', { mode: 'boolean' }).notNull().default(true),
  maxLayers: integer('max_layers'),
  /** 允许的朝向组合，如 "LWH,LHW"；L2/L3 3D 码放使用 */
  allowedOrientations: text('allowed_orientations').notNull().default('LWH,LHW,WLH'),
  /** 包装模型：carton_pack 纸箱 / multi_box 多箱 / pallet_stack 托盘 / roll_length 卷材 */
  packagingModel: text('packaging_model', {
    enum: ['carton_pack', 'multi_box', 'pallet_stack', 'roll_length'],
  })
    .notNull()
    .default('carton_pack'),
  /** 当前包装模型的结构化参数（JSON）；carton_pack 同时使用上面的 carton_* 列 */
  packagingJson: text('packaging_json').notNull().default('{}'),
  packagingVerified: integer('packaging_verified', { mode: 'boolean' }).notNull().default(false),
  packagingVerifiedAt: text('packaging_verified_at'),
  packagingVerifiedBy: integer('packaging_verified_by').references(() => users.id),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
  updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
});

export const suppliers = sqliteTable('suppliers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  /** factory 供货工厂 / forwarder 物流货代 */
  supplierType: text('supplier_type', { enum: ['factory', 'forwarder'] }).notNull().default('factory'),
  country: text('country').notNull().default(''),
  /** 供货品类（工厂）或优势航线（货代） */
  specialty: text('specialty').notNull().default(''),
  contact: text('contact').notNull().default(''),
  note: text('note').notNull().default(''),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
  updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
});

/** 供应商底价（阶梯价）。单位成本 c 默认 CNY。 */
export const supplierPrices = sqliteTable(
  'supplier_prices',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    supplierId: integer('supplier_id').references(() => suppliers.id),
    currency: text('currency').notNull().default('CNY'),
    unitPrice: real('unit_price').notNull(),
    /** 达到该数量可享此价（阶梯起订量） */
    minQty: real('min_qty').notNull().default(1),
    quoteDate: text('quote_date').notNull(),
    validUntil: text('valid_until'),
    remark: text('remark').notNull().default(''),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_supplier_prices_product').on(t.productId, t.minQty)],
);

/** 产品 SKU 规格变体：同一主产品下的不同型号 / 规格组合 */
export const productVariants = sqliteTable(
  'product_variants',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    productId: integer('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
    sku: text('sku').notNull().unique(),
    nameZh: text('name_zh').notNull().default(''),
    nameEn: text('name_en').notNull().default(''),
    specsJson: text('specs_json').notNull().default('{}'),
    unit: text('unit').notNull().default('SET'),
    moq: real('moq'),
    /** 独立采购底价（CNY），为空时回退主产品 supplier_prices 阶梯底价 */
    unitCost: real('unit_cost'),
    /** 独立参考售价与币种；仅在币种与目标报价一致时由服务端带入 manual 售价 */
    defaultPrice: real('default_price'),
    defaultCurrency: text('default_currency'),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
    updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_product_variants_product').on(t.productId)],
);

/** 产品多图图库：引用企业云盘公共空间的图片资产 */
export const productImages = sqliteTable(
  'product_images',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    productId: integer('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
    driveFileId: integer('drive_file_id').notNull().references(() => driveFiles.id, { onDelete: 'cascade' }),
    caption: text('caption').notNull().default(''),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_product_images_product').on(t.productId, t.sortOrder)],
);

// ---------------------------------------------------------------------------
// 汇率、报价单
// ---------------------------------------------------------------------------
export const fxRates = sqliteTable(
  'fx_rates',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    quoteCurrency: text('quote_currency').notNull().default('USD'),
    baseCurrency: text('base_currency').notNull().default('CNY'),
    /** 1 报价币 = rate 人民币 */
    rate: real('rate').notNull(),
    source: text('source').notNull().default('manual'),
    effectiveAt: text('effective_at').notNull(),
    createdBy: integer('created_by').references(() => users.id),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_fx_rates_pair').on(t.quoteCurrency, t.effectiveAt)],
);

export const quotes = sqliteTable(
  'quotes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    quoteNo: text('quote_no').notNull().unique(),
    title: text('title').notNull().default(''),
    customerId: integer('customer_id')
      .notNull()
      .references(() => customers.id),
    companyProfileId: integer('company_profile_id').references(() => companyProfiles.id),
    bankAccountId: integer('bank_account_id'),
    termTemplateId: integer('term_template_id').references(() => termTemplates.id),
    currency: text('currency').notNull().default('USD'),
    /** 汇率快照：1 currency = fxRate CNY */
    fxRate: real('fx_rate').notNull(),
    fxRateAt: text('fx_rate_at').notNull().$defaultFn(nowIso),
    templateCode: text('template_code'),
    salespersonJson: text('salesperson_json').notNull().default(''),
    language: text('language', { enum: ['zh', 'en'] }).notNull().default('en'),
    tradeTerm: text('trade_term').notNull().default('FOB'),
    portLoading: text('port_loading').notNull().default(''),
    portDischarge: text('port_discharge').notNull().default(''),
    validUntil: text('valid_until'),
    paymentTermsOverride: text('payment_terms_override'),
    status: text('status', {
      enum: [
        'draft',
        'pending_approval',
        'approved',
        'sent',
        'pi_issued',
        'won',
        'lost',
        'accepted',
        'rejected',
        'expired',
      ],
    })
      .notNull()
      .default('draft'),
    ownerId: integer('owner_id').references(() => users.id),
    note: text('note').notNull().default(''),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
    updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_quotes_customer').on(t.customerId), index('idx_quotes_status').on(t.status)],
);

/** 报价明细行：加产品时固化底价与包装参数，供应商后续改价不影响已有草稿。 */
export const quoteItems = sqliteTable(
  'quote_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    quoteId: integer('quote_id')
      .notNull()
      .references(() => quotes.id, { onDelete: 'cascade' }),
    lineNo: integer('line_no').notNull(),
    productId: integer('product_id').references(() => products.id),
    variantId: integer('variant_id').references(() => productVariants.id),
    skuSnapshot: text('sku_snapshot').notNull().default(''),
    nameSnapshot: text('name_snapshot').notNull().default(''),
    nameEnSnapshot: text('name_en_snapshot').notNull().default(''),
    descSnapshot: text('desc_snapshot').notNull().default(''),
    descEnSnapshot: text('desc_en_snapshot').notNull().default(''),
    specSnapshot: text('spec_snapshot').notNull().default('{}'),
    unit: text('unit').notNull().default('SET'),
    qty: real('qty').notNull(),
    costCurrency: text('cost_currency').notNull().default('CNY'),
    /** 单位底价（CNY），敏感字段 */
    unitCost: real('unit_cost').notNull(),
    priceMode: text('price_mode', { enum: ['percent', 'fixed', 'manual'] }).notNull().default('percent'),
    markupPct: real('markup_pct'),
    fixedAddon: real('fixed_addon'),
    unitPrice: real('unit_price').notNull(),
    lineTotal: real('line_total').notNull(),
    // 包装参数快照（装柜 L1 使用）
    cartonLCm: real('carton_l_cm'),
    cartonWCm: real('carton_w_cm'),
    cartonHCm: real('carton_h_cm'),
    pcsPerCarton: real('pcs_per_carton'),
    grossWeightKg: real('gross_weight_kg'),
    packagingModel: text('packaging_model', {
      enum: ['carton_pack', 'multi_box', 'pallet_stack', 'roll_length'],
    })
      .notNull()
      .default('carton_pack'),
    packagingJson: text('packaging_json').notNull().default('{}'),
  },
  (t) => [index('idx_quote_items_quote').on(t.quoteId, t.lineNo)],
);

/** 正式出 PDF / 标记发送时写入的不可变快照。 */
export const quoteVersions = sqliteTable(
  'quote_versions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    quoteId: integer('quote_id')
      .notNull()
      .references(() => quotes.id, { onDelete: 'cascade' }),
    versionNo: integer('version_no').notNull(),
    snapshotJson: text('snapshot_json').notNull(),
    totalAmount: real('total_amount').notNull(),
    totalCost: real('total_cost').notNull(),
    totalProfit: real('total_profit').notNull(),
    pdfPath: text('pdf_path'),
    createdBy: integer('created_by').references(() => users.id),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [uniqueIndex('uq_quote_versions_no').on(t.quoteId, t.versionNo)],
);

/** 报价审批记录：每次提交生成一条；驳回 / 撤回后回到 draft，可修改再提交。 */
export const quoteApprovals = sqliteTable(
  'quote_approvals',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    quoteId: integer('quote_id')
      .notNull()
      .references(() => quotes.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['pending', 'approved', 'rejected', 'withdrawn'] })
      .notNull()
      .default('pending'),
    triggerReason: text('trigger_reason').notNull().default(''),
    requestNote: text('request_note').notNull().default(''),
    totalAmount: real('total_amount').notNull(),
    totalCost: real('total_cost').notNull(),
    totalProfit: real('total_profit').notNull(),
    grossMarginPct: real('gross_margin_pct'),
    requestedBy: integer('requested_by').references(() => users.id),
    requestedAt: text('requested_at').notNull().$defaultFn(nowIso),
    decidedBy: integer('decided_by').references(() => users.id),
    decidedAt: text('decided_at'),
    decisionNote: text('decision_note'),
  },
  (t) => [index('idx_quote_approvals_quote').on(t.quoteId), index('idx_quote_approvals_status').on(t.status)],
);

// ---------------------------------------------------------------------------
// 装柜、审计与设置
// ---------------------------------------------------------------------------
export const containerSpecs = sqliteTable('container_specs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  usableVolumeM3: real('usable_volume_m3').notNull(),
  maxPayloadKg: real('max_payload_kg').notNull(),
  note: text('note').notNull().default(''),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
});

export const loadingPlans = sqliteTable(
  'loading_plans',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    quoteId: integer('quote_id')
      .notNull()
      .references(() => quotes.id, { onDelete: 'cascade' }),
    containerCode: text('container_code').notNull(),
    resultJson: text('result_json').notNull(),
    updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_loading_plans_quote').on(t.quoteId)],
);

/** 不可变形式发票（PI）：签发时冻结完整客户视角快照；取消后来源报价恢复为 sent。 */
export const proformaInvoices = sqliteTable(
  'proforma_invoices',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    piNo: text('pi_no').notNull().unique(),
    quoteId: integer('quote_id')
      .notNull()
      .references(() => quotes.id, { onDelete: 'cascade' }),
    quoteVersionId: integer('quote_version_id').references(() => quoteVersions.id),
    versionNo: integer('version_no').notNull(),
    /** 冻结的客户视角文档快照（DocumentSnapshot），绝不含成本/利润字段 */
    snapshotJson: text('snapshot_json').notNull(),
    language: text('language', { enum: ['zh', 'en'] }).notNull().default('en'),
    templateCode: text('template_code').notNull().default('classic'),
    currency: text('currency').notNull(),
    totalAmount: real('total_amount').notNull(),
    customerId: integer('customer_id').references(() => customers.id),
    customerName: text('customer_name').notNull().default(''),
    status: text('status', { enum: ['issued', 'won', 'cancelled'] }).notNull().default('issued'),
    issuedBy: integer('issued_by').references(() => users.id),
    issuedAt: text('issued_at').notNull().$defaultFn(nowIso),
    wonAt: text('won_at'),
    wonNote: text('won_note'),
    cancelledAt: text('cancelled_at'),
    cancelReason: text('cancel_reason'),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_pi_quote').on(t.quoteId), index('idx_pi_status').on(t.status)],
);

/** 安全分享短链：冻结客户视角文档快照，可设密码、有效期、下载开关与生命周期状态。 */
export const shareLinks = sqliteTable('share_links', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  token: text('token').notNull().unique(),
  docType: text('doc_type', { enum: ['quotation', 'proforma_invoice', 'datasheet', 'drive_asset', 'external_url'] }).notNull(),
  docId: integer('doc_id').notNull(),
  versionNo: integer('version_no'),
  label: text('label').notNull().default(''),
  snapshotJson: text('snapshot_json').notNull(),
  passwordHash: text('password_hash'),
  expiresAt: text('expires_at'),
  allowDownload: integer('allow_download', { mode: 'boolean' }).notNull().default(true),
  status: text('status', { enum: ['active', 'paused', 'revoked'] }).notNull().default('active'),
  createdBy: integer('created_by').references(() => users.id),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
  revokedAt: text('revoked_at'),
  groupId: integer('group_id'),
  targetUrl: text('target_url'),
  ogTitle: text('og_title').notNull().default(''),
  ogDescription: text('og_description').notNull().default(''),
});

export const shareGroups = sqliteTable('share_groups', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
});

/** 待报单配单暂存栏：每个用户自己的选品清单，生成报价单后清空。 */
export const stagingItems = sqliteTable(
  'staging_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    // 0019 实际落库外键为 NO ACTION；应用层在硬删变体时于同一事务内显式清理 staging 引用，勿依赖 drizzle 声明的 cascade 语义。
    variantId: integer('variant_id').references(() => productVariants.id, { onDelete: 'cascade' }),
    qty: real('qty').notNull().default(1),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
    updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
  },
  // 唯一性由手写迁移中的表达式索引 COALESCE(variant_id, 0) 保证，避免 NULL 不参与唯一比较。
  (t) => [index('idx_staging_user_product_variant').on(t.userId, t.productId)],
);

/** 企业云盘文件：公共资料（全员可读）/ 私有资料（仅管理员）/ 客户专属文档（仅管理员，按客户归档）。 */
export const driveFiles = sqliteTable(
  'drive_files',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    space: text('space', { enum: ['public', 'private', 'customer'] }).notNull().default('public'),
    customerId: integer('customer_id').references(() => customers.id, { onDelete: 'cascade' }),
    folderId: integer('folder_id'),
    name: text('name').notNull(),
    storedName: text('stored_name').notNull(),
    mimeType: text('mime_type').notNull().default('application/octet-stream'),
    sizeBytes: integer('size_bytes').notNull().default(0),
    uploadedBy: integer('uploaded_by').references(() => users.id),
    note: text('note').notNull().default(''),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
    deletedAt: text('deleted_at'),
    deletedBy: integer('deleted_by').references(() => users.id),
  },
  (t) => [index('idx_drive_space').on(t.space, t.customerId)],
);

export const driveFolders = sqliteTable(
  'drive_folders',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    space: text('space', { enum: ['public', 'private', 'customer'] }).notNull().default('public'),
    customerId: integer('customer_id'),
    parentId: integer('parent_id'),
    name: text('name').notNull(),
    createdBy: integer('created_by').references(() => users.id),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
    updatedAt: text('updated_at').notNull().default(sql`(CURRENT_TIMESTAMP)`),
    deletedAt: text('deleted_at'),
    deletedBy: integer('deleted_by').references(() => users.id),
  },
  (t) => [index('idx_drive_folders_space').on(t.space, t.customerId, t.parentId)],
);

/** 短链访问事件：view / download；visitorKey 来自 HttpOnly Cookie，用于统计独立访客。 */
export const shareLinkEvents = sqliteTable(
  'share_link_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    linkId: integer('link_id')
      .notNull()
      .references(() => shareLinks.id, { onDelete: 'cascade' }),
    eventType: text('event_type', { enum: ['view', 'download'] }).notNull(),
    visitorKey: text('visitor_key').notNull(),
    userAgent: text('user_agent').notNull().default(''),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_share_events_link').on(t.linkId, t.eventType)],
);

export const auditLogs = sqliteTable('audit_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  actorId: integer('actor_id').references(() => users.id),
  action: text('action').notNull(),
  entity: text('entity').notNull().default(''),
  entityId: text('entity_id').notNull().default(''),
  detailJson: text('detail_json').notNull().default('{}'),
  createdAt: text('created_at').notNull().default(sql`(CURRENT_TIMESTAMP)`),
});

export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

/** 开放接口 API Key：按集成 Profile 授权，权限实时继承归属员工。 */
export const apiKeys = sqliteTable('api_keys', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  profile: text('profile', { enum: ['product_import_v1', 'product_export_v1'] }).notNull(),
  keyHash: text('key_hash').notNull().unique(),
  keyPrefix: text('key_prefix').notNull(),
  ownerId: integer('owner_id').notNull().references(() => users.id),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  revokedAt: text('revoked_at'),
  lastUsedAt: text('last_used_at'),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
});

/** 写接口幂等记录：同一 API Key + Idempotency-Key 安全重放响应。 */
export const apiIdempotency = sqliteTable(
  'api_idempotency',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    apiKeyId: integer('api_key_id').notNull().references(() => apiKeys.id, { onDelete: 'cascade' }),
    idempotencyKey: text('idempotency_key').notNull(),
    endpoint: text('endpoint').notNull(),
    requestHash: text('request_hash').notNull(),
    statusCode: integer('status_code').notNull(),
    responseJson: text('response_json').notNull(),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [uniqueIndex('uq_api_idempotency_key').on(t.apiKeyId, t.idempotencyKey)],
);

/** 开放接口持久任务（批量导入 / 上传）。 */
export const apiOperations = sqliteTable('api_operations', {
  id: text('id').primaryKey(),
  apiKeyId: integer('api_key_id').notNull().references(() => apiKeys.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  status: text('status').notNull(),
  summaryJson: text('summary_json').notNull().default('{}'),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
  updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
});

export const apiOperationItems = sqliteTable(
  'api_operation_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    operationId: text('operation_id').notNull().references(() => apiOperations.id, { onDelete: 'cascade' }),
    rowNo: integer('row_no').notNull(),
    sku: text('sku').notNull().default(''),
    externalId: text('external_id').notNull().default(''),
    status: text('status').notNull(),
    productId: integer('product_id'),
    message: text('message').notNull().default(''),
  },
  (t) => [index('idx_api_operation_items_op').on(t.operationId, t.rowNo)],
);

/** 外部系统编号与本地产品的映射，用于 upsert 与导出对账。 */
export const productExternalRefs = sqliteTable(
  'product_external_refs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    productId: integer('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
    sourceSystem: text('source_system').notNull().default('default'),
    externalId: text('external_id').notNull(),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [uniqueIndex('uq_product_external_ref').on(t.sourceSystem, t.externalId), index('idx_product_external_refs_product').on(t.productId)],
);

/** 消息中心会话：ownerId 为空表示未分配公海；外部询盘不直接写入 CRM。 */
export const inquirySites = sqliteTable('inquiry_sites', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  domainsJson: text('domains_json').notNull().default('[]'),
  probeUrl: text('probe_url').notNull().default(''),
  token: text('token').notNull().unique(),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  probeStatus: text('probe_status', { enum: ['gray', 'green', 'red'] }).notNull().default('gray'),
  probedAt: text('probed_at'),
  probeMessage: text('probe_message').notNull().default(''),
  createdAt: text('created_at').notNull().$defaultFn(nowIso),
  updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
});

export const conversations = sqliteTable(
  'conversations',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    channel: text('channel', { enum: ['website', 'whatsapp', 'manual'] }).notNull().default('website'),
    externalId: text('external_id').notNull().default(''),
    subject: text('subject').notNull().default(''),
    contactName: text('contact_name').notNull().default(''),
    companyName: text('company_name').notNull().default(''),
    country: text('country').notNull().default(''),
    email: text('email').notNull().default(''),
    phone: text('phone').notNull().default(''),
    lastMessagePreview: text('last_message_preview').notNull().default(''),
    status: text('status', { enum: ['open', 'archived'] }).notNull().default('open'),
    ownerId: integer('owner_id').references(() => users.id),
    customerId: integer('customer_id').references(() => customers.id),
    unreadCount: integer('unread_count').notNull().default(0),
    lastMessageAt: text('last_message_at').notNull().$defaultFn(nowIso),
    lastInboundAt: text('last_inbound_at'),
    sourceMetaJson: text('source_meta_json').notNull().default('{}'),
    internalNote: text('internal_note').notNull().default(''),
    replyLang: text('reply_lang'),
    replyLangLocked: integer('reply_lang_locked', { mode: 'boolean' }).notNull().default(false),
    spamState: text('spam_state', { enum: ['normal', 'pending', 'spam'] }).notNull().default('normal'),
    labelsJson: text('labels_json').notNull().default('[]'),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
    updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
  },
  (t) => [
    index('idx_conversations_owner_status').on(t.ownerId, t.status),
    index('idx_conversations_last').on(t.lastMessageAt),
    index('idx_conversations_channel_external').on(t.channel, t.externalId),
  ],
);

export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    conversationId: integer('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    direction: text('direction', { enum: ['inbound', 'outbound'] }).notNull(),
    channel: text('channel').notNull().default('website'),
    senderName: text('sender_name').notNull().default(''),
    content: text('content').notNull(),
    lang: text('lang'),
    translationText: text('translation_text'),
    translationLang: text('translation_lang'),
    translationLocked: integer('translation_locked', { mode: 'boolean' }).notNull().default(false),
    attachmentsJson: text('attachments_json').notNull().default('[]'),
    /** Meta WhatsApp wamid；非空值由手写 0023 部分唯一索引 uq_messages_external_id 唯一约束 */
    externalMessageId: text('external_message_id').notNull().default(''),
    /** 出站投递状态：'' | queued | sent | delivered | read | failed | unknown */
    deliveryStatus: text('delivery_status', { enum: ['', 'queued', 'sent', 'delivered', 'read', 'failed', 'unknown'] }).notNull().default(''),
    deliveryError: text('delivery_error').notNull().default(''),
    createdBy: integer('created_by').references(() => users.id),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_messages_conversation').on(t.conversationId, t.id)],
);

/** 会话个人维度置顶/星标。 */
export const conversationUserFlags = sqliteTable(
  'conversation_user_flags',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    conversationId: integer('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    starred: integer('starred', { mode: 'boolean' }).notNull().default(false),
    updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
  },
  (t) => [uniqueIndex('uq_conversation_user_flags').on(t.userId, t.conversationId)],
);

/** AI 引擎池（文本 / 语音转写）；api_key_enc 为 AES-256-GCM 密文，任何 API 不得回显明文。 */
export const aiEngines = sqliteTable(
  'ai_engines',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    kind: text('kind', { enum: ['text', 'audio'] }).notNull(),
    protocol: text('protocol', {
      enum: ['deepseek', 'gemini', 'anthropic', 'openai_compat', 'whisper_compat', 'gemini_audio'],
    }).notNull(),
    name: text('name').notNull(),
    baseUrl: text('base_url').notNull().default(''),
    model: text('model').notNull().default(''),
    apiKeyEnc: text('api_key_enc').notNull().default(''),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    isPrimary: integer('is_primary', { mode: 'boolean' }).notNull().default(false),
    extraJson: text('extra_json').notNull().default('{}'),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
    updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
  },
  (t) => [
    index('idx_ai_engines_kind').on(t.kind),
    uniqueIndex('uq_ai_engines_primary').on(t.kind).where(sql`${t.isPrimary} = 1`),
  ],
);

/** 会话级云端多轮 AI 助手历史。 */
export const aiChatMessages = sqliteTable(
  'ai_chat_messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    conversationId: integer('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    content: text('content').notNull(),
    metaJson: text('meta_json').notNull().default('{}'),
    createdBy: integer('created_by').references(() => users.id),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_ai_chat_conversation').on(t.conversationId, t.id)],
);

/** 消息中心私有语音附件与转写缓存；stored_name 只落私有 inbox-audio 目录，不暴露静态路由。 */
export const inboxAttachments = sqliteTable(
  'inbox_attachments',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    conversationId: integer('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['audio', 'image', 'document', 'video'] }).notNull().default('audio'),
    storedName: text('stored_name').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull().default(0),
    durationSec: real('duration_sec'),
    transcriptStatus: text('transcript_status', { enum: ['none', 'pending', 'done', 'failed'] }).notNull().default('none'),
    transcriptText: text('transcript_text'),
    transcriptLang: text('transcript_lang'),
    transcriptLocked: integer('transcript_locked', { mode: 'boolean' }).notNull().default(false),
    transcriptOpId: integer('transcript_op_id').notNull().default(0),
    transcriptedAt: text('transcripted_at'),
    uploadedBy: integer('uploaded_by').references(() => users.id),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('idx_inbox_attachments_conversation').on(t.conversationId, t.id)],
);

export const replyTemplates = sqliteTable(
  'reply_templates',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    content: text('content').notNull(),
    /** ownerId 为空表示团队共享模板 */
    ownerId: integer('owner_id').references(() => users.id),
    createdBy: integer('created_by').references(() => users.id),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
    updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
  },
);

/** Meta WhatsApp 审核模板本地缓存（同步 APPROVED 模板，无跨表外键）。 */
export const whatsappTemplates = sqliteTable(
  'whatsapp_templates',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    wabaId: text('waba_id').notNull(),
    name: text('name').notNull(),
    language: text('language').notNull(),
    category: text('category').notNull().default(''),
    status: text('status').notNull().default('APPROVED'),
    componentsJson: text('components_json').notNull().default('[]'),
    createdAt: text('created_at').notNull().$defaultFn(nowIso),
    updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
  },
  (t) => [uniqueIndex('uq_whatsapp_templates').on(t.wabaId, t.name, t.language)],
);

// 行类型（供服务层使用）
export type UserRow = typeof users.$inferSelect;
export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type UserRoleRow = typeof userRoles.$inferSelect;
export type UserSessionRow = typeof userSessions.$inferSelect;
export type InquirySiteRow = typeof inquirySites.$inferSelect;
export type ConversationUserFlagRow = typeof conversationUserFlags.$inferSelect;
export type DriveFolderRow = typeof driveFolders.$inferSelect;
export type DepartmentRow = typeof departments.$inferSelect;
export type RoleRow = typeof roles.$inferSelect;
export type CompanyProfileRow = typeof companyProfiles.$inferSelect;
export type QuoteTemplateRow = typeof quoteTemplates.$inferSelect;
export type TermTemplateRow = typeof termTemplates.$inferSelect;
export type CustomerRow = typeof customers.$inferSelect;
export type ProductRow = typeof products.$inferSelect;
export type SupplierRow = typeof suppliers.$inferSelect;
export type SupplierPriceRow = typeof supplierPrices.$inferSelect;
export type FxRateRow = typeof fxRates.$inferSelect;
export type QuoteRow = typeof quotes.$inferSelect;
export type QuoteItemRow = typeof quoteItems.$inferSelect;
export type QuoteVersionRow = typeof quoteVersions.$inferSelect;
export type QuoteApprovalRow = typeof quoteApprovals.$inferSelect;
export type ProformaInvoiceRow = typeof proformaInvoices.$inferSelect;
export type ShareLinkRow = typeof shareLinks.$inferSelect;
export type StagingItemRow = typeof stagingItems.$inferSelect;
export type AiEngineRow = typeof aiEngines.$inferSelect;
export type AiChatMessageRow = typeof aiChatMessages.$inferSelect;
export type InboxAttachmentRow = typeof inboxAttachments.$inferSelect;
export type DriveFileRow = typeof driveFiles.$inferSelect;
export type ShareLinkEventRow = typeof shareLinkEvents.$inferSelect;
export type ContainerSpecRow = typeof containerSpecs.$inferSelect;
export type WhatsappTemplateRow = typeof whatsappTemplates.$inferSelect;
