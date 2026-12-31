export interface DatasheetSpecField { key: string; label: string; unit?: string }
export interface DatasheetProduct {
  id: number;
  sku: string;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  unit: string;
  hsCode: string;
  moq: number | null;
  specs: Record<string, string>;
  fields: DatasheetSpecField[];
  imageDataUrl: string | null;
  galleryItems: { dataUrl: string; caption: string }[];
  categoryName: string;
}
export interface DatasheetInput {
  title?: string;
  language: 'zh' | 'en';
  paper: 'A4' | 'Letter';
  brand: 'official' | 'neutral';
  gallery: boolean;
  company: { nameZh: string; nameEn: string; addressZh: string; addressEn: string; phone: string; email: string; website: string };
  products: DatasheetProduct[];
}

function esc(v: unknown): string {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const DEFAULT_SPEC_LABELS_EN: Record<string, string> = {
  series: 'Series',
  powerSupply: 'Power Supply',
  outlet: 'Outlet',
  power: 'Power',
};

function humanizeSpecKey(key: string): string {
  return key
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function englishSpecLabel(key: string, fallback?: string): string {
  const standard = DEFAULT_SPEC_LABELS_EN[key];
  if (standard) return standard;
  if (fallback && /^[\x20-\x7E]+$/.test(fallback)) return fallback;
  return humanizeSpecKey(key);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function valueIncludesUnit(value: string, unit: string): boolean {
  const v = value.trim();
  const u = unit.trim();
  if (!v || !u) return false;
  const lowerV = v.toLowerCase();
  const lowerU = u.toLowerCase();
  if (lowerV.endsWith(lowerU)) return true;
  const escaped = escapeRegExp(lowerU);
  if (new RegExp(`(^|[^a-z])${escaped}(?=$|[^a-z])`, 'i').test(v)) return true;
  if (lowerU === 'v' || lowerU === 'w' || lowerU === 'a') {
    return new RegExp(`(^|[^a-z])[km]${escaped}(?=$|[^a-z])`, 'i').test(v);
  }
  return false;
}

function formatSpecValue(value: string, unit?: string): string {
  const v = value.trim();
  const u = unit?.trim() ?? '';
  return u && !valueIncludesUnit(v, u) ? `${v} ${u}` : v;
}

export function renderDatasheetHtml(input: DatasheetInput): string {
  const zh = input.language === 'zh';
  const t = (a: string, b: string) => (zh ? a : b);
  const official = input.brand === 'official';
  const brandName = official ? (zh ? input.company.nameZh || input.company.nameEn : input.company.nameEn || input.company.nameZh) : t('专业制造合作伙伴', 'OEM Manufacturing Partner');
  const brandMeta = official
    ? [zh ? input.company.addressZh || input.company.addressEn : input.company.addressEn || input.company.addressZh, input.company.phone, input.company.email, input.company.website].filter(Boolean).map(esc).join(' · ')
    : t('技术规格书 · 可提供 OEM / ODM 定制', 'Technical Datasheet · OEM / ODM customization available');
  const paperCss = input.paper === 'Letter' ? '@page { size: Letter; margin: 0; } .page { width: 216mm; min-height: 279mm; }' : '@page { size: A4; margin: 0; } .page { width: 210mm; min-height: 297mm; }';
  const cards = input.products.map((p) => {
    const name = zh ? p.nameZh || p.nameEn : p.nameEn || p.nameZh;
    const desc = zh ? p.descZh || p.descEn : p.descEn || p.descZh;
    const fieldMap = new Map(p.fields.map((f) => [f.key, f]));
    const keys = [...new Set([...p.fields.map((f) => f.key), ...Object.keys(p.specs)])].filter((k) => String(p.specs[k] ?? '').trim() !== '');
    const specsHtml = keys.map((k) => {
      const f = fieldMap.get(k);
      const label = zh ? (f?.label || k) : englishSpecLabel(k, f?.label);
      const value = formatSpecValue(p.specs[k] ?? '', f?.unit);
      return `<div class="spec"><span>${esc(label)}</span><b>${esc(value)}</b></div>`;
    }).join('');
    const thumbs = input.gallery ? p.galleryItems.slice(0, 3) : [];
    const hasThumbs = thumbs.length > 0;
    const thumbsHtml = hasThumbs
      ? `<div class="media-thumbs">${thumbs
          .map(
            (item) => `<div class="thumb-item"><div class="thumb-box"><img src="${esc(item.dataUrl)}" alt="${esc(item.caption || t('产品细节图', 'Product detail'))}" /></div>${item.caption ? `<div class="thumb-cap" title="${esc(item.caption)}">${esc(item.caption)}</div>` : ''}</div>`,
          )
          .join('')}</div>`
      : '';
    return `<article class="card">
      <div class="card-media-col${hasThumbs ? '' : ' no-thumbs'}">
        <div class="media-main">${p.imageDataUrl ? `<img src="${esc(p.imageDataUrl)}" alt="${esc(name)}" />` : `<div class="img-fallback"><span>${esc(p.sku.slice(0, 2).toUpperCase())}</span><small>${esc(t('产品图片', 'Product Image'))}</small></div>`}</div>
        ${thumbsHtml}
      </div>
      <div class="card-body">
        <div class="card-top"><span class="sku">${esc(p.sku)}</span>${p.categoryName ? `<span class="cat">${esc(p.categoryName)}</span>` : ''}</div>
        <h2>${esc(name)}</h2>
        ${desc ? `<p class="desc">${esc(desc)}</p>` : ''}
        <div class="specs">${specsHtml || `<div class="empty">${esc(t('暂无规格参数', 'No specifications'))}</div>`}</div>
        <div class="foot">
          <span>${esc(t('单位', 'Unit'))}: <b>${esc(p.unit)}</b></span>
          ${p.moq !== null ? `<span>${esc(t('起订量', 'MOQ'))}: <b>${esc(p.moq)}</b></span>` : ''}
          ${p.hsCode ? `<span>HS: <b>${esc(p.hsCode)}</b></span>` : ''}
        </div>
      </div>
    </article>`;
  }).join('');
  return `<!doctype html><html lang="${zh ? 'zh-CN' : 'en'}"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${esc(brandName)} · ${esc(t('产品规格书', 'Product Datasheet'))}</title><style>
${paperCss}
*{box-sizing:border-box}html,body{margin:0;padding:0}body{font-family:"Segoe UI","Microsoft YaHei","Noto Sans SC",Arial,sans-serif;color:#1e293b;background:#fff;font-size:10px;line-height:1.55;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.page{min-height:297mm;margin:0 auto;padding:12mm 12mm 16mm;position:relative}
@media screen{body{background:#e9edf7;padding:14px 0}.page{box-shadow:0 12px 44px rgba(15,23,42,.14)}}
.ds-head{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;padding-bottom:10px;border-bottom:3px solid #2563eb;margin-bottom:12px}
.brand{font-size:18px;font-weight:800;color:#0f172a}.meta{font-size:9px;color:#64748b;margin-top:3px;max-width:150mm}
.head-title{text-align:right;flex:none}.head-title h1{font-size:19px;margin:0;color:#1d4ed8;letter-spacing:.3px}.head-title small{display:block;color:#64748b;margin-top:3px}
.intro{font-size:9px;color:#64748b;margin:0 0 10px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.card{display:flex;gap:10px;align-items:flex-start;border:1px solid #e2e8f0;border-radius:10px;padding:10px;background:#fff;page-break-inside:avoid;break-inside:avoid}
.card-media-col{width:40%;flex:none;display:flex;flex-direction:column;gap:5px}
.media-main{width:100%;height:112px;flex:none;border-radius:7px;background:#f8fafc;border:1px solid #eef2f7;display:flex;align-items:center;justify-content:center;overflow:hidden;padding:4px}
.card-media-col.no-thumbs .media-main{height:auto;min-height:120px}
.media-main img{width:100%;height:100%;max-width:100%;max-height:100%;object-fit:contain;display:block}
.media-thumbs{display:grid;grid-template-columns:repeat(3,1fr);gap:5px}
.thumb-item{display:flex;flex-direction:column;min-width:0}
.thumb-box{height:46px;border-radius:5px;background:#f8fafc;border:1px solid #eef2f7;display:flex;align-items:center;justify-content:center;overflow:hidden;padding:2px}
.thumb-box img{width:100%;height:100%;object-fit:contain;display:block}
.thumb-cap{margin-top:2px;font-size:7px;line-height:1.25;color:#64748b;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.img-fallback{text-align:center;color:#94a3b8}.img-fallback span{display:flex;width:44px;height:44px;margin:0 auto 4px;border-radius:12px;align-items:center;justify-content:center;background:#eff6ff;color:#2563eb;font-weight:800;font-size:15px}.img-fallback small{font-size:8px}
.card-body{flex:1;min-width:0}.card-top{display:flex;justify-content:space-between;gap:6px;align-items:center}.sku{font-family:Consolas,monospace;font-size:8.5px;color:#2563eb;font-weight:600}.cat{font-size:8px;color:#64748b;background:#f1f5f9;border-radius:999px;padding:1px 6px}
.card h2{font-size:11.5px;margin:4px 0 3px;line-height:1.35;color:#0f172a}.desc{font-size:8.6px;color:#64748b;margin:0 0 6px;line-height:1.5;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.specs{display:grid;grid-template-columns:1fr 1fr;gap:3px 8px;border-top:1px solid #eef2f7;padding-top:6px}.spec{display:flex;justify-content:space-between;gap:4px;font-size:8.3px;color:#64748b;border-bottom:1px dashed #eef2f7;padding-bottom:2px}.spec b{color:#1e293b;text-align:right;font-weight:600}.empty{font-size:8.5px;color:#94a3b8}
.foot{display:flex;flex-wrap:wrap;gap:4px 10px;margin-top:6px;font-size:8.2px;color:#64748b}.foot b{color:#334155}
.empty-state{text-align:center;padding:60px 0;color:#94a3b8;font-size:12px}
.ds-footer{margin-top:14px;padding-top:6px;border-top:1px solid #e2e8f0;display:flex;justify-content:space-between;gap:10px;font-size:8px;color:#94a3b8}
@media print{.ds-footer{position:fixed;left:12mm;right:12mm;bottom:6mm;margin:0;background:#fff}.page{padding-bottom:20mm}}
@media screen and (max-width:760px){.page{width:100%;min-height:0;padding:16px 12px 26px}.ds-head{flex-direction:column}.head-title{text-align:left}.grid{grid-template-columns:1fr}}
</style></head><body><div class="page">
<header class="ds-head"><div><div class="brand">${esc(brandName)}</div><div class="meta">${brandMeta}</div></div><div class="head-title"><h1>${esc(input.title || t('产品技术规格书', 'TECHNICAL DATASHEET'))}</h1><small>${esc(t('共', 'Total'))} ${input.products.length} ${esc(t('款产品', 'products'))} · ${input.paper} · ${new Date().toISOString().slice(0, 10)}</small></div></header>
  <p class="intro">${esc(t('以下技术参数用于产品选型参考；最终配置、包装与交期以双方确认的报价单 / PI 为准。', 'Technical parameters below are for product selection reference only; final configuration, packing and lead time are subject to the confirmed quotation / PI.'))}</p>
  <main class="grid">${cards || `<div class="empty-state">${esc(t('请选择要生成规格书的产品', 'Select products to build a datasheet'))}</div>`}</main>
  <footer class="ds-footer"><span>${esc(brandName)}</span><span>${esc(t('产品技术规格书', 'Product Datasheet'))}</span><span>${input.paper}</span></footer>
</div></body></html>`;
}

