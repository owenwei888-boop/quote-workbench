import { useMemo, useState } from 'react';
import { Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { PriceMode, Product, QuoteDetail, QuoteItem } from '../../lib/api';
import { formatMoney, formatNumber, formatPercent } from '../../lib/format';
import { useToast } from '../Toast';
import { Badge, Button, EmptyState, Input, Modal, Select, Spinner, cn } from '../ui';
import CommitNumberInput from './CommitNumberInput';

const PKG_MODEL_LABEL: Record<string, string> = {
  carton_pack: '纸箱装',
  multi_box: '多箱装',
  pallet_stack: '托盘堆叠',
  roll_length: '卷材长度',
};

function pickerPackaging(p: Product): string {
  const pkg = p.packaging ?? {};
  if (p.packagingModel === 'multi_box') {
    const boxes = Array.isArray(pkg.boxes) ? (pkg.boxes as unknown[]) : [];
    return boxes.length > 0 ? '多箱装 · 每套 ' + boxes.length + ' 种子箱' : '多箱装 · 尚未配置子箱';
  }
  if (p.packagingModel === 'pallet_stack') {
    return '托盘堆叠 · ' + String(pkg.pcsPerPallet ?? '?') + ' 件/托';
  }
  if (p.packagingModel === 'roll_length') {
    return '卷材长度 · Ø' + String(pkg.rollDiameterCm ?? '?') + ' × ' + String(pkg.rollWidthCm ?? '?') + ' cm';
  }
  if (p.cartonLCm && p.cartonWCm && p.cartonHCm && p.pcsPerCarton && p.grossWeightKg) {
    return [p.cartonLCm, p.cartonWCm, p.cartonHCm].join('×') + ' cm · ' + p.pcsPerCarton + ' 件/箱 · ' + p.grossWeightKg + ' kg';
  }
  return '箱规未填完整（装柜试算将跳过）';
}

function DynamicSpecs({ specs }: { specs: Record<string, string> }) {
  const [expanded, setExpanded] = useState(false);
  const entries = Object.entries(specs ?? {}).filter(([, value]) => String(value ?? '').trim() !== '');
  if (entries.length === 0) return null;
  const visible = expanded ? entries : entries.slice(0, 6);
  const hiddenCount = entries.length - visible.length;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {visible.map(([key, value]) => (
        <span key={key} className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
          {key}: {value}
        </span>
      ))}
      {entries.length > 6 ? (
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 hover:bg-blue-100"
          title={expanded ? '收起规格' : entries.slice(6).map(([key, value]) => key + ': ' + value).join(' · ')}
        >
          {expanded ? '收起规格' : '+' + hiddenCount + ' 项规格'}
        </button>
      ) : null}
    </div>
  );
}

export default function ItemsTab({
  detail,
  editable,
  canCost,
  canPriceEdit,
  products,
  onUpdateItem,
  onDeleteItem,
  onBatchMarkup,
  onAddProduct,
  profit,
  readOnlyNotice,
}: {
  detail: QuoteDetail;
  editable: boolean;
  canCost: boolean;
  canPriceEdit: boolean;
  products: Product[];
  onUpdateItem: (itemId: number, body: Record<string, unknown>) => Promise<boolean>;
  onDeleteItem: (itemId: number) => Promise<void>;
  onBatchMarkup: (pct: number) => Promise<boolean>;
  onAddProduct: (productId: number, variantId: number | null) => Promise<boolean>;
  profit: number;
  readOnlyNotice: string | null;
}) {
  const toast = useToast();
  const [batchInput, setBatchInput] = useState('20');
  const [batchBusy, setBatchBusy] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerKeyword, setPickerKeyword] = useState('');
  const [addingId, setAddingId] = useState<number | null>(null);
  const [variantChoice, setVariantChoice] = useState<Record<number, number | null>>({});

  const currency = detail.currency;
  const currencyDecimals = currency === 'JPY' ? 0 : 2;
  const canAddProducts = editable && products.length > 0;
  const canShowPrice = canCost || canPriceEdit;

  const activeProducts = useMemo(() => {
    const k = pickerKeyword.trim().toLowerCase();
    return products
      .filter((p) => p.active)
      .filter((p) => {
        if (!k) return true;
        const haystack = [
          p.sku,
          p.nameZh,
          p.nameEn,
          ...Object.values(p.specs),
          ...(p.variants ?? []).flatMap((v) => [v.sku, v.nameZh, v.nameEn, ...Object.values(v.specs)]),
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(k);
      });
  }, [products, pickerKeyword]);

  const handleBatch = async () => {
    const n = Number(batchInput);
    if (batchInput.trim() === '' || !Number.isFinite(n) || n < -100) {
      toast.error('批量加点请输入 -100 及以上的数字');
      return;
    }
    setBatchBusy(true);
    await onBatchMarkup(n);
    setBatchBusy(false);
  };

  const handlePick = async (product: Product) => {
    setAddingId(product.id);
    const variantId = variantChoice[product.id] ?? null;
    const ok = await onAddProduct(product.id, variantId);
    setAddingId(null);
    if (ok) {
      setVariantChoice((prev) => ({ ...prev, [product.id]: null }));
      setPickerOpen(false);
    }
  };

  const modeValue = (item: QuoteItem): number => {
    if (item.priceMode === 'fixed') return item.fixedAddon ?? 0;
    if (item.priceMode === 'manual') return item.manualUnitPrice ?? item.unitPrice;
    return item.markupPct ?? 0;
  };
  const modeSuffix = (item: QuoteItem): string =>
    item.priceMode === 'fixed' || item.priceMode === 'manual' ? currency : '%';

  const changeMode = async (item: QuoteItem, mode: PriceMode) => {
    if (mode === 'percent') {
      await onUpdateItem(item.id, { priceMode: 'percent', markupPct: item.markupPct ?? 20 });
    } else if (mode === 'fixed') {
      await onUpdateItem(item.id, { priceMode: 'fixed', fixedAddon: item.fixedAddon ?? 2 });
    } else {
      await onUpdateItem(item.id, { priceMode: 'manual', manualUnitPrice: item.manualUnitPrice ?? item.unitPrice });
    }
  };

  const commitModeValue = async (item: QuoteItem, next: number): Promise<boolean> => {
    if (item.priceMode === 'fixed') return onUpdateItem(item.id, { fixedAddon: next });
    if (item.priceMode === 'manual') return onUpdateItem(item.id, { manualUnitPrice: next });
    return onUpdateItem(item.id, { markupPct: next });
  };

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-slate-200 bg-white shadow-sm">
        {/* 工具条 */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div className="flex flex-wrap items-center gap-3">
            {canAddProducts ? (
              <Button size="sm" onClick={() => setPickerOpen(true)} disabled={!editable}>
                <Plus size={14} />
                添加产品
              </Button>
            ) : null}
            {canPriceEdit && editable && detail.items.length > 0 ? (
              <div className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1">
                <span className="text-[11px] text-slate-500">批量加点</span>
                <input
                  type="number"
                  step="any"
                  min={-100}
                  disabled={!editable || batchBusy}
                  value={batchInput}
                  onChange={(e) => setBatchInput(e.target.value)}
                  aria-label="批量加点百分比"
                  className="h-6 w-16 rounded border border-slate-200 bg-white px-1.5 text-right text-xs tabular-nums outline-none focus:border-blue-500 disabled:bg-slate-100"
                />
                <span className="text-[11px] text-slate-500">%</span>
                <Button size="sm" variant="outline" disabled={!editable || batchBusy} onClick={() => void handleBatch()}>
                  {batchBusy ? <Spinner /> : null}
                  应用全部
                </Button>
              </div>
            ) : null}
            {!editable ? <Badge tone="amber">报价只读</Badge> : null}
          </div>
          {editable ? (
            <div className="text-[11px] text-slate-400">
              {canPriceEdit ? '数量 / 加点值修改后按回车或失焦生效' : '数量修改后按回车或失焦生效'} · 单价与行小计由服务端引擎计算
            </div>
          ) : null}
        </div>

        {readOnlyNotice && detail.items.length > 0 ? (
          <div className="border-b border-amber-100 bg-amber-50/60 px-5 py-2.5 text-[11px] leading-5 text-amber-800">
            {readOnlyNotice}
          </div>
        ) : null}

        {detail.items.length === 0 ? (
          <div className="p-5">
            <EmptyState
              title="还没有产品明细"
              description={
                canAddProducts
                  ? '点击「添加产品」从产品库选择；系统会按数量匹配阶梯底价，再按成本加成 20% 自动算出外币单价。'
                  : '这张报价单还没有产品明细。'
              }
              action={
                canAddProducts ? (
                  <Button size="sm" onClick={() => setPickerOpen(true)}>
                    <Plus size={14} />
                    添加产品
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1040px] text-left text-sm">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/60 text-[11px] font-medium text-slate-400">
                  <th className="w-10 px-4 py-3">#</th>
                  <th className="px-4 py-3">产品</th>
                  <th className="px-3 py-3 text-right">数量</th>
                  <th className="px-3 py-3 text-center">包装数</th>
                  {canCost ? <th className="px-3 py-3">采购底价（CNY）</th> : null}
                  {canShowPrice ? <th className="px-3 py-3">加点方式</th> : null}
                  {canShowPrice ? <th className="px-3 py-3 text-right">加点值</th> : null}
                  <th className="px-3 py-3 text-right">单价（{currency}）</th>
                  <th className="px-3 py-3 text-right">行小计</th>
                  {editable ? <th className="px-4 py-3 text-right">操作</th> : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {detail.items.map((item, index) => {
                  return (
                    <tr key={item.id} className="align-top transition-colors hover:bg-slate-50/40">
                      <td className="px-4 py-3.5 text-xs tabular-nums text-slate-400">{index + 1}</td>
                      <td className="max-w-[330px] px-4 py-3.5">
                        <div className="font-medium text-slate-800">{item.nameZh}</div>
                        {item.nameEn ? <div className="mt-0.5 text-xs leading-5 text-slate-400">{item.nameEn}</div> : null}
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {item.variantId != null ? (
                            <Badge tone="blue" className="font-mono">变体 · {item.sku}</Badge>
                          ) : (
                            <span className="rounded bg-blue-50 px-1.5 py-0.5 font-mono text-[10px] font-medium text-blue-700">
                              {item.sku}
                            </span>
                          )}
                        </div>
                        <DynamicSpecs specs={item.specs} />
                      </td>
                      <td className="px-3 py-3.5">
                        {editable ? (
                          <CommitNumberInput
                            value={item.qty}
                            ariaLabel="明细数量"
                            onCommit={(n) => onUpdateItem(item.id, { qty: n })}
                          />
                        ) : (
                          <span className="text-sm tabular-nums text-slate-700">{item.qty}</span>
                        )}
                        <div className="mt-1 pl-1 text-[10px] text-slate-400">{item.unit}</div>
                      </td>
                      <td className="px-3 py-3.5 text-center text-xs whitespace-nowrap tabular-nums text-slate-600">
                        {item.packageCount !== null ? (
                          <span>
                            {item.packageCount} <span className="text-slate-400">{item.packageUnit}</span>
                          </span>
                        ) : (
                          <span className="text-amber-600" title={item.packagingError ?? '产品包装参数缺失，装柜试算会跳过该行'}>
                            缺包装
                          </span>
                        )}
                      </td>
                      {canCost ? (
                          <td className="px-3 py-3.5 whitespace-nowrap">
                            <div className="text-[13px] font-semibold tabular-nums text-slate-800">
                              ¥{(item.unitCost ?? 0).toFixed(2)}
                            </div>
                            <div className="mt-0.5 text-[10px] text-slate-400">
                              ≈ USD {(item.unitCostQuote ?? 0).toFixed(4)} · 已固化
                            </div>
                            {editable && canPriceEdit ? (
                              <button
                                type="button"
                                onClick={() => void onUpdateItem(item.id, { refreshCost: true })}
                                title="按当前数量重新匹配阶梯底价"
                                className="mt-1 inline-flex items-center gap-1 text-[10px] font-medium text-blue-600 transition hover:text-blue-700"
                              >
                                <RefreshCw size={10} />
                                刷新底价
                              </button>
                            ) : null}
                          </td>
                      ) : null}
                      {canShowPrice ? (
                        <>
                          <td className="px-3 py-3.5 whitespace-nowrap">
                            {editable && canPriceEdit ? (
                              <Select
                                className="h-8 w-[126px] text-xs"
                                value={item.priceMode ?? 'percent'}
                                aria-label="加点方式"
                                onChange={(e) => void changeMode(item, e.target.value as PriceMode)}
                              >
                                <option value="percent">成本加成 %</option>
                                <option value="fixed">固定加价</option>
                                <option value="manual">直接定价</option>
                              </Select>
                            ) : (
                              <Badge tone="gray">
                                {item.priceMode === 'fixed' ? '固定加价' : item.priceMode === 'manual' ? '直接定价' : '按成本加成'}
                              </Badge>
                            )}
                          </td>
                          <td className="px-3 py-3.5 whitespace-nowrap">
                            {editable && canPriceEdit ? (
                              <div className="flex items-center gap-1">
                                <CommitNumberInput
                                  value={modeValue(item)}
                                  min={item.priceMode === 'manual' ? 0 : undefined}
                                  ariaLabel="加点值"
                                  onCommit={(n) => commitModeValue(item, n)}
                                />
                                <span className="w-8 text-[10px] text-slate-400">{modeSuffix(item)}</span>
                              </div>
                            ) : (
                              <span className="text-xs tabular-nums text-slate-600">
                                {item.priceMode === 'manual'
                                  ? formatNumber(item.manualUnitPrice ?? item.unitPrice, 2)
                                  : formatNumber(modeValue(item), 2)}{' '}
                                {modeSuffix(item)}
                              </span>
                            )}
                          </td>
                        </>
                      ) : null}
                      <td className="px-3 py-3.5 text-right whitespace-nowrap">
                        <div className="text-sm font-semibold tabular-nums text-slate-900">
                          {formatNumber(item.unitPrice, currencyDecimals)}
                        </div>
                        <div className="mt-0.5 text-[10px] text-slate-400">{currency}</div>
                      </td>
                      <td className="px-3 py-3.5 text-right whitespace-nowrap">
                        <div className="text-sm font-semibold tabular-nums text-slate-900">
                          {formatMoney(item.lineTotal, currency)}
                        </div>
                        {canCost && item.lineProfit !== undefined ? (
                          <div className="mt-0.5 text-[10px] tabular-nums text-emerald-600">
                            行利润 {formatNumber(item.lineProfit, 2)}
                          </div>
                        ) : null}
                      </td>
                      {editable ? (
                        <td className="px-4 py-3.5 text-right">
                          <button
                            type="button"
                            onClick={() => void onDeleteItem(item.id)}
                            title="删除该明细行"
                            aria-label="删除该明细行"
                            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"
                          >
                            <Trash2 size={15} />
                          </button>
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 合计 */}
      {detail.items.length > 0 ? (
        <div className="flex flex-wrap items-center justify-end gap-x-8 gap-y-2 rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-sm">
          <div className="text-xs text-slate-500">
            共 <span className="font-semibold text-slate-800">{detail.items.length}</span> 项 · 数量合计{' '}
            <span className="font-semibold text-slate-800 tabular-nums">{detail.totals.totalQty}</span>
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-xs text-slate-500">客户可见合计</span>
            <span className="text-xl font-semibold tracking-tight text-slate-900 tabular-nums">
              {formatMoney(detail.totals.totalAmount, currency)}
            </span>
          </div>
        </div>
      ) : null}

      {canCost ? (
        <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2 rounded-xl bg-slate-900 px-4 py-3.5 text-xs text-slate-300">
          <span className="font-medium text-white">内部毛利测算</span>
          <span>
            预估总成本{' '}
            <b className="tabular-nums text-white">{formatMoney(detail.totals.totalCost, currency)}</b>
          </span>
          <span>
            预估总利润{' '}
            <b className={cn('tabular-nums', profit >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
              {profit >= 0 ? '+' : ''}
              {formatMoney(profit, currency)}
            </b>
          </span>
          <span>
            成本加成率 <b className="tabular-nums text-white">{formatPercent(detail.totals.markupOnCostPct)}</b>
          </span>
          <span>
            毛利率 <b className="tabular-nums text-white">{formatPercent(detail.totals.grossMarginPct)}</b>
          </span>
          <span className="text-[10px] text-slate-400">未扣运费、港杂等费用 · 加成率 = 利润÷成本，毛利率 = 利润÷金额</span>
        </div>
      ) : null}

      {/* 产品选择器 */}
      <Modal
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title="添加产品到报价"
        subtitle="加入后默认 1 件、按成本加成 20%；可连续添加同一产品的多个变体或主产品，并在明细里继续调整。"
        size="xl"
        footer={
          <Button variant="outline" onClick={() => setPickerOpen(false)}>
            完成
          </Button>
        }
      >
        <Input
          placeholder="搜索 SKU / 中英文品名 / 规格 / 变体"
          value={pickerKeyword}
          onChange={(e) => setPickerKeyword(e.target.value)}
        />
        <div className="mt-4 space-y-2">
          {activeProducts.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 px-4 py-8 text-center text-xs text-slate-400">
              没有匹配的在售产品。可到「产品与底价」新增产品与底价档位。
            </div>
          ) : (
            activeProducts.map((p) => {
              const tiers = p.costTiers ?? [];
              const activeVariants = (p.variants ?? []).filter((variant) => variant.active);
              const selectedVariantId = variantChoice[p.id] ?? null;
              const selectedVariant = activeVariants.find((variant) => variant.id === selectedVariantId);
              const canAdd = canCost ? selectedVariant?.unitCost != null || tiers.length > 0 : true;
              const minCost = tiers.length > 0 ? Math.min(...tiers.map((t) => t.unitPrice)) : null;
              const pack = pickerPackaging(p);
              return (
                <div
                  key={p.id}
                  className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-100 px-3.5 py-3 transition hover:border-blue-200 hover:bg-blue-50/30"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-slate-800">{p.nameZh}</span>
                      <span className="font-mono text-[11px] font-medium text-blue-700">{p.sku}</span>
                      <Badge tone="gray">{PKG_MODEL_LABEL[p.packagingModel] ?? '纸箱装'}</Badge>
                      {p.packagingVerified ? null : <Badge tone="amber">包装未核对</Badge>}
                      {activeVariants.length > 0 ? <Badge tone="blue">{activeVariants.length} 个启用变体</Badge> : null}
                    </div>
                    {p.nameEn ? <div className="mt-0.5 truncate text-xs text-slate-400">{p.nameEn}</div> : null}
                    <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400">
                      <span>{pack}</span>
                      {canCost && minCost !== null ? (
                        <span className="text-slate-500">
                          主产品 {tiers.length} 档底价 · 最低 <b className="font-semibold text-slate-700">¥{minCost.toFixed(2)}</b>
                        </span>
                      ) : canCost && !selectedVariant?.unitCost ? (
                        <span className="font-medium text-rose-500">未设底价，无法自动算价</span>
                      ) : null}
                    </div>
                    {activeVariants.length > 0 ? (
                      <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 px-2.5 py-2">
                        <Select
                          className="h-8 min-w-[240px] flex-1 text-xs"
                          value={selectedVariantId === null ? '' : String(selectedVariantId)}
                          aria-label={'选择 ' + p.sku + ' 的规格变体'}
                          onChange={(e) => setVariantChoice((prev) => ({ ...prev, [p.id]: e.target.value ? Number(e.target.value) : null }))}
                        >
                          <option value="">主产品（不选变体）· {p.sku}</option>
                          {activeVariants.map((v) => {
                            const specsSummary = Object.entries(v.specs).map(([key, value]) => key + ': ' + value).join(' / ');
                            return (
                              <option key={v.id} value={v.id}>
                                {v.sku} · {v.nameZh || p.nameZh}{specsSummary ? '（' + specsSummary + '）' : ''}
                                {canCost && v.unitCost != null ? ' · 底价 ¥' + v.unitCost : ''}
                                {v.defaultPrice != null ? ' · 参考 ' + (v.defaultCurrency ? v.defaultCurrency + ' ' : '') + v.defaultPrice : ''}
                              </option>
                            );
                          })}
                        </Select>
                        {selectedVariant ? (
                          <span className="text-[11px] text-slate-500">
                            {canCost ? (selectedVariant.unitCost != null ? '独立底价 ¥' + selectedVariant.unitCost : '底价回退主产品阶梯') : ''}
                            {selectedVariant.defaultPrice != null ? (canCost ? ' · ' : '') + '参考 ' + (selectedVariant.defaultCurrency ? selectedVariant.defaultCurrency + ' ' : '') + selectedVariant.defaultPrice : ''}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <Button size="sm" disabled={!canAdd || addingId === p.id} onClick={() => void handlePick(p)}>
                    {addingId === p.id ? <Spinner /> : <Plus size={13} />}
                    {canAdd ? '添加' : '未设底价'}
                  </Button>
                </div>
              );
            })
          )}
        </div>
      </Modal>
    </div>
  );
}
