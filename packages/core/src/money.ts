import { Decimal } from 'decimal.js';

export type Numeric = number | string | Decimal;

/** 把 number / string / Decimal 统一成 Decimal，避免二进制浮点误差。 */
export function D(value: Numeric): Decimal {
  return value instanceof Decimal ? value : new Decimal(value);
}

/** 四舍五入（ROUND_HALF_UP）到指定小数位，返回 number。 */
export function roundTo(value: Numeric, decimals = 2): number {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 12) {
    throw new RangeError(`roundTo: invalid decimals ${decimals}`);
  }
  return D(value).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP).toNumber();
}

/** 展示用：把比率（null 表示无意义，如成本为 0）格式化成百分比字符串。 */
export function formatPercent(value: number | null | undefined, decimals = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(decimals)}%`;
}
