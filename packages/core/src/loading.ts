import { Decimal } from 'decimal.js';
import { EngineError } from './errors.js';
import { D, roundTo, type Numeric } from './money.js';

export interface ContainerSpec {
  code: string;
  name?: string;
  /** 可用装载容积（m³）。 */
  usableVolumeM3: Numeric;
  /** 最大载重（kg）。 */
  maxPayloadKg: Numeric;
}

export interface LoadingLineInput {
  id?: string;
  qty: Numeric;
  pcsPerCarton: Numeric;
  cartonLengthCm: Numeric;
  cartonWidthCm: Numeric;
  cartonHeightCm: Numeric;
  grossWeightKg: Numeric;
}

export interface LoadingInput {
  lines: LoadingLineInput[];
  container: ContainerSpec;
}

export interface LoadingLineResult {
  id?: string;
  qty: number;
  pcsPerCarton: number;
  /** 需装箱数 = ceil(qty ÷ pcsPerCarton)。 */
  cartons: number;
  cartonVolumeM3: number;
  totalVolumeM3: number;
  cartonWeightKg: number;
  totalWeightKg: number;
  /** 单一 SKU 独占一个柜时最多可装多少箱（L1 体积/限重估算）。 */
  maxCartonsPerContainer: number;
  /** 单一 SKU 独占一个柜时最多可装多少件。 */
  maxQtyPerContainer: number;
  limitingFactor: 'volume' | 'weight' | 'none';
}

export interface LoadingWarning {
  code: 'LINE_CARTON_EXCEEDS_CONTAINER' | 'LINE_EXCEEDS_SINGLE_CONTAINER';
  lineIndex: number;
  lineId?: string;
  message: string;
}

export interface LoadingResult {
  container: {
    code: string;
    name?: string;
    usableVolumeM3: number;
    maxPayloadKg: number;
  };
  lines: LoadingLineResult[];
  totalCartons: number;
  totalVolumeM3: number;
  totalWeightKg: number;
  containersNeeded: number;
  /** 容积利用率 % = 总体积 ÷ (柜数 × 可用容积)。 */
  volumeUtilizationPct: number;
  /** 载重利用率 % = 总毛重 ÷ (柜数 × 限重)。 */
  weightUtilizationPct: number;
  /** 哪个约束先顶到：先按体积还是先按重量决定柜数。 */
  bindingConstraint: 'volume' | 'weight' | 'none';
  warnings: LoadingWarning[];
  notes: string[];
}

export const L1_NOTE =
  'L1 估算：仅按可用容积与限重计算，未考虑几何摆放、朝向、堆叠层数、重心与卸货顺序，实际以装柜为准。';

function fail(code: ConstructorParameters<typeof EngineError>[0], message: string): never {
  throw new EngineError(code, message);
}

function toFinite(value: Numeric, code: ConstructorParameters<typeof EngineError>[0], message: string): Decimal {
  let d: Decimal;
  try {
    d = D(value);
  } catch {
    return fail(code, message);
  }
  if (!d.isFinite()) return fail(code, message);
  return d;
}

function toPositive(value: Numeric, code: ConstructorParameters<typeof EngineError>[0], message: string): Decimal {
  const d = toFinite(value, code, message);
  if (d.lte(0)) return fail(code, message);
  return d;
}

/**
 * 装柜 L1 估算：只按可用容积与最大载重计算箱数、柜数、利用率与单 SKU 容量。
 * 不处理 3D 几何摆放（那是 L2/L3 的事）。
 */
export function estimateLoading(input: LoadingInput): LoadingResult {
  const container = input.container;
  if (!container || typeof container.code !== 'string' || container.code.trim() === '') {
    return fail('INVALID_CONTAINER_SPEC', '柜型缺少 code');
  }
  const usableVolume = toPositive(container.usableVolumeM3, 'INVALID_CONTAINER_SPEC', '柜型可用容积必须大于 0');
  const maxPayload = toPositive(container.maxPayloadKg, 'INVALID_CONTAINER_SPEC', '柜型限重必须大于 0');

  const warnings: LoadingWarning[] = [];
  const lines: LoadingLineResult[] = [];
  let totalCartons = new Decimal(0);
  let totalVolume = new Decimal(0);
  let totalWeight = new Decimal(0);
  let maxVolume = new Decimal(0);
  let maxWeight = new Decimal(0);

  const MILLION = new Decimal(1_000_000);

  // 先按箱容/毛重规范化排序（含稳定兜底键），保证任意输入顺序输出 deep-equal 一致。
  const prepared = input.lines.map((line) => {
    const qty = toPositive(line.qty, 'INVALID_QTY', '数量必须大于 0');
    const pcsPerCarton = toPositive(line.pcsPerCarton, 'INVALID_CARTON_SPEC', '装箱数必须大于 0');
    const lengthCm = toPositive(line.cartonLengthCm, 'INVALID_CARTON_SPEC', '箱长必须大于 0（cm）');
    const widthCm = toPositive(line.cartonWidthCm, 'INVALID_CARTON_SPEC', '箱宽必须大于 0（cm）');
    const heightCm = toPositive(line.cartonHeightCm, 'INVALID_CARTON_SPEC', '箱高必须大于 0（cm）');
    const grossWeightKg = toPositive(line.grossWeightKg, 'INVALID_CARTON_SPEC', '单箱毛重必须大于 0（kg）');
    const cartonVolume = lengthCm.mul(widthCm).mul(heightCm).div(MILLION);
    const tieKey = JSON.stringify([line.id ?? '', lengthCm.toString(), widthCm.toString(), heightCm.toString(), grossWeightKg.toString(), qty.toString(), pcsPerCarton.toString()]);
    return { line, qty, pcsPerCarton, lengthCm, widthCm, heightCm, grossWeightKg, cartonVolume, tieKey };
  });
  prepared.sort((a, b) => {
    const volDiff = b.cartonVolume.comparedTo(a.cartonVolume);
    if (volDiff !== 0) return volDiff;
    const wtDiff = b.grossWeightKg.comparedTo(a.grossWeightKg);
    if (wtDiff !== 0) return wtDiff;
    return a.tieKey < b.tieKey ? -1 : a.tieKey > b.tieKey ? 1 : 0;
  });

  prepared.forEach((item, index) => {
    const { line, qty, pcsPerCarton, lengthCm, widthCm, heightCm, grossWeightKg, cartonVolume } = item;
    const prefix = `第 ${index + 1} 行`;
    const cartons = qty.div(pcsPerCarton).ceil();

    const volumeLimitCartons = usableVolume.div(cartonVolume).floor();
    const weightLimitCartons = maxPayload.div(grossWeightKg).floor();
    const volumeBinds = volumeLimitCartons.lte(weightLimitCartons);
    const maxCartons = Decimal.min(volumeLimitCartons, weightLimitCartons);

    const lineTotalVolume = cartonVolume.mul(cartons);
    const lineTotalWeight = grossWeightKg.mul(cartons);

    totalCartons = totalCartons.plus(cartons);
    totalVolume = totalVolume.plus(lineTotalVolume);
    totalWeight = totalWeight.plus(lineTotalWeight);
    if (cartonVolume.gt(maxVolume)) maxVolume = cartonVolume;
    if (grossWeightKg.gt(maxWeight)) maxWeight = grossWeightKg;

    let limitingFactor: LoadingLineResult['limitingFactor'];
    if (maxCartons.lte(0)) limitingFactor = 'none';
    else limitingFactor = volumeBinds ? 'volume' : 'weight';

    if (maxCartons.lte(0)) {
      warnings.push({
        code: 'LINE_CARTON_EXCEEDS_CONTAINER',
        lineIndex: index,
        ...(line.id !== undefined ? { lineId: line.id } : {}),
        message: `${prefix}单箱尺寸或毛重超过该柜型的体积/限重上限，无法装入一个整柜。`,
      });
    } else if (cartons.gt(maxCartons)) {
      warnings.push({
        code: 'LINE_EXCEEDS_SINGLE_CONTAINER',
        lineIndex: index,
        ...(line.id !== undefined ? { lineId: line.id } : {}),
        message: `${prefix}共需 ${cartons.toString()} 箱，超过单柜同规格最多 ${maxCartons.toString()} 箱，需要多柜或混装。`,
      });
    }

    lines.push({
      ...(line.id !== undefined ? { id: line.id } : {}),
      qty: qty.toNumber(),
      pcsPerCarton: pcsPerCarton.toNumber(),
      cartons: cartons.toNumber(),
      cartonVolumeM3: roundTo(cartonVolume, 9),
      totalVolumeM3: roundTo(lineTotalVolume, 6),
      cartonWeightKg: grossWeightKg.toNumber(),
      totalWeightKg: roundTo(lineTotalWeight, 3),
      maxCartonsPerContainer: maxCartons.toNumber(),
      maxQtyPerContainer: roundTo(maxCartons.mul(pcsPerCarton), 3),
      limitingFactor,
    });
  });

  const volumeRatio = totalVolume.div(usableVolume);
  const weightRatio = totalWeight.div(maxPayload);
  let containersNeeded = 0;
  let bindingConstraint: LoadingResult['bindingConstraint'] = 'none';
  if (totalCartons.gt(0)) {
    containersNeeded = Math.max(volumeRatio.ceil().toNumber(), weightRatio.ceil().toNumber());
    bindingConstraint = volumeRatio.gte(weightRatio) ? 'volume' : 'weight';
  }
  const distinctVolumes = new Set(prepared.map((item) => item.cartonVolume.toString())).size;
  const mixed = distinctVolumes > 1;
  const notes = [L1_NOTE];
  if (mixed && totalCartons.gt(0)) {
    const volumePerContainer = usableVolume.div(maxVolume).floor();
    const weightPerContainer = maxPayload.div(maxWeight).floor();
    const volumeStep = volumePerContainer.gt(0) ? totalCartons.div(volumePerContainer).ceil().toNumber() : 0;
    const weightStep = weightPerContainer.gt(0) ? totalCartons.div(weightPerContainer).ceil().toNumber() : 0;
    const conservative = Math.max(volumeStep, weightStep);
    if (conservative > containersNeeded) {
      containersNeeded = conservative;
      bindingConstraint = volumeStep >= weightStep ? 'volume' : 'weight';
    }
    notes.push('混装箱型保守步进：按最大单箱容积/毛重折算每柜可容箱数，再与常规体积/限重公式取较大值。');
  }

  let volumeUtilizationPct = 0;
  let weightUtilizationPct = 0;
  if (containersNeeded > 0) {
    volumeUtilizationPct = totalVolume.div(usableVolume.mul(containersNeeded)).times(100).toNumber();
    weightUtilizationPct = totalWeight.div(maxPayload.mul(containersNeeded)).times(100).toNumber();
  }

  return {
    container: {
      code: container.code,
      ...(container.name !== undefined ? { name: container.name } : {}),
      usableVolumeM3: usableVolume.toNumber(),
      maxPayloadKg: maxPayload.toNumber(),
    },
    lines,
    totalCartons: totalCartons.toNumber(),
    totalVolumeM3: roundTo(totalVolume, 6),
    totalWeightKg: roundTo(totalWeight, 3),
    containersNeeded,
    volumeUtilizationPct: roundTo(volumeUtilizationPct, 4),
    weightUtilizationPct: roundTo(weightUtilizationPct, 4),
    bindingConstraint,
    warnings,
    notes,
  };
}
