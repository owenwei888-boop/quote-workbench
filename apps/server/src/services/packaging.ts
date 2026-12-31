import { EngineError, packagingUnitsForQty, type PackagingModel, type PackagingSpec, type PackagingUnitsResult } from '@qw/core';
import type { ProductRow, QuoteItemRow } from '../db/schema.js';
import { parseJsonObject } from '../lib/http.js';

export const PACKAGING_MODEL_LABELS: Record<PackagingModel, string> = {
  carton_pack: '纸箱装',
  multi_box: '多箱装',
  pallet_stack: '托盘堆叠',
  roll_length: '卷材长度',
};

/** 读取产品的包装规格：纸箱装用 carton_* 历史列，其余模型读取 packaging_json。 */
export function specForProduct(row: ProductRow): PackagingSpec {
  const model = row.packagingModel;
  if (model === 'carton_pack') {
    return {
      model,
      lengthCm: row.cartonLCm ?? undefined,
      widthCm: row.cartonWCm ?? undefined,
      heightCm: row.cartonHCm ?? undefined,
      pcsPerCarton: row.pcsPerCarton ?? undefined,
      grossWeightKg: row.grossWeightKg ?? undefined,
      netWeightKg: row.netWeightKg ?? undefined,
    };
  }
  const parsed = parseJsonObject<Record<string, unknown>>(row.packagingJson, {});
  return { ...(parsed as unknown as PackagingSpec), model };
}

/** 读取报价明细行上固化的包装规格。 */
export function specForQuoteItem(row: Pick<QuoteItemRow, 'packagingModel' | 'packagingJson' | 'cartonLCm' | 'cartonWCm' | 'cartonHCm' | 'pcsPerCarton' | 'grossWeightKg'>): PackagingSpec {
  const model = row.packagingModel;
  if (model === 'carton_pack' && (!row.packagingJson || row.packagingJson === '{}' || row.packagingJson === '')) {
    return {
      model,
      lengthCm: row.cartonLCm ?? undefined,
      widthCm: row.cartonWCm ?? undefined,
      heightCm: row.cartonHCm ?? undefined,
      pcsPerCarton: row.pcsPerCarton ?? undefined,
      grossWeightKg: row.grossWeightKg ?? undefined,
    };
  }
  const parsed = parseJsonObject<Record<string, unknown>>(row.packagingJson, {});
  if (model === 'carton_pack') {
    return {
      ...(parsed as unknown as PackagingSpec),
      model,
      lengthCm: row.cartonLCm ?? (parsed as Record<string, unknown>).lengthCm as number | undefined,
      widthCm: row.cartonWCm ?? (parsed as Record<string, unknown>).widthCm as number | undefined,
      heightCm: row.cartonHCm ?? (parsed as Record<string, unknown>).heightCm as number | undefined,
      pcsPerCarton: row.pcsPerCarton ?? (parsed as Record<string, unknown>).pcsPerCarton as number | undefined,
      grossWeightKg: row.grossWeightKg ?? (parsed as Record<string, unknown>).grossWeightKg as number | undefined,
    };
  }
  return { ...(parsed as unknown as PackagingSpec), model };
}

/** 计算某行数量下的包装统计；失败时返回 invalid 标记而不是抛出。 */
export function packagingSummary(spec: PackagingSpec, qty: number): { ok: true; result: PackagingUnitsResult } | { ok: false; message: string } {
  try {
    return { ok: true, result: packagingUnitsForQty(spec, qty) };
  } catch (error) {
    if (error instanceof EngineError) return { ok: false, message: error.message };
    return { ok: false, message: '包装参数无效' };
  }
}

/** 将产品包装规格序列化成紧凑的 JSON 字符串，便于存入 products / quote_items 快照。 */
export function packagingSpecToJson(spec: PackagingSpec): string {
  return JSON.stringify(spec);
}
