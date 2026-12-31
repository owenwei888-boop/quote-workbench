export const CUSTOMER_STAGES = ['new_inquiry', 'qualifying', 'quoted', 'sample_or_pi', 'won', 'dormant'] as const;

export type CustomerStage = (typeof CUSTOMER_STAGES)[number];

export const STAGE_META: { key: CustomerStage; label: string; en: string }[] = [
  { key: 'new_inquiry', label: '新询盘', en: 'New Inquiry' },
  { key: 'qualifying', label: '需求确认', en: 'Qualifying' },
  { key: 'quoted', label: '已报价', en: 'Quoted' },
  { key: 'sample_or_pi', label: '打样 / PI', en: 'Sample or PI' },
  { key: 'won', label: '已赢单', en: 'Won' },
  { key: 'dormant', label: '沉睡', en: 'Dormant' },
];

export function isCustomerStage(value: unknown): value is CustomerStage {
  return typeof value === 'string' && (CUSTOMER_STAGES as readonly string[]).includes(value);
}

/** 邮箱标准化：去首尾空格、转小写。 */
export function normalizeEmail(email: string | null | undefined): string {
  return (email ?? '').trim().toLowerCase();
}

/** 手机号比对键：只保留数字并取后 7 位；不足 7 位返回空（不参与比对）。 */
export function phoneMatchKey(phone: string | null | undefined): string {
  const digits = (phone ?? '').replace(/[^0-9]/g, '');
  return digits.length >= 7 ? digits.slice(-7) : '';
}
