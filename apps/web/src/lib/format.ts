import type { QuoteStatus } from './api';

export type Tone = 'gray' | 'blue' | 'green' | 'amber' | 'red' | 'violet';

export const QUOTE_STATUS_META: Record<QuoteStatus, { label: string; tone: Tone }> = {
  draft: { label: '草稿', tone: 'gray' },
  pending_approval: { label: '待审批', tone: 'amber' },
  approved: { label: '已批准', tone: 'blue' },
  sent: { label: '已发送', tone: 'violet' },
  pi_issued: { label: 'PI 已签发', tone: 'blue' },
  won: { label: '已赢单', tone: 'green' },
  lost: { label: '已丢单', tone: 'red' },
  accepted: { label: '已接受', tone: 'green' },
  rejected: { label: '已拒绝', tone: 'red' },
  expired: { label: '已过期', tone: 'amber' },
};

export function formatMoney(value: number | null | undefined, currency = 'USD'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const digits = currency === 'JPY' ? 0 : 2;
  return `${currency} ${value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

export function formatNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(digits)}%`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  return value.slice(0, 10);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 本地日期 YYYY-MM-DD（可偏移天数）。 */
export function localDate(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** datetime-local 输入框默认值 YYYY-MM-DDTHH:mm（本地时区）。 */
export function localDateTimeInput(date = new Date()): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}
