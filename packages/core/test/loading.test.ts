import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONTAINERS,
  EngineError,
  L1_NOTE,
  estimateLoading,
  type ContainerSpec,
  type EngineErrorCode,
  type LoadingInput,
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

const HQ: ContainerSpec = { code: '40HQ', name: '40HQ', usableVolumeM3: 68, maxPayloadKg: 26500 };

describe('默认柜型', () => {
  it('包含 40HQ 68m³ / 26.5t，且 code 唯一、参数为正', () => {
    const hq = DEFAULT_CONTAINERS.find((c) => c.code === '40HQ');
    expect(hq).toBeDefined();
    expect(Number(hq!.usableVolumeM3)).toBe(68);
    expect(Number(hq!.maxPayloadKg)).toBe(26500);
    const codes = DEFAULT_CONTAINERS.map((c) => c.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of DEFAULT_CONTAINERS) {
      expect(Number(c.usableVolumeM3)).toBeGreaterThan(0);
      expect(Number(c.maxPayloadKg)).toBeGreaterThan(0);
    }
  });
});

describe('截图量级：3 箱小货装 40HQ', () => {
  const input: LoadingInput = {
    container: HQ,
    lines: [1, 2, 3].map((i) => ({
      id: `line-${i}`,
      qty: 1,
      pcsPerCarton: 1,
      cartonLengthCm: 40,
      cartonWidthCm: 30,
      cartonHeightCm: 31.58,
      grossWeightKg: 16.16,
    })),
  };

  it('箱数 / 体积 / 毛重 / 利用率与手算一致', () => {
    const result = estimateLoading(input);

    expect(result.totalCartons).toBe(3);
    expect(result.totalVolumeM3).toBeCloseTo(0.113688, 9);
    expect(result.totalWeightKg).toBeCloseTo(48.48, 6);
    expect(result.containersNeeded).toBe(1);
    expect(result.volumeUtilizationPct).toBeCloseTo(0.1672, 4);
    expect(result.weightUtilizationPct).toBeCloseTo(0.1829, 4);
    // 重量占比 0.1829% > 体积占比 0.1672%，所以先顶到的是重量
    expect(result.bindingConstraint).toBe('weight');
    expect(result.warnings).toEqual([]);
    expect(result.notes).toEqual([L1_NOTE]);
  });

  it('单 SKU 独占一柜时按限重先满：26500 / 16.16 → 1639 箱', () => {
    const result = estimateLoading(input);
    for (const line of result.lines) {
      expect(line.cartons).toBe(1);
      expect(line.cartonVolumeM3).toBeCloseTo(0.037896, 9);
      expect(line.totalVolumeM3).toBeCloseTo(0.037896, 9);
      expect(line.totalWeightKg).toBeCloseTo(16.16, 6);
      expect(line.maxCartonsPerContainer).toBe(1639);
      expect(line.maxQtyPerContainer).toBe(1639);
      expect(line.limitingFactor).toBe('weight');
      expect(line.pcsPerCarton).toBe(1);
    }
    expect(result.container).toEqual({ code: '40HQ', name: '40HQ', usableVolumeM3: 68, maxPayloadKg: 26500 });
  });
});

describe('多柜与约束判断', () => {
  const smallContainer: ContainerSpec = { code: 'TEST', usableVolumeM3: 10, maxPayloadKg: 100 };

  it('重量受限：10 箱 × 30kg 装 100kg 限重柜 → 3 柜', () => {
    const result = estimateLoading({
      container: smallContainer,
      lines: [
        { qty: 10, pcsPerCarton: 1, cartonLengthCm: 100, cartonWidthCm: 100, cartonHeightCm: 100, grossWeightKg: 30 },
      ],
    });
    expect(result.lines[0]!.cartons).toBe(10);
    expect(result.lines[0]!.maxCartonsPerContainer).toBe(3);
    expect(result.lines[0]!.maxQtyPerContainer).toBe(3);
    expect(result.lines[0]!.limitingFactor).toBe('weight');
    expect(result.containersNeeded).toBe(3);
    expect(result.volumeUtilizationPct).toBeCloseTo(33.3333, 4);
    expect(result.weightUtilizationPct).toBeCloseTo(100, 4);
    expect(result.bindingConstraint).toBe('weight');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]!.code).toBe('LINE_EXCEEDS_SINGLE_CONTAINER');
    expect(result.warnings[0]!.lineIndex).toBe(0);
    expect(result.warnings[0]!.message).toContain('3 箱');
  });

  it('容积受限：25 箱 × 1m³ 装 10m³ 柜 → 3 柜', () => {
    const result = estimateLoading({
      container: smallContainer,
      lines: [
        { qty: 25, pcsPerCarton: 1, cartonLengthCm: 100, cartonWidthCm: 100, cartonHeightCm: 100, grossWeightKg: 10 },
      ],
    });
    expect(result.lines[0]!.cartons).toBe(25);
    expect(result.lines[0]!.maxCartonsPerContainer).toBe(10);
    expect(result.lines[0]!.limitingFactor).toBe('volume');
    expect(result.containersNeeded).toBe(3);
    expect(result.volumeUtilizationPct).toBeCloseTo(83.3333, 4);
    // 250kg ÷ (3 柜 × 100kg) = 83.3333%
    expect(result.weightUtilizationPct).toBeCloseTo(83.3333, 4);
    expect(result.bindingConstraint).toBe('volume');
    expect(result.warnings.map((w) => w.code)).toEqual(['LINE_EXCEEDS_SINGLE_CONTAINER']);
  });

  it('混装多 SKU：总体积/总毛重汇总后决定柜数', () => {
    const result = estimateLoading({
      container: smallContainer,
      lines: [
        // 6 箱 × 1m³ = 6m³，60kg
        { id: 'A', qty: 6, pcsPerCarton: 1, cartonLengthCm: 100, cartonWidthCm: 100, cartonHeightCm: 100, grossWeightKg: 10 },
        // 5 箱 × 1m³ = 5m³，50kg
        { id: 'B', qty: 5, pcsPerCarton: 1, cartonLengthCm: 100, cartonWidthCm: 100, cartonHeightCm: 100, grossWeightKg: 10 },
      ],
    });
    expect(result.totalVolumeM3).toBeCloseTo(11, 9);
    expect(result.totalWeightKg).toBeCloseTo(110, 6);
    // 体积 1.1 柜、重量 1.1 柜 → 2 柜；两个约束同时取整
    expect(result.containersNeeded).toBe(2);
    expect(result.bindingConstraint).toBe('volume');
    expect(result.volumeUtilizationPct).toBeCloseTo(55, 4);
    expect(result.weightUtilizationPct).toBeCloseTo(55, 4);
    expect(result.lines[0]!.id).toBe('A');
    expect(result.lines[1]!.id).toBe('B');
  });
});

describe('箱数取整与单箱规格', () => {
  it('qty 10 件、每箱 3 件 → 4 箱；容量换算回件数', () => {
    const result = estimateLoading({
      container: HQ,
      lines: [
        { qty: 10, pcsPerCarton: 3, cartonLengthCm: 30, cartonWidthCm: 20, cartonHeightCm: 10, grossWeightKg: 2 },
      ],
    });
    const line = result.lines[0]!;
    expect(line.cartons).toBe(4);
    expect(line.cartonVolumeM3).toBeCloseTo(0.006, 9);
    expect(line.totalVolumeM3).toBeCloseTo(0.024, 9);
    expect(line.totalWeightKg).toBeCloseTo(8, 6);
    // min(floor(68/0.006)=11333, floor(26500/2)=13250) = 11333 箱
    expect(line.maxCartonsPerContainer).toBe(11333);
    expect(line.maxQtyPerContainer).toBe(11333 * 3);
    expect(line.limitingFactor).toBe('volume');
    expect(result.warnings).toEqual([]);
  });

  it('空清单返回 0 柜', () => {
    const result = estimateLoading({ container: HQ, lines: [] });
    expect(result.lines).toEqual([]);
    expect(result.totalCartons).toBe(0);
    expect(result.totalVolumeM3).toBe(0);
    expect(result.totalWeightKg).toBe(0);
    expect(result.containersNeeded).toBe(0);
    expect(result.volumeUtilizationPct).toBe(0);
    expect(result.weightUtilizationPct).toBe(0);
    expect(result.bindingConstraint).toBe('none');
    expect(result.warnings).toEqual([]);
    expect(result.notes).toEqual([L1_NOTE]);
  });

  it('单箱超过整柜上限时给出 LINE_CARTON_EXCEEDS_CONTAINER 警告', () => {
    const result = estimateLoading({
      container: { code: 'SMALL', usableVolumeM3: 10, maxPayloadKg: 1000 },
      lines: [
        { id: 'huge', qty: 1, pcsPerCarton: 1, cartonLengthCm: 300, cartonWidthCm: 300, cartonHeightCm: 300, grossWeightKg: 10 },
      ],
    });
    const line = result.lines[0]!;
    expect(line.cartonVolumeM3).toBeCloseTo(27, 9);
    expect(line.maxCartonsPerContainer).toBe(0);
    expect(line.maxQtyPerContainer).toBe(0);
    expect(line.limitingFactor).toBe('none');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]!.code).toBe('LINE_CARTON_EXCEEDS_CONTAINER');
    expect(result.warnings[0]!.lineId).toBe('huge');
    // 柜数仍按总体积/总毛重给出粗估（27m³ → 3 柜），同时带警告提示不可行
    expect(result.containersNeeded).toBe(3);
  });

  it('单箱重量超限同样视为无法装入', () => {
    const result = estimateLoading({
      container: { code: 'LIGHT', usableVolumeM3: 10, maxPayloadKg: 100 },
      lines: [
        { qty: 1, pcsPerCarton: 1, cartonLengthCm: 10, cartonWidthCm: 10, cartonHeightCm: 10, grossWeightKg: 120 },
      ],
    });
    expect(result.lines[0]!.maxCartonsPerContainer).toBe(0);
    expect(result.warnings[0]!.code).toBe('LINE_CARTON_EXCEEDS_CONTAINER');
  });
});

describe('输入校验', () => {
  it('柜型参数非法', () => {
    expectErrorCode(
      () => estimateLoading({ container: { code: 'X', usableVolumeM3: 0, maxPayloadKg: 100 }, lines: [] }),
      'INVALID_CONTAINER_SPEC',
    );
    expectErrorCode(
      () => estimateLoading({ container: { code: 'X', usableVolumeM3: 10, maxPayloadKg: -1 }, lines: [] }),
      'INVALID_CONTAINER_SPEC',
    );
    expectErrorCode(
      () => estimateLoading({ container: { code: ' ', usableVolumeM3: 10, maxPayloadKg: 100 }, lines: [] }),
      'INVALID_CONTAINER_SPEC',
    );
  });

  it('数量/箱规非法', () => {
    const goodLine = {
      qty: 1,
      pcsPerCarton: 1,
      cartonLengthCm: 10,
      cartonWidthCm: 10,
      cartonHeightCm: 10,
      grossWeightKg: 1,
    };
    expectErrorCode(() => estimateLoading({ container: HQ, lines: [{ ...goodLine, qty: 0 }] }), 'INVALID_QTY');
    expectErrorCode(
      () => estimateLoading({ container: HQ, lines: [{ ...goodLine, pcsPerCarton: 0 }] }),
      'INVALID_CARTON_SPEC',
    );
    expectErrorCode(
      () => estimateLoading({ container: HQ, lines: [{ ...goodLine, cartonLengthCm: 0 }] }),
      'INVALID_CARTON_SPEC',
    );
    expectErrorCode(
      () => estimateLoading({ container: HQ, lines: [{ ...goodLine, cartonWidthCm: -3 }] }),
      'INVALID_CARTON_SPEC',
    );
    expectErrorCode(
      () => estimateLoading({ container: HQ, lines: [{ ...goodLine, cartonHeightCm: Number.NaN }] }),
      'INVALID_CARTON_SPEC',
    );
    expectErrorCode(
      () => estimateLoading({ container: HQ, lines: [{ ...goodLine, grossWeightKg: 0 }] }),
      'INVALID_CARTON_SPEC',
    );
  });
});

describe('混装保守步进与顺序无关（v0.24）', () => {
  const container: ContainerSpec = { code: 'TINY', usableVolumeM3: 1, maxPayloadKg: 1000 };
  const big = { id: 'big', qty: 1, pcsPerCarton: 1, cartonLengthCm: 100, cartonWidthCm: 100, cartonHeightCm: 90, grossWeightKg: 1 };
  const small = { id: 'small', qty: 1, pcsPerCarton: 1, cartonLengthCm: 100, cartonWidthCm: 100, cartonHeightCm: 10, grossWeightKg: 1 };

  it('混装按最大箱保守步进：0.9m³ + 0.1m³ 装 1m³ 柜 → 2 柜，并附说明', () => {
    const result = estimateLoading({ container, lines: [big, small] });
    expect(result.totalVolumeM3).toBe(1);
    expect(result.containersNeeded).toBe(2);
    expect(result.notes).toHaveLength(2);
    expect(result.notes[1]).toContain('保守步进');
  });

  it('交换输入顺序输出 deep-equal 一致', () => {
    expect(estimateLoading({ container, lines: [big, small] })).toEqual(
      estimateLoading({ container, lines: [small, big] }),
    );
  });

  it('单一箱型维持现行公式且不追加混装说明', () => {
    const line = { ...small, qty: 11 };
    const result = estimateLoading({ container, lines: [line] });
    expect(result.containersNeeded).toBe(2);
    expect(result.notes).toEqual([L1_NOTE]);
  });
});
