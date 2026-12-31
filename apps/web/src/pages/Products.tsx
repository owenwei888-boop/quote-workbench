import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Download, Layers, Pencil, Plus, Trash2, Upload } from 'lucide-react';
import { Badge, Button, EmptyState, Field, Input, LoadingBlock, Modal, PageHeader, Select, Spinner, Textarea } from '../components/ui';
import { useToast } from '../components/Toast';
import { ProductExtrasModal } from '../components/ProductExtrasModal';
import { api, errorMessage, type PackagingModel, type Product, type ProductCategory, type Supplier } from '../lib/api';
import { useAuth } from '../lib/auth';
import { localDate, type Tone } from '../lib/format';

const MODEL_META: Record<PackagingModel, { label: string; tone: Tone; hint: string }> = {
  carton_pack: { label: '纸箱装', tone: 'blue', hint: '标准外箱装运：填单箱装箱数、箱规与毛重' },
  multi_box: { label: '多箱装', tone: 'violet', hint: '一套成品拆成多个箱子（如主机箱 + 配件箱），按 SET 计' },
  pallet_stack: { label: '托盘堆叠', tone: 'amber', hint: '按托盘集装出运：填含托盘整体尺寸、每托件数与单托毛重' },
  roll_length: { label: '卷材长度', tone: 'green', hint: '布料/膜材/线缆等卷装：填幅宽、卷径、每卷长度与单卷毛重' },
};

interface TierForm {
  supplierId: string;
  minQty: string;
  unitPrice: string;
  quoteDate: string;
  remark: string;
}

interface BoxForm {
  name: string;
  lengthCm: string;
  widthCm: string;
  heightCm: string;
  grossWeightKg: string;
  qtyPerSet: string;
}

interface ProductFormState {
  sku: string;
  categoryId: string;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  series: string;
  powerSupply: string;
  outlet: string;
  power: string;
  specs: Record<string, string>;
  unit: string;
  hsCode: string;
  moq: string;
  packagingModel: PackagingModel;
  cartonLCm: string;
  cartonWCm: string;
  cartonHCm: string;
  pcsPerCarton: string;
  grossWeightKg: string;
  netWeightKg: string;
  maxLayers: string;
  boxes: BoxForm[];
  palletLengthCm: string;
  palletWidthCm: string;
  palletHeightCm: string;
  pcsPerPallet: string;
  rollLengthM: string;
  rollWidthCm: string;
  rollDiameterCm: string;
  pcsPerRoll: string;
  stackable: boolean;
  active: boolean;
  packagingVerified: boolean;
  costTiers: TierForm[];
}

function emptyBox(): BoxForm {
  return { name: '', lengthCm: '', widthCm: '', heightCm: '', grossWeightKg: '', qtyPerSet: '1' };
}

function blankForm(): ProductFormState {
  return {
    sku: '', categoryId: '', nameZh: '', nameEn: '', descZh: '', descEn: '',
    series: '', powerSupply: '', outlet: '', power: '',
    specs: {},
    unit: 'SET', hsCode: '', moq: '',
    packagingModel: 'carton_pack',
    cartonLCm: '', cartonWCm: '', cartonHCm: '', pcsPerCarton: '', grossWeightKg: '', netWeightKg: '', maxLayers: '',
    boxes: [],
    palletLengthCm: '', palletWidthCm: '', palletHeightCm: '', pcsPerPallet: '',
    rollLengthM: '', rollWidthCm: '', rollDiameterCm: '', pcsPerRoll: '1',
    stackable: true, active: true, packagingVerified: false,
    costTiers: [{ supplierId: '', minQty: '1', unitPrice: '', quoteDate: localDate(), remark: '' }],
  };
}

function str(value: number | null | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function productToForm(p: Product): ProductFormState {
  const pkg = p.packaging ?? {};
  const boxes = Array.isArray(pkg.boxes) ? (pkg.boxes as Record<string, unknown>[]) : [];
  const nonCartonGross = p.packagingModel !== 'carton_pack' ? str(num(pkg.grossWeightKg)) : '';
  return {
    sku: p.sku, categoryId: p.categoryId ? String(p.categoryId) : '', nameZh: p.nameZh, nameEn: p.nameEn, descZh: p.descZh, descEn: p.descEn,
    series: p.specs['series'] ?? '', powerSupply: p.specs['powerSupply'] ?? '', outlet: p.specs['outlet'] ?? '', power: p.specs['power'] ?? '',
    specs: Object.fromEntries(Object.entries(p.specs).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, String(v ?? '')])),
    unit: p.unit, hsCode: p.hsCode, moq: str(p.moq),
    packagingModel: p.packagingModel ?? 'carton_pack',
    cartonLCm: str(p.cartonLCm), cartonWCm: str(p.cartonWCm), cartonHCm: str(p.cartonHCm),
    pcsPerCarton: str(p.pcsPerCarton), grossWeightKg: p.packagingModel === 'carton_pack' ? str(p.grossWeightKg) : nonCartonGross,
    netWeightKg: str(p.netWeightKg), maxLayers: str(p.maxLayers),
    boxes: boxes.length > 0
      ? boxes.map((b) => ({
          name: String(b.name ?? ''),
          lengthCm: str(num(b.lengthCm)), widthCm: str(num(b.widthCm)), heightCm: str(num(b.heightCm)),
          grossWeightKg: str(num(b.grossWeightKg)), qtyPerSet: str(num(b.qtyPerSet) ?? 1),
        }))
      : [],
    palletLengthCm: str(num(pkg.palletLengthCm)), palletWidthCm: str(num(pkg.palletWidthCm)),
    palletHeightCm: str(num(pkg.palletHeightCm)), pcsPerPallet: str(num(pkg.pcsPerPallet)),
    rollLengthM: str(num(pkg.rollLengthM)), rollWidthCm: str(num(pkg.rollWidthCm)),
    rollDiameterCm: str(num(pkg.rollDiameterCm)), pcsPerRoll: str(num(pkg.pcsPerRoll) ?? 1),
    stackable: p.stackable, active: p.active, packagingVerified: p.packagingVerified ?? false,
    costTiers:
      p.costTiers && p.costTiers.length > 0
        ? p.costTiers.map((t) => ({ supplierId: t.supplierId ? String(t.supplierId) : '', minQty: String(t.minQty), unitPrice: String(t.unitPrice), quoteDate: t.quoteDate.slice(0, 10), remark: t.remark ?? '' }))
        : [{ supplierId: '', minQty: '1', unitPrice: '', quoteDate: localDate(), remark: '' }],
  };
}

function parseNullableNumber(text: string, label: string, opts: { positive?: boolean; integer?: boolean; allowZero?: boolean } = {}): number | null {
  if (text.trim() === '') return null;
  const n = Number(text);
  if (!Number.isFinite(n)) throw new Error(label + ' 必须是有效数字');
  if (n < 0) throw new Error(label + ' 不能为负数');
  if (opts.positive && n <= 0) throw new Error(label + ' 必须大于 0');
  if (!opts.allowZero && n === 0) throw new Error(label + ' 必须大于 0');
  if (opts.integer && !Number.isInteger(n)) throw new Error(label + ' 必须是整数');
  return n;
}

function packagingSummaryOf(p: Product): string {
  const pkg = p.packaging ?? {};
  if (p.packagingModel === 'multi_box') {
    const boxes = Array.isArray(pkg.boxes) ? (pkg.boxes as Record<string, unknown>[]) : [];
    if (boxes.length === 0) return '多箱装 · 尚未配置子箱';
    const perSet = boxes.reduce((sum, b) => sum + (num(b.qtyPerSet) ?? 1), 0);
    return '每套 ' + boxes.length + ' 种子箱（共 ' + perSet + ' 箱）';
  }
  if (p.packagingModel === 'pallet_stack') {
    const l = num(pkg.palletLengthCm); const w = num(pkg.palletWidthCm); const h = num(pkg.palletHeightCm);
    const pcs = num(pkg.pcsPerPallet); const gross = num(pkg.grossWeightKg);
    if (!l || !w || !h || !pcs || !gross) return '托盘堆叠 · 参数未填完整';
    return [l, w, h].join('×') + ' cm · ' + pcs + ' 件/托 · ' + gross + ' kg/托';
  }
  if (p.packagingModel === 'roll_length') {
    const d = num(pkg.rollDiameterCm); const w = num(pkg.rollWidthCm); const len = num(pkg.rollLengthM); const gross = num(pkg.grossWeightKg);
    if (!d || !w || !gross) return '卷材长度 · 参数未填完整';
    return 'Ø' + d + ' × ' + w + ' cm' + (len ? ' · ' + len + ' m/卷' : '') + ' · ' + gross + ' kg/卷';
  }
  if (p.cartonLCm && p.cartonWCm && p.cartonHCm && p.pcsPerCarton && p.grossWeightKg) {
    return [p.cartonLCm, p.cartonWCm, p.cartonHCm].join('×') + ' cm · ' + p.pcsPerCarton + ' 件/箱 · ' + p.grossWeightKg + ' kg';
  }
  return '';
}

export default function Products() {
  const { can } = useAuth();
  const canManageProducts = can('products.manage');
  const showCostTiers = canManageProducts || can('quotes.cost.view');
  const toast = useToast();
  const navigate = useNavigate();
  const [products, setProducts] = useState<Product[]>([]);
  const [categories, setCategories] = useState<ProductCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [keyword, setKeyword] = useState('');
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<Product | null>(null);
  const [form, setForm] = useState<ProductFormState>(blankForm);
  const [saving, setSaving] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [catOpen, setCatOpen] = useState(false);
  const [editingCat, setEditingCat] = useState<ProductCategory | null>(null);
  const [catForm, setCatForm] = useState({ name: '', nameEn: '', defaultPackagingModel: 'carton_pack' as PackagingModel, fieldsText: '' });
  const [savingCat, setSavingCat] = useState(false);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [extrasProduct, setExtrasProduct] = useState<Product | null>(null);
  const [importing, setImporting] = useState(false);
  const importRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    try {
      const [res, cats, sup] = await Promise.all([
        api<{ products: Product[] }>('/api/products'),
        api<{ categories: ProductCategory[] }>('/api/product-categories'),
        showCostTiers ? api<{ suppliers: Supplier[] }>('/api/suppliers?type=factory').catch(() => ({ suppliers: [] as Supplier[] })) : Promise.resolve({ suppliers: [] as Supplier[] }),
      ]);
      setProducts(res.products);
      setCategories(cats.categories);
      setSuppliers(sup.suppliers);
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [showCostTiers]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const k = keyword.trim().toLowerCase();
    if (!k) return products;
    return products.filter((p) => [p.sku, p.nameZh, p.nameEn, ...Object.values(p.specs)].join(' ').toLowerCase().includes(k));
  }, [products, keyword]);

  const openCreate = () => {
    setEditing(null);
    setForm(blankForm());
    setEditorOpen(true);
  };

  const openEdit = (p: Product) => {
    setEditing(p);
    setForm(productToForm(p));
    setEditorOpen(true);
  };

  const togglePackingVerified = async (product: Product) => {
    try {
      const res = await api<{ product: Product }>('/api/products/' + product.id + '/packing-verification', { method: 'POST', body: { verified: !product.packagingVerified } });
      setProducts((prev) => prev.map((item) => item.id === product.id ? res.product : item));
      toast.success(res.product.packagingVerified ? '已标记包装人工核对' : '已取消包装核对');
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const setField = <K extends keyof ProductFormState>(key: K, value: ProductFormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const setTier = (index: number, key: keyof TierForm, value: string) => {
    setForm((prev) => ({ ...prev, costTiers: prev.costTiers.map((t, i) => (i === index ? { ...t, [key]: value } : t)) }));
  };
  const addTier = () => setForm((prev) => ({ ...prev, costTiers: [...prev.costTiers, { supplierId: '', minQty: '', unitPrice: '', quoteDate: localDate(), remark: '' }] }));
  const removeTier = (index: number) => setForm((prev) => ({ ...prev, costTiers: prev.costTiers.filter((_, i) => i !== index) }));

  const setBox = (index: number, key: keyof BoxForm, value: string) => {
    setForm((prev) => ({ ...prev, boxes: prev.boxes.map((b, i) => (i === index ? { ...b, [key]: value } : b)) }));
  };
  const addBox = () => setForm((prev) => ({ ...prev, boxes: [...prev.boxes, emptyBox()] }));
  const removeBox = (index: number) => setForm((prev) => ({ ...prev, boxes: prev.boxes.filter((_, i) => i !== index) }));

  const activeCategory = categories.find((c) => String(c.id) === form.categoryId);

  const openCatCreate = () => {
    setEditingCat(null);
    setCatForm({ name: '', nameEn: '', defaultPackagingModel: 'carton_pack', fieldsText: 'series|系列|\npowerSupply|供电方式|\noutlet|出水口|\npower|功率|' });
  };

  const openCatEdit = (cat: ProductCategory) => {
    setEditingCat(cat);
    setCatForm({
      name: cat.name, nameEn: cat.nameEn, defaultPackagingModel: cat.defaultPackagingModel,
      fieldsText: cat.specFields.map((f) => [f.key, f.label, f.unit ?? ''].join('|')).join('\n'),
    });
  };

  const saveCategory = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingCat(true);
    try {
      const specFields = catForm.fieldsText.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
        const [key = '', label = '', unit = ''] = line.split('|').map((s) => s.trim());
        return { key, label: label || key, unit };
      });
      const body = { name: catForm.name.trim(), nameEn: catForm.nameEn.trim(), defaultPackagingModel: catForm.defaultPackagingModel, specFields };
      if (editingCat) await api('/api/product-categories/' + editingCat.id, { method: 'PUT', body });
      else await api('/api/product-categories', { method: 'POST', body });
      toast.success(editingCat ? '品类模板已更新' : '品类模板已创建');
      setEditingCat(null);
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingCat(false);
    }
  };

  const removeCategory = async (cat: ProductCategory) => {
    if (!window.confirm('确定删除品类「' + cat.name + '」吗？')) return;
    try {
      await api('/api/product-categories/' + cat.id, { method: 'DELETE' });
      toast.success('品类模板已删除');
      if (editingCat?.id === cat.id) setEditingCat(null);
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const uploadProductImage = async (file: File) => {
    if (!editing) return;
    setUploadingImage(true);
    try {
      const fd = new FormData();
      fd.set('file', file);
      const res = await api<{ imagePath: string }>('/api/products/' + editing.id + '/image', { method: 'POST', body: fd });
      setEditing({ ...editing, imagePath: res.imagePath });
      toast.success('产品图片已更新');
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setUploadingImage(false);
    }
  };

  const removeProductImage = async () => {
    if (!editing?.imagePath) return;
    try {
      await api('/api/products/' + editing.id + '/image', { method: 'DELETE' });
      setEditing({ ...editing, imagePath: null });
      toast.success('产品图片已移除');
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const importCsv = async (file: File) => {
    setImporting(true);
    try {
      const fd = new FormData();
      fd.set('file', file);
      const res = await api<{ total: number; created: number; updated: number; failed: number; errors: { row: number; sku: string; message: string }[] }>('/api/products/import', { method: 'POST', body: fd });
      if (res.failed > 0) {
        const detail = res.errors.slice(0, 3).map((e) => '第 ' + e.row + ' 行' + (e.sku ? '（' + e.sku + '）' : '') + '：' + e.message).join('；');
        toast.error('导入完成：新增 ' + res.created + '，更新 ' + res.updated + '，失败 ' + res.failed + '。' + detail);
      } else {
        toast.success('CSV 导入完成：新增 ' + res.created + '，更新 ' + res.updated);
      }
      await load();
    } catch (err) { toast.error(errorMessage(err)); } finally { setImporting(false); }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    try {
      const costTiers: { supplierId: number | null; minQty: number; unitPrice: number; quoteDate: string; remark: string }[] = [];
      form.costTiers.forEach((tier, index) => {
        if (!tier.minQty.trim() && !tier.unitPrice.trim() && !tier.remark.trim()) return;
        const minQty = parseNullableNumber(tier.minQty, '第 ' + (index + 1) + ' 档起订量', { positive: true });
        const unitPrice = parseNullableNumber(tier.unitPrice, '第 ' + (index + 1) + ' 档底价', { allowZero: true });
        if (minQty === null || unitPrice === null) throw new Error('请填写第 ' + (index + 1) + ' 档的起订量与底价');
        if (!tier.quoteDate) throw new Error('请选择第 ' + (index + 1) + ' 档的报价日期');
        costTiers.push({ supplierId: tier.supplierId ? Number(tier.supplierId) : null, minQty, unitPrice, quoteDate: tier.quoteDate, remark: tier.remark.trim() });
      });

      const model = form.packagingModel;
      let packaging: Record<string, unknown> = {};
      if (model === 'multi_box') {
        if (form.boxes.length === 0) throw new Error('多箱装至少需要添加一个子箱');
        packaging = {
          boxes: form.boxes.map((b, i) => {
            const label = b.name.trim() || '子箱 ' + (i + 1);
            const lengthCm = parseNullableNumber(b.lengthCm, label + ' 长', { positive: true });
            const widthCm = parseNullableNumber(b.widthCm, label + ' 宽', { positive: true });
            const heightCm = parseNullableNumber(b.heightCm, label + ' 高', { positive: true });
            const grossWeightKg = parseNullableNumber(b.grossWeightKg, label + ' 毛重', { positive: true });
            const qtyPerSet = parseNullableNumber(b.qtyPerSet || '1', label + ' 每套数量', { positive: true, integer: true });
            if (lengthCm === null || widthCm === null || heightCm === null || grossWeightKg === null || qtyPerSet === null) {
              throw new Error('请完整填写' + label + '的尺寸、毛重与每套数量');
            }
            return { name: b.name.trim(), lengthCm, widthCm, heightCm, grossWeightKg, qtyPerSet };
          }),
        };
      } else if (model === 'pallet_stack') {
        packaging = {
          palletLengthCm: parseNullableNumber(form.palletLengthCm, '托盘长', { positive: true }),
          palletWidthCm: parseNullableNumber(form.palletWidthCm, '托盘宽', { positive: true }),
          palletHeightCm: parseNullableNumber(form.palletHeightCm, '托盘高', { positive: true }),
          pcsPerPallet: parseNullableNumber(form.pcsPerPallet, '每托件数', { positive: true }),
          grossWeightKg: parseNullableNumber(form.grossWeightKg, '单托毛重', { positive: true }),
        };
      } else if (model === 'roll_length') {
        packaging = {
          rollLengthM: parseNullableNumber(form.rollLengthM, '单卷长度', { positive: true }),
          rollWidthCm: parseNullableNumber(form.rollWidthCm, '卷宽', { positive: true }),
          rollDiameterCm: parseNullableNumber(form.rollDiameterCm, '卷径', { positive: true }),
          pcsPerRoll: parseNullableNumber(form.pcsPerRoll || '1', '每卷件数', { positive: true }),
          grossWeightKg: parseNullableNumber(form.grossWeightKg, '单卷毛重', { positive: true }),
        };
      }

      const payload = {
        sku: form.sku.trim(),
        categoryId: form.categoryId ? Number(form.categoryId) : null,
        nameZh: form.nameZh.trim(),
        nameEn: form.nameEn.trim(),
        descZh: form.descZh.trim(),
        descEn: form.descEn.trim(),
        specs: activeCategory
          ? Object.fromEntries(activeCategory.specFields.map((f) => [f.key, (form.specs[f.key] ?? '').trim()]).filter(([, v]) => v !== ''))
          : { series: form.series.trim(), powerSupply: form.powerSupply.trim(), outlet: form.outlet.trim(), power: form.power.trim() },
        unit: form.unit.trim() || 'SET',
        hsCode: form.hsCode.trim(),
        moq: parseNullableNumber(form.moq, 'MOQ', { allowZero: true }),
        cartonLCm: model === 'carton_pack' ? parseNullableNumber(form.cartonLCm, '箱长', { positive: true }) : null,
        cartonWCm: model === 'carton_pack' ? parseNullableNumber(form.cartonWCm, '箱宽', { positive: true }) : null,
        cartonHCm: model === 'carton_pack' ? parseNullableNumber(form.cartonHCm, '箱高', { positive: true }) : null,
        pcsPerCarton: model === 'carton_pack' ? parseNullableNumber(form.pcsPerCarton, '每箱件数', { positive: true }) : null,
        grossWeightKg: model === 'carton_pack' ? parseNullableNumber(form.grossWeightKg, '单箱毛重', { positive: true }) : null,
        netWeightKg: model === 'carton_pack' ? parseNullableNumber(form.netWeightKg, '单箱净重', { positive: true }) : null,
        packagingModel: model,
        packaging,
        packagingVerified: form.packagingVerified,
        maxLayers: model === 'carton_pack' ? parseNullableNumber(form.maxLayers, '最大堆叠层数', { positive: true, integer: true }) : null,
        stackable: form.stackable,
        active: form.active,
        costTiers,
      };

      if (editing) {
        await api('/api/products/' + editing.id, { method: 'PUT', body: payload });
        toast.success(form.packagingVerified ? '产品已更新（包装已人工核对）' : '产品已更新');
      } else {
        await api('/api/products', { method: 'POST', body: payload });
        toast.success('产品已创建');
      }
      setEditorOpen(false);
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const modelMeta = MODEL_META[form.packagingModel];
  const isCarton = form.packagingModel === 'carton_pack';

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="产品档案"
        title="产品与底价"
        description="产品档案同时决定报价底价与配单算柜：支持纸箱装、多箱装、托盘堆叠、卷材长度四种包装模型，核对后的包装数据用于暂存栏与报价装柜试算。"
        actions={
          <>
            <Button variant="outline" onClick={() => navigate('/datasheets')}>规格书工作台</Button>
            <a href="/api/products/export" className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50"><Download size={15} />导出 CSV</a>
            {canManageProducts ? (
              <>
                <input ref={importRef} type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void importCsv(f); }} />
                <Button variant="outline" disabled={importing} onClick={() => importRef.current?.click()}>{importing ? <Spinner /> : <Upload size={15} />}{importing ? '导入中…' : '导入 CSV'}</Button>
                <Button variant="outline" onClick={() => { setCatOpen(true); setEditingCat(null); openCatCreate(); }}>品类模板</Button>
                <Button onClick={openCreate}><Plus size={16} />新增产品</Button>
              </>
            ) : <Badge tone="amber">只读视图</Badge>}
          </>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Input className="max-w-xs" placeholder="搜索 SKU / 品名 / 系列 / 功率" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
        <span className="text-xs text-slate-400">共 {filtered.length} / {products.length} 个产品</span>
      </div>

      {loading ? (
        <LoadingBlock />
      ) : loadError ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{loadError}</div>
      ) : filtered.length === 0 ? (
        <EmptyState
          title={keyword ? '没有匹配的产品' : '还没有产品档案'}
          description={keyword ? '换个关键词试试。' : '新增第一个产品，填好包装与底价档位，就可以加入待报单或直接报价。'}
                  action={canManageProducts && !keyword ? <Button size="sm" onClick={openCreate}><Plus size={14} />新增产品</Button> : undefined}
        />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[920px] text-left text-sm">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/60 text-[11px] font-medium text-slate-400">
                  <th className="px-5 py-3">SKU / 产品</th>
                  <th className="px-4 py-3">规格参数</th>
                  <th className="px-4 py-3">包装模型与参数</th>
                  {showCostTiers ? <th className="px-4 py-3">采购底价档位（CNY）</th> : null}
                  <th className="px-5 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((p) => {
                  const meta = MODEL_META[p.packagingModel] ?? MODEL_META.carton_pack;
                  const summary = packagingSummaryOf(p);
                  const cat = categories.find((c) => c.id === p.categoryId);
                  const specBits = cat
                    ? cat.specFields.map((f) => (p.specs[f.key] ? f.label + ' ' + p.specs[f.key] + (f.unit ? ' ' + f.unit : '') : '')).filter(Boolean)
                    : Object.values(p.specs).filter(Boolean);
                  return (
                    <tr key={p.id} className="align-top transition-colors hover:bg-slate-50/50">
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-2">
                          {p.imagePath ? <img src={'/uploads/products/' + p.imagePath} alt={p.nameZh} className="h-10 w-10 shrink-0 rounded-lg border border-slate-100 bg-slate-50 object-contain" /> : null}
                          <span className="font-mono text-xs font-semibold text-blue-700">{p.sku}</span>
                          {!p.active ? <Badge tone="gray">已停用</Badge> : null}
                        </div>
                        <div className="mt-1 font-medium text-slate-800">{p.nameZh}</div>
                        {p.nameEn ? <div className="mt-0.5 text-xs leading-5 text-slate-400">{p.nameEn}</div> : null}
                        {cat ? <div className="mt-1 text-[10px] text-blue-600">品类：{cat.name}</div> : null}
                      </td>
                      <td className="px-4 py-3.5">
                        {specBits.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {specBits.map((bit) => <span key={bit} className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600">{bit}</span>)}
                          </div>
                        ) : <span className="text-xs text-slate-300">—</span>}
                        <div className="mt-1.5 text-[11px] text-slate-400">单位：{p.unit}</div>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={meta.tone}>{meta.label}</Badge>
                          {p.packagingVerified ? <Badge tone="green">已核对</Badge> : <Badge tone="amber">待核对</Badge>}
                        </div>
                        <div className="mt-1.5 text-[12px] leading-5 text-slate-600">
                          {summary || <span className="text-amber-600">参数未填完整（算柜将跳过）</span>}
                        </div>
                      </td>
                          {showCostTiers ? (
                        <td className="px-4 py-3.5">
                          {p.costTiers && p.costTiers.length > 0 ? (
                            <div className="space-y-1">
                              {p.costTiers.map((t, i) => (
                                <div key={t.id ?? i} className="flex items-center gap-2 text-xs whitespace-nowrap">
                                  <span className="w-16 text-slate-400">≥ {t.minQty} 件</span>
                                  <span className="font-semibold text-slate-800 tabular-nums">¥{t.unitPrice.toFixed(2)}</span>
                                  <span className="text-[11px] text-slate-400">{t.quoteDate}</span>
                                </div>
                              ))}
                            </div>
                          ) : <Badge tone="red">未设底价 · 无法自动算价</Badge>}
                        </td>
                      ) : null}
                        <td className="px-5 py-3.5 text-right">
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            <Button variant="ghost" size="sm" onClick={() => setExtrasProduct(p)}><Layers size={13} />资料 / 变体</Button>
                            {canManageProducts ? <Button variant="outline" size="sm" onClick={() => void togglePackingVerified(p)}>{p.packagingVerified ? '取消核对' : '标记已核对'}</Button> : null}
                            {canManageProducts ? <Button variant="outline" size="sm" onClick={() => openEdit(p)}><Pencil size={13} />编辑</Button> : null}
                          </div>
                        </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <Modal
        open={editorOpen}
        onClose={() => { if (!saving) setEditorOpen(false); }}
        title={editing ? '编辑产品 · ' + editing.sku : '新增产品'}
        subtitle="保存后即可在配单暂存栏或报价单中使用；包装数据变更后需要重新勾选「已人工核对」。"
        size="3xl"
        footer={
          <>
            <Button variant="outline" disabled={saving} onClick={() => setEditorOpen(false)}>取消</Button>
            <Button type="submit" form="product-form" disabled={saving}>{saving ? <Spinner /> : null}{saving ? '保存中…' : '保存产品'}</Button>
          </>
        }
      >
        <form id="product-form" className="space-y-6" onSubmit={handleSubmit}>
          <section>
            <h3 className="mb-3 text-xs font-semibold tracking-wider text-slate-400">基本信息</h3>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Field label="SKU" required><Input value={form.sku} onChange={(e) => setField('sku', e.target.value)} placeholder="如 3SP1.8-65-D24" /></Field>
              <Field label="产品品类" hint="选择品类后使用其动态规格字段">
                <select
                  className="h-9 w-full rounded-lg border border-slate-200/90 bg-white/90 px-3 text-sm text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
                  value={form.categoryId}
                  onChange={(e) => {
                    const cid = e.target.value;
                    const cat = categories.find((c) => String(c.id) === cid);
                    setForm((p) => ({ ...p, categoryId: cid, ...(cat ? { packagingModel: cat.defaultPackagingModel } : {}) }));
                  }}
                >
                  <option value="">未分类（使用默认 4 项规格）</option>
                  {categories.map((c) => <option key={c.id} value={c.id}>{c.name}{c.nameEn ? ' / ' + c.nameEn : ''}</option>)}
                </select>
              </Field>
              <Field label="中文品名" required><Input value={form.nameZh} onChange={(e) => setField('nameZh', e.target.value)} placeholder="3寸直流螺杆太阳能深潜泵 210W" /></Field>
              <Field label="英文品名"><Input value={form.nameEn} onChange={(e) => setField('nameEn', e.target.value)} placeholder="3-inch DC Screw Solar Submersible Pump" /></Field>
              <Field label="单位"><Input value={form.unit} onChange={(e) => setField('unit', e.target.value)} placeholder="SET / PCS / ROLL" /></Field>
              <Field label="HS Code"><Input value={form.hsCode} onChange={(e) => setField('hsCode', e.target.value)} placeholder="8413709990" /></Field>
              <Field label="MOQ（最小起订量）"><Input type="number" min={0} step="any" value={form.moq} onChange={(e) => setField('moq', e.target.value)} placeholder="1" /></Field>
              <Field label="中文描述" className="sm:col-span-2 lg:col-span-3"><Textarea rows={2} value={form.descZh} onChange={(e) => setField('descZh', e.target.value)} /></Field>
              <Field label="英文描述" className="sm:col-span-2 lg:col-span-3"><Textarea rows={2} value={form.descEn} onChange={(e) => setField('descEn', e.target.value)} /></Field>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-4 rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              {editing?.imagePath ? <img src={'/uploads/products/' + editing.imagePath} alt="产品图片" className="h-24 w-24 rounded-lg border border-slate-200 bg-white object-contain" /> : <div className="flex h-24 w-24 items-center justify-center rounded-lg border border-dashed border-slate-300 bg-white text-[11px] text-slate-400">暂无图片</div>}
              <div className="flex flex-wrap items-center gap-2">
                <label className={`inline-flex h-8 cursor-pointer items-center rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 ${!editing || uploadingImage ? 'cursor-not-allowed opacity-60' : ''}`}>
                  {uploadingImage ? '上传中…' : '上传 / 更换图片'}
                  <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" disabled={!editing || uploadingImage} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void uploadProductImage(f); }} />
                </label>
                {editing?.imagePath ? <Button type="button" variant="danger" size="sm" onClick={() => void removeProductImage()}>移除图片</Button> : null}
                <span className="text-[11px] text-slate-400">{editing ? 'PNG / JPEG / WebP，≤5MB；用于产品列表与规格书' : '请先保存产品，再上传图片'}</span>
              </div>
            </div>
          </section>

          <section className="border-t border-slate-100 pt-5">
            <h3 className="mb-3 text-xs font-semibold tracking-wider text-slate-400">规格参数</h3>
            {activeCategory ? (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {activeCategory.specFields.length === 0 ? <div className="text-xs text-slate-400">该品类尚未配置规格字段，请先到「品类模板」中添加。</div> : null}
                {activeCategory.specFields.map((f) => (
                  <Field key={f.key} label={f.label + (f.unit ? '（' + f.unit + '）' : '')}>
                    <Input value={form.specs[f.key] ?? ''} onChange={(e) => setForm((p) => ({ ...p, specs: { ...p.specs, [f.key]: e.target.value } }))} />
                  </Field>
                ))}
              </div>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="系列"><Input value={form.series} onChange={(e) => setField('series', e.target.value)} placeholder="3SP" /></Field>
                <Field label="供电方式"><Input value={form.powerSupply} onChange={(e) => setField('powerSupply', e.target.value)} placeholder="DC" /></Field>
                <Field label="出水口"><Input value={form.outlet} onChange={(e) => setField('outlet', e.target.value)} /></Field>
                <Field label="功率"><Input value={form.power} onChange={(e) => setField('power', e.target.value)} placeholder="210W" /></Field>
              </div>
            )}
          </section>

          <section className="border-t border-slate-100 pt-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold tracking-wider text-slate-400">包装模型（用于配单算柜与装柜估算）</h3>
              {form.packagingVerified ? <Badge tone="green">包装已人工核对</Badge> : <Badge tone="amber">包装未核对</Badge>}
            </div>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <Field label="包装模型" hint={modelMeta.hint}>
                <select
                  className="h-9 w-full rounded-lg border border-slate-200/90 bg-white/90 px-3 text-sm text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
                  value={form.packagingModel}
                  onChange={(e) => setField('packagingModel', e.target.value as PackagingModel)}
                >
                  {(Object.keys(MODEL_META) as PackagingModel[]).map((m) => (
                    <option key={m} value={m}>{MODEL_META[m].label}</option>
                  ))}
                </select>
              </Field>
            </div>

            {isCarton ? (
              <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="箱长（cm）"><Input type="number" min={0} step="any" value={form.cartonLCm} onChange={(e) => setField('cartonLCm', e.target.value)} placeholder="40" /></Field>
                <Field label="箱宽（cm）"><Input type="number" min={0} step="any" value={form.cartonWCm} onChange={(e) => setField('cartonWCm', e.target.value)} placeholder="30" /></Field>
                <Field label="箱高（cm）"><Input type="number" min={0} step="any" value={form.cartonHCm} onChange={(e) => setField('cartonHCm', e.target.value)} placeholder="31.58" /></Field>
                <Field label="每箱件数"><Input type="number" min={0} step="any" value={form.pcsPerCarton} onChange={(e) => setField('pcsPerCarton', e.target.value)} placeholder="1" /></Field>
                <Field label="单箱毛重（kg）"><Input type="number" min={0} step="any" value={form.grossWeightKg} onChange={(e) => setField('grossWeightKg', e.target.value)} placeholder="16.16" /></Field>
                <Field label="单箱净重（kg）"><Input type="number" min={0} step="any" value={form.netWeightKg} onChange={(e) => setField('netWeightKg', e.target.value)} placeholder="15.2" /></Field>
                <Field label="最大堆叠层数"><Input type="number" min={0} step={1} value={form.maxLayers} onChange={(e) => setField('maxLayers', e.target.value)} placeholder="5" /></Field>
                <div className="flex items-end gap-5 pb-2">
                  <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-700"><input type="checkbox" className="h-4 w-4 accent-blue-600" checked={form.stackable} onChange={(e) => setField('stackable', e.target.checked)} />可堆叠</label>
                  <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-700"><input type="checkbox" className="h-4 w-4 accent-blue-600" checked={form.active} onChange={(e) => setField('active', e.target.checked)} />启用</label>
                </div>
              </div>
            ) : null}

            {form.packagingModel === 'multi_box' ? (
              <div className="mt-4 space-y-2">
                <div className="grid grid-cols-12 gap-2 px-2 text-[10px] font-medium text-slate-400">
                  <div className="col-span-3">子箱名称</div><div className="col-span-1">长 cm</div><div className="col-span-1">宽 cm</div><div className="col-span-1">高 cm</div><div className="col-span-2">毛重 kg</div><div className="col-span-2">每套数量</div><div className="col-span-2" />
                </div>
                {form.boxes.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-200 px-4 py-5 text-center text-xs text-slate-400">还没有子箱。点击下方「添加子箱」，例如：主机箱 ×1 + 配件箱 ×2。</div>
                ) : null}
                {form.boxes.map((box, index) => (
                  <div key={index} className="grid grid-cols-12 items-center gap-2 rounded-xl bg-slate-50/80 p-2">
                    <div className="col-span-3"><Input className="h-8" value={box.name} onChange={(e) => setBox(index, 'name', e.target.value)} placeholder={'子箱 ' + (index + 1)} /></div>
                    <div className="col-span-1"><Input className="h-8 px-2" type="number" min={0} step="any" value={box.lengthCm} onChange={(e) => setBox(index, 'lengthCm', e.target.value)} /></div>
                    <div className="col-span-1"><Input className="h-8 px-2" type="number" min={0} step="any" value={box.widthCm} onChange={(e) => setBox(index, 'widthCm', e.target.value)} /></div>
                    <div className="col-span-1"><Input className="h-8 px-2" type="number" min={0} step="any" value={box.heightCm} onChange={(e) => setBox(index, 'heightCm', e.target.value)} /></div>
                    <div className="col-span-2"><Input className="h-8" type="number" min={0} step="any" value={box.grossWeightKg} onChange={(e) => setBox(index, 'grossWeightKg', e.target.value)} /></div>
                    <div className="col-span-2"><Input className="h-8" type="number" min={1} step={1} value={box.qtyPerSet} onChange={(e) => setBox(index, 'qtyPerSet', e.target.value)} /></div>
                    <div className="col-span-2 flex justify-end"><button type="button" onClick={() => removeBox(index)} className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white hover:text-rose-600" aria-label="删除子箱"><Trash2 size={15} /></button></div>
                  </div>
                ))}
                <button type="button" onClick={addBox} className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-blue-600 transition hover:bg-blue-50"><Plus size={14} />添加子箱</button>
              </div>
            ) : null}

            {form.packagingModel === 'pallet_stack' ? (
              <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
                <Field label="托盘长（cm）"><Input type="number" min={0} step="any" value={form.palletLengthCm} onChange={(e) => setField('palletLengthCm', e.target.value)} placeholder="120" /></Field>
                <Field label="托盘宽（cm）"><Input type="number" min={0} step="any" value={form.palletWidthCm} onChange={(e) => setField('palletWidthCm', e.target.value)} placeholder="100" /></Field>
                <Field label="托盘高（cm，含托盘）"><Input type="number" min={0} step="any" value={form.palletHeightCm} onChange={(e) => setField('palletHeightCm', e.target.value)} placeholder="150" /></Field>
                <Field label="每托件数"><Input type="number" min={0} step="any" value={form.pcsPerPallet} onChange={(e) => setField('pcsPerPallet', e.target.value)} placeholder="10" /></Field>
                <Field label="单托毛重（kg）"><Input type="number" min={0} step="any" value={form.grossWeightKg} onChange={(e) => setField('grossWeightKg', e.target.value)} placeholder="350" /></Field>
              </div>
            ) : null}

            {form.packagingModel === 'roll_length' ? (
              <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
                <Field label="单卷长度（m，选填）"><Input type="number" min={0} step="any" value={form.rollLengthM} onChange={(e) => setField('rollLengthM', e.target.value)} placeholder="100" /></Field>
                <Field label="卷宽 / 幅宽（cm）"><Input type="number" min={0} step="any" value={form.rollWidthCm} onChange={(e) => setField('rollWidthCm', e.target.value)} placeholder="120" /></Field>
                <Field label="卷径（cm）"><Input type="number" min={0} step="any" value={form.rollDiameterCm} onChange={(e) => setField('rollDiameterCm', e.target.value)} placeholder="40" /></Field>
                <Field label="每卷件数"><Input type="number" min={0} step="any" value={form.pcsPerRoll} onChange={(e) => setField('pcsPerRoll', e.target.value)} placeholder="1" /></Field>
                <Field label="单卷毛重（kg）"><Input type="number" min={0} step="any" value={form.grossWeightKg} onChange={(e) => setField('grossWeightKg', e.target.value)} placeholder="25" /></Field>
              </div>
            ) : null}

            {!isCarton ? (
              <div className="mt-4 flex items-center gap-5">
                <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-700"><input type="checkbox" className="h-4 w-4 accent-blue-600" checked={form.active} onChange={(e) => setField('active', e.target.checked)} />启用</label>
              </div>
            ) : null}

            <label className="mt-4 flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3">
              <input type="checkbox" className="mt-0.5 h-4 w-4 accent-blue-600" checked={form.packagingVerified} onChange={(e) => setField('packagingVerified', e.target.checked)} />
              <span>
                <span className="block text-sm font-medium text-slate-800">{form.packagingVerified ? '取消人工核对' : '标记包装已人工核对'}</span>
                <span className="mt-0.5 block text-[11px] leading-5 text-slate-500">核对后算柜结果才可直接用于向客户承诺装量；若之后修改包装数据，系统会自动取消核对状态，需要重新确认。</span>
              </span>
            </label>
          </section>

                {canManageProducts ? (
            <section className="border-t border-slate-100 pt-5">
              <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-xs font-semibold tracking-wider text-slate-400">采购底价档位（CNY / 件，仅管理员可见）</h3>
                <span className="text-[11px] text-slate-400">按数量取不超过报价数量的最大档；同档取报价日期最新的</span>
              </div>
              <div className="space-y-2">
                {form.costTiers.map((tier, index) => (
                  <div key={index} className="grid grid-cols-12 items-center gap-2 rounded-xl bg-slate-50/80 p-2">
                    <div className="col-span-6 flex items-center gap-1.5 sm:col-span-2"><span className="shrink-0 text-xs text-slate-400">≥</span><Input type="number" min={0} step="any" className="h-8" placeholder="起订量" value={tier.minQty} onChange={(e) => setTier(index, 'minQty', e.target.value)} /></div>
                    <div className="col-span-6 flex items-center gap-1.5 sm:col-span-2"><span className="shrink-0 text-xs text-slate-400">¥</span><Input type="number" min={0} step="any" className="h-8" placeholder="底价" value={tier.unitPrice} onChange={(e) => setTier(index, 'unitPrice', e.target.value)} /></div>
                    <div className="col-span-6 sm:col-span-2"><Select className="h-8 text-xs" value={tier.supplierId} onChange={(e) => setTier(index, 'supplierId', e.target.value)}><option value="">未关联工厂</option>{suppliers.filter((s) => s.supplierType === 'factory').map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></div>
                    <div className="col-span-6 sm:col-span-2"><Input type="date" className="h-8" value={tier.quoteDate} onChange={(e) => setTier(index, 'quoteDate', e.target.value)} /></div>
                    <div className="col-span-9 sm:col-span-3"><Input className="h-8" placeholder="备注（选填）" value={tier.remark} onChange={(e) => setTier(index, 'remark', e.target.value)} /></div>
                    <div className="col-span-1 flex justify-end"><button type="button" onClick={() => removeTier(index)} className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white hover:text-rose-600" title="删除该档位" aria-label="删除该档位"><Trash2 size={15} /></button></div>
                  </div>
                ))}
              </div>
              <button type="button" onClick={addTier} className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-blue-600 transition hover:bg-blue-50"><Plus size={14} />添加底价档位</button>
            </section>
          ) : null}
        </form>
      </Modal>

      <Modal
        open={catOpen}
        onClose={() => { if (!savingCat) setCatOpen(false); }}
        title="产品品类模板"
        subtitle="按品类定义动态规格字段；产品选择品类后使用对应字段，并同步用于目录筛选与规格书。"
        size="xl"
      >
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
          <div>
            <div className="mb-2 flex items-center justify-between"><h3 className="text-sm font-semibold text-slate-800">已有品类</h3><Button size="sm" variant="outline" onClick={openCatCreate}><Plus size={13} />新建品类</Button></div>
            <div className="space-y-2">
              {categories.length === 0 ? <p className="rounded-xl bg-slate-50 px-3 py-6 text-center text-xs text-slate-400">还没有品类模板</p> : categories.map((cat) => (
                <div key={cat.id} className="flex items-start justify-between gap-2 rounded-xl border border-slate-200 px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-800">{cat.name}{cat.nameEn ? <span className="ml-1 text-xs font-normal text-slate-400">{cat.nameEn}</span> : null}</div>
                    <div className="mt-1 text-[11px] text-slate-400">{cat.productCount} 个产品 · {cat.specFields.length} 个规格字段 · 默认{MODEL_META[cat.defaultPackagingModel]?.label ?? cat.defaultPackagingModel}</div>
                    <div className="mt-1 flex flex-wrap gap-1">{cat.specFields.map((f) => <span key={f.key} className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">{f.label}{f.unit ? '(' + f.unit + ')' : ''}</span>)}</div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <button type="button" onClick={() => openCatEdit(cat)} className="rounded-lg p-1.5 text-slate-400 hover:bg-blue-50 hover:text-blue-600" aria-label="编辑品类"><Pencil size={14} /></button>
                    <button type="button" onClick={() => void removeCategory(cat)} className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600" aria-label="删除品类"><Trash2 size={14} /></button>
                  </div>
                </div>
              ))}
            </div>
          </div>
          <form id="cat-form" className="space-y-4 rounded-2xl border border-slate-200 bg-slate-50/70 p-4" onSubmit={saveCategory}>
            <div className="flex items-center justify-between"><h3 className="text-sm font-semibold text-slate-800">{editingCat ? '编辑品类 · ' + editingCat.name : '新建品类'}</h3>{editingCat ? <button type="button" className="text-xs text-blue-600" onClick={openCatCreate}>切换为新建</button> : null}</div>
            <Field label="品类名称" required><Input value={catForm.name} onChange={(e) => setCatForm((p) => ({ ...p, name: e.target.value }))} placeholder="如：太阳能水泵" /></Field>
            <Field label="英文名称"><Input value={catForm.nameEn} onChange={(e) => setCatForm((p) => ({ ...p, nameEn: e.target.value }))} placeholder="Solar Water Pumps" /></Field>
            <Field label="默认包装模型">
              <select className="h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm" value={catForm.defaultPackagingModel} onChange={(e) => setCatForm((p) => ({ ...p, defaultPackagingModel: e.target.value as PackagingModel }))}>
                {(Object.keys(MODEL_META) as PackagingModel[]).map((m) => <option key={m} value={m}>{MODEL_META[m].label}</option>)}
              </select>
            </Field>
            <Field label="规格字段" hint="每行一个：字段key|显示名称|单位（可省略）。key 仅字母数字下划线，字母开头，例如 power|功率|W">
              <Textarea rows={7} value={catForm.fieldsText} onChange={(e) => setCatForm((p) => ({ ...p, fieldsText: e.target.value }))} placeholder={'series|系列|\npowerSupply|供电方式|\npower|功率|W\nhead|最大扬程|m'} />
            </Field>
            <Button type="submit" disabled={savingCat}>{savingCat ? <Spinner /> : null}{savingCat ? '保存中…' : editingCat ? '保存品类' : '创建品类'}</Button>
          </form>
        </div>
      </Modal>

      {extrasProduct ? <ProductExtrasModal product={extrasProduct} canManage={canManageProducts} canCost={showCostTiers} onClose={() => setExtrasProduct(null)} /> : null}
    </div>
  );
}
