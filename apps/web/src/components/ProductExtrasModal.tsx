import { useEffect, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, Check, Pencil, Plus, Trash2, X } from 'lucide-react';
import { Badge, Button, Field, Input, LoadingBlock, Modal, Select, Spinner, cn } from './ui';
import { useToast } from './Toast';
import { api, errorMessage, type PriceHistoryRow, type Product, type ProductGalleryImage, type ProductVariant } from '../lib/api';

interface DriveImageOption { id: number; name: string; mimeType: string; sizeBytes: number }

const TABS = [
  { id: 'variants', label: 'SKU 规格变体' },
  { id: 'gallery', label: '多图图库' },
  { id: 'history', label: '供应商与调价历史' },
] as const;
type Tab = (typeof TABS)[number]['id'];

const CURRENCIES = ['', 'USD', 'EUR', 'GBP', 'JPY', 'CNY', 'AUD'];

function specsToText(specs: Record<string, string>): string {
  return Object.entries(specs).map(([k, v]) => k + '=' + v).join('; ');
}
function textToSpecs(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of text.split(/[;\n]/)) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) result[key] = value;
  }
  return result;
}
function numberText(value: number | null | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

function emptyVariantForm(unit = 'SET') {
  return { sku: '', nameZh: '', nameEn: '', unit, moq: '', unitCost: '', defaultPrice: '', defaultCurrency: '', specsText: '', active: true };
}

export function ProductExtrasModal({
  product,
  canManage,
  canCost,
  onClose,
}: {
  product: Product | null;
  canManage: boolean;
  canCost: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('variants');
  const [loading, setLoading] = useState(false);
  const [variants, setVariants] = useState<ProductVariant[]>([]);
  const [images, setImages] = useState<ProductGalleryImage[]>([]);
  const [driveImages, setDriveImages] = useState<DriveImageOption[]>([]);
  const [history, setHistory] = useState<PriceHistoryRow[]>([]);
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [vForm, setVForm] = useState(emptyVariantForm());
  const [driveFileId, setDriveFileId] = useState('');
  const [caption, setCaption] = useState('');
  const [editingCaptionId, setEditingCaptionId] = useState<number | null>(null);
  const [captionDraft, setCaptionDraft] = useState('');
  const [captionSaving, setCaptionSaving] = useState(false);
  const [movingImageId, setMovingImageId] = useState<number | null>(null);

  useEffect(() => {
    if (!product) return;
    setTab('variants');
    setEditingId(null);
    setVForm(emptyVariantForm(product.unit || 'SET'));
    setEditingCaptionId(null);
    setCaptionDraft('');
    setLoading(true);
    Promise.all([
      api<{ variants: ProductVariant[] }>('/api/products/' + product.id + '/variants'),
      api<{ images: ProductGalleryImage[] }>('/api/products/' + product.id + '/images'),
      canCost
        ? api<{ history: PriceHistoryRow[] }>('/api/products/' + product.id + '/price-history').catch(() => ({ history: [] as PriceHistoryRow[] }))
        : Promise.resolve({ history: [] as PriceHistoryRow[] }),
      canManage ? api<{ images: DriveImageOption[] }>('/api/products/drive-images') : Promise.resolve({ images: [] as DriveImageOption[] }),
    ])
      .then(([v, im, hi, dr]) => { setVariants(v.variants); setImages(im.images); setHistory(hi.history); setDriveImages(dr.images); })
      .catch((err) => toast.error(errorMessage(err)))
      .finally(() => setLoading(false));
  }, [product, canManage, canCost, toast]);

  if (!product) return null;
  const visibleTabs = canCost ? TABS : TABS.filter((item) => item.id !== 'history');

  const resetVariantForm = () => {
    setEditingId(null);
    setVForm(emptyVariantForm(product.unit || 'SET'));
  };

  const saveVariant = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!vForm.sku.trim()) { toast.error('请填写变体 SKU'); return; }
    const moq = vForm.moq.trim() === '' ? null : Number(vForm.moq);
    const unitCost = vForm.unitCost.trim() === '' ? null : Number(vForm.unitCost);
    const defaultPrice = vForm.defaultPrice.trim() === '' ? null : Number(vForm.defaultPrice);
    if (moq !== null && (!Number.isFinite(moq) || moq < 1)) { toast.error('起订量 MOQ 须为不小于 1 的数字'); return; }
    if (unitCost !== null && (!Number.isFinite(unitCost) || unitCost < 0)) { toast.error('采购底价须为不小于 0 的数字'); return; }
    if (defaultPrice !== null && (!Number.isFinite(defaultPrice) || defaultPrice < 0)) { toast.error('参考售价须为不小于 0 的数字'); return; }
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        sku: vForm.sku.trim(),
        nameZh: vForm.nameZh.trim(),
        nameEn: vForm.nameEn.trim(),
        unit: vForm.unit.trim() || 'SET',
        specs: textToSpecs(vForm.specsText),
        moq,
        defaultPrice,
        defaultCurrency: vForm.defaultCurrency || null,
        active: vForm.active,
      };
      if (canCost) body.unitCost = unitCost;
      if (editingId) {
        const res = await api<{ variant: ProductVariant }>('/api/products/' + product.id + '/variants/' + editingId, { method: 'PUT', body });
        setVariants((prev) => prev.map((v) => (v.id === editingId ? res.variant : v)));
        toast.success('规格变体已更新');
      } else {
        const res = await api<{ variant: ProductVariant }>('/api/products/' + product.id + '/variants', { method: 'POST', body });
        setVariants((prev) => [...prev, res.variant]);
        toast.success('规格变体已新增');
      }
      resetVariantForm();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const editVariant = (v: ProductVariant) => {
    setEditingId(v.id);
    setVForm({
      sku: v.sku,
      nameZh: v.nameZh,
      nameEn: v.nameEn,
      unit: v.unit,
      moq: numberText(v.moq),
      unitCost: numberText(v.unitCost),
      defaultPrice: numberText(v.defaultPrice),
      defaultCurrency: v.defaultCurrency ?? '',
      specsText: specsToText(v.specs),
      active: v.active,
    });
  };

  const removeVariant = async (v: ProductVariant) => {
    if (!window.confirm('删除规格变体「' + v.sku + '」？')) return;
    try {
      const res = await api<{ ok: boolean; deactivated?: boolean; softDeleted?: boolean; deleted?: boolean }>('/api/products/' + product.id + '/variants/' + v.id, { method: 'DELETE' });
      if (res.softDeleted || res.deactivated) {
        setVariants((prev) => prev.map((item) => (item.id === v.id ? { ...item, active: false } : item)));
        if (editingId === v.id) resetVariantForm();
        toast.info('该变体已被历史报价引用，已自动停用（历史快照不受影响）');
      } else {
        setVariants((prev) => prev.filter((x) => x.id !== v.id));
        if (editingId === v.id) resetVariantForm();
        toast.success('规格变体已删除');
      }
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const addGalleryImage = async () => {
    const id = Number(driveFileId);
    if (!id) { toast.error('请选择云盘公共空间中的图片'); return; }
    setSaving(true);
    try {
      await api('/api/products/' + product.id + '/images', { method: 'POST', body: { driveFileId: id, caption: caption.trim() } });
      const res = await api<{ images: ProductGalleryImage[] }>('/api/products/' + product.id + '/images');
      setImages(res.images);
      setDriveFileId('');
      setCaption('');
      toast.success('图片已加入产品图库');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const removeGalleryImage = async (img: ProductGalleryImage) => {
    if (!window.confirm('从产品图库移除「' + img.name + '」？云盘原文件不会被删除。')) return;
    try {
      await api('/api/product-images/' + img.id, { method: 'DELETE' });
      setImages((prev) => prev.filter((x) => x.id !== img.id));
      if (editingCaptionId === img.id) setEditingCaptionId(null);
      toast.success('已从图库移除');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const startEditCaption = (img: ProductGalleryImage) => {
    setEditingCaptionId(img.id);
    setCaptionDraft(img.caption);
  };

  const saveCaption = async (img: ProductGalleryImage) => {
    const nextCaption = captionDraft.trim();
    if (nextCaption.length > 200) {
      toast.error('图注不能超过 200 字');
      return;
    }
    setCaptionSaving(true);
    try {
      const res = await api<{ image: ProductGalleryImage | null; images: ProductGalleryImage[] }>('/api/product-images/' + img.id, {
        method: 'PUT',
        body: { caption: nextCaption },
      });
      setImages(res.images);
      setEditingCaptionId(null);
      setCaptionDraft('');
      toast.success('图片图注已更新');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setCaptionSaving(false);
    }
  };

  const moveGalleryImage = async (img: ProductGalleryImage, direction: 'up' | 'down') => {
    setMovingImageId(img.id);
    try {
      const res = await api<{ image: ProductGalleryImage | null; images: ProductGalleryImage[] }>('/api/product-images/' + img.id, {
        method: 'PUT',
        body: { direction },
      });
      setImages(res.images);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setMovingImageId(null);
    }
  };

  return (
    <Modal open onClose={onClose} title={'产品资料 · ' + product.sku} subtitle={product.nameZh + (product.nameEn ? ' / ' + product.nameEn : '')} size="2xl" footer={<Button onClick={onClose}>完成</Button>}>
      <div className="mb-4 flex flex-wrap gap-1 rounded-xl border border-slate-200 bg-slate-50 p-1">
        {visibleTabs.map((t) => (
          <button key={t.id} type="button" onClick={() => setTab(t.id)} className={cn('rounded-lg px-3.5 py-1.5 text-xs font-medium transition', tab === t.id ? 'bg-white text-blue-700 shadow-sm ring-1 ring-slate-200' : 'text-slate-500 hover:text-slate-800')}>{t.label}</button>
        ))}
      </div>

      {loading ? <LoadingBlock label="加载产品资料…" /> : tab === 'variants' ? (
        <div className="space-y-4">
          {canManage ? (
            <form onSubmit={(e) => void saveVariant(e)} className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
              <div className="flex items-center justify-between text-xs font-semibold text-slate-700">{editingId ? '编辑规格变体' : '新增规格变体'}{editingId ? <button type="button" className="text-slate-400 hover:text-slate-700" onClick={resetVariantForm}>取消编辑</button> : null}</div>
              <div className="grid gap-3 sm:grid-cols-4">
                <Field label="变体 SKU" required><Input required maxLength={80} className="bg-white" placeholder={product.sku + '-A'} value={vForm.sku} onChange={(e) => setVForm((p) => ({ ...p, sku: e.target.value }))} /></Field>
                <Field label="中文名称"><Input maxLength={200} className="bg-white" value={vForm.nameZh} onChange={(e) => setVForm((p) => ({ ...p, nameZh: e.target.value }))} /></Field>
                <Field label="英文名称"><Input maxLength={200} className="bg-white" value={vForm.nameEn} onChange={(e) => setVForm((p) => ({ ...p, nameEn: e.target.value }))} /></Field>
                <Field label="单位"><Input maxLength={20} className="bg-white" value={vForm.unit} onChange={(e) => setVForm((p) => ({ ...p, unit: e.target.value }))} /></Field>
              </div>
              <div className="grid gap-3 sm:grid-cols-4">
                <Field label="起订量 MOQ"><Input type="number" min={1} step={1} className="bg-white tabular-nums" placeholder="沿用主产品" value={vForm.moq} onChange={(e) => setVForm((p) => ({ ...p, moq: e.target.value }))} /></Field>
                {canCost ? <Field label="采购底价 (CNY)"><Input type="number" min={0} step={0.01} className="bg-white tabular-nums" placeholder="空=回退阶梯底价" value={vForm.unitCost} onChange={(e) => setVForm((p) => ({ ...p, unitCost: e.target.value }))} /></Field> : null}
                <Field label="参考售价"><Input type="number" min={0} step={0.01} className="bg-white tabular-nums" placeholder="选填" value={vForm.defaultPrice} onChange={(e) => setVForm((p) => ({ ...p, defaultPrice: e.target.value }))} /></Field>
                <Field label="参考币种" hint="仅与报价单币种一致时自动带入"><Select className="bg-white" value={vForm.defaultCurrency} onChange={(e) => setVForm((p) => ({ ...p, defaultCurrency: e.target.value }))}>{CURRENCIES.map((currency) => <option key={currency || 'none'} value={currency}>{currency || '不指定'}</option>)}</Select></Field>
              </div>
              <Field label="规格差异" hint="格式：key=value; key2=value2，例如 voltage=220V; plug=EU"><Input className="bg-white" placeholder="voltage=220V; plug=EU" value={vForm.specsText} onChange={(e) => setVForm((p) => ({ ...p, specsText: e.target.value }))} /></Field>
              <div className="flex items-center justify-between">
                <label className="flex items-center gap-2 text-xs text-slate-600"><input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={vForm.active} onChange={(e) => setVForm((p) => ({ ...p, active: e.target.checked }))} />启用</label>
                <Button type="submit" size="sm" disabled={saving}>{saving ? <Spinner /> : <Plus size={14} />}{editingId ? '保存修改' : '新增变体'}</Button>
              </div>
            </form>
          ) : null}
          {variants.length === 0 ? <div className="rounded-xl border border-dashed border-slate-200 px-4 py-8 text-center text-xs text-slate-400">还没有 SKU 规格变体。</div> : (
            <div className="overflow-x-auto rounded-xl border border-slate-200">
              <table className="w-full min-w-[760px] text-left text-xs">
                <thead className="bg-slate-50 text-[11px] text-slate-400">
                  <tr>
                    <th className="px-3 py-2">变体 SKU</th>
                    <th className="px-3 py-2">名称</th>
                    <th className="px-3 py-2">规格差异</th>
                    <th className="px-3 py-2 text-right">MOQ</th>
                    {canCost ? <th className="px-3 py-2 text-right">采购底价 (CNY)</th> : null}
                    <th className="px-3 py-2 text-right">参考售价</th>
                    <th className="px-3 py-2">状态</th>
                    {canManage ? <th className="px-3 py-2 text-right">操作</th> : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {variants.map((v) => (
                    <tr key={v.id} className={cn(!v.active && 'bg-slate-50/60 text-slate-400')}>
                      <td className="max-w-[200px] px-3 py-2.5 font-mono text-blue-700"><span className="block truncate" title={v.sku}>{v.sku}</span></td>
                      <td className="px-3 py-2.5 text-slate-700"><span className="block max-w-[180px] truncate" title={v.nameZh || v.nameEn}>{v.nameZh || v.nameEn || '—'}</span></td>
                      <td className="px-3 py-2.5 text-slate-500"><span className="block max-w-[200px] truncate" title={Object.entries(v.specs).map(([k, val]) => k + '=' + val).join(' · ')}>{Object.entries(v.specs).map(([k, val]) => k + '=' + val).join(' · ') || '—'}</span></td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{v.moq ?? '—'}</td>
                      {canCost ? <td className="px-3 py-2.5 text-right font-medium tabular-nums">{v.unitCost != null ? '¥' + v.unitCost.toFixed(2) : '—'}</td> : null}
                      <td className="px-3 py-2.5 text-right tabular-nums">{v.defaultPrice != null ? (v.defaultCurrency ? v.defaultCurrency + ' ' : '') + v.defaultPrice : '—'}</td>
                      <td className="px-3 py-2.5"><Badge tone={v.active ? 'green' : 'gray'}>{v.active ? '启用' : '停用'}</Badge></td>
                      {canManage ? <td className="px-3 py-2.5"><div className="flex justify-end gap-1"><Button variant="ghost" size="sm" onClick={() => editVariant(v)}>编辑</Button><Button variant="danger" size="sm" onClick={() => void removeVariant(v)} aria-label={'删除变体 ' + v.sku}><Trash2 size={12} /></Button></div></td> : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-[11px] leading-5 text-slate-400">规格变体可在报价编辑器与配单暂存栏直接选择；未填独立底价时回退主产品阶梯底价，空值规格会从合并结果中剔除。</p>
        </div>
      ) : tab === 'gallery' ? (
        <div className="space-y-4">
          {canManage ? (
            <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[220px] flex-1"><div className="mb-1 text-[11px] font-medium text-slate-600">从企业云盘公共空间选择图片</div><Select className="bg-white" value={driveFileId} onChange={(e) => setDriveFileId(e.target.value)}><option value="">{driveImages.length === 0 ? '公共空间暂无图片，请先到企业云盘上传' : '请选择图片'}</option>{driveImages.map((im) => <option key={im.id} value={im.id}>{im.name}</option>)}</Select></div>
                <div className="min-w-[180px] flex-1"><div className="mb-1 text-[11px] font-medium text-slate-600">图片说明（选填）</div><Input maxLength={200} className="bg-white" placeholder="如：正面实拍 / 细节图" value={caption} onChange={(e) => setCaption(e.target.value)} /></div>
                <Button onClick={() => void addGalleryImage()} disabled={saving || !driveFileId}>{saving ? <Spinner /> : <Plus size={14} />}加入图库</Button>
              </div>
              <p className="text-[11px] leading-5 text-slate-500">规格书「多图展示」模式将按以下顺序取前 3 张图库图（若产品无主图，则第 1 张图库图自动作为主图，共最多 4 张）。</p>
            </div>
          ) : null}
          {images.length === 0 ? <div className="rounded-xl border border-dashed border-slate-200 px-4 py-8 text-center text-xs text-slate-400">还没有图库图片。{canManage ? '可先在「企业云盘」公共空间上传产品图片，再回到这里关联。' : ''}</div> : (
            <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {images.map((img, index) => {
                const editingCaption = editingCaptionId === img.id;
                const moving = movingImageId === img.id;
                return (
                  <div key={img.id} className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                    <div className="relative flex h-32 items-center justify-center bg-slate-50 p-2">
                      <img src={img.url} alt={img.caption || img.name} className="max-h-full max-w-full object-contain" />
                      <div className="absolute left-2 top-2 flex items-center gap-1">
                        <span className="rounded bg-slate-900/70 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">#{index + 1}</span>
                        {index < 3 ? <Badge tone="blue">入规格书</Badge> : null}
                      </div>
                    </div>
                    <div className="space-y-2 p-2.5">
                      {editingCaption ? (
                        <div className="flex items-center gap-1">
                          <Input
                            autoFocus
                            className="h-7 min-w-0 flex-1 px-2 text-xs"
                            maxLength={200}
                            value={captionDraft}
                            disabled={captionSaving}
                            onChange={(e) => setCaptionDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') { e.preventDefault(); void saveCaption(img); }
                              if (e.key === 'Escape') { setEditingCaptionId(null); setCaptionDraft(''); }
                            }}
                          />
                          <button type="button" disabled={captionSaving} onClick={() => void saveCaption(img)} className="rounded p-1 text-emerald-600 hover:bg-emerald-50 disabled:opacity-40" aria-label="保存图注">{captionSaving ? <Spinner /> : <Check size={13} />}</button>
                          <button type="button" disabled={captionSaving} onClick={() => { setEditingCaptionId(null); setCaptionDraft(''); }} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40" aria-label="取消编辑图注"><X size={13} /></button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-1">
                          <button type="button" onClick={() => canManage && startEditCaption(img)} className={cn('min-w-0 flex-1 truncate text-left text-xs', img.caption ? 'font-medium text-slate-700' : 'text-slate-400')} title={img.caption || img.name}>{img.caption || img.name}</button>
                          {canManage ? <button type="button" onClick={() => startEditCaption(img)} className="rounded p-1 text-slate-400 hover:bg-blue-50 hover:text-blue-600" aria-label="编辑图注" title="编辑图注"><Pencil size={12} /></button> : null}
                        </div>
                      )}
                      <div className="flex items-center justify-between gap-1">
                        <div className="flex items-center gap-1">
                          {canManage ? (
                            <>
                              <button type="button" disabled={index === 0 || moving} onClick={() => void moveGalleryImage(img, 'up')} className="flex h-7 w-7 items-center justify-center rounded border border-slate-200 text-slate-400 hover:border-blue-200 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-30" aria-label="上移" title="上移"><ArrowUp size={13} /></button>
                              <button type="button" disabled={index === images.length - 1 || moving} onClick={() => void moveGalleryImage(img, 'down')} className="flex h-7 w-7 items-center justify-center rounded border border-slate-200 text-slate-400 hover:border-blue-200 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-30" aria-label="下移" title="下移"><ArrowDown size={13} /></button>
                            </>
                          ) : null}
                        </div>
                        {canManage ? <button type="button" onClick={() => void removeGalleryImage(img)} className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600" title="移出图库" aria-label="移出图库"><Trash2 size={13} /></button> : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <p className="text-[11px] leading-5 text-slate-400">图库图片引用企业云盘公共空间文件，不会复制文件；从云盘彻底删除文件后，对应图库项会自动隐藏。</p>
        </div>
      ) : (
        <div className="space-y-3">
          {history.length === 0 ? <div className="rounded-xl border border-dashed border-slate-200 px-4 py-8 text-center text-xs text-slate-400">暂无采购底价记录。</div> : (
            <div className="overflow-hidden rounded-xl border border-slate-200">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-[11px] text-slate-400"><tr><th className="px-3 py-2">报价日期</th><th className="px-3 py-2">供应商</th><th className="px-3 py-2 text-right">起订量</th><th className="px-3 py-2 text-right">底价</th><th className="px-3 py-2">备注</th><th className="px-3 py-2">状态</th></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {history.map((h) => (
                    <tr key={h.id} className={cn(!h.active && 'bg-slate-50/60 text-slate-400')}>
                      <td className="px-3 py-2.5 whitespace-nowrap">{h.quoteDate}</td>
                      <td className="px-3 py-2.5">{h.supplierName || '未关联供应商'}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{h.minQty}</td>
                      <td className="px-3 py-2.5 text-right font-semibold tabular-nums">{h.currency} {h.unitPrice.toFixed(2)}</td>
                      <td className="max-w-[180px] truncate px-3 py-2.5">{h.remark || '—'}</td>
                      <td className="px-3 py-2.5"><Badge tone={h.active ? 'green' : 'gray'}>{h.active ? '当前' : '历史'}</Badge></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-[11px] leading-5 text-slate-400">每次在产品编辑中保存新的底价档位，旧档位会自动保留为「历史」；在编辑弹窗的底价档位里可选择对应供货工厂。仅有采购底价查看权限的成员可见此页。</p>
        </div>
      )}
    </Modal>
  );
}
