import { describe, expect, it } from 'vitest';
import {
  EngineError,
  computeQuote,
  formatPercent,
  resolveUnitCostCny,
  roundTo,
  type EngineErrorCode,
  type QuotePricingInput,
} from '../src/index.js';

function expectErrorCode(fn: () => unknown, code: EngineErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  expect((caught as EngineError).code).toBe(code);
}

describe('roundTo / formatPercent', () => {
  it('四舍五入采用 ROUND_HALF_UP，而非二进制浮点的 banker rounding', () => {
    expect(roundTo(1.005, 2)).toBe(1.01);
    expect(roundTo(2.675, 2)).toBe(2.68);
    expect(roundTo(-1.005, 2)).toBe(-1.01);
    expect(roundTo('4.14651', 2)).toBe(4.15);
  });

  it('格式化百分比', () => {
    expect(formatPercent(20.1009)).toBe('20.1%');
    expect(formatPercent(null)).toBe('—');
    expect(formatPercent(Number.NaN)).toBe('—');
  });
});

describe('截图算例：10 CNY / 7.235 / 加点 20%', () => {
  const base: QuotePricingInput = {
    fxRate: 7.235,
    lines: [
      { qty: 1, unitCostCny: 10, priceMode: 'percent', markupPct: 20 },
      { qty: 1, unitCostCny: 10, priceMode: 'percent', markupPct: 20 },
      { qty: 1, unitCostCny: 10, priceMode: 'percent', markupPct: 20 },
    ],
  };

  it('三行各 1 件：单价 1.66、合计 4.98、成本 4.15、利润 0.83', () => {
    const result = computeQuote(base);

    expect(result.lines).toHaveLength(3);
    for (const line of result.lines) {
      expect(line.unitCostQuote).toBeCloseTo(1.38217, 5);
      expect(line.unitPrice).toBe(1.66);
      expect(line.lineTotal).toBe(1.66);
      expect(line.lineCost).toBe(1.38);
      expect(line.lineProfit).toBe(0.28);
      expect(line.priceMode).toBe('percent');
      expect(line.markupPct).toBe(20);
    }

    expect(result.totalQty).toBe(3);
    expect(result.totalAmount).toBe(4.98);
    expect(result.totalCost).toBe(4.15);
    expect(result.totalProfit).toBe(0.83);
    expect(result.markupOnCostPct).toBeCloseTo(20.1009, 2);
    expect(result.grossMarginPct).toBeCloseTo(16.7367, 2);
  });

  it('单行 3 件与三行各 1 件汇总一致', () => {
    const result = computeQuote({
      fxRate: 7.235,
      lines: [{ qty: 3, unitCostCny: 10, priceMode: 'percent', markupPct: 20 }],
    });
    expect(result.lines[0]!.unitPrice).toBe(1.66);
    expect(result.lines[0]!.lineTotal).toBe(4.98);
    expect(result.lines[0]!.lineCost).toBe(4.15);
    expect(result.lines[0]!.lineProfit).toBe(0.83);
    expect(result.totalAmount).toBe(4.98);
    expect(result.totalCost).toBe(4.15);
    expect(result.totalProfit).toBe(0.83);
    expect(result.markupOnCostPct).toBeCloseTo(20.1009, 2);
    expect(result.grossMarginPct).toBeCloseTo(16.7367, 2);
  });

  it('行小计按「舍入后的单价 × 数量」计算', () => {
    const result = computeQuote({
      fxRate: 7.235,
      lines: [{ qty: 2, unitCostCny: 10, priceMode: 'percent', markupPct: 20 }],
    });
    expect(result.lines[0]!.unitPrice).toBe(1.66);
    expect(result.lines[0]!.lineTotal).toBe(3.32);
  });
});

describe('加点方式', () => {
  it('percent：默认 2 位小数、支持负加点（折扣）', () => {
    const result = computeQuote({
      fxRate: 10,
      lines: [
        { qty: 1, unitCostCny: 10, markupPct: 0 },
        { qty: 1, unitCostCny: 10, markupPct: -10 },
      ],
    });
    expect(result.lines[0]!.unitPrice).toBe(1);
    expect(result.lines[1]!.unitPrice).toBe(0.9);
    expect(result.lines[1]!.lineProfit).toBe(-0.1);
    expect(result.totalAmount).toBe(1.9);
    expect(result.totalCost).toBe(2);
    expect(result.totalProfit).toBe(-0.1);
  });

  it('fixed：折币成本 + 固定加价（报价币）', () => {
    const result = computeQuote({
      fxRate: 7,
      lines: [{ qty: 1, unitCostCny: 10, priceMode: 'fixed', fixedAddon: 2 }],
    });
    const line = result.lines[0]!;
    expect(line.priceMode).toBe('fixed');
    expect(line.markupPct).toBeNull();
    expect(line.fixedAddon).toBe(2);
    // 10 / 7 = 1.428571... + 2 = 3.428571... -> 3.43
    expect(line.unitPrice).toBe(3.43);
    expect(result.totalCost).toBe(1.43);
    expect(result.totalProfit).toBe(2);
    // 比率统一按「未舍入成本」计算（与截图总利润 20.1% 的口径一致）
    expect(result.markupOnCostPct).toBeCloseTo((3.43 / (10 / 7) - 1) * 100, 8);
    expect(result.grossMarginPct).toBeCloseTo(((3.43 - 10 / 7) / 3.43) * 100, 8);
  });

  it('manual：直接定价后反推利润率', () => {
    const result = computeQuote({
      fxRate: 7,
      lines: [{ qty: 1, unitCostCny: 10, priceMode: 'manual', manualUnitPrice: 1.9 }],
    });
    const line = result.lines[0]!;
    expect(line.priceMode).toBe('manual');
    expect(line.manualUnitPrice).toBe(1.9);
    expect(line.unitPrice).toBe(1.9);
    expect(result.totalCost).toBe(1.43);
    expect(result.totalProfit).toBe(0.47);
    expect(result.markupOnCostPct).toBeCloseTo(33, 6);
    expect(result.grossMarginPct).toBeCloseTo(((1.9 - 10 / 7) / 1.9) * 100, 6);
  });

  it('选 percent 时 fixedAddon 不参与计算（方案 A：互斥）', () => {
    const withAddon = computeQuote({
      fxRate: 7.235,
      lines: [{ qty: 1, unitCostCny: 10, priceMode: 'percent', markupPct: 20, fixedAddon: 2 }],
    });
    const withoutAddon = computeQuote({
      fxRate: 7.235,
      lines: [{ qty: 1, unitCostCny: 10, priceMode: 'percent', markupPct: 20 }],
    });
    expect(withAddon.lines[0]!.unitPrice).toBe(1.66);
    expect(withAddon.totalAmount).toBe(withoutAddon.totalAmount);
    // 非 fixed 模式不采用固定加价：输出为 null，界面输入值由表单状态保留
    expect(withAddon.lines[0]!.fixedAddon).toBeNull();
  });
});

describe('供应商阶梯底价', () => {
  const tiers = [
    { minQty: 1, unitPriceCny: 12, quoteDate: '2026-01-01' },
    { minQty: 10, unitPriceCny: 11, quoteDate: '2026-01-01' },
    { minQty: 10, unitPriceCny: 10.5, quoteDate: '2026-06-01' },
  ];

  it('按数量取不超过 qty 的最大起订档；同档取最新报价', () => {
    expect(resolveUnitCostCny(1, undefined, tiers).toNumber()).toBe(12);
    expect(resolveUnitCostCny(9, undefined, tiers).toNumber()).toBe(12);
    expect(resolveUnitCostCny(10, undefined, tiers).toNumber()).toBe(10.5);
    expect(resolveUnitCostCny(99, undefined, tiers).toNumber()).toBe(10.5);
  });

  it('显式 unitCostCny 优先级高于阶梯价', () => {
    const result = computeQuote({
      fxRate: 7,
      lines: [{ qty: 1, unitCostCny: 8, costTiers: tiers, markupPct: 0 }],
    });
    expect(result.lines[0]!.unitCostCny).toBe(8);
    expect(result.lines[0]!.unitPrice).toBe(1.14);
  });

  it('数量低于最低起订档报 NO_COST_TIER', () => {
    const highTiers = [{ minQty: 10, unitPriceCny: 11, quoteDate: '2026-01-01' }];
    expectErrorCode(() => resolveUnitCostCny(5, undefined, highTiers), 'NO_COST_TIER');
  });
});

describe('舍入与边界', () => {
  it('成本 2.01 / 汇率 2 = 1.005 USD，按 HALF_UP 得 1.01', () => {
    const result = computeQuote({
      fxRate: 2,
      lines: [{ qty: 3, unitCostCny: 2.01, markupPct: 0 }],
    });
    const line = result.lines[0]!;
    expect(line.unitCostQuote).toBe(1.005);
    expect(line.unitPrice).toBe(1.01);
    expect(line.lineTotal).toBe(3.03);
    expect(line.lineCost).toBe(3.02); // 3.015 -> 3.02
    expect(line.lineProfit).toBe(0.02); // 3.03 - 3.015 = 0.015 -> 0.02
    expect(result.totalCost).toBe(3.02);
  });

  it('零成本时利润率为 null 而不是 Infinity / NaN', () => {
    const result = computeQuote({
      fxRate: 7,
      lines: [{ qty: 2, unitCostCny: 0, markupPct: 20 }],
    });
    expect(result.totalAmount).toBe(0);
    expect(result.totalCost).toBe(0);
    expect(result.totalProfit).toBe(0);
    expect(result.markupOnCostPct).toBeNull();
    expect(result.grossMarginPct).toBeNull();
  });

  it('支持 0 位小数的币种（如 JPY）', () => {
    const result = computeQuote({
      fxRate: 0.05,
      currencyDecimals: 0,
      lines: [{ qty: 2, unitCostCny: 10, markupPct: 20 }],
    });
    // 10 / 0.05 = 200 * 1.2 = 240
    expect(result.lines[0]!.unitPrice).toBe(240);
    expect(result.lines[0]!.lineTotal).toBe(480);
  });

  it('空报价单返回全 0 与 null 比率', () => {
    const result = computeQuote({ fxRate: 7.235, lines: [] });
    expect(result.totalQty).toBe(0);
    expect(result.totalAmount).toBe(0);
    expect(result.totalCost).toBe(0);
    expect(result.totalProfit).toBe(0);
    expect(result.markupOnCostPct).toBeNull();
    expect(result.grossMarginPct).toBeNull();
  });
});

describe('输入校验', () => {
  it('汇率必须大于 0', () => {
    expectErrorCode(() => computeQuote({ fxRate: 0, lines: [] }), 'INVALID_FX');
    expectErrorCode(() => computeQuote({ fxRate: -1, lines: [] }), 'INVALID_FX');
    expectErrorCode(() => computeQuote({ fxRate: Number.NaN, lines: [] }), 'INVALID_FX');
  });

  it('数量必须大于 0', () => {
    expectErrorCode(
      () => computeQuote({ fxRate: 7, lines: [{ qty: 0, unitCostCny: 10, markupPct: 20 }] }),
      'INVALID_QTY',
    );
    expectErrorCode(
      () => computeQuote({ fxRate: 7, lines: [{ qty: -2, unitCostCny: 10, markupPct: 20 }] }),
      'INVALID_QTY',
    );
  });

  it('缺少底价', () => {
    expectErrorCode(
      () => computeQuote({ fxRate: 7, lines: [{ qty: 1, markupPct: 20 }] }),
      'MISSING_COST',
    );
    expectErrorCode(
      () => computeQuote({ fxRate: 7, lines: [{ qty: 1, costTiers: [], markupPct: 20 }] }),
      'MISSING_COST',
    );
    expectErrorCode(
      () => computeQuote({ fxRate: 7, lines: [{ qty: 1, unitCostCny: -1, markupPct: 20 }] }),
      'INVALID_UNIT_COST',
    );
  });

  it('加点参数校验', () => {
    expectErrorCode(
      () => computeQuote({ fxRate: 7, lines: [{ qty: 1, unitCostCny: 10, priceMode: 'percent' }] }),
      'INVALID_MARKUP',
    );
    expectErrorCode(
      () =>
        computeQuote({
          fxRate: 7,
          lines: [{ qty: 1, unitCostCny: 10, priceMode: 'percent', markupPct: -101 }],
        }),
      'INVALID_MARKUP',
    );
    expectErrorCode(
      () =>
        computeQuote({
          fxRate: 7,
          lines: [{ qty: 1, unitCostCny: 10, priceMode: 'fixed' }],
        }),
      'INVALID_FIXED_ADDON',
    );
    expectErrorCode(
      () =>
        computeQuote({
          fxRate: 7,
          lines: [{ qty: 1, unitCostCny: 10, priceMode: 'fixed', fixedAddon: -5 }],
        }),
      'INVALID_FIXED_ADDON',
    );
    expectErrorCode(
      () =>
        computeQuote({
          fxRate: 7,
          lines: [{ qty: 1, unitCostCny: 10, priceMode: 'manual' }],
        }),
      'INVALID_MANUAL_PRICE',
    );
    expectErrorCode(
      () =>
        computeQuote({
          fxRate: 7,
          lines: [{ qty: 1, unitCostCny: 10, priceMode: 'manual', manualUnitPrice: -1 }],
        }),
      'INVALID_MANUAL_PRICE',
    );
  });

  it('未知加点方式与非法小数位', () => {
    expectErrorCode(
      () =>
        computeQuote({
          fxRate: 7,
          lines: [{ qty: 1, unitCostCny: 10, priceMode: 'bogus' as never, markupPct: 10 }],
        }),
      'INVALID_PRICE_MODE',
    );
    expectErrorCode(
      () => computeQuote({ fxRate: 7, currencyDecimals: 7, lines: [] }),
      'INVALID_DECIMALS',
    );
    expectErrorCode(
      () => computeQuote({ fxRate: 7, currencyDecimals: 1.5, lines: [] }),
      'INVALID_DECIMALS',
    );
  });

  it('阶梯价数据非法', () => {
    expectErrorCode(
      () =>
        resolveUnitCostCny(5, undefined, [{ minQty: 1, unitPriceCny: -3 }]),
      'INVALID_COST_TIER',
    );
    expectErrorCode(
      () =>
        resolveUnitCostCny(5, undefined, [{ minQty: -1, unitPriceCny: 3 }]),
      'INVALID_COST_TIER',
    );
  });
});
