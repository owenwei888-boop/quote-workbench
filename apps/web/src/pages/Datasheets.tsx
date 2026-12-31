import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BookOpen, Download, ExternalLink, FileText, Link2, Printer } from 'lucide-react';
import { Badge, Button, EmptyState, Input, LoadingBlock, PageHeader, Select, cn } from '../components/ui';
import { api, errorMessage, type Product } from '../lib/api';
import { useAuth } from '../lib/auth';

export default function Datasheets() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const canShare = can('share.manage');
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [keyword, setKeyword] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [language, setLanguage] = useState<'en' | 'zh'>('en');
  const [brand, setBrand] = useState<'official' | 'neutral'>('official');
  const [paper, setPaper] = useState<'A4' | 'Letter'>('A4');
  const [gallery, setGallery] = useState(true);

  useEffect(() => {
    api<{ products: Product[] }>('/api/products')
      .then((res) => { setProducts(res.products); setSelected(res.products.filter((p) => p.active).slice(0, 2).map((p) => p.id)); })
      .catch((err) => setError(errorMessage(err)))
      .finally(() => setLoading(false));
  }, []);

  const filtered = useMemo(() => {
    const k = keyword.trim().toLowerCase();
    return products.filter((p) => !k || [p.sku, p.nameZh, p.nameEn, ...Object.values(p.specs)].join(' ').toLowerCase().includes(k));
  }, [products, keyword]);

  const toggle = (id: number) => setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const ids = products.filter((p) => selected.includes(p.id)).map((p) => p.id);
  const query = ids.length > 0 ? new URLSearchParams({ ids: ids.join(','), lang: language, brand, paper, gallery: gallery ? '1' : '0' }).toString() : '';
  const previewUrl = query ? '/api/datasheets/preview?' + query : '';
  const pdfUrl = query ? '/api/datasheets/pdf?' + query : '';
  const openShare = () => {
    if (ids.length === 0) return;
    const shareQuery = new URLSearchParams({ datasheet: ids.join(','), lang: language, brand, paper, gallery: gallery ? '1' : '0' }).toString();
    navigate('/share-links?' + shareQuery);
  };

  if (loading) return <LoadingBlock label="加载产品目录…" />;
  if (error) return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error}</div>;

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="产品与资料"
        title="规格书工作台"
        description="勾选一款或多款产品，选择语言、品牌呈现与纸张，即时生成不含价格与采购成本的客户版技术规格书，可打印或下载 PDF。"
        actions={
          <>
            <Button variant="outline" disabled={!query} onClick={() => { const f = document.querySelector<HTMLIFrameElement>('iframe[title="规格书预览"]'); f?.contentWindow?.print(); }}><Printer size={14} />打印</Button>
            <a href={pdfUrl || '#'} aria-disabled={!query} className={cn('inline-flex h-9 items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 text-sm font-medium text-white shadow-sm shadow-blue-600/20 hover:bg-blue-700', !query && 'pointer-events-none opacity-40')}><Download size={15} />下载 PDF</a>
            {canShare ? <Button variant="outline" disabled={!query} onClick={openShare}><Link2 size={14} />生成分享短链</Button> : null}
            {previewUrl ? <a href={previewUrl} target="_blank" rel="noreferrer" className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 hover:bg-slate-50"><ExternalLink size={14} />独立预览</a> : null}
          </>
        }
      />

      <div className="grid gap-5 xl:grid-cols-[340px_minmax(0,1fr)]">
        <section className="flex max-h-[calc(100vh-190px)] flex-col overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          <div className="space-y-2.5 border-b border-slate-100 p-4">
            <div className="flex items-center justify-between"><h2 className="text-sm font-semibold text-slate-900">选择产品</h2><Badge tone={selected.length > 0 ? 'blue' : 'gray'}>已选 {selected.length} 款</Badge></div>
            <Input placeholder="搜索 SKU / 品名 / 规格" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
            <div className="flex gap-2 text-[11px]">
              <button type="button" className="font-medium text-blue-600 hover:text-blue-700" onClick={() => setSelected(filtered.filter((p) => p.active).map((p) => p.id))}>全选当前</button>
              <button type="button" className="text-slate-500 hover:text-slate-700" onClick={() => setSelected([])}>清空</button>
            </div>
          </div>
          <div className="flex-1 space-y-1.5 overflow-y-auto p-2.5">
            {filtered.length === 0 ? <EmptyState title="没有匹配的产品" description="换个关键词试试。" /> : filtered.map((p) => {
              const on = selected.includes(p.id);
              return (
                <label key={p.id} className={cn('flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 transition', on ? 'border-blue-200 bg-blue-50/70' : 'border-transparent hover:bg-slate-50', !p.active && 'opacity-50')}>
                  <input type="checkbox" className="mt-1 h-3.5 w-3.5 shrink-0 accent-blue-600" checked={on} disabled={!p.active} onChange={() => toggle(p.id)} />
                  {p.imagePath ? <img src={'/uploads/products/' + p.imagePath} alt="" className="h-10 w-10 shrink-0 rounded-lg border border-slate-100 object-contain" /> : <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-400"><FileText size={15} /></span>}
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] font-medium text-slate-800">{p.nameZh}</span>
                    <span className="mt-0.5 block truncate font-mono text-[10px] text-blue-700">{p.sku}</span>
                    <span className="mt-0.5 block truncate text-[11px] text-slate-400">{p.nameEn || p.unit}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </section>

        <section className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-end gap-3 rounded-2xl border border-white/70 bg-white/85 p-4 shadow-sm backdrop-blur-xl">
            <div><div className="mb-1.5 text-xs font-medium text-slate-600">文档语言</div><Select className="w-[140px]" value={language} onChange={(e) => setLanguage(e.target.value as 'en' | 'zh')}><option value="en">English</option><option value="zh">中文</option></Select></div>
            <div><div className="mb-1.5 text-xs font-medium text-slate-600">品牌呈现</div><Select className="w-[180px]" value={brand} onChange={(e) => setBrand(e.target.value as 'official' | 'neutral')}><option value="official">公司抬头 · 官方版</option><option value="neutral">中性 OEM · 不露公司信息</option></Select></div>
            <div><div className="mb-1.5 text-xs font-medium text-slate-600">纸张</div><Select className="w-[120px]" value={paper} onChange={(e) => setPaper(e.target.value as 'A4' | 'Letter')}><option value="A4">A4</option><option value="Letter">US Letter</option></Select></div>
            <div><div className="mb-1.5 text-xs font-medium text-slate-600">图片展示</div><Select className="w-[180px]" value={gallery ? 'gallery' : 'cover'} onChange={(e) => setGallery(e.target.value === 'gallery')}><option value="gallery">多图展示（单品≤4张）</option><option value="cover">仅封面图（紧凑单图）</option></Select></div>
            <div className="ml-auto flex items-center gap-1.5 text-[11px] text-slate-400"><BookOpen size={14} />规格书不包含价格、成本与利润字段</div>
          </div>

          {!query ? (
            <div className="flex min-h-[520px] items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white/60 p-8">
              <EmptyState title="先选择产品" description="从左侧勾选一款或多款产品，右侧会自动生成规格书预览。" />
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-white/70 bg-slate-200/50 p-3 shadow-inner sm:p-4">
              <iframe title="规格书预览" src={previewUrl} className="h-[calc(100vh-250px)] min-h-[680px] w-full rounded-lg border-0 bg-white shadow-lg" />
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

