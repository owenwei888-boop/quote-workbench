import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Minus, Plus, Search, ShoppingCart, Trash2 } from 'lucide-react';
import {
  Badge,
  Button,
  EmptyState,
  Field,
  Input,
  LoadingBlock,
  Modal,
  PageHeader,
  Select,
  Spinner,
  cn,
} from '../components/ui';
import { useToast } from '../components/Toast';
import CommitNumberInput from '../components/quote/CommitNumberInput';
import {
  api,
  errorMessage,
  type Customer,
  type PackagingModel,
  type Product,
  type QuoteDetail,
  type StagingData,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatNumber, type Tone } from '../lib/format';

const MODEL_META: Record<PackagingModel, { label: string; tone: Tone }> = {
  carton_pack: { label: '纸箱装', tone: 'blue' },
  multi_box: { label: '多箱装', tone: 'violet' },
  pallet_stack: { label: '托盘堆叠', tone: 'amber' },
  roll_length: { label: '卷材长度', tone: 'green' },
};

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function packagingSummaryOf(p: Product): string {
  const pkg = p.packaging ?? {};
  if (p.packagingModel === 'multi_box') {
    const boxes = Array.isArray(pkg.boxes) ? (pkg.boxes as Record<string, unknown>[]) : [];
    if (boxes.length === 0) return '多箱装 · 尚未配置子箱';
    const perSet = boxes.reduce((sum, b) => sum + (num(b.qtyPerSet) ?? 1), 0);
    const names = boxes.map((b) => String(b.name || '子箱')).join(' + ');
    return '每套 ' + boxes.length + ' 种子箱（' + perSet + ' 箱）· ' + names;
  }
  if (p.packagingModel === 'pallet_stack') {
    const l = num(pkg.palletLengthCm);
    const w = num(pkg.palletWidthCm);
    const h = num(pkg.palletHeightCm);
    const pcs = num(pkg.pcsPerPallet);
    const gross = num(pkg.grossWeightKg);
    if (!l || !w || !h || !pcs || !gross) return '托盘堆叠 · 参数未填完整';
    return [l, w, h].join('×') + ' cm · ' + pcs + ' 件/托 · ' + gross + ' kg/托';
  }
  if (p.packagingModel === 'roll_length') {
    const d = num(pkg.rollDiameterCm);
    const w = num(pkg.rollWidthCm);
    const len = num(pkg.rollLengthM);
    const gross = num(pkg.grossWeightKg);
    if (!d || !w || !gross) return '卷材长度 · 参数未填完整';
    return 'Ø' + d + ' × ' + w + ' cm' + (len ? ' · ' + len + ' m/卷' : '') + ' · ' + gross + ' kg/卷';
  }
  if (p.cartonLCm && p.cartonWCm && p.cartonHCm && p.pcsPerCarton && p.grossWeightKg) {
    return [p.cartonLCm, p.cartonWCm, p.cartonHCm].join('×') + ' cm · ' + p.pcsPerCarton + ' 件/箱 · ' + p.grossWeightKg + ' kg';
  }
  return '纸箱装 · 参数未填完整（算柜将跳过）';
}

function variantOptionLabel(product: Product, variant: NonNullable<Product['variants']>[number], canCost: boolean): string {
  const specs = Object.entries(variant.specs).map(([key, value]) => key + ': ' + value).join(' / ');
  return (
    variant.sku +
    ' · ' +
    (variant.nameZh || product.nameZh) +
    (specs ? '（' + specs + '）' : '') +
    (canCost && variant.unitCost != null ? ' · 底价 ¥' + variant.unitCost : '') +
    (variant.defaultPrice != null ? ' · 参考 ' + (variant.defaultCurrency ? variant.defaultCurrency + ' ' : '') + variant.defaultPrice : '')
  );
}

export default function StagingDeck() {
  const { can } = useAuth();
  const canUseStaging = can('staging.use');
  const canViewProducts = can('products.view');
  const canViewCustomers = can('customers.view');
  const canViewCost = can('quotes.cost.view') || can('products.manage');
  const toast = useToast();
  const navigate = useNavigate();

  const [staging, setStaging] = useState<StagingData | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [keyword, setKeyword] = useState('');
  const [addingId, setAddingId] = useState<number | null>(null);
  const [variantChoice, setVariantChoice] = useState<Record<number, number | null>>({});
  const [updatingId, setUpdatingId] = useState<number | null>(null);
  const [clearing, setClearing] = useState(false);

  const [quoteOpen, setQuoteOpen] = useState(false);
  const [customerId, setCustomerId] = useState('');
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!canUseStaging) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    Promise.all([
      api<{ staging: StagingData }>('/api/staging', { signal: controller.signal }),
      canViewProducts ? api<{ products: Product[] }>('/api/products?withVariants=1', { signal: controller.signal }) : Promise.resolve({ products: [] }),
      canViewCustomers ? api<{ customers: Customer[] }>('/api/customers', { signal: controller.signal }) : Promise.resolve({ customers: [] }),
    ])
      .then(([s, p, c]) => {
        setStaging(s.staging);
        setProducts(p.products);
        setCustomers(c.customers);
        setError(null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if ((err as Error).name !== 'AbortError') {
          setError(errorMessage(err));
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [canUseStaging, canViewProducts, canViewCustomers]);

  const activeProducts = useMemo(() => {
    const k = keyword.trim().toLowerCase();
    return products
      .filter((p) => p.active)
      .filter((p) => {
        if (!k) return true;
        return [
          p.sku,
          p.nameZh,
          p.nameEn,
          ...Object.values(p.specs),
          ...(p.variants ?? []).flatMap((v) => [v.sku, v.nameZh, v.nameEn, ...Object.values(v.specs)]),
        ]
          .join(' ')
          .toLowerCase()
          .includes(k);
      });
  }, [products, keyword]);

  const stagedByProduct = useMemo(() => {
    const map = new Map<number, { count: number; qty: number }>();
    for (const item of staging?.items ?? []) {
      const current = map.get(item.productId) ?? { count: 0, qty: 0 };
      map.set(item.productId, { count: current.count + 1, qty: current.qty + item.qty });
    }
    return map;
  }, [staging]);

  const addToStaging = async (product: Product) => {
    setAddingId(product.id);
    const variantId = variantChoice[product.id] ?? null;
    try {
      const res = await api<{ staging: StagingData }>('/api/staging/items', {
        method: 'POST',
        body: { productId: product.id, variantId, qty: 1 },
      });
      setStaging(res.staging);
      setVariantChoice((prev) => ({ ...prev, [product.id]: null }));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setAddingId(null);
    }
  };

  const updateQty = async (itemId: number, qty: number): Promise<boolean> => {
    if (!Number.isFinite(qty) || qty <= 0) {
      toast.error('数量必须大于 0');
      return false;
    }
    setUpdatingId(itemId);
    try {
      const res = await api<{ staging: StagingData }>('/api/staging/items/' + itemId, { method: 'PUT', body: { qty } });
      setStaging(res.staging);
      return true;
    } catch (err) {
      toast.error(errorMessage(err));
      return false;
    } finally {
      setUpdatingId(null);
    }
  };

  const removeItem = async (itemId: number): Promise<void> => {
    setUpdatingId(itemId);
    try {
      const res = await api<{ staging: StagingData }>('/api/staging/items/' + itemId, { method: 'DELETE' });
      setStaging(res.staging);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setUpdatingId(null);
    }
  };

  const clearAll = async () => {
    if (!staging || staging.items.length === 0) return;
    if (!window.confirm('确定清空待报单暂存栏吗？')) return;
    setClearing(true);
    try {
      const res = await api<{ staging: StagingData }>('/api/staging', { method: 'DELETE' });
      setStaging(res.staging);
      toast.success('暂存栏已清空');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setClearing(false);
    }
  };

  const openQuoteModal = () => {
    if (!staging || staging.items.length === 0) return;
    setCustomerId((prev) => prev || (customers[0] ? String(customers[0].id) : ''));
    setTitle('');
    setQuoteOpen(true);
  };

  const handleCreateQuote = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!customerId) {
      toast.error('请选择客户');
      return;
    }
    setCreating(true);
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/staging/to-quote', {
        method: 'POST',
        body: { customerId: Number(customerId), title: title.trim() },
      });
      toast.success('已生成商业报价单草稿 ' + res.quote.quoteNo);
      setQuoteOpen(false);
      navigate('/quotes/' + res.quote.id);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  if (!canUseStaging) {
    return (
      <div className="space-y-6">
        <PageHeader
          eyebrow="报价管理"
          title="配单暂存栏 · 配单算柜"
          description="从产品目录加入意向商品，集中调整数量，实时对比 20GP / 40GP / 40HQ 的总包装数、CBM 与毛重，再一键生成商业报价单。"
        />
        <div className="rounded-2xl border border-amber-200 bg-amber-50/80 px-5 py-4 text-sm leading-6 text-amber-800">
          当前角色没有配单暂存栏权限。
        </div>
      </div>
    );
  }

  if (loading) return <LoadingBlock label="加载配单暂存栏…" />;
  if (error || !staging) {
    return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error ?? '加载失败'}</div>;
  }

  const items = staging.items;
  const selectedCustomer = customers.find((c) => String(c.id) === customerId);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="报价管理"
        title="配单暂存栏 · 配单算柜"
        description="从产品目录把意向商品加入待报单，集中调整数量并实时对比 20GP / 40GP / 40HQ 的总包装数、体积（CBM）与毛重；确认后一键生成商业报价单草稿。"
        actions={
          <>
            <Button variant="outline" onClick={() => void clearAll()} disabled={items.length === 0 || clearing}>
              {clearing ? <Spinner /> : <Trash2 size={14} />}
              清空暂存栏
            </Button>
            <Button onClick={openQuoteModal} disabled={items.length === 0 || customers.length === 0}>
              <ShoppingCart size={15} />
              生成商业报价单
            </Button>
          </>
        }
      />

      <div className={cn('grid gap-6', 'xl:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)]')}>
        {/* 左：产品目录 */}
        <section className="rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">产品目录</h2>
              <p className="mt-0.5 text-xs text-slate-400">点击「加入待报单」把商品放入右侧暂存栏，可重复点击累加数量</p>
            </div>
            <Badge tone="gray">{activeProducts.length} 个在售 SKU</Badge>
          </div>
          <div className="border-b border-slate-100 px-5 py-3">
            <div className="relative">
              <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <Input className="pl-9" placeholder="搜索 SKU / 中英文品名 / 系列 / 功率" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
            </div>
          </div>
          {activeProducts.length === 0 ? (
            <div className="p-5">
              <EmptyState title="没有匹配的在售产品" description="换个关键词，或到「产品与底价」新增产品。" />
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {activeProducts.map((p) => {
                const staged = stagedByProduct.get(p.id);
                const meta = MODEL_META[p.packagingModel] ?? MODEL_META.carton_pack;
                const minCost = p.costTiers && p.costTiers.length > 0 ? Math.min(...p.costTiers.map((t) => t.unitPrice)) : null;
                const activeVariants = (p.variants ?? []).filter((variant) => variant.active);
                const selectedVariantId = variantChoice[p.id] ?? null;
                const selectedVariant = activeVariants.find((variant) => variant.id === selectedVariantId);
                return (
                  <li key={p.id} className="px-5 py-3.5 transition-colors hover:bg-slate-50/60">
                    <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium text-slate-800">{p.nameZh}</span>
                        <span className="font-mono text-[11px] font-medium text-blue-700">{p.sku}</span>
                        {staged ? <Badge tone="green">已选 {staged.count} 项 · 共 {staged.qty} {p.unit}</Badge> : null}
                        {activeVariants.length > 0 ? <Badge tone="blue">{activeVariants.length} 个启用变体</Badge> : null}
                      </div>
                      {p.nameEn ? <div className="mt-0.5 truncate text-[11px] text-slate-400">{p.nameEn}</div> : null}
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                        <span>{packagingSummaryOf(p)}</span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px]">
                        <span className={p.packagingVerified ? 'text-emerald-600' : 'text-amber-600'}>
                          {p.packagingVerified ? '✓ 包装已人工核对' : '包装未核对（建议先核对尺寸重量）'}
                        </span>
                        {canViewCost && minCost !== null ? (
                          <span className="text-slate-400">
                            底价 <b className="font-medium text-slate-600">¥{minCost.toFixed(2)}</b> 起
                          </span>
                        ) : canViewCost ? (
                          <span className="font-medium text-rose-500">未设底价，加入报价时会提示</span>
                        ) : null}
                      </div>
                    </div>
                    <Button size="sm" variant="outline" disabled={addingId === p.id} onClick={() => void addToStaging(p)}>
                      {addingId === p.id ? <Spinner /> : <Plus size={13} />}
                      加入待报单
                    </Button>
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
                          {activeVariants.map((variant) => (
                            <option key={variant.id} value={variant.id}>{variantOptionLabel(p, variant, canViewCost)}</option>
                          ))}
                        </Select>
                        {selectedVariant ? (
                          <span className="text-[11px] text-slate-500">
                            {canViewCost ? (selectedVariant.unitCost != null ? '独立底价 ¥' + selectedVariant.unitCost : '底价回退主产品阶梯') : ''}
                            {selectedVariant.defaultPrice != null ? (canViewCost ? ' · ' : '') + '参考 ' + (selectedVariant.defaultCurrency ? selectedVariant.defaultCurrency + ' ' : '') + selectedVariant.defaultPrice : ''}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* 右：暂存栏 + 柜型对比 */}
        <div className="space-y-5">
          <section className="rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">待报单配单暂存栏</h2>
                <p className="mt-0.5 text-xs text-slate-400">临时配单工作区，不会自动出现在正式报价里；确认后点右上角生成报价单</p>
              </div>
              <Badge tone={items.length > 0 ? 'blue' : 'gray'}>{items.length} 项 · 合计 {staging.totals.totalQty} 件</Badge>
            </div>

            {items.length === 0 ? (
              <div className="p-5">
                <EmptyState
                  title="暂存栏还是空的"
                  description="从左侧产品目录点击「加入待报单」，这里会实时算出每个 SKU 的包装件数、体积与毛重，并在下方对比三种标准柜型。"
                />
              </div>
            ) : (
              <>
                <ul className="divide-y divide-slate-100">
                  {items.map((item) => {
                    const meta = MODEL_META[item.packagingModel] ?? MODEL_META.carton_pack;
                    return (
                      <li key={item.id} className="px-5 py-3.5">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-sm font-medium text-slate-800">{item.nameZh}</span>
                              {item.variantId != null ? (
                                <Badge tone="blue" className="font-mono">变体 · {item.variantSku || item.sku}</Badge>
                              ) : (
                                <span className="font-mono text-[11px] text-blue-700">{item.sku}</span>
                              )}
                              <Badge tone={meta.tone}>{meta.label}</Badge>
                              {item.packagingVerified ? null : <Badge tone="amber">包装未核对</Badge>}
                            </div>
                            {item.variantId != null && Object.values(item.specs).filter(Boolean).length > 0 ? (
                              <div className="mt-1 truncate text-[11px] text-slate-500" title={Object.entries(item.specs).map(([key, value]) => key + ': ' + value).join(' · ')}>
                                {Object.values(item.specs).filter(Boolean).join(' · ')}
                              </div>
                            ) : null}
                            {item.packagingOk ? (
                              <div className="mt-1.5 text-xs text-slate-500">
                                <b className="font-semibold text-slate-700">{item.packageCount}</b> {item.packageUnit} ·{' '}
                                {formatNumber(item.volumeM3, 4)} m³ · {formatNumber(item.weightKg, 2)} kg
                              </div>
                            ) : (
                              <div className="mt-1.5 text-xs font-medium text-amber-700">
                                无法计算：{item.packagingError ?? '包装参数不完整'}（未计入下方合计）
                              </div>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void updateQty(item.id, item.qty - 1)}
                              disabled={item.qty <= 1 || updatingId === item.id}
                              aria-label="减少数量"
                              className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              <Minus size={13} />
                            </button>
                            <CommitNumberInput
                              value={item.qty}
                              disabled={updatingId === item.id}
                              ariaLabel="暂存数量"
                              className="w-[68px]"
                              onCommit={(n) => updateQty(item.id, n)}
                            />
                            <button
                              type="button"
                              onClick={() => void updateQty(item.id, item.qty + 1)}
                              disabled={updatingId === item.id}
                              aria-label="增加数量"
                              className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              <Plus size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => void removeItem(item.id)}
                              disabled={updatingId === item.id}
                              aria-label="移出暂存栏"
                              title="移出暂存栏"
                              className="ml-1 rounded-lg p-2 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40"
                            >
                              <Trash2 size={15} />
                            </button>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-slate-100 bg-slate-50/70 px-5 py-3.5 text-xs">
                  <span className="font-medium text-slate-700">配单合计</span>
                  <span>
                    总包装数 <b className="text-slate-900 tabular-nums">{staging.totals.totalPackages}</b>
                  </span>
                  <span>
                    总体积 <b className="text-slate-900 tabular-nums">{formatNumber(staging.totals.totalVolumeM3, 3)}</b> m³
                  </span>
                  <span>
                    总毛重 <b className="text-slate-900 tabular-nums">{formatNumber(staging.totals.totalWeightKg, 1)}</b> kg
                  </span>
                  {staging.totals.invalidCount > 0 ? (
                    <span className="font-medium text-amber-700">有 {staging.totals.invalidCount} 项包装参数缺失，未计入估算</span>
                  ) : null}
                </div>
              </>
            )}
          </section>

          {/* 标准柜型对比 */}
          <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
            <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">标准柜型对比</h2>
                <p className="mt-0.5 text-xs text-slate-400">按总 CBM 与总毛重双约束实时估算 · L1 参考值，实际以装柜为准</p>
              </div>
              <Badge tone="blue">20GP / 40GP / 40HQ / 45HQ</Badge>
            </div>
            {items.length === 0 ? (
              <p className="rounded-xl bg-slate-50 px-4 py-5 text-center text-xs text-slate-400">
                加入商品后，这里会并排显示三种标准柜型的所需柜数与利用率。
              </p>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                {staging.containers.map((c) => {
                  const bindingLabel =
                    c.bindingConstraint === 'volume' ? '体积先到上限' : c.bindingConstraint === 'weight' ? '重量先到上限' : '待加入商品';
                  return (
                    <div key={c.id} className="rounded-xl border border-slate-200/80 bg-slate-50/60 p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-baseline gap-1.5">
                          <span className="font-mono text-sm font-bold text-slate-900">{c.code}</span>
                          <span className="text-[10px] text-slate-400">
                            {c.usableVolumeM3}m³ / {(c.maxPayloadKg / 1000).toLocaleString('en-US')}t
                          </span>
                        </div>
                        <Badge tone={c.bindingConstraint === 'volume' ? 'blue' : c.bindingConstraint === 'weight' ? 'green' : 'gray'}>
                          {bindingLabel}
                        </Badge>
                      </div>
                      <div className="mt-2 flex items-baseline gap-1.5">
                        <span className="text-2xl font-bold tracking-tight text-slate-900 tabular-nums">{c.containersNeeded}</span>
                        <span className="text-xs text-slate-500">个 {c.code}</span>
                      </div>
                      <div className="mt-2.5 space-y-2">
                        <div>
                          <div className="flex items-center justify-between text-[11px] text-slate-500">
                            <span>容积利用率</span>
                            <span className="font-semibold tabular-nums text-slate-700">{formatNumber(c.volumeUtilizationPct, 2)}%</span>
                          </div>
                          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-200/80">
                            <div
                              className="h-full rounded-full bg-blue-500"
                              style={{ width: Math.max(0, Math.min(100, c.volumeUtilizationPct)) + '%' }}
                            />
                          </div>
                        </div>
                        <div>
                          <div className="flex items-center justify-between text-[11px] text-slate-500">
                            <span>载重利用率</span>
                            <span className="font-semibold tabular-nums text-slate-700">{formatNumber(c.weightUtilizationPct, 2)}%</span>
                          </div>
                          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-200/80">
                            <div
                              className="h-full rounded-full bg-emerald-500"
                              style={{ width: Math.max(0, Math.min(100, c.weightUtilizationPct)) + '%' }}
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* 生成商业报价单弹窗 */}
      <Modal
        open={quoteOpen}
        onClose={() => {
          if (!creating) setQuoteOpen(false);
        }}
        title="从暂存栏生成商业报价单"
        subtitle="生成的是可编辑的草稿：按客户默认币种与最新汇率折算，默认按成本加成 20%，可在报价编辑器继续调整。"
        size="md"
        footer={
          <>
            <Button variant="outline" disabled={creating} onClick={() => setQuoteOpen(false)}>
              取消
            </Button>
            <Button type="submit" form="staging-quote-form" disabled={creating || customers.length === 0 || items.length === 0}>
              {creating ? <Spinner /> : <ShoppingCart size={15} />}
              {creating ? '生成中…' : '生成报价单草稿'}
            </Button>
          </>
        }
      >
        <form id="staging-quote-form" className="space-y-4" onSubmit={handleCreateQuote}>
          <Field label="客户" required>
            <Select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name + (c.country ? ' · ' + c.country : '')}
                </option>
              ))}
            </Select>
            {customers.length === 0 ? <span className="mt-1.5 block text-[11px] text-amber-600">没有可选客户：需要客户查看权限且数据范围内存在客户。</span> : null}
          </Field>
          <Field label="报价标题（内部识别用，可稍后修改）">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：肯尼亚灌溉项目 · 首批配单" />
          </Field>
          <div className="rounded-xl bg-slate-50 px-4 py-3 text-xs leading-5 text-slate-500">
            将带入 {items.length} 项商品、合计 {staging.totals.totalQty} 件、{staging.totals.totalPackages} 个包装。
            {selectedCustomer ? (
              <span className="block text-slate-400">
                客户默认：{selectedCustomer.defaultCurrency} · {selectedCustomer.defaultTradeTerm} ·{' '}
                {selectedCustomer.language === 'zh' ? '中文' : 'English'}
              </span>
            ) : null}
            {staging.totals.invalidCount > 0 ? (
              <span className="mt-1 block font-medium text-amber-700">
                注意：有 {staging.totals.invalidCount} 项商品包装参数缺失，仍可生成报价单，但装柜试算会跳过这些行。
              </span>
            ) : null}
          </div>
        </form>
      </Modal>
    </div>
  );
}
