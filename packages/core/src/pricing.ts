import { Decimal } from 'decimal.js';
import { EngineError } from './errors.js';
import { D, roundTo, type Numeric } from './money.js';

export type PriceMode = 'percent' | 'fixed' | 'manual';

const PRICE_MODES: readonly PriceMode[] = ['percent', 'fixed', 'manual'];

/** 供应商阶梯底价（单位：CNY / 件）。minQty 为达到该档的最小数量。 */
export interface CostTier {
  minQty: Numeric;
  unitPriceCny: Numeric;
  /** 同档多份报价时用于取最新（ISO 日期字符串，如 2026-12-26）。 */
  quoteDate?: string;
  supplierId?: number;
  id?: number;
}

export interface PricingContext {
  /** 汇率：1 报价币 = fxRate CNY（截图口径：1 USD = 7.235 CNY）。 */
  fxRate: Numeric;
  /** 报价币小数位，默认 2（USD）。 */
  currencyDecimals?: number;
}

export interface QuoteLineInput {
  qty: Numeric;
  /** 显式指定单位底价（CNY），优先级高于 costTiers。 */
  unitCostCny?: Numeric;
  /** 供应商阶梯底价（CNY），未显式给 unitCostCny 时按数量匹配。 */
  costTiers?: CostTier[];
  /** 加点方式，默认 percent。 */
  priceMode?: PriceMode;
  /** percent 模式使用：成本加成率 %（20 表示成本 × 1.20）。 */
  markupPct?: Numeric;
  /** fixed 模式使用：在折币成本上固定加价多少（报价币）。 */
  fixedAddon?: Numeric;
  /** manual 模式使用：直接指定的成交单价（报价币）。 */
  manualUnitPrice?: Numeric;
}

export interface QuotePricingInput extends PricingContext {
  lines: QuoteLineInput[];
}

export interface CalcLine {
  qty: number;
  /** 实际采用的单位底价（CNY）。 */
  unitCostCny: number;
  /** 折成报价币的单位成本（未舍入），如 1.382170... USD。 */
  unitCostQuote: number;
  priceMode: PriceMode;
  /** 回显输入，便于前端展示；是否参与计算由 priceMode 决定。 */
  markupPct: number | null;
  fixedAddon: number | null;
  manualUnitPrice: number | null;
  /** 四舍五入后的成交单价（报价币）。 */
  unitPrice: number;
  /** 行小计 = unitPrice × qty，四舍五入到币种小数位。 */
  lineTotal: number;
  /** 行成本（未舍入成本 × qty 后四舍五入展示）。 */
  lineCost: number;
  /** 行利润（行小计 − 未舍入行成本，四舍五入展示）。 */
  lineProfit: number;
}

export interface QuoteCalc {
  fxRate: number;
  currencyDecimals: number;
  lines: CalcLine[];
  totalQty: number;
  totalAmount: number;
  totalCost: number;
  totalProfit: number;
  /** 成本加成率 % = 总利润 ÷ 未舍入总成本 × 100；总成本为 0 时为 null。 */
  markupOnCostPct: number | null;
  /** 毛利率 % = 总利润 ÷ 总金额 × 100；总金额为 0 时为 null。 */
  grossMarginPct: number | null;
}

function assertFinite(value: Numeric, code: Parameters<typeof fail>[0], message: string): Decimal {
  let d: Decimal;
  try {
    d = D(value);
  } catch {
    return fail(code, message);
  }
  if (!d.isFinite()) return fail(code, message);
  return d;
}

function fail(code: ConstructorParameters<typeof EngineError>[0], message: string): never {
  throw new EngineError(code, message);
}

function normalizeDecimals(decimals: number | undefined): number {
  const d = decimals ?? 2;
  if (!Number.isInteger(d) || d < 0 || d > 6) {
    return fail('INVALID_DECIMALS', '报价币小数位必须是 0–6 的整数');
  }
  return d;
}

function normalizeFx(fxRate: Numeric): Decimal {
  const fx = assertFinite(fxRate, 'INVALID_FX', '汇率必须是有效数字');
  if (fx.lte(0)) return fail('INVALID_FX', '汇率必须大于 0');
  return fx;
}

function normalizeQty(qty: Numeric): Decimal {
  const q = assertFinite(qty, 'INVALID_QTY', '数量必须是有效数字');
  if (q.lte(0)) return fail('INVALID_QTY', '数量必须大于 0');
  return q;
}

/**
 * 按数量匹配供应商阶梯底价（返回 CNY/件的 Decimal）。
 * 规则：取 minQty ≤ qty 的最大档；同档取 quoteDate 最新的一份；再相同取靠后的。
 */
export function resolveUnitCostCny(
  qtyInput: Numeric,
  unitCostCny?: Numeric,
  costTiers?: CostTier[],
): Decimal {
  const qty = normalizeQty(qtyInput);

  if (unitCostCny !== undefined && unitCostCny !== null) {
    const cost = assertFinite(unitCostCny, 'INVALID_UNIT_COST', '单位底价必须是有效数字');
    if (cost.lt(0)) return fail('INVALID_UNIT_COST', '单位底价不能为负数');
    return cost;
  }

  if (!costTiers || costTiers.length === 0) {
    return fail('MISSING_COST', '缺少单位底价：请提供 unitCostCny 或 costTiers');
  }

  let best: { minQty: Decimal; price: Decimal; quoteDate: string } | null = null;
  for (const tier of costTiers) {
    const minQty = assertFinite(tier.minQty, 'INVALID_COST_TIER', '阶梯价 minQty 必须是有效数字');
    const price = assertFinite(tier.unitPriceCny, 'INVALID_COST_TIER', '阶梯价 unitPriceCny 必须是有效数字');
    if (minQty.lt(0) || price.lt(0)) {
      return fail('INVALID_COST_TIER', '阶梯价的 minQty 与 unitPriceCny 不能为负数');
    }
    if (minQty.gt(qty)) continue;
    const quoteDate = tier.quoteDate ?? '';
    if (
      best === null ||
      minQty.gt(best.minQty) ||
      (minQty.eq(best.minQty) && quoteDate >= best.quoteDate)
    ) {
      best = { minQty, price, quoteDate };
    }
  }

  if (best === null) {
    return fail('NO_COST_TIER', `数量 ${qty.toString()} 未达到任何阶梯底价的起订量`);
  }
  return best.price;
}

interface InternalLine {
  out: CalcLine;
  totalDec: Decimal;
  costExactDec: Decimal;
}

function computeLineInternal(
  line: QuoteLineInput,
  fx: Decimal,
  decimals: number,
  index: number,
): InternalLine {
  const qty = normalizeQty(line.qty);
  const costCny = resolveUnitCostCny(qty, line.unitCostCny, line.costTiers);
  const unitCostQuote = costCny.div(fx);
  const mode: PriceMode = line.priceMode ?? 'percent';
  if (!PRICE_MODES.includes(mode)) {
    return fail('INVALID_PRICE_MODE', `第 ${index + 1} 行加点方式无效：${String(line.priceMode)}`);
  }

  let markupPct: number | null = null;
  let fixedAddon: number | null = null;
  let manualUnitPrice: number | null = null;
  let unitPriceRaw: Decimal;

  if (mode === 'percent') {
    if (line.markupPct === undefined || line.markupPct === null) {
      return fail('INVALID_MARKUP', `第 ${index + 1} 行按百分比加点时必须提供 markupPct`);
    }
    const pct = assertFinite(line.markupPct, 'INVALID_MARKUP', `第 ${index + 1} 行加点率必须是有效数字`);
    if (pct.lt(-100)) return fail('INVALID_MARKUP', '加点率不能低于 -100%');
    markupPct = pct.toNumber();
    unitPriceRaw = unitCostQuote.mul(pct.div(100).plus(1));
  } else if (mode === 'fixed') {
    if (line.fixedAddon === undefined || line.fixedAddon === null) {
      return fail('INVALID_FIXED_ADDON', `第 ${index + 1} 行固定加价模式必须提供 fixedAddon`);
    }
    const addon = assertFinite(line.fixedAddon, 'INVALID_FIXED_ADDON', `第 ${index + 1} 行固定加价必须是有效数字`);
    fixedAddon = addon.toNumber();
    unitPriceRaw = unitCostQuote.plus(addon);
    if (unitPriceRaw.lt(0)) return fail('INVALID_FIXED_ADDON', `第 ${index + 1} 行固定加价后单价不能为负数`);
  } else {
    if (line.manualUnitPrice === undefined || line.manualUnitPrice === null) {
      return fail('INVALID_MANUAL_PRICE', `第 ${index + 1} 行直接定价模式必须提供 manualUnitPrice`);
    }
    const manual = assertFinite(line.manualUnitPrice, 'INVALID_MANUAL_PRICE', `第 ${index + 1} 行单价必须是有效数字`);
    if (manual.lt(0)) return fail('INVALID_MANUAL_PRICE', `第 ${index + 1} 行单价不能为负数`);
    manualUnitPrice = manual.toNumber();
    unitPriceRaw = manual;
  }

  const unitPriceDec = unitPriceRaw.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
  const totalDec = unitPriceDec.mul(qty);
  const lineTotalDec = totalDec.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
  const costExactDec = unitCostQuote.mul(qty);
  const lineCostDec = costExactDec.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
  const lineProfitDec = totalDec.minus(costExactDec).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);

  return {
    out: {
      qty: qty.toNumber(),
      unitCostCny: costCny.toNumber(),
      unitCostQuote: unitCostQuote.toNumber(),
      priceMode: mode,
      markupPct,
      fixedAddon,
      manualUnitPrice,
      unitPrice: unitPriceDec.toNumber(),
      lineTotal: lineTotalDec.toNumber(),
      lineCost: lineCostDec.toNumber(),
      lineProfit: lineProfitDec.toNumber(),
    },
    totalDec: lineTotalDec,
    costExactDec,
  };
}

/**
 * 计算整张报价单：逐行算单价/小计，再汇总金额、成本、利润、加成率与毛利率。
 * 所有中间计算用 Decimal，最终金额按币种小数位四舍五入。
 */
export function computeQuote(input: QuotePricingInput): QuoteCalc {
  const decimals = normalizeDecimals(input.currencyDecimals);
  const fx = normalizeFx(input.fxRate);

  const internals = input.lines.map((line, i) => computeLineInternal(line, fx, decimals, i));

  let totalQty = new Decimal(0);
  let totalAmountDec = new Decimal(0);
  let totalCostExactDec = new Decimal(0);
  for (let i = 0; i < internals.length; i++) {
    const item = internals[i]!;
    totalQty = totalQty.plus(item.out.qty);
    totalAmountDec = totalAmountDec.plus(item.totalDec);
    totalCostExactDec = totalCostExactDec.plus(item.costExactDec);
  }
  const profitDec = totalAmountDec.minus(totalCostExactDec);

  const markupOnCostPct = totalCostExactDec.gt(0)
    ? profitDec.div(totalCostExactDec).times(100).toNumber()
    : null;
  const grossMarginPct = totalAmountDec.gt(0)
    ? profitDec.div(totalAmountDec).times(100).toNumber()
    : null;

  return {
    fxRate: fx.toNumber(),
    currencyDecimals: decimals,
    lines: internals.map((item) => item.out),
    totalQty: totalQty.toNumber(),
    totalAmount: roundTo(totalAmountDec, decimals),
    totalCost: roundTo(totalCostExactDec, decimals),
    totalProfit: roundTo(profitDec, decimals),
    markupOnCostPct,
    grossMarginPct,
  };
}
