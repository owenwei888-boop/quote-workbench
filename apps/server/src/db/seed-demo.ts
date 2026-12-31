import { count } from 'drizzle-orm';
import { resolveUnitCostCny } from '@qw/core';
import { hashPassword } from '../auth/password.js';
import { nowIso } from '../lib/http.js';
import { calcSingleLine, type ProductSpecs } from '../services/quotes.js';
import type { AppDb } from './index.js';
import * as schema from './schema.js';

/**
 * 演示数据（默认样例）：仅在 users 表为空时写入一次。
 * 包含：管理员/销售账号、公司抬头、条款、汇率、供应商、5 个产品与阶梯底价、3 个客户、2 张草稿报价。
 * 所有金额都由核心引擎计算，不是手写死数；供应商/客户/邮箱均为演示占位信息。
 */
export function seedDemoData(db: AppDb): boolean {
  const userCount = db.select({ n: count() }).from(schema.users).get();
  if ((userCount?.n ?? 0) > 0) return false;

  const now = new Date();
  const iso = now.toISOString();
  const earlier = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
  const y = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const datePrefix = `QW-${y}${mm}${dd}-`;

  const dateOnly = (offsetDays: number): string => {
    const d = new Date(now.getTime() + offsetDays * 24 * 60 * 60 * 1000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const validUntil = dateOnly(30);

  db.transaction((tx) => {
    // ---- 账号 ----
    const admin = tx
      .insert(schema.users)
      .values({
        name: '管理员',
        email: 'admin@demo.local',
        passwordHash: hashPassword('admin123'),
        role: 'admin',
        active: true,
      })
      .returning()
      .get();

    tx.insert(schema.users)
      .values({
        name: '销售小林',
        email: 'sales@demo.local',
        passwordHash: hashPassword('sales123'),
        role: 'sales',
        active: true,
      })
      .returning()
      .get();

    // ---- 公司抬头 ----
    const company = tx
      .insert(schema.companyProfiles)
      .values({
        nameZh: '精英泵业有限公司',
        nameEn: 'Elite Pump Industry Co., Ltd.',
        addressZh: '浙江省台州市路桥区机电工业园 88 号',
        addressEn: 'No. 88, Electromechanical Industrial Park, Luqiao, Taizhou, Zhejiang, China',
        phone: '+86-576-8888-6666',
        email: 'sales@elitepump.example',
        website: 'www.elitepump.example',
        bankInfoJson: JSON.stringify({
          beneficiary: 'Elite Pump Industry Co., Ltd.',
          bankName: 'Bank of China, Taizhou Branch',
          bankAddress: 'Zhongshan Road, Taizhou, Zhejiang, China',
          accountNo: '3901 5588 3366 001',
          swiftCode: 'BKCHCNBJ910',
        }),
        defaultLanguage: 'zh',
        isDefault: true,
      })
      .returning()
      .get();

    const companyBank = tx
      .insert(schema.bankAccounts)
      .values({
        companyProfileId: company.id,
        name: '中国银行台州分行 · USD 主账户',
        currency: 'USD',
        beneficiary: 'Elite Pump Industry Co., Ltd.',
        bankName: 'Bank of China, Taizhou Branch',
        bankAddress: 'Zhongshan Road, Taizhou, Zhejiang, China',
        accountNo: '3901 5588 3366 001',
        swiftCode: 'BKCHCNBJ910',
        isDefault: true,
        active: true,
      })
      .returning()
      .get();

    // ---- 条款模板 ----
    const termFob = tx
      .insert(schema.termTemplates)
      .values({
        name: '标准出口条款（FOB 宁波）',
        tradeTerm: 'FOB',
        paymentTermsZh: 'T/T：30% 定金，余款见提单副本后 7 天内付清。',
        paymentTermsEn: 'T/T: 30% deposit in advance, balance against copy of B/L within 7 days.',
        deliveryTermsZh: '收到定金后 25–30 天交货。',
        deliveryTermsEn: 'Delivery within 25–30 days after receipt of deposit.',
        warrantyZh: '整机质保 12 个月。',
        warrantyEn: '12 months warranty for the complete unit.',
        validityDays: 30,
        extraTermsJson: JSON.stringify([
          '报价不含目的港费用及进口关税。',
          '包装：出口标准纸箱，适合海运。',
        ]),
        isDefault: true,
      })
      .returning()
      .get();
    tx.insert(schema.termTemplates)
      .values({
        name: 'CIF 条款（含海运保险）',
        tradeTerm: 'CIF',
        paymentTermsZh: 'T/T：30% 预付款，70% 发货前付清。',
        paymentTermsEn: 'T/T: 30% advance payment, 70% balance before shipment.',
        deliveryTermsZh: '收到预付款后 30 天内装运。',
        deliveryTermsEn: 'Shipment within 30 days after receipt of advance payment.',
        warrantyZh: '整机质保 12 个月。',
        warrantyEn: '12 months warranty for the complete unit.',
        validityDays: 30,
        extraTermsJson: JSON.stringify(['报价含海运保险至目的港。']),
        isDefault: false,
      })
      .returning()
      .get();

    // ---- 汇率（1 外币 = X CNY） ----
    tx.insert(schema.fxRates)
      .values([
        {
          quoteCurrency: 'USD',
          baseCurrency: 'CNY',
          rate: 7.21,
          source: 'seed',
          effectiveAt: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(),
          createdBy: admin.id,
        },
        { quoteCurrency: 'USD', baseCurrency: 'CNY', rate: 7.235, source: 'seed', effectiveAt: iso, createdBy: admin.id },
        { quoteCurrency: 'EUR', baseCurrency: 'CNY', rate: 7.82, source: 'seed', effectiveAt: iso, createdBy: admin.id },
      ])
      .run();

    // ---- 供应商 ----
    const supplier = tx
      .insert(schema.suppliers)
      .values({
        name: '台州恒力机电有限公司（演示）',
        supplierType: 'factory',
        country: '中国 · 浙江台州',
        specialty: '太阳能水泵、MPPT 控制器',
        contact: '王经理 · 138-0000-0000',
        note: '默认演示供应商，底价与交期均为示例数据。',
        active: true,
      })
      .returning()
      .get();
    tx.insert(schema.suppliers)
      .values({
        name: '宁波远洋国际物流有限公司（演示）',
        supplierType: 'forwarder',
        country: '中国 · 宁波',
        specialty: '美西 / 东非 / 欧洲整柜与拼箱；40HQ 订舱',
        contact: '陈经理 · 0574-8888-1234',
        note: '常用货代，提供海运整柜与报关服务（演示数据）。',
        active: true,
      })
      .returning()
      .get();

    // ---- 产品与阶梯底价 ----
    interface ProductSeed {
      sku: string;
      nameZh: string;
      nameEn: string;
      descZh: string;
      descEn: string;
      specs: ProductSpecs;
      unit: string;
      hsCode: string;
      cartonLCm: number;
      cartonWCm: number;
      cartonHCm: number;
      pcsPerCarton: number;
      grossWeightKg: number;
      netWeightKg: number;
      tiers: { minQty: number; unitPrice: number }[];
    }

    const productSeeds: ProductSeed[] = [
      {
        sku: '3SP1.8-65-D24',
        nameZh: '3寸直流螺杆太阳能深潜泵 210W',
        nameEn: '3-inch DC Screw Solar Submersible Pump 210W',
        descZh: '3寸直流螺杆太阳能深潜泵 210W，适用于户用供水与小型灌溉。',
        descEn: '3-inch DC screw solar submersible pump, 210W, for household water supply and small-scale irrigation.',
        specs: { series: '3SP', powerSupply: 'DC', outlet: '1.25"', power: '210W' },
        unit: 'SET',
        hsCode: '8413709990',
        cartonLCm: 40,
        cartonWCm: 30,
        cartonHCm: 31.58,
        pcsPerCarton: 1,
        grossWeightKg: 16.16,
        netWeightKg: 15.2,
        tiers: [
          { minQty: 1, unitPrice: 10.0 },
          { minQty: 10, unitPrice: 9.6 },
          { minQty: 50, unitPrice: 9.2 },
        ],
      },
      {
        sku: '3SP2.0-80-D48',
        nameZh: '3寸直流螺杆太阳能深潜泵 370W',
        nameEn: '3-inch DC Screw Solar Submersible Pump 370W',
        descZh: '3寸直流螺杆太阳能深潜泵 370W，流量更大，适合农田灌溉。',
        descEn: '3-inch DC screw solar submersible pump, 370W, higher flow for farmland irrigation.',
        specs: { series: '3SP', powerSupply: 'DC', outlet: '1.25"', power: '370W' },
        unit: 'SET',
        hsCode: '8413709990',
        cartonLCm: 40,
        cartonWCm: 30,
        cartonHCm: 31.58,
        pcsPerCarton: 1,
        grossWeightKg: 16.9,
        netWeightKg: 15.9,
        tiers: [
          { minQty: 1, unitPrice: 10.0 },
          { minQty: 10, unitPrice: 9.6 },
          { minQty: 50, unitPrice: 9.2 },
        ],
      },
      {
        sku: '3SP2.5-95-D48',
        nameZh: '3寸直流螺杆太阳能深潜泵 500W',
        nameEn: '3-inch DC Screw Solar Submersible Pump 500W',
        descZh: '3寸直流螺杆太阳能深潜泵 500W，高扬程型号。',
        descEn: '3-inch DC screw solar submersible pump, 500W, high-head model.',
        specs: { series: '3SP', powerSupply: 'DC', outlet: '1.25"', power: '500W' },
        unit: 'SET',
        hsCode: '8413709990',
        cartonLCm: 42,
        cartonWCm: 31,
        cartonHCm: 33,
        pcsPerCarton: 1,
        grossWeightKg: 17.8,
        netWeightKg: 16.7,
        tiers: [
          { minQty: 1, unitPrice: 10.0 },
          { minQty: 10, unitPrice: 9.6 },
          { minQty: 50, unitPrice: 9.2 },
        ],
      },
      {
        sku: '3SP3.2-120-D72',
        nameZh: '3寸直流螺杆太阳能深潜泵 750W',
        nameEn: '3-inch DC Screw Solar Submersible Pump 750W',
        descZh: '3寸直流螺杆太阳能深潜泵 750W，大流量高扬程。',
        descEn: '3-inch DC screw solar submersible pump, 750W, high flow and high head.',
        specs: { series: '3SP', powerSupply: 'DC', outlet: '1.25"', power: '750W' },
        unit: 'SET',
        hsCode: '8413709990',
        cartonLCm: 42,
        cartonWCm: 31,
        cartonHCm: 36,
        pcsPerCarton: 1,
        grossWeightKg: 19.6,
        netWeightKg: 18.4,
        tiers: [
          { minQty: 1, unitPrice: 11.5 },
          { minQty: 10, unitPrice: 11.0 },
          { minQty: 50, unitPrice: 10.5 },
        ],
      },
      {
        sku: 'MPPT-CTRL-60A',
        nameZh: 'MPPT 太阳能控制器 60A',
        nameEn: 'MPPT Solar Charge Controller 60A',
        descZh: 'MPPT 太阳能充电控制器 60A，适配 12V/24V/48V 系统。',
        descEn: 'MPPT solar charge controller 60A, compatible with 12V/24V/48V systems.',
        specs: { series: 'MPPT', powerSupply: 'DC', outlet: '—', power: '60A' },
        unit: 'PCS',
        hsCode: '8537109090',
        cartonLCm: 45,
        cartonWCm: 35,
        cartonHCm: 25,
        pcsPerCarton: 4,
        grossWeightKg: 8.6,
        netWeightKg: 7.9,
        tiers: [
          { minQty: 1, unitPrice: 58.0 },
          { minQty: 10, unitPrice: 55.0 },
          { minQty: 50, unitPrice: 52.0 },
        ],
      },
    ];

    const productRecords: { seed: ProductSeed; id: number; specsJson: string }[] = [];
    for (const seed of productSeeds) {
      const specsJson = JSON.stringify(seed.specs);
      const inserted = tx
        .insert(schema.products)
        .values({
          sku: seed.sku,
          nameZh: seed.nameZh,
          nameEn: seed.nameEn,
          descZh: seed.descZh,
          descEn: seed.descEn,
          specsJson,
          unit: seed.unit,
          hsCode: seed.hsCode,
          moq: 1,
          cartonLCm: seed.cartonLCm,
          cartonWCm: seed.cartonWCm,
          cartonHCm: seed.cartonHCm,
          pcsPerCarton: seed.pcsPerCarton,
          grossWeightKg: seed.grossWeightKg,
          netWeightKg: seed.netWeightKg,
          stackable: true,
          maxLayers: 5,
          packagingModel: 'carton_pack',
          packagingJson: '{}',
          packagingVerified: true,
          packagingVerifiedAt: iso,
          packagingVerifiedBy: admin.id,
          active: true,
        })
        .returning()
        .get();
      productRecords.push({ seed, id: inserted.id, specsJson });
      for (const tier of seed.tiers) {
        tx.insert(schema.supplierPrices)
          .values({
            productId: inserted.id,
            supplierId: supplier.id,
            currency: 'CNY',
            unitPrice: tier.unitPrice,
            minQty: tier.minQty,
            quoteDate: dateOnly(-6),
            remark: '演示底价',
            active: true,
          })
          .run();
      }
    }
    const productBySku = new Map(productRecords.map((p) => [p.seed.sku, p]));

    // ---- 客户 ----
    const custAgro = tx
      .insert(schema.customers)
      .values({
        name: 'Agro Solar Solutions LLC',
        country: 'United States',
        contactsJson: JSON.stringify([{ name: 'John Miller', email: 'john@agrosolar.example', phone: '+1-555-0142' }]),
        language: 'en',
        defaultCurrency: 'USD',
        defaultTradeTerm: 'FOB',
        defaultPaymentTerms: 'T/T 30% deposit, 70% against copy of B/L.',
        creditLimit: 50000,
        stage: 'quoted',
        stageUpdatedAt: earlier,
        ownerId: admin.id,
        note: '重点客户，关注交期与 12 个月质保。',
        active: true,
      })
      .returning()
      .get();
    const custSunrise = tx
      .insert(schema.customers)
      .values({
        name: 'Sunrise Irrigation Ltd.',
        country: 'Kenya',
        contactsJson: JSON.stringify([{ name: 'Amina Otieno', email: 'amina@sunrise-irrigation.example', phone: '+254-700-000142' }]),
        language: 'en',
        defaultCurrency: 'USD',
        defaultTradeTerm: 'CIF',
        defaultPaymentTerms: 'T/T 30% deposit, balance before shipment.',
        creditLimit: 80000,
        stage: 'sample_or_pi',
        stageUpdatedAt: iso,
        ownerId: admin.id,
        note: '农业灌溉项目，预计分批发货。',
        active: true,
      })
      .returning()
      .get();
    tx.insert(schema.customers)
      .values({
        name: 'EuroGreen Import GmbH',
        country: 'Germany',
        contactsJson: JSON.stringify([{ name: 'Lukas Weber', email: 'lukas@eurogreen.example', phone: '+49-30-0000000' }]),
        language: 'en',
        defaultCurrency: 'EUR',
        defaultTradeTerm: 'CIF',
        defaultPaymentTerms: 'T/T 30% deposit, 70% before shipment.',
        creditLimit: 60000,
        stage: 'new_inquiry',
        stageUpdatedAt: earlier,
        ownerId: admin.id,
        note: '欧元报价客户（演示多币种）。',
        active: true,
      })
      .returning()
      .get();
    tx.insert(schema.customers)
      .values({
        name: 'Pacific Home Goods Inc.',
        country: 'United States',
        contactsJson: JSON.stringify([{ name: 'Emily Carter', email: 'emily@pacifichome.example', phone: '+1-415-555-0198' }]),
        language: 'en',
        defaultCurrency: 'USD',
        defaultTradeTerm: 'FOB',
        defaultPaymentTerms: 'T/T 30% deposit, 70% before shipment.',
        creditLimit: 40000,
        stage: 'qualifying',
        stageUpdatedAt: iso,
        ownerId: admin.id,
        note: '家居渠道客户，询价 500 套太阳能水泵套装，待确认流量与扬程要求。',
        active: true,
      })
      .returning()
      .get();
    tx.insert(schema.customers)
      .values({
        name: 'Andes Energy SpA',
        country: 'Chile',
        contactsJson: JSON.stringify([{ name: 'Diego Rojas', email: 'diego@andesenergy.example', phone: '+56-9-5555-0177' }]),
        language: 'en',
        defaultCurrency: 'USD',
        defaultTradeTerm: 'FOB',
        defaultPaymentTerms: 'T/T 30% deposit, 70% against copy of B/L.',
        creditLimit: 30000,
        stage: 'dormant',
        stageUpdatedAt: earlier,
        ownerId: admin.id,
        note: '去年展会客户，项目暂停，计划下季度重新激活。',
        active: true,
      })
      .returning()
      .get();

    // ---- 草稿报价 1：复现截图算例（3 个 SKU 各 1 件，加点 20%） ----
    const q1 = tx
      .insert(schema.quotes)
      .values({
        quoteNo: `${datePrefix}001`,
        title: '美国客户 · 太阳能深潜泵样机报价',
        customerId: custAgro.id,
        companyProfileId: company.id,
        bankAccountId: companyBank.id,
        termTemplateId: termFob.id,
        currency: 'USD',
        fxRate: 7.235,
        fxRateAt: iso,
        language: 'en',
        tradeTerm: 'FOB',
        portLoading: 'Ningbo, China',
        portDischarge: 'Los Angeles, USA',
        validUntil,
        status: 'draft',
        ownerId: admin.id,
        note: '演示数据：与截图一致的三行样机报价（底价 10 CNY、汇率 7.235、加点 20%）。',
        createdAt: earlier,
        updatedAt: iso,
      })
      .returning()
      .get();

    const q1Skus = ['3SP1.8-65-D24', '3SP2.0-80-D48', '3SP2.5-95-D48'];
    q1Skus.forEach((sku, index) => {
      const record = productBySku.get(sku)!;
      const s = record.seed;
      const qty = 1;
      const unitCost = resolveUnitCostCny(
        qty,
        undefined,
        s.tiers.map((t) => ({ minQty: t.minQty, unitPriceCny: t.unitPrice })),
      ).toNumber();
      const priced = calcSingleLine(7.235, {
        qty,
        unitCost,
        priceMode: 'percent',
        markupPct: 20,
        fixedAddon: null,
        manualUnitPrice: null,
      });
      tx.insert(schema.quoteItems)
        .values({
          quoteId: q1.id,
          lineNo: index + 1,
          productId: record.id,
          skuSnapshot: s.sku,
          nameSnapshot: s.nameZh,
          descSnapshot: s.descZh,
          specSnapshot: record.specsJson,
          unit: s.unit,
          qty,
          costCurrency: 'CNY',
          unitCost,
          priceMode: 'percent',
          markupPct: 20,
          fixedAddon: null,
          unitPrice: priced.unitPrice,
          lineTotal: priced.lineTotal,
          cartonLCm: s.cartonLCm,
          cartonWCm: s.cartonWCm,
          cartonHCm: s.cartonHCm,
          pcsPerCarton: s.pcsPerCarton,
          grossWeightKg: s.grossWeightKg,
        })
        .run();
    });

    // ---- 草稿报价 2：更大的批量项目，便于看阶梯价与装柜利用率 ----
    const q2 = tx
      .insert(schema.quotes)
      .values({
        quoteNo: `${datePrefix}002`,
        title: '肯尼亚农业灌溉项目 · 首批',
        customerId: custSunrise.id,
        companyProfileId: company.id,
        bankAccountId: companyBank.id,
        termTemplateId: termFob.id,
        currency: 'USD',
        fxRate: 7.235,
        fxRateAt: iso,
        language: 'en',
        tradeTerm: 'CIF',
        portLoading: 'Ningbo, China',
        portDischarge: 'Mombasa, Kenya',
        validUntil,
        status: 'draft',
        ownerId: admin.id,
        note: '演示数据：批量数量触发更低阶梯底价，可在「装柜试算」看到约 40HQ 的利用情况。',
        createdAt: earlier,
        updatedAt: earlier,
      })
      .returning()
      .get();

    const q2Lines: { sku: string; qty: number; markupPct: number }[] = [
      { sku: '3SP1.8-65-D24', qty: 400, markupPct: 25 },
      { sku: '3SP2.0-80-D48', qty: 300, markupPct: 25 },
      { sku: '3SP3.2-120-D72', qty: 200, markupPct: 22 },
      { sku: 'MPPT-CTRL-60A', qty: 100, markupPct: 18 },
    ];
    q2Lines.forEach((line, index) => {
      const record = productBySku.get(line.sku)!;
      const s = record.seed;
      const unitCost = resolveUnitCostCny(
        line.qty,
        undefined,
        s.tiers.map((t) => ({ minQty: t.minQty, unitPriceCny: t.unitPrice })),
      ).toNumber();
      const priced = calcSingleLine(7.235, {
        qty: line.qty,
        unitCost,
        priceMode: 'percent',
        markupPct: line.markupPct,
        fixedAddon: null,
        manualUnitPrice: null,
      });
      tx.insert(schema.quoteItems)
        .values({
          quoteId: q2.id,
          lineNo: index + 1,
          productId: record.id,
          skuSnapshot: s.sku,
          nameSnapshot: s.nameZh,
          descSnapshot: s.descZh,
          specSnapshot: record.specsJson,
          unit: s.unit,
          qty: line.qty,
          costCurrency: 'CNY',
          unitCost,
          priceMode: 'percent',
          markupPct: line.markupPct,
          fixedAddon: null,
          unitPrice: priced.unitPrice,
          lineTotal: priced.lineTotal,
          cartonLCm: s.cartonLCm,
          cartonWCm: s.cartonWCm,
          cartonHCm: s.cartonHCm,
          pcsPerCarton: s.pcsPerCarton,
          grossWeightKg: s.grossWeightKg,
        })
        .run();
    });

    // ---- 一条跟进记录（演示客户详情） ----
    tx.insert(schema.customerFollowups)
      .values({
        customerId: custAgro.id,
        quoteId: q1.id,
        content: '已发送样机报价，客户反馈本周内确认是否需要 3 台样机。',
        nextFollowAt: dateOnly(2),
        createdBy: admin.id,
        createdAt: iso,
      })
      .run();
  });

  return true;
}

