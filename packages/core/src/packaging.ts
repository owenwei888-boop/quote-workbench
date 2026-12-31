import { Decimal } from 'decimal.js';
import { EngineError } from './errors.js';
import { D, roundTo, type Numeric } from './money.js';

export type PackagingModel = 'carton_pack' | 'multi_box' | 'pallet_stack' | 'roll_length';

export const PACKAGING_MODELS: readonly PackagingModel[] = ['carton_pack', 'multi_box', 'pallet_stack', 'roll_length'];

export interface MultiBoxItem {
  name?: string;
  lengthCm: Numeric;
  widthCm: Numeric;
  heightCm: Numeric;
  grossWeightKg: Numeric;
  /** 每个成品 SET 需要几个这样的箱子，默认 1。 */
  qtyPerSet?: Numeric;
}

/** 四种包装模型：纸箱装 / 多箱装 / 托盘堆叠 / 卷材长度。手填字段按模型取用。 */
export interface PackagingSpec {
  model: PackagingModel;
  // 纸箱装（也兼容历史数据）
  lengthCm?: Numeric;
  widthCm?: Numeric;
  heightCm?: Numeric;
  pcsPerCarton?: Numeric;
  grossWeightKg?: Numeric;
  netWeightKg?: Numeric;
  // 多箱装
  boxes?: MultiBoxItem[];
  // 托盘堆叠
  palletLengthCm?: Numeric;
  palletWidthCm?: Numeric;
  palletHeightCm?: Numeric;
  pcsPerPallet?: Numeric;
  // 卷材长度
  rollLengthM?: Numeric;
  rollWidthCm?: Numeric;
  rollDiameterCm?: Numeric;
  pcsPerRoll?: Numeric;
}

export interface PackagingUnit {
  label?: string;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  grossWeightKg: number;
  count: number;
}

export interface PackagingUnitsResult {
  units: PackagingUnit[];
  /** 包装件总数：箱 / 件 / 托 / 卷。 */
  totalPackages: number;
  totalVolumeM3: number;
  totalWeightKg: number;
  /** 单个包装的中文量词：箱 / 件 / 托 / 卷。 */
  unitLabel: string;
}

function fail(message: string): never {
  throw new EngineError('INVALID_PACKAGING_SPEC', message);
}

function finite(value: Numeric | undefined, label: string): Decimal {
  if (value === undefined || value === null) return fail('包装参数缺失：' + label);
  let d: Decimal;
  try {
    d = D(value);
  } catch {
    return fail('包装参数无效：' + label);
  }
  if (!d.isFinite()) return fail('包装参数无效：' + label);
  return d;
}

function positive(value: Numeric | undefined, label: string): Decimal {
  const d = finite(value, label);
  if (d.lte(0)) return fail(label + ' 必须大于 0');
  return d;
}

function normalizeQty(qty: Numeric): Decimal {
  const q = finite(qty, '数量');
  if (q.lte(0)) throw new EngineError('INVALID_QTY', '数量必须大于 0');
  return q;
}

/**
 * 根据包装模型与产品数量，计算包装件数、总体积（m³）与总毛重（kg）。
 * 约定：
 * - carton_pack：箱数 = ceil(数量 ÷ 每箱件数)
 * - multi_box：按 SET 计，每套由若干子箱组成，总箱数 = ceil(数量) × Σ每套箱数
 * - pallet_stack：托盘数 = ceil(数量 ÷ 每托件数)，体积/毛重按含托盘整体尺寸与单托毛重
 * - roll_length：卷数 = ceil(数量 ÷ 每卷件数)，体积按卷的包围尺寸（直径 × 直径 × 幅宽，保守估算）
 */
export function packagingUnitsForQty(spec: PackagingSpec, qtyInput: Numeric): PackagingUnitsResult {
  const qty = normalizeQty(qtyInput);
  const model = spec?.model;
  if (!model || !PACKAGING_MODELS.includes(model)) return fail('未知的包装模型：' + String(model));

  if (model === 'carton_pack') {
    const l = positive(spec.lengthCm, '箱长');
    const w = positive(spec.widthCm, '箱宽');
    const h = positive(spec.heightCm, '箱高');
    const pcs = positive(spec.pcsPerCarton, '每箱件数');
    const gross = positive(spec.grossWeightKg, '单箱毛重');
    const count = qty.div(pcs).ceil();
    const volume = l.mul(w).mul(h).div(1_000_000).mul(count);
    const weight = gross.mul(count);
    return {
      units: [{ lengthCm: l.toNumber(), widthCm: w.toNumber(), heightCm: h.toNumber(), grossWeightKg: gross.toNumber(), count: count.toNumber() }],
      totalPackages: count.toNumber(),
      totalVolumeM3: roundTo(volume, 6),
      totalWeightKg: roundTo(weight, 3),
      unitLabel: '箱',
    };
  }

  if (model === 'multi_box') {
    if (!Array.isArray(spec.boxes) || spec.boxes.length === 0) return fail('多箱装至少需要一个子箱');
    const sets = qty.ceil();
    let totalVolume = new Decimal(0);
    let totalWeight = new Decimal(0);
    let totalPackages = new Decimal(0);
    const units: PackagingUnit[] = [];
    for (let i = 0; i < spec.boxes.length; i++) {
      const box = spec.boxes[i]!;
      const label = box.name?.trim() || '子箱 ' + (i + 1);
      const l = positive(box.lengthCm, label + ' 长');
      const w = positive(box.widthCm, label + ' 宽');
      const h = positive(box.heightCm, label + ' 高');
      const gross = positive(box.grossWeightKg, label + ' 毛重');
      const perSet = box.qtyPerSet === undefined || box.qtyPerSet === null ? new Decimal(1) : finite(box.qtyPerSet, label + ' 每套数量');
      if (perSet.lt(0) || !perSet.isInteger()) return fail(label + ' 每套数量必须是非负整数');
      const count = sets.mul(perSet);
      totalPackages = totalPackages.plus(count);
      totalVolume = totalVolume.plus(l.mul(w).mul(h).div(1_000_000).mul(count));
      totalWeight = totalWeight.plus(gross.mul(count));
      if (count.gt(0)) {
        units.push({ label, lengthCm: l.toNumber(), widthCm: w.toNumber(), heightCm: h.toNumber(), grossWeightKg: gross.toNumber(), count: count.toNumber() });
      }
    }
    if (totalPackages.lte(0)) return fail('多箱装每套至少需要包含一个子箱');
    // 展示顺序规范化：按 count×volume 降序稳定输出，避免输入顺序影响多箱装展示。
    const volumeByUnit = (unit: PackagingUnit): number =>
      new Decimal(unit.lengthCm).mul(unit.widthCm).mul(unit.heightCm).div(1_000_000).mul(unit.count).toNumber();
    units.sort((a, b) => volumeByUnit(b) - volumeByUnit(a));
    return {
      units,
      totalPackages: totalPackages.toNumber(),
      totalVolumeM3: roundTo(totalVolume, 6),
      totalWeightKg: roundTo(totalWeight, 3),
      unitLabel: '件',
    };
  }

  if (model === 'pallet_stack') {
    const l = positive(spec.palletLengthCm, '托盘长');
    const w = positive(spec.palletWidthCm, '托盘宽');
    const h = positive(spec.palletHeightCm, '托盘高');
    const pcs = positive(spec.pcsPerPallet, '每托件数');
    const gross = positive(spec.grossWeightKg, '单托毛重');
    const count = qty.div(pcs).ceil();
    const volume = l.mul(w).mul(h).div(1_000_000).mul(count);
    const weight = gross.mul(count);
    return {
      units: [{ lengthCm: l.toNumber(), widthCm: w.toNumber(), heightCm: h.toNumber(), grossWeightKg: gross.toNumber(), count: count.toNumber() }],
      totalPackages: count.toNumber(),
      totalVolumeM3: roundTo(volume, 6),
      totalWeightKg: roundTo(weight, 3),
      unitLabel: '托',
    };
  }

  // roll_length
  const diameter = positive(spec.rollDiameterCm, '卷径');
  const widthCm = positive(spec.rollWidthCm, '卷宽');
  const gross = positive(spec.grossWeightKg, '单卷毛重');
  const pcsPerRoll = spec.pcsPerRoll === undefined || spec.pcsPerRoll === null ? new Decimal(1) : positive(spec.pcsPerRoll, '每卷件数');
  if (spec.rollLengthM !== undefined && spec.rollLengthM !== null) positive(spec.rollLengthM, '单卷长度');
  const count = qty.div(pcsPerRoll).ceil();
  const volume = diameter.mul(diameter).mul(widthCm).div(1_000_000).mul(count);
  const weight = gross.mul(count);
  return {
    units: [{ lengthCm: diameter.toNumber(), widthCm: diameter.toNumber(), heightCm: widthCm.toNumber(), grossWeightKg: gross.toNumber(), count: count.toNumber() }],
    totalPackages: count.toNumber(),
    totalVolumeM3: roundTo(volume, 6),
    totalWeightKg: roundTo(weight, 3),
    unitLabel: '卷',
  };
}
