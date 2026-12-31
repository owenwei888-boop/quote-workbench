import type { DocumentSnapshot, DocTemplate, DocLanguage } from './types.js';

const ALL_FIELDS = ['sku', 'specs', 'desc', 'terms', 'bank', 'signatures', 'stamp'] as const;

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function money(amount: number, currency: string): string {
  const digits = currency === 'JPY' ? 0 : 2;
  const n = Number(amount).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return currency + ' ' + n;
}

function qtyText(qty: number): string {
  return Number.isInteger(qty) ? String(qty) : String(qty);
}

function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

const CSS = `
@page { size: A4; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: "Segoe UI", "Helvetica Neue", Arial, "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif;
  color: #1e293b; font-size: 10.5px; line-height: 1.55; background: #fff;
  -webkit-print-color-adjust: exact; print-color-adjust: exact;
}
.sheet { width: 210mm; min-height: 297mm; margin: 0 auto; background: #fff; padding: 14mm 14mm 22mm; position: relative; }
@media screen {
  body { background: #e9edf7; padding: 14px 0; }
  .sheet { box-shadow: 0 12px 44px rgba(15, 23, 42, 0.14); }
}

/* ---------- Header ---------- */
.doc-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 18px; padding-bottom: 11px; }
.brand { display: flex; gap: 10px; align-items: flex-start; min-width: 0; flex: 1; }
.brand-mark {
  width: 36px; height: 36px; border-radius: 9px; flex: none; display: flex; align-items: center; justify-content: center;
  font-size: 18px; font-weight: 800; letter-spacing: -0.5px; color: #fff;
  background: linear-gradient(135deg, #2563eb, #4f46e5);
}
.company-name { font-size: 16px; font-weight: 700; letter-spacing: -0.2px; line-height: 1.25; }
.company-meta { margin-top: 2px; font-size: 9px; color: #64748b; line-height: 1.5; }
.doc-title { text-align: right; flex: none; }
.doc-kind { font-size: 19px; font-weight: 800; letter-spacing: 0.6px; line-height: 1.2; }
.doc-no { margin-top: 3px; font-size: 11px; font-weight: 600; font-family: "Consolas", "SFMono-Regular", monospace; }
.doc-version { margin-top: 1px; font-size: 8.5px; color: #64748b; }
.accent-bar { height: 3px; border-radius: 2px; background: linear-gradient(90deg, #2563eb, #6366f1 55%, #0ea5e9); margin-bottom: 12px; }

/* ---------- Meta ---------- */
.meta-grid { display: flex; justify-content: space-between; gap: 20px; margin-bottom: 12px; }
.bill-to { flex: 1; min-width: 0; padding: 9px 11px; border-radius: 8px; background: #f8fafc; border: 1px solid #eef2f7; }
.label { font-size: 8px; font-weight: 700; letter-spacing: 1px; color: #94a3b8; text-transform: uppercase; margin-bottom: 3px; }
.customer-name { font-size: 13px; font-weight: 700; color: #0f172a; line-height: 1.3; }
.customer-meta { margin-top: 2px; font-size: 9.5px; color: #475569; line-height: 1.55; }
.meta-table { flex: 1.05; border-collapse: collapse; }
.meta-table td { padding: 2px 0; vertical-align: top; font-size: 9.5px; }
.meta-table td.k { color: #64748b; width: 43%; padding-right: 8px; white-space: nowrap; }
.meta-table td.v { color: #0f172a; font-weight: 600; text-align: right; }

/* ---------- Items ---------- */
.items { width: 100%; border-collapse: collapse; table-layout: fixed; }
.items-wrap { width: 100%; }
.items thead { display: table-header-group; }
.items tr { page-break-inside: avoid; break-inside: avoid; }
.items th { font-size: 8.5px; font-weight: 700; letter-spacing: 0.4px; text-transform: uppercase; padding: 7px 8px; text-align: left; }
.items th.num, .items td.num { text-align: right; white-space: nowrap; }
.items td { padding: 8px 8px; vertical-align: top; border-bottom: 1px solid #e8edf5; font-size: 10px; }
.items .col-no { width: 28px; }
.items .col-qty { width: 68px; }
.items .col-price { width: 88px; }
.items .col-amount { width: 92px; }
.item-name { font-weight: 700; color: #0f172a; line-height: 1.4; }
.item-sku { margin-top: 1px; font-family: "Consolas", monospace; font-size: 8.5px; color: #64748b; }
.item-spec { margin-top: 2px; font-size: 8.5px; color: #64748b; }
.item-desc { margin-top: 2px; font-size: 8.8px; color: #64748b; line-height: 1.5; }
.item-amount { font-weight: 700; color: #0f172a; }
.item-price { color: #1e293b; }

/* ---------- Summary ---------- */
.summary-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 18px; margin-top: 11px; }
.summary-note { flex: 1; font-size: 9px; color: #64748b; line-height: 1.6; padding-top: 4px; }
.total-box { flex: none; width: 220px; padding: 10px 13px; border-radius: 9px; color: #fff; background: linear-gradient(120deg, #1d4ed8, #4338ca); }
.total-label { display: flex; justify-content: space-between; font-size: 8.5px; font-weight: 600; letter-spacing: 0.8px; text-transform: uppercase; opacity: 0.86; }
.total-value { margin-top: 3px; font-size: 19px; font-weight: 800; letter-spacing: -0.2px; text-align: right; }
.total-sub { margin-top: 2px; font-size: 8.5px; text-align: right; opacity: 0.8; }

/* ---------- Terms ---------- */
.section-title { display: flex; align-items: center; gap: 7px; font-size: 10.5px; font-weight: 700; color: #0f172a; margin: 0 0 6px; }
.section-title::before { content: ""; width: 3px; height: 12px; border-radius: 2px; background: #2563eb; display: inline-block; }
.terms { margin-top: 14px; padding-top: 12px; border-top: 1px solid #e8edf5; page-break-inside: avoid; }
.term-list { display: grid; gap: 4px; }
.term { display: flex; gap: 8px; font-size: 9.3px; line-height: 1.55; color: #334155; }
.term .tk { flex: none; width: 92px; color: #64748b; font-weight: 600; }
.term .tv { flex: 1; }
.term-bullet { font-size: 9.3px; color: #475569; line-height: 1.55; }

/* ---------- Bank & signatures ---------- */
.bank-box { margin-top: 12px; padding: 10px 12px; border-radius: 9px; background: #f8fafc; border: 1px solid #e2e8f0; page-break-inside: avoid; }
.bank-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 3px 18px; }
.bank-item { font-size: 9.3px; color: #334155; line-height: 1.5; }
.bank-item .bk { color: #64748b; }
.bank-item .bv { font-weight: 600; color: #0f172a; }
.mono { font-family: "Consolas", "SFMono-Regular", monospace; letter-spacing: 0.2px; }
.signatures { display: grid; grid-template-columns: 1fr 1fr; gap: 34px; margin-top: 22px; page-break-inside: avoid; }
.sign-box { font-size: 9.3px; color: #475569; }
.sign-label { font-weight: 600; color: #334155; margin-bottom: 3px; }
.sign-line { margin-top: 26px; border-top: 1px solid #94a3b8; padding-top: 4px; font-size: 8.5px; color: #64748b; }
.stamp-hint { font-size: 8.5px; color: #94a3b8; margin-top: 2px; }
.salesperson { margin-top: 5px; padding-top: 4px; border-top: 1px dashed #cbd5e1; font-size: 8.5px; line-height: 1.55; color: #475569; }
.salesperson .sp-title { font-size: 8px; font-weight: 600; color: #64748b; margin-bottom: 1px; }

/* ---------- Footer ---------- */
.doc-footer { margin-top: 16px; padding-top: 6px; border-top: 1px solid #e2e8f0; display: flex; justify-content: space-between; gap: 10px; font-size: 8.3px; color: #94a3b8; }
@media print {
  .doc-footer { position: fixed; left: 14mm; right: 14mm; bottom: 6mm; margin: 0; background: #fff; }
  .sheet { padding-bottom: 24mm; }
}
.pi-notice { margin-top: 11px; padding: 8px 11px; border-radius: 8px; background: #eff6ff; border: 1px solid #bfdbfe; color: #1e40af; font-size: 9px; line-height: 1.55; page-break-inside: avoid; }

@media screen and (max-width: 700px) {
  .sheet { width: 100%; min-height: 0; padding: 18px 14px 26px; }
  .doc-header { flex-direction: column; }
  .doc-title { text-align: left; }
  .meta-grid { flex-direction: column; }
  .summary-row { flex-direction: column; }
  .total-box { width: 100%; max-width: 320px; margin-left: auto; }
  .signatures { grid-template-columns: 1fr; gap: 18px; }
  .bank-grid { grid-template-columns: 1fr; }
  .items-wrap { overflow-x: auto; }
  .items { min-width: 640px; }
}

/* ---------- Template: classic ---------- */
.tpl-classic .doc-kind { color: #0f172a; }
.tpl-classic .doc-no { color: #1d4ed8; }
.tpl-classic .items th { background: #0f172a; color: #fff; }
.tpl-classic .items th:first-child { border-radius: 6px 0 0 6px; }
.tpl-classic .items th:last-child { border-radius: 0 6px 6px 0; }
.tpl-classic .items thead { border: none; }
.tpl-classic .items th + th { border-left: 1px solid rgba(255, 255, 255, 0.12); }

/* ---------- Template: modern ---------- */
.tpl-modern .doc-header {
  margin: -14mm -14mm 0; padding: 14mm 14mm 13px; color: #fff;
  background: linear-gradient(118deg, #1e40af 0%, #2563eb 52%, #4f46e5 100%);
}
.tpl-modern .brand-mark { background: rgba(255, 255, 255, 0.18); border: 1px solid rgba(255, 255, 255, 0.35); }
.tpl-modern .company-meta { color: #dbeafe; }
.tpl-modern .doc-version { color: #dbeafe; }
.tpl-modern .doc-no { color: #fff; }
.tpl-modern .accent-bar { display: none; }
.tpl-modern .meta-grid { margin-top: 14px; }
.tpl-modern .bill-to { background: #f5f8ff; border-color: #dbe7ff; }
.tpl-modern .items th { background: #eff6ff; color: #1e3a8a; border-bottom: 2px solid #bfdbfe; }
.tpl-modern .items th:first-child { border-radius: 6px 0 0 0; }
.tpl-modern .items th:last-child { border-radius: 0 6px 0 0; }
.tpl-modern .items tbody tr:nth-child(even) td { background: #fafcff; }
.tpl-modern .total-box { background: linear-gradient(120deg, #2563eb, #4f46e5); }
.tpl-modern .bank-box { background: #f5f8ff; border-color: #dbe7ff; }
`;

export function renderDocumentHtml(doc: DocumentSnapshot): string {
  const zh = doc.language === 'zh';
  const t = (zhText: string, enText: string): string => (zh ? zhText : enText);
  const company = doc.company;
  const customer = doc.customer;
  const term = doc.termTemplate;
  const template: DocTemplate = doc.templateCode === 'modern' ? 'modern' : 'classic';
  const templateOptions = doc.templateOptions;
  const headerStyle = templateOptions?.headerStyle ?? template;
  const layout = templateOptions?.layout ?? 'standard';
  const paper = templateOptions?.paper ?? 'A4';
  const accentColor = templateOptions && /^#[0-9a-fA-F]{6}$/.test(templateOptions.accentColor) ? templateOptions.accentColor : '#2563eb';
  const useAccent = Boolean(templateOptions && accentColor.toLowerCase() !== '#2563eb');
  const visible = new Set<string>(templateOptions?.visibleFields ?? ALL_FIELDS);
  const language: DocLanguage = zh ? 'zh' : 'en';
  const isPi = doc.docType === 'proforma_invoice';

  const companyName = company
    ? zh
      ? company.nameZh || company.nameEn
      : company.nameEn || company.nameZh
    : '—';
  const companyAddress = company
    ? zh
      ? company.addressZh || company.addressEn
      : company.addressEn || company.addressZh
    : '';
  const companyContact = company
    ? [company.phone, company.email, company.website].filter(Boolean).join('  ·  ')
    : '';
  const initial = companyName.trim().slice(0, 1).toUpperCase() || 'Q';

  const contact = customer?.contacts?.find((c) => c.name || c.email || c.phone);
  const billLines = [
    contact?.name ? esc(contact.name) : '',
    contact?.email ? esc(contact.email) : '',
    contact?.phone ? esc(contact.phone) : '',
  ].filter(Boolean);

  const titleText = isPi ? t('形式发票', 'PROFORMA INVOICE') : t('商业报价单', 'QUOTATION');
  const docNoLabel = isPi ? t('发票编号', 'PI No.') : t('报价单号', 'Quotation No.');
  const dateLabel = isPi ? t('签发日期', 'Issue Date') : t('报价日期', 'Date');
  const validLabel = t('有效期至', 'Valid Until');

  const payment = doc.paymentTermsOverride || (term ? (zh ? term.paymentTermsZh : term.paymentTermsEn) : '') || '';
  const delivery = term ? (zh ? term.deliveryTermsZh : term.deliveryTermsEn) : '';
  const warranty = term ? (zh ? term.warrantyZh : term.warrantyEn) : '';
  const extraTerms = (term?.extraTerms ?? []).filter((line) => zh || !hasCjk(line));
  const portText = [doc.portLoading, doc.portDischarge].filter(Boolean).join('  →  ');

  const metaRows: [string, string][] = [
    [docNoLabel, esc(doc.docNo)],
    [t('版本', 'Version'), esc(doc.versionLabel)],
    [dateLabel, esc(doc.issuedAt.slice(0, 10))],
    [validLabel, doc.validUntil ? esc(doc.validUntil.slice(0, 10)) : '—'],
    [t('贸易术语', 'Trade Term'), esc(doc.tradeTerm || '—')],
    [t('币种', 'Currency'), esc(doc.currency)],
  ];
  if (portText) metaRows.push([t('装运港 → 目的港', 'Loading → Discharge'), esc(portText)]);

  const rows = doc.items
    .map((item, index) => {
      const name = zh ? item.nameZh || item.nameEn : item.nameEn || item.nameZh;
      const desc = zh ? item.descZh || item.descEn : item.descEn || item.descZh;
      const specBits = Object.values(item.specs ?? {})
        .map((value) => String(value ?? '').trim())
        .filter(Boolean)
        .join(' · ');
      return `
        <tr>
          <td class="num">${item.lineNo ?? index + 1}</td>
          <td>
            <div class="item-name">${esc(name)}</div>
            ${visible.has('sku') ? `<div class="item-sku">${esc(item.sku)}</div>` : ''}
            ${visible.has('specs') && specBits ? `<div class="item-spec">${esc(specBits)}</div>` : ''}
            ${visible.has('desc') && desc ? `<div class="item-desc">${esc(desc)}</div>` : ''}
          </td>
          <td class="num">${esc(qtyText(item.qty))} <span style="color:#64748b;font-weight:500">${esc(item.unit)}</span></td>
          <td class="num item-price">${esc(money(item.unitPrice, doc.currency))}</td>
          <td class="num item-amount">${esc(money(item.lineTotal, doc.currency))}</td>
        </tr>`;
    })
    .join('');

  const emptyRow = `<tr><td colspan="5" style="text-align:center;color:#94a3b8;padding:26px 0">${t('暂无明细', 'No items')}</td></tr>`;

  const metaHtml = metaRows
    .map(([k, v]) => `<tr><td class="k">${esc(k)}</td><td class="v">${v}</td></tr>`)
    .join('');

  const termsHtml = [
    payment ? `<div class="term"><div class="tk">${esc(t('付款方式', 'Payment'))}</div><div class="tv">${esc(payment)}</div></div>` : '',
    delivery ? `<div class="term"><div class="tk">${esc(t('交期', 'Delivery'))}</div><div class="tv">${esc(delivery)}</div></div>` : '',
    warranty ? `<div class="term"><div class="tk">${esc(t('质保', 'Warranty'))}</div><div class="tv">${esc(warranty)}</div></div>` : '',
    extraTerms.map((line) => `<div class="term-bullet">· ${esc(line)}</div>`).join(''),
    `<div class="term-bullet">· ${esc(zh ? '贸易术语：' + (doc.tradeTerm || '—') + '。' : 'Trade term: ' + (doc.tradeTerm || '—') + '.')}</div>`,
  ]
    .filter(Boolean)
    .join('');

  const bank = company?.bankInfo;
  const hasBank = Boolean(bank && (bank.beneficiary || bank.bankName || bank.accountNo || bank.swiftCode || bank.bankAddress));
  const bankHtml = hasBank
    ? `
      <div class="bank-box">
        <div class="section-title">${esc(t('收款银行信息', 'BANK INFORMATION'))}</div>
        <div class="bank-grid">
          ${bank!.beneficiary ? `<div class="bank-item"><span class="bk">${zh ? '收款人：' : 'Beneficiary: '}</span><span class="bv">${esc(bank!.beneficiary)}</span></div>` : ''}
          ${bank!.bankName ? `<div class="bank-item"><span class="bk">${zh ? '开户行：' : 'Bank: '}</span><span class="bv">${esc(bank!.bankName)}</span></div>` : ''}
          ${bank!.accountNo ? `<div class="bank-item"><span class="bk">${zh ? '账号：' : 'Account No.: '}</span><span class="bv mono">${esc(bank!.accountNo)}</span></div>` : ''}
          ${bank!.swiftCode ? `<div class="bank-item"><span class="bk">SWIFT：</span><span class="bv mono">${esc(bank!.swiftCode)}</span></div>` : ''}
          ${bank!.bankAddress ? `<div class="bank-item" style="grid-column:1 / -1"><span class="bk">${zh ? '银行地址：' : 'Bank Address: '}</span><span class="bv">${esc(bank!.bankAddress)}</span></div>` : ''}
        </div>
      </div>`
    : '';

  const piNotice = isPi
    ? `<div class="pi-notice">${esc(
        zh
          ? '本文件为形式发票（Proforma Invoice），用于确认订单与付款安排，不作为税务发票使用。签发后内容已冻结；如由报价单签发，来源报价版本 ' + doc.versionLabel + ' 已锁定。'
          : 'This Proforma Invoice is issued for order confirmation and payment arrangements only and is not a tax invoice. Its contents are frozen upon issuance; source quotation ' + doc.versionLabel + ' is locked.',
      )}</div>`
    : '';

  const signLeftTitle = isPi ? t('买方确认', 'Buyer Acceptance') : t('客户确认', 'Customer Acceptance');
  const signRightTitle = isPi ? t('卖方签章', 'For and on behalf of') : t('报价方', 'For and on behalf of');
  const sp = doc.salesperson && company ? doc.salesperson : null;
  const salespersonHtml = sp && sp.name
    ? `<div class="salesperson"><div class="sp-title">${esc(t('经办人', 'Sales Representative'))}</div><div>${esc(sp.name)}${sp.jobTitle ? ' · ' + esc(sp.jobTitle) : ''}</div>${sp.mobile ? `<div>${esc(sp.mobile)}</div>` : ''}${sp.whatsapp ? `<div>WhatsApp: ${esc(sp.whatsapp)}</div>` : ''}${sp.wechat ? `<div>WeChat: ${esc(sp.wechat)}</div>` : ''}</div>`
    : '';
  const extraCss = [
    paper === 'Letter' ? '@page { size: Letter; margin: 0; } .sheet { width: 216mm; min-height: 279mm; }' : '',
    layout === 'single' ? '.layout-single .sheet { min-height: auto; padding-bottom: 18mm; } .layout-single .items td { padding-top: 6px; padding-bottom: 6px; } .layout-single .doc-footer { position: static; margin-top: 14px; }' : '',
    useAccent
      ? `.tpl-accent .brand-mark { background: linear-gradient(135deg, ${accentColor}, #1e293b); }
         .tpl-accent .accent-bar { background: linear-gradient(90deg, ${accentColor}, #0ea5e9); }
         .tpl-accent .doc-no { color: ${accentColor}; }
         .tpl-accent .items th { background: ${accentColor} !important; color: #fff !important; }
         .tpl-accent .total-box { background: linear-gradient(120deg, ${accentColor}, #1e293b) !important; }
         .tpl-accent .section-title::before { background: ${accentColor} !important; }
         .tpl-accent.tpl-modern .doc-header { background: linear-gradient(118deg, ${accentColor}, #1e293b) !important; }
         .tpl-accent .bank-box { background: #f8fafc !important; border-color: #e2e8f0 !important; }`
      : '',
  ].filter(Boolean).join('\n');

  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(doc.docNo)} · ${esc(titleText)}</title>
  <style>${CSS}${extraCss}</style>
</head>
<body class="tpl-${headerStyle} layout-${layout} lang-${language}${useAccent ? ' tpl-accent' : ''}"${useAccent ? ` style="--accent:${esc(accentColor)}"` : ''}>
  <div class="sheet">
    <header class="doc-header">
      <div class="brand">
        <div class="brand-mark">${esc(initial)}</div>
        <div>
          <div class="company-name">${esc(companyName)}</div>
          ${companyAddress ? `<div class="company-meta">${esc(companyAddress)}</div>` : ''}
          ${companyContact ? `<div class="company-meta">${esc(companyContact)}</div>` : ''}
        </div>
      </div>
      <div class="doc-title">
        <div class="doc-kind">${esc(titleText)}</div>
        <div class="doc-no">${esc(doc.docNo)}</div>
        <div class="doc-version">${esc(doc.versionLabel)}</div>
      </div>
    </header>
    <div class="accent-bar"></div>

    <section class="meta-grid">
      <div class="bill-to">
        <div class="label">${esc(t('致 · 客户', 'BILL TO'))}</div>
        <div class="customer-name">${esc(customer?.name ?? '—')}</div>
        ${customer?.country ? `<div class="customer-meta">${esc(customer.country)}</div>` : ''}
        ${billLines.map((line) => `<div class="customer-meta">${line}</div>`).join('')}
      </div>
      <table class="meta-table"><tbody>${metaHtml}</tbody></table>
    </section>

    <div class="items-wrap">
    <table class="items">
      <thead>
        <tr>
          <th class="col-no">#</th>
          <th>${esc(t('产品与描述', 'Description'))}</th>
          <th class="num col-qty">${esc(t('数量', 'Qty'))}</th>
          <th class="num col-price">${esc(t('单价', 'Unit Price'))}</th>
          <th class="num col-amount">${esc(t('金额', 'Amount'))}</th>
        </tr>
      </thead>
      <tbody>
        ${rows || emptyRow}
      </tbody>
    </table>
    </div>

    <section class="summary-row">
      <div class="summary-note">
        ${esc(t('价格条款：', 'Price basis: '))}${esc(doc.tradeTerm || '—')}${portText ? '  ·  ' + esc(portText) : ''}
        <br />
        ${esc(t('所有金额均以 ', 'All amounts are stated in '))}${esc(doc.currency)}${esc(t(' 计价。', '.'))}
      </div>
      <div class="total-box">
        <div class="total-label"><span>${esc(t('合计', 'TOTAL'))}</span></div>
        <div class="total-value">${esc(money(doc.totals.totalAmount, doc.currency))}</div>
        <div class="total-sub">${esc(t('数量合计', 'Total Qty'))}: ${esc(qtyText(doc.totals.totalQty))}</div>
      </div>
    </section>

    ${piNotice}

    ${visible.has('terms') ? `<section class="terms">
      <div class="section-title">${esc(t('条款与说明', 'TERMS & CONDITIONS'))}</div>
      <div class="term-list">${termsHtml}</div>
    </section>` : ''}

    ${visible.has('bank') ? bankHtml : ''}

    ${visible.has('signatures') ? `<section class="signatures">
      <div class="sign-box">
        <div class="sign-label">${esc(signLeftTitle)}</div>
        <div>${esc(customer?.name ?? '')}</div>
        ${salespersonHtml}
        <div class="sign-line">${esc(t('授权签字 / 日期', 'Authorized Signature / Date'))}</div>
      </div>
      <div class="sign-box">
        <div class="sign-label">${esc(signRightTitle)}</div>
        <div>${esc(companyName)}</div>
        <div class="sign-line">${esc(t('授权签字 / 日期', 'Authorized Signature / Date'))}</div>
        ${visible.has('stamp') ? `<div class="stamp-hint">${esc(t('（加盖公章）', '(Company Stamp)'))}</div>` : ''}
      </div>
    </section>` : ''}

    <footer class="doc-footer">
      <span>${esc(companyName)}</span>
      <span>${esc(doc.docNo)} · ${esc(doc.versionLabel)}</span>
      <span>${esc(isPi ? t('形式发票', 'Proforma Invoice') : t('商业报价单', 'Commercial Quotation'))}</span>
    </footer>
  </div>
</body>
</html>`;
}
