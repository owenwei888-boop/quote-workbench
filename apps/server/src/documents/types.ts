export type DocLanguage = 'zh' | 'en';
export type DocTemplate = string;
export type DocHeaderStyle = 'classic' | 'modern';
export type DocVisibleField = 'sku' | 'specs' | 'desc' | 'terms' | 'bank' | 'signatures' | 'stamp';

export interface DocTemplateOptions {
  code: string;
  name: string;
  headerStyle: DocHeaderStyle;
  layout: 'standard' | 'single';
  paper: 'A4' | 'Letter';
  accentColor: string;
  visibleFields: DocVisibleField[];
}
export type DocType = 'quotation' | 'proforma_invoice';

export interface DocBankInfo {
  beneficiary: string;
  bankName: string;
  bankAddress: string;
  accountNo: string;
  swiftCode: string;
}

export interface DocCompany {
  nameZh: string;
  nameEn: string;
  addressZh: string;
  addressEn: string;
  phone: string;
  email: string;
  website: string;
  bankInfo: DocBankInfo;
}

export interface DocContact {
  name: string;
  email: string;
  phone: string;
}

export interface DocCustomer {
  name: string;
  country: string;
  contacts: DocContact[];
}

export interface DocSalesperson {
  name: string;
  jobTitle: string;
  mobile: string;
  whatsapp: string;
  wechat: string;
}

export interface DocTermTemplate {
  name: string;
  tradeTerm: string;
  paymentTermsZh: string;
  paymentTermsEn: string;
  deliveryTermsZh: string;
  deliveryTermsEn: string;
  warrantyZh: string;
  warrantyEn: string;
  validityDays: number;
  extraTerms: string[];
}

export interface DocItem {
  lineNo: number;
  sku: string;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  specs: Record<string, string>;
  unit: string;
  qty: number;
  unitPrice: number;
  lineTotal: number;
}

/** 客户视角单据快照：只包含可对外字段，绝不包含成本、加点、利润或内部备注。 */
export interface DocumentSnapshot {
  docType: DocType;
  docNo: string;
  versionLabel: string;
  issuedAt: string;
  validUntil: string | null;
  language: DocLanguage;
  templateCode: DocTemplate;
  /** 生成快照时冻结的模板外观；旧快照缺省时回退 classic 默认 */
  templateOptions?: DocTemplateOptions;
  currency: string;
  tradeTerm: string;
  portLoading: string;
  portDischarge: string;
  paymentTermsOverride: string | null;
  company: DocCompany | null;
  customer: DocCustomer | null;
  /** 经办人商务名片快照；旧快照无此字段时渲染零变化 */
  salesperson?: DocSalesperson | null;
  termTemplate: DocTermTemplate | null;
  items: DocItem[];
  totals: { totalQty: number; totalAmount: number };
}
