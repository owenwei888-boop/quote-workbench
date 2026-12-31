export type Role = 'admin' | 'sales';

export type CustomerStage = 'new_inquiry' | 'qualifying' | 'quoted' | 'sample_or_pi' | 'won' | 'dormant';

export interface AuthUser {
  id: number;
  name: string;
  email: string;
  username: string | null;
  role: Role;
  roleId: number | null;
  roleIds: number[];
  roleName: string;
  departmentId: number | null;
  dataScope: 'all' | 'department' | 'self';
  permissions: string[];
}

export interface Department {
  id: number;
  name: string;
  parentId: number | null;
  leaderId?: number | null;
  leaderName?: string | null;
  sortOrder: number;
  userCount?: number;
}

export interface RbacRole {
  id: number;
  code: string;
  name: string;
  description: string;
  dataScope: 'all' | 'department' | 'self';
  permissions: string[];
  isSystem: boolean;
  userCount?: number;
  createdAt?: string;
}

export interface PermissionItem {
  key: string;
  label: string;
  group: string;
}

export interface Contact {
  name: string;
  email: string;
  phone: string;
}

export type ProductSpecs = Record<string, string>;

export interface ProductCategory {
  id: number;
  name: string;
  nameEn: string;
  defaultPackagingModel: PackagingModel;
  specFields: { key: string; label: string; unit?: string }[];
  productCount: number;
}

export interface CostTier {
  id?: number;
  supplierId?: number | null;
  minQty: number;
  unitPrice: number;
  quoteDate: string;
  remark?: string;
}

export interface ProductVariant {
  id: number;
  productId: number;
  sku: string;
  nameZh: string;
  nameEn: string;
  specs: Record<string, string>;
  unit: string;
  moq: number | null;
  defaultPrice?: number | null;
  defaultCurrency?: string | null;
  /** 仅具备成本查看权限的角色可见 */
  unitCost?: number | null;
  active: boolean;
}

export interface ProductGalleryImage {
  id: number;
  driveFileId: number;
  caption: string;
  sortOrder: number;
  name: string;
  mimeType: string;
  url: string;
}

export interface PriceHistoryRow {
  id: number;
  supplierId: number | null;
  supplierName: string;
  currency: string;
  minQty: number;
  unitPrice: number;
  quoteDate: string;
  remark: string;
  active: boolean;
  createdAt: string;
}

export interface Product {
  id: number;
  categoryId: number | null;
  sku: string;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  specs: ProductSpecs;
  unit: string;
  imagePath: string | null;
  hsCode: string;
  moq: number | null;
  cartonLCm: number | null;
  cartonWCm: number | null;
  cartonHCm: number | null;
  pcsPerCarton: number | null;
  grossWeightKg: number | null;
  netWeightKg: number | null;
  stackable: boolean;
  maxLayers: number | null;
  packagingModel: PackagingModel;
  packaging: Record<string, unknown>;
  packagingVerified: boolean;
  packagingVerifiedAt: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  /** 仅 admin 的响应包含 */
  costTiers?: CostTier[];
  /** 仅 withVariants=1 时返回启用变体 */
  variants?: ProductVariant[];
}

export type PackagingModel = 'carton_pack' | 'multi_box' | 'pallet_stack' | 'roll_length';

export interface Customer {
  id: number;
  name: string;
  country: string;
  contacts: Contact[];
  language: 'zh' | 'en';
  defaultCurrency: string;
  defaultTradeTerm: string;
  defaultPaymentTerms: string;
  creditLimit: number | null;
  stage: CustomerStage;
  stageUpdatedAt: string | null;
  ownerId: number | null;
  note: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Followup {
  id: number;
  customerId: number;
  quoteId: number | null;
  content: string;
  channel?: 'note' | 'email' | 'whatsapp' | 'phone' | 'other';
  direction?: 'outbound' | 'inbound';
  subject?: string;
  nextFollowAt: string | null;
  createdByName: string;
  createdAt: string;
}

export interface CustomerQuoteSummary {
  id: number;
  quoteNo: string;
  title: string;
  status: QuoteStatus;
  currency: string;
  totalAmount: number;
  updatedAt: string;
}

export interface CustomerDetail {
  customer: Customer;
  followups: Followup[];
  quotes: CustomerQuoteSummary[];
}

export interface CustomerBoardCard extends Customer {
  quoteCount: number;
  lastQuoteId: number | null;
  lastQuoteNo: string | null;
  lastQuoteStatus: QuoteStatus | null;
  lastQuoteCurrency: string | null;
  lastQuoteAmount: number | null;
  lastQuoteAt: string | null;
  nextFollowAt: string | null;
}

export interface CustomerBoardStage {
  key: CustomerStage;
  label: string;
  en: string;
  customers: CustomerBoardCard[];
}

export interface CustomerBoardData {
  stages: CustomerBoardStage[];
  totals: { total: number; active: number; won: number; dormant: number };
}

export interface DuplicateMatch {
  id: number;
  name: string;
  matchedBy: string[];
}

export interface Supplier {
  id: number;
  name: string;
  supplierType: 'factory' | 'forwarder';
  country: string;
  specialty: string;
  contact: string;
  note: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DriveFile {
  id: number;
  space: 'public' | 'private' | 'customer';
  customerId: number | null;
  folderId: number | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  uploadedByName: string;
  createdAt: string;
  deletedAt: string | null;
}

export interface DriveFolder {
  id: number;
  space: 'public' | 'private' | 'customer';
  customerId: number | null;
  parentId: number | null;
  name: string;
  createdAt: string;
  deletedAt: string | null;
  deletedBy: number | null;
}

export type FeishuEvent = 'quote_version' | 'approval_submit' | 'approval_decide' | 'shortlink_first' | 'shortlink_hot' | 'followup_due' | 'inquiry_new';

export interface FeishuConfig {
  enabled: boolean;
  hasWebhookUrl: boolean;
  webhookUrlMask: string;
  hasSecret: boolean;
  secretMask: string;
  publicBaseUrl: string;
  events: Record<FeishuEvent, boolean>;
  eventLabels?: Record<FeishuEvent, string>;
}

export type ApiKeyProfile = 'product_import_v1' | 'product_export_v1';

export interface ApiKeySummary {
  id: number;
  name: string;
  profile: ApiKeyProfile;
  keyPrefix: string;
  ownerId: number;
  ownerName: string;
  active: boolean;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface SmtpPublicConfig {
  configured: boolean;
  host?: string;
  port?: number;
  secure?: boolean;
  username?: string;
  hasPassword?: boolean;
  fromName?: string;
  fromEmail?: string;
  backupTo?: string;
  updatedAt?: string;
}

export interface SmtpPreset {
  id: string;
  name: string;
  host: string;
  port: number;
  secure: boolean;
}

export interface DriveAssetCandidate {
  id: number;
  name: string;
  sizeBytes: number;
  mimeType: string;
}

export interface ShareGroup {
  id: number;
  name: string;
  description: string;
  sortOrder: number;
  createdAt: string;
}

export interface ShareHeat {
  level: 'cold' | 'warm' | 'hot';
  label: string;
  score: number;
}

export interface TeamUser {
  id: number;
  name: string;
  email: string;
  username: string | null;
  role: 'admin' | 'sales';
  roleId: number | null;
  roleIds: number[];
  roleName: string;
  roleNames: string[];
  roles: { id: number; code: string; name: string; dataScope: 'all' | 'department' | 'self' }[];
  roleCode: string | null;
  dataScope: 'all' | 'department' | 'self';
  departmentId: number | null;
  departmentName: string | null;
  active: boolean;
  createdAt: string;
}

export interface AuditLogEntry {
  id: number;
  actorId: number | null;
  actorName: string;
  action: string;
  entity: string;
  entityId: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export type AiEngineKind = 'text' | 'audio';
export type AiEngineProtocol = 'deepseek' | 'gemini' | 'anthropic' | 'openai_compat' | 'whisper_compat' | 'gemini_audio';

export interface AiEngine {
  id: number;
  kind: AiEngineKind;
  protocol: AiEngineProtocol;
  name: string;
  baseUrl: string;
  model: string;
  enabled: boolean;
  isPrimary: boolean;
  extra: Record<string, unknown>;
  hasApiKey: boolean;
  apiKeyMask: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiGlobalSettings {
  inboundAutoTranslate: boolean;
  draftTranslate: boolean;
  workingLanguage: string;
}

export interface AiChatHistoryItem {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  meta: { scope?: number | string; readCount?: number; productIds?: number[]; model?: string; truncated?: boolean };
  createdBy: number | null;
  createdAt: string;
}

export interface BankInfo {
  beneficiary: string;
  bankName: string;
  bankAddress: string;
  accountNo: string;
  swiftCode: string;
}

export interface CompanyProfile {
  id: number;
  nameZh: string;
  nameEn: string;
  addressZh: string;
  addressEn: string;
  phone: string;
  email: string;
  website: string;
  taxId: string;
  customsCode: string;
  logoPath: string | null;
  bankInfo: BankInfo;
  defaultLanguage: 'zh' | 'en';
  isDefault: boolean;
  active: boolean;
}

export interface BankAccount {
  id: number;
  companyProfileId: number;
  name: string;
  currency: string;
  beneficiary: string;
  bankName: string;
  bankAddress: string;
  accountNo: string;
  swiftCode: string;
  isDefault: boolean;
  active: boolean;
  createdAt: string;
}

export interface TermTemplate {
  id: number;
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
  isDefault: boolean;
}

export interface ContainerSpec {
  id: number;
  code: string;
  name: string;
  usableVolumeM3: number;
  maxPayloadKg: number;
  note: string;
  active: boolean;
}

export interface FxRate {
  id: number;
  quoteCurrency: string;
  baseCurrency: string;
  rate: number;
  source: string;
  effectiveAt: string;
  createdBy: number | null;
  createdAt: string;
}

export interface SettingsData {
  companyProfiles: CompanyProfile[];
  bankAccounts: BankAccount[];
  termTemplates: TermTemplate[];
  containers: ContainerSpec[];
  fxHistory: FxRate[];
  latestFx: Record<string, FxRate>;
}

export type QuoteStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'sent'
  | 'pi_issued'
  | 'won'
  | 'lost'
  | 'accepted'
  | 'rejected'
  | 'expired';

export type DocLanguage = 'zh' | 'en';
export type DocTemplate = string;
export type QuoteTemplateField = 'sku' | 'specs' | 'desc' | 'terms' | 'bank' | 'signatures' | 'stamp';

export interface QuoteTemplate {
  id: number;
  code: string;
  name: string;
  language: DocLanguage;
  headerStyle: 'classic' | 'modern';
  layout: 'standard' | 'single';
  paper: 'A4' | 'Letter';
  accentColor: string;
  visibleFields: QuoteTemplateField[];
  defaultTermTemplateId: number | null;
  isDefault: boolean;
  active: boolean;
  createdBy: number | null;
  isSystem: boolean;
}

export interface WhatsappConfigPublic {
  enabled: boolean;
  mode: 'direct_webhook' | 'relay_pull';
  phoneNumberId: string;
  wabaId: string;
  graphApiVersion: string;
  relayEndpointUrl: string;
  relayPullIntervalSec: number;
  graphBaseUrl: string;
  updatedAt: string;
  hasAccessToken: boolean;
  accessTokenMask: string;
  hasAppSecret: boolean;
  appSecretMask: string;
  hasVerifyToken: boolean;
  verifyTokenMask: string;
  hasRelaySecret: boolean;
  relaySecretMask: string;
  hasOutboundProxyUrl: boolean;
  outboundProxyUrlMask: string;
  configured: boolean;
}

export interface QuoteVersion {
  versionNo: number;
  createdAt: string;
  totalAmount: number;
  language: DocLanguage;
  templateCode: DocTemplate;
  itemCount: number;
  totalCost?: number | null;
  totalProfit?: number | null;
  profitUnavailableReason?: string;
}

export type QuoteApprovalStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn';

export interface ApprovalSettings {
  minGrossMarginPct: number;
  blockSelfApproval: boolean;
}

export interface QuoteApproval {
  id: number;
  quoteId: number;
  status: QuoteApprovalStatus;
  triggerReason: string;
  requestNote: string;
  requestedBy: { id: number; name: string } | null;
  requestedAt: string;
  decidedBy: { id: number; name: string } | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

export interface QuoteApprovalQueueItem extends QuoteApproval {
  quoteNo: string;
  title: string;
  customerName: string;
  currency: string;
  ownerId: number | null;
  ownerName: string;
  totalAmount: number;
  totalCost: number;
  totalProfit: number;
  grossMarginPct: number | null;
}

export type PiStatus = 'issued' | 'won' | 'cancelled';

export interface ProformaInvoiceSummary {
  id: number;
  piNo: string;
  quoteId: number;
  quoteNo?: string;
  versionNo: number;
  language: DocLanguage;
  templateCode: DocTemplate;
  currency: string;
  totalAmount: number;
  customerId: number | null;
  customerName: string;
  status: PiStatus;
  issuedAt: string;
  wonAt: string | null;
  wonNote: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
}

export interface ShareLinkStats {
  views: number;
  uniqueVisitors: number;
  downloads: number;
  lastViewedAt: string | null;
}

export type ShareLinkStatus = 'active' | 'paused' | 'revoked';
export type ShareDocType = 'quotation' | 'proforma_invoice' | 'datasheet' | 'drive_asset' | 'external_url';

export interface ShareLinkSummary {
  id: number;
  token: string;
  path: string;
  docType: ShareDocType;
  docId: number;
  versionNo: number | null;
  label: string;
  docNo: string;
  versionLabel: string;
  customerName: string;
  currency: string;
  totalAmount: number;
  language: DocLanguage;
  templateCode: DocTemplate;
  passwordProtected: boolean;
  expiresAt: string | null;
  allowDownload: boolean;
  status: ShareLinkStatus;
  createdAt: string;
  revokedAt: string | null;
  groupId: number | null;
  targetUrl: string | null;
  ogTitle: string;
  ogDescription: string;
  heat: ShareHeat;
  stats: ShareLinkStats;
}

export interface ShareCandidate {
  key: string;
  docType: 'quotation' | 'proforma_invoice';
  docId: number;
  versionNo?: number;
  docNo: string;
  versionLabel: string;
  title: string;
  customerName: string;
  currency: string;
  totalAmount: number;
  language: DocLanguage;
  templateCode: DocTemplate;
  createdAt: string;
}

export interface QuoteSummary {
  id: number;
  quoteNo: string;
  title: string;
  customerId: number;
  customerName: string;
  status: QuoteStatus;
  currency: string;
  fxRate: number;
  language: 'zh' | 'en';
  tradeTerm: string;
  itemCount: number;
  totalQty: number;
  totalAmount: number;
  ownerName: string;
  createdAt: string;
  updatedAt: string;
  totalCost?: number | null;
  totalProfit?: number | null;
  markupOnCostPct?: number | null;
  grossMarginPct?: number | null;
  profitUnavailableReason?: string;
}

export type PriceMode = 'percent' | 'fixed' | 'manual';

export interface QuoteItem {
  id: number;
  lineNo: number;
  productId: number | null;
  variantId: number | null;
  sku: string;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  specs: Record<string, string>;
  imagePath: string | null;
  unit: string;
  qty: number;
  unitPrice: number;
  lineTotal: number;
  cartons: number | null;
  cartonLCm: number | null;
  cartonWCm: number | null;
  cartonHCm: number | null;
  pcsPerCarton: number | null;
  grossWeightKg: number | null;
  packagingModel: PackagingModel;
  packageCount: number | null;
  packageUnit: string;
  packageVolumeM3: number | null;
  packageWeightKg: number | null;
  packagingError: string | null;
  /** 以下为 admin 专属字段，sales 的响应中没有这些 key */
  costCurrency?: string;
  unitCost?: number;
  unitCostQuote?: number;
  priceMode?: PriceMode;
  markupPct?: number | null;
  fixedAddon?: number | null;
  manualUnitPrice?: number | null;
  lineCost?: number | null;
  lineProfit?: number | null;
}

export interface StagingItemData {
  id: number;
  productId: number;
  variantId: number | null;
  variantSku: string;
  sku: string;
  nameZh: string;
  nameEn: string;
  specs: Record<string, string>;
  unit: string;
  qty: number;
  packagingModel: PackagingModel;
  packagingVerified: boolean;
  packagingOk: boolean;
  packageCount: number | null;
  packageUnit: string;
  volumeM3: number | null;
  weightKg: number | null;
  packagingError: string | null;
  cartons: number | null;
}

export interface StagingContainerSummary {
  id: number;
  code: string;
  name: string;
  usableVolumeM3: number;
  maxPayloadKg: number;
  containersNeeded: number;
  volumeUtilizationPct: number;
  weightUtilizationPct: number;
  bindingConstraint: 'volume' | 'weight' | 'none';
}

export interface StagingData {
  items: StagingItemData[];
  totals: {
    itemCount: number;
    totalQty: number;
    totalPackages: number;
    totalVolumeM3: number;
    totalWeightKg: number;
    invalidCount: number;
  };
  containers: StagingContainerSummary[];
}

export interface QuoteTotals {
  totalQty: number;
  totalAmount: number;
  totalCost?: number | null;
  totalProfit?: number | null;
  markupOnCostPct?: number | null;
  grossMarginPct?: number | null;
  profitUnavailableReason?: string;
}

export interface QuoteDetail {
  id: number;
  quoteNo: string;
  title: string;
  status: QuoteStatus;
  currency: string;
  fxRate: number;
  fxRateAt: string;
  language: 'zh' | 'en';
  tradeTerm: string;
  portLoading: string;
  portDischarge: string;
  validUntil: string | null;
  paymentTermsOverride: string | null;
  note: string;
  customerId: number;
  companyProfileId: number | null;
  bankAccountId: number | null;
  termTemplateId: number | null;
  ownerId: number | null;
  createdAt: string;
  updatedAt: string;
  canEdit: boolean;
  canDelete: boolean;
  canSubmitApproval: boolean;
  canWithdrawApproval: boolean;
  canApprove: boolean;
  canIssueVersion: boolean;
  approvalRequired: boolean;
  approvalRuleReasons: string[];
  approvalMinGrossMarginPct: number;
  approvalBlockSelfApproval: boolean;
  approvalSelfBlocked: boolean;
  latestApproval: QuoteApproval | null;
  customer: {
    id: number;
    name: string;
    country: string;
    contacts: Contact[];
    language: 'zh' | 'en';
    defaultCurrency: string;
    defaultTradeTerm: string;
    defaultPaymentTerms: string;
  } | null;
  companyProfile: {
    id: number;
    nameZh: string;
    nameEn: string;
    addressZh: string;
    addressEn: string;
    phone: string;
    email: string;
    website: string;
    logoPath: string | null;
    bankInfo: BankInfo;
  } | null;
  termTemplate: {
    id: number;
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
  } | null;
  owner: { id: number; name: string } | null;
  items: QuoteItem[];
  totals: QuoteTotals;
  profitUnavailableReason?: string;
}

export interface LoadingLineResult {
  id?: string;
  qty: number;
  pcsPerCarton: number;
  cartons: number;
  cartonVolumeM3: number;
  totalVolumeM3: number;
  cartonWeightKg: number;
  totalWeightKg: number;
  maxCartonsPerContainer: number;
  maxQtyPerContainer: number;
  limitingFactor: 'volume' | 'weight' | 'none';
}

export interface LoadingResult {
  container: { code: string; name?: string; usableVolumeM3: number; maxPayloadKg: number };
  lines: LoadingLineResult[];
  totalCartons: number;
  totalVolumeM3: number;
  totalWeightKg: number;
  containersNeeded: number;
  volumeUtilizationPct: number;
  weightUtilizationPct: number;
  bindingConstraint: 'volume' | 'weight' | 'none';
  warnings: { code: string; lineIndex: number; lineId?: string; message: string }[];
  notes: string[];
}

export interface LoadingResponse {
  container: { code: string; name: string; usableVolumeM3: number; maxPayloadKg: number };
  result: LoadingResult;
  skipped: { itemId: number; name: string; reason: string }[];
}

export interface DashboardData {
  stats: Record<string, number>;
  recentQuotes: QuoteSummary[];
  upcomingFollowups: {
    id: number;
    content: string;
    nextFollowAt: string | null;
    customerId: number;
    customerName: string | null;
  }[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues?: { path: string; message: string }[];

  constructor(status: number, code: string, message: string, issues?: { path: string; message: string }[]) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const hasBody = options.body !== undefined;
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const jsonBody = hasBody && !isFormData;
  const res = await fetch(path, {
    method: options.method ?? 'GET',
    credentials: 'include',
    headers: {
      Accept: 'application/json',
      ...(jsonBody ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(hasBody ? { body: isFormData ? (options.body as FormData) : JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const err = data as { error?: string; message?: string; issues?: { path: string; message: string }[] } | null;
    throw new ApiError(
      res.status,
      err?.error ?? 'HTTP_ERROR',
      err?.message ?? `请求失败（${res.status}）`,
      err?.issues,
    );
  }
  return data as T;
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.issues && error.issues.length > 0) {
      return `${error.message}：${error.issues.map((i) => i.message).join('；')}`;
    }
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return '操作失败，请稍后重试';
}
