import { describe, expect, it } from 'vitest';
import { EngineError, packagingUnitsForQty, type PackagingSpec } from '../src/index.js';

function expectCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  expect((caught as EngineError).code).toBe(code);
}

describe('四种包装模型', () => {
  it('carton_pack：qty 10 / 每箱 3 件 → 4 箱', () => {
    const spec: PackagingSpec = { model: 'carton_pack', lengthCm: 30, widthCm: 20, heightCm: 10, pcsPerCarton: 3, grossWeightKg: 2 };
    const r = packagingUnitsForQty(spec, 10);
    expect(r.totalPackages).toBe(4);
    expect(r.totalVolumeM3).toBeCloseTo(0.024, 9);
    expect(r.totalWeightKg).toBeCloseTo(8, 9);
    expect(r.unitLabel).toBe('箱');
    expect(r.units).toHaveLength(1);
    expect(r.units[0]).toMatchObject({ lengthCm: 30, widthCm: 20, heightCm: 10, grossWeightKg: 2, count: 4 });
  });

  it('multi_box：每套主机箱 1 个 + 配件箱 2 个，2 套 → 6 箱', () => {
    const spec: PackagingSpec = {
      model: 'multi_box',
      boxes: [
        { name: '主机箱', lengthCm: 40, widthCm: 30, heightCm: 30, grossWeightKg: 12, qtyPerSet: 1 },
        { name: '配件箱', lengthCm: 20, widthCm: 15, heightCm: 10, grossWeightKg: 2, qtyPerSet: 2 },
      ],
    };
    const r = packagingUnitsForQty(spec, 2);
    expect(r.totalPackages).toBe(6);
    // 每套体积：0.036 + 0.003×2 = 0.042 m³；2 套 = 0.084
    expect(r.totalVolumeM3).toBeCloseTo(0.084, 9);
    // 每套毛重：12 + 2×2 = 16 kg；2 套 = 32 kg
    expect(r.totalWeightKg).toBeCloseTo(32, 9);
    expect(r.unitLabel).toBe('件');
    expect(r.units.map((u) => u.count)).toEqual([2, 4]);
    expect(r.units[0]!.label).toBe('主机箱');
  });

  it('multi_box：数量 1.2 按 2 套向上取整；qtyPerSet 缺省为 1', () => {
    const spec: PackagingSpec = {
      model: 'multi_box',
      boxes: [{ lengthCm: 10, widthCm: 10, heightCm: 10, grossWeightKg: 1 }],
    };
    const r = packagingUnitsForQty(spec, 1.2);
    expect(r.totalPackages).toBe(2);
    expect(r.totalVolumeM3).toBeCloseTo(0.002, 9);
    expect(r.totalWeightKg).toBeCloseTo(2, 9);
  });

  it('multi_box：units 按 count×volume 降序规范化输出', () => {
    const spec: PackagingSpec = {
      model: 'multi_box',
      boxes: [
        { name: '小箱', lengthCm: 10, widthCm: 10, heightCm: 10, grossWeightKg: 1, qtyPerSet: 1 },
        { name: '大箱', lengthCm: 30, widthCm: 30, heightCm: 30, grossWeightKg: 5, qtyPerSet: 1 },
      ],
    };
    const r = packagingUnitsForQty(spec, 1);
    expect(r.units.map((u) => u.label)).toEqual(['大箱', '小箱']);
  });

  it('pallet_stack：qty 25 / 每托 10 件 → 3 托', () => {
    const spec: PackagingSpec = {
      model: 'pallet_stack',
      palletLengthCm: 120,
      palletWidthCm: 100,
      palletHeightCm: 150,
      pcsPerPallet: 10,
      grossWeightKg: 350,
    };
    const r = packagingUnitsForQty(spec, 25);
    expect(r.totalPackages).toBe(3);
    expect(r.totalVolumeM3).toBeCloseTo(5.4, 9);
    expect(r.totalWeightKg).toBeCloseTo(1050, 9);
    expect(r.unitLabel).toBe('托');
    expect(r.units[0]).toMatchObject({ lengthCm: 120, widthCm: 100, heightCm: 150, grossWeightKg: 350, count: 3 });
  });

  it('roll_length：每卷 1 件，5 卷按包围体积 D×D×W 估算', () => {
    const spec: PackagingSpec = {
      model: 'roll_length',
      rollLengthM: 100,
      rollWidthCm: 120,
      rollDiameterCm: 40,
      grossWeightKg: 25,
    };
    const r = packagingUnitsForQty(spec, 5);
    expect(r.totalPackages).toBe(5);
    // 0.4 × 0.4 × 1.2 = 0.192 m³ / 卷 × 5 = 0.96
    expect(r.totalVolumeM3).toBeCloseTo(0.96, 9);
    expect(r.totalWeightKg).toBeCloseTo(125, 9);
    expect(r.unitLabel).toBe('卷');
    expect(r.units[0]).toMatchObject({ lengthCm: 40, widthCm: 40, heightCm: 120, count: 5 });
  });

  it('roll_length：每卷 2 件，qty 5 → 3 卷', () => {
    const spec: PackagingSpec = { model: 'roll_length', rollWidthCm: 50, rollDiameterCm: 20, grossWeightKg: 8, pcsPerRoll: 2 };
    const r = packagingUnitsForQty(spec, 5);
    expect(r.totalPackages).toBe(3);
    expect(r.totalVolumeM3).toBeCloseTo(0.06, 9);
    expect(r.totalWeightKg).toBeCloseTo(24, 9);
  });
});

describe('输入校验', () => {
  it('数量必须大于 0', () => {
    const spec: PackagingSpec = { model: 'carton_pack', lengthCm: 30, widthCm: 20, heightCm: 10, pcsPerCarton: 1, grossWeightKg: 2 };
    expectCode(() => packagingUnitsForQty(spec, 0), 'INVALID_QTY');
    expectCode(() => packagingUnitsForQty(spec, -1), 'INVALID_QTY');
  });

  it('纸箱参数缺失或非正数', () => {
    expectCode(() => packagingUnitsForQty({ model: 'carton_pack', widthCm: 20, heightCm: 10, pcsPerCarton: 1, grossWeightKg: 2 }, 1), 'INVALID_PACKAGING_SPEC');
    expectCode(() => packagingUnitsForQty({ model: 'carton_pack', lengthCm: 30, widthCm: 0, heightCm: 10, pcsPerCarton: 1, grossWeightKg: 2 }, 1), 'INVALID_PACKAGING_SPEC');
    expectCode(() => packagingUnitsForQty({ model: 'carton_pack', lengthCm: 30, widthCm: 20, heightCm: 10, pcsPerCarton: 0, grossWeightKg: 2 }, 1), 'INVALID_PACKAGING_SPEC');
    expectCode(() => packagingUnitsForQty({ model: 'carton_pack', lengthCm: 30, widthCm: 20, heightCm: 10, pcsPerCarton: 1 }, 1), 'INVALID_PACKAGING_SPEC');
  });

  it('多箱装必须有合法子箱', () => {
    expectCode(() => packagingUnitsForQty({ model: 'multi_box', boxes: [] }, 1), 'INVALID_PACKAGING_SPEC');
    expectCode(() => packagingUnitsForQty({ model: 'multi_box' }, 1), 'INVALID_PACKAGING_SPEC');
    expectCode(
      () => packagingUnitsForQty({ model: 'multi_box', boxes: [{ lengthCm: 10, widthCm: 10, heightCm: 10, grossWeightKg: 1, qtyPerSet: 0 }] }, 1),
      'INVALID_PACKAGING_SPEC',
    );
    expectCode(
      () => packagingUnitsForQty({ model: 'multi_box', boxes: [{ lengthCm: 10, widthCm: 10, heightCm: 10, grossWeightKg: 1, qtyPerSet: 1.5 }] }, 1),
      'INVALID_PACKAGING_SPEC',
    );
  });

  it('托盘与卷材参数缺失', () => {
    expectCode(() => packagingUnitsForQty({ model: 'pallet_stack', palletLengthCm: 120, palletWidthCm: 100, palletHeightCm: 150 }, 1), 'INVALID_PACKAGING_SPEC');
    expectCode(() => packagingUnitsForQty({ model: 'roll_length', rollWidthCm: 50, grossWeightKg: 8 }, 1), 'INVALID_PACKAGING_SPEC');
    expectCode(() => packagingUnitsForQty({ model: 'roll_length', rollWidthCm: 50, rollDiameterCm: 20, grossWeightKg: 8, rollLengthM: 0 }, 1), 'INVALID_PACKAGING_SPEC');
  });

  it('未知模型', () => {
    expectCode(() => packagingUnitsForQty({ model: 'bogus' as never }, 1), 'INVALID_PACKAGING_SPEC');
  });
});
