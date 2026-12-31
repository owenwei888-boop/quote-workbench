import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import * as schema from '../db/schema.js';
import { htmlToPdf } from '../documents/pdf.js';
import { renderDocumentHtml } from '../documents/render.js';
import {
  buildLiveDocument,
  buildPiDocument,
  buildVersionSnapshot,
  getLatestVersionRow,
  getVersionRow,
  nextPiNo,
  parseVersionSnapshot,
} from '../documents/service.js';
import type { DocLanguage, DocTemplate, DocumentSnapshot } from '../documents/types.js';
import { fail, hasPermission, nowIso, parseBody, parseId, requirePermission, type AppEnv, type AuthUser } from '../lib/http.js';
import { calcForItems, buildQuoteDetail, missingCostFxCurrencies } from '../services/quotes.js';
import { writeAudit } from '../services/audit.js';
import { canAccessOwner } from '../services/rbac.js';
import { evaluateApproval, getApprovalSettings } from '../services/approval.js';
import { getTemplateOptions, templateExists } from '../services/quoteTemplates.js';
import { formatMoneyText, formatShanghaiTime, notifyFeishu } from '../services/feishu.js';

const issueVersionSchema = z.object({
  language: z.enum(['zh', 'en']).optional(),
  templateCode: z.string().trim().min(1).max(80).optional(),
});

const issuePiSchema = z.object({
  versionNo: z.number().int().positive().optional(),
  language: z.enum(['zh', 'en']).optional(),
  templateCode: z.string().trim().min(1).max(80).optional(),
});

const wonSchema = z.object({
  note: z.string().trim().max(2000).optional().default(''),
});

const cancelSchema = z.object({
  reason: z.string().trim().max(500).optional().default(''),
});

function languageFrom(value: string | undefined): DocLanguage | undefined {
  if (value === 'zh') return 'zh';
  if (value === 'en') return 'en';
  return undefined;
}

function templateFrom(db: AppDb, value: string | undefined): DocTemplate | undefined {
  const code = value?.trim();
  if (!code) return undefined;
  return templateExists(db, code) ? code : undefined;
}

function piSummary(row: schema.ProformaInvoiceRow) {
  return {
    id: row.id,
    piNo: row.piNo,
    quoteId: row.quoteId,
    quoteVersionId: row.quoteVersionId,
    versionNo: row.versionNo,
    language: row.language,
    templateCode: row.templateCode,
    currency: row.currency,
    totalAmount: row.totalAmount,
    customerId: row.customerId,
    customerName: row.customerName,
    status: row.status,
    issuedAt: row.issuedAt,
    wonAt: row.wonAt,
    wonNote: row.wonNote,
    cancelledAt: row.cancelledAt,
    cancelReason: row.cancelReason,
  };
}

function pdfHeaders(filename: string, inline: boolean): Record<string, string> {
  return {
    'Content-Type': 'application/pdf',
    'Content-Disposition': (inline ? 'inline' : 'attachment') + '; filename="' + filename.replace(/"/g, '') + '"',
    'Cache-Control': 'no-store',
  };
}

/** 解析报价单要渲染的文档：指定版本 → 历史快照；草稿 → 实时数据；已发送默认最新版本。 */
function resolveQuoteDoc(
  db: AppDb,
  quoteId: number,
  query: { lang?: string; template?: string; version?: string },
  user: AuthUser,
): { doc: DocumentSnapshot; versionNo: number | null } | null {
  const quote = db.select().from(schema.quotes).where(eq(schema.quotes.id, quoteId)).get();
  if (!quote) return null;
  if (!canAccessOwner(db, user, quote.ownerId)) return null;
  const lang = languageFrom(query.lang);
  const template = templateFrom(db, query.template);
  let versionRow: schema.QuoteVersionRow | undefined;
  const versionParam = query.version?.trim();
  if (versionParam === 'latest') {
    versionRow = getLatestVersionRow(db, quoteId);
  } else if (versionParam && /^[0-9]+$/.test(versionParam)) {
    versionRow = getVersionRow(db, quoteId, Number(versionParam));
  }
  if (!versionRow && quote.status !== 'draft') {
    versionRow = getLatestVersionRow(db, quoteId);
  }
  if (versionRow) {
    try {
      const snapshot = parseVersionSnapshot(versionRow.snapshotJson);
      const doc: DocumentSnapshot = {
        ...snapshot.doc,
        language: lang ?? snapshot.doc.language,
        ...(template ? { templateCode: template, templateOptions: getTemplateOptions(db, template) } : {}),
      };
      return { doc, versionNo: versionRow.versionNo };
    } catch {
      // 快照损坏时回退到实时数据
    }
  }
  const doc = buildLiveDocument(db, quoteId, {
    ...(lang ? { language: lang } : {}),
    ...(template ? { templateCode: template } : {}),
    versionLabel: 'DRAFT',
  });
  return doc ? { doc, versionNo: null } : null;
}

export function registerDocumentRoutes(app: Hono<AppEnv>, db: AppDb): void {
  // -------------------------------------------------------------------------
  // 报价单：版本列表 / 生成正式版本 / 派生新版本 / 打印 HTML / PDF
  // -------------------------------------------------------------------------
  app.get('/api/quotes/:id/versions', (c) => {
    const forbidden = requirePermission(c, 'quotes.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select({ id: schema.quotes.id, ownerId: schema.quotes.ownerId }).from(schema.quotes).where(eq(schema.quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (!canAccessOwner(db, c.get('user'), quote.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const admin = hasPermission(c.get('user'), 'quotes.cost.view') || hasPermission(c.get('user'), 'products.manage');
    const rows = db
      .select()
      .from(schema.quoteVersions)
      .where(eq(schema.quoteVersions.quoteId, id))
      .orderBy(desc(schema.quoteVersions.versionNo))
      .all();
    const versions = rows.map((row) => {
      let language: DocLanguage = 'en';
      let templateCode: DocTemplate = 'classic';
      let itemCount = 0;
      let costFxMissing = false;
      try {
        const snap = parseVersionSnapshot(row.snapshotJson);
        language = snap.doc.language;
        templateCode = snap.doc.templateCode;
        itemCount = snap.doc.items.length;
        costFxMissing = missingCostFxCurrencies(db, snap.internal.items ?? []).length > 0;
      } catch {
        // 保留默认值
      }
      return {
        versionNo: row.versionNo,
        createdAt: row.createdAt,
        totalAmount: row.totalAmount,
        language,
        templateCode,
        itemCount,
        ...(admin ? (costFxMissing ? { totalCost: null, totalProfit: null, profitUnavailableReason: 'COST_FX_MISSING' } : { totalCost: row.totalCost, totalProfit: row.totalProfit }) : {}),
      };
    });
    return c.json({ versions });
  });

  app.post('/api/quotes/:id/issue-version', async (c) => {
    const forbidden = requirePermission(c, 'quotes.issue');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(schema.quotes).where(eq(schema.quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (!canAccessOwner(db, c.get('user'), quote.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (quote.status !== 'draft' && quote.status !== 'approved') {
      return fail(c, 409, 'QUOTE_NOT_DRAFT', '仅草稿或已批准报价可以生成正式版本；已发送的报价请先派生新版本');
    }
    const parsed = await parseBody(c, issueVersionSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    if (data.templateCode && !templateExists(db, data.templateCode)) return fail(c, 400, 'INVALID_TEMPLATE', '打印模板不存在或已删除');
    const items = db.select().from(schema.quoteItems).where(eq(schema.quoteItems.quoteId, id)).all();
    if (items.length === 0) {
      return fail(c, 400, 'EMPTY_QUOTE', '报价单还没有明细，不能发出正式版本');
    }
    const missingCurrencies = missingCostFxCurrencies(db, items);
    if (missingCurrencies.length > 0) return fail(c, 409, 'PROFIT_UNAVAILABLE', '缺少成本币种 ' + missingCurrencies.join('、') + ' 兑 CNY 的有效汇率，无法准确核算利润并生成正式版本');
    const calc = calcForItems(items, quote.fxRate, db);
    if (quote.status === 'draft') {
      const approvalSettings = getApprovalSettings(db);
      const approvalEval = evaluateApproval({
        itemCount: items.length,
        totalAmount: calc.totalAmount,
        totalCost: calc.totalCost,
        totalProfit: calc.totalProfit,
        grossMarginPct: calc.grossMarginPct,
      }, approvalSettings.minGrossMarginPct);
      if (approvalEval.required) {
        return fail(
          c,
          409,
          'APPROVAL_REQUIRED',
          '该报价需要审批：' + approvalEval.reasons.join('；') + '。请先提交审批，通过后再生成正式版本',
          { reasons: approvalEval.reasons },
        );
      }
    }
    const latest = getLatestVersionRow(db, id);
    const versionNo = (latest?.versionNo ?? 0) + 1;
    const effectiveTemplate = data.templateCode ?? quote.templateCode ?? undefined;
    const snapshot = buildVersionSnapshot(db, id, {
      versionNo,
      ...(data.language ? { language: data.language } : {}),
      ...(effectiveTemplate && templateExists(db, effectiveTemplate) ? { templateCode: effectiveTemplate } : {}),
    });
    if (!snapshot) return fail(c, 500, 'SNAPSHOT_FAILED', '生成版本快照失败');
    const now = nowIso();
    const user = c.get('user');
    db.transaction((tx) => {
      tx.insert(schema.quoteVersions)
        .values({
          quoteId: id,
          versionNo,
          snapshotJson: JSON.stringify(snapshot),
          totalAmount: snapshot.doc.totals.totalAmount,
          totalCost: calc.totalCost,
          totalProfit: calc.totalProfit,
          pdfPath: null,
          createdBy: user.id,
          createdAt: now,
        })
        .run();
      tx.update(schema.quotes).set({ status: 'sent', updatedAt: now }).where(eq(schema.quotes.id, id)).run();
    });
    writeAudit(db, user.id, 'QUOTE_VERSION_ISSUE', 'quote', id, { versionNo, totalAmount: snapshot.doc.totals.totalAmount, language: snapshot.doc.language });
    notifyFeishu(db, 'quote_version', {
      title: '报价已发出 · ' + quote.quoteNo + ' v' + versionNo,
      template: 'blue',
      lines: [
        '**报价单：**' + quote.quoteNo + ' · v' + versionNo,
        '**客户：**' + (snapshot.doc.customer?.name || '未填写'),
        '**金额：**' + formatMoneyText(snapshot.doc.currency, snapshot.doc.totals.totalAmount),
        '**发出人：**' + user.name + ' · ' + formatShanghaiTime(now),
      ],
      path: '/quotes/' + id,
      fallbackOrigin: new URL(c.req.url).origin,
    });
    return c.json(
      {
        quote: buildQuoteDetail(db, id, user),
        version: {
          versionNo,
          createdAt: now,
          totalAmount: snapshot.doc.totals.totalAmount,
          language: snapshot.doc.language,
          templateCode: snapshot.doc.templateCode,
        },
      },
      201,
    );
  });

  app.post('/api/quotes/:id/revise', (c) => {
    const forbidden = requirePermission(c, 'quotes.issue');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(schema.quotes).where(eq(schema.quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (!canAccessOwner(db, c.get('user'), quote.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (quote.status !== 'sent' && quote.status !== 'expired') {
      return fail(c, 409, 'QUOTE_NOT_REVISABLE', '仅已发送或已过期（未签发有效 PI）的报价可以派生新版本');
    }
    const activePi = db
      .select({ id: schema.proformaInvoices.id })
      .from(schema.proformaInvoices)
      .where(and(eq(schema.proformaInvoices.quoteId, id), inArray(schema.proformaInvoices.status, ['issued', 'won'])))
      .limit(1)
      .get();
    if (activePi) return fail(c, 409, 'PI_ACTIVE', '存在有效或已赢单的 PI，请先作废 PI 后再派生新版本');
    const latest = getLatestVersionRow(db, id);
    if (!latest) return fail(c, 409, 'NO_VERSION', '尚未发出正式版本，无法派生');
    let snapshot;
    try {
      snapshot = parseVersionSnapshot(latest.snapshotJson);
    } catch {
      return fail(c, 500, 'SNAPSHOT_CORRUPT', '版本快照损坏，无法派生');
    }
    const internal = snapshot.internal;
    const now = nowIso();
    db.transaction((tx) => {
      tx.update(schema.quotes)
        .set({
          title: internal.title,
          customerId: internal.customerId,
          companyProfileId: internal.companyProfileId,
          bankAccountId: internal.bankAccountId ?? null,
          termTemplateId: internal.termTemplateId,
          language: internal.language,
          tradeTerm: internal.tradeTerm,
          portLoading: internal.portLoading,
          portDischarge: internal.portDischarge,
          validUntil: internal.validUntil,
          paymentTermsOverride: internal.paymentTermsOverride,
          note: internal.note,
          currency: internal.currency,
          fxRate: internal.fxRate,
          fxRateAt: internal.fxRateAt,
          status: 'draft',
          updatedAt: now,
        })
        .where(eq(schema.quotes.id, id))
        .run();
      tx.delete(schema.quoteItems).where(eq(schema.quoteItems.quoteId, id)).run();
      internal.items.forEach((item, index) => {
        tx.insert(schema.quoteItems)
          .values({
            quoteId: id,
            lineNo: index + 1,
            productId: item.productId,
            variantId: item.variantId ?? null,
            skuSnapshot: item.skuSnapshot,
            nameSnapshot: item.nameSnapshot,
            nameEnSnapshot: item.nameEnSnapshot ?? '',
            descSnapshot: item.descSnapshot,
            descEnSnapshot: item.descEnSnapshot ?? '',
            specSnapshot: item.specSnapshot,
            unit: item.unit,
            qty: item.qty,
            costCurrency: item.costCurrency,
            unitCost: item.unitCost,
            priceMode: item.priceMode,
            markupPct: item.markupPct,
            fixedAddon: item.fixedAddon,
            unitPrice: item.unitPrice,
            lineTotal: item.lineTotal,
            cartonLCm: item.cartonLCm,
            cartonWCm: item.cartonWCm,
            cartonHCm: item.cartonHCm,
            pcsPerCarton: item.pcsPerCarton,
            grossWeightKg: item.grossWeightKg,
            packagingModel: item.packagingModel ?? 'carton_pack',
            packagingJson: item.packagingJson ?? '{}',
          })
          .run();
      });
    });
    writeAudit(db, c.get('user').id, 'QUOTE_REVISE', 'quote', id, { fromVersion: latest.versionNo });
    return c.json({ quote: buildQuoteDetail(db, id, c.get('user')), fromVersion: latest.versionNo });
  });

  app.get('/api/quotes/:id/print', (c) => {
    const forbidden = requirePermission(c, 'quotes.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const resolved = resolveQuoteDoc(db, id, {
      lang: c.req.query('lang'),
      template: c.req.query('template'),
      version: c.req.query('version'),
    }, c.get('user'));
    if (!resolved) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    return c.html(renderDocumentHtml(resolved.doc));
  });

  app.get('/api/quotes/:id/pdf', async (c) => {
    const forbidden = requirePermission(c, 'quotes.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const resolved = resolveQuoteDoc(db, id, {
      lang: c.req.query('lang'),
      template: c.req.query('template'),
      version: c.req.query('version'),
    }, c.get('user'));
    if (!resolved) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    try {
      const pdf = await htmlToPdf(renderDocumentHtml(resolved.doc));
      const filename = resolved.doc.docNo + (resolved.versionNo ? '-v' + resolved.versionNo : '-draft') + '.pdf';
      return c.body(new Uint8Array(pdf), 200, pdfHeaders(filename, c.req.query('inline') === '1'));
    } catch (error) {
      console.error('[qw-server] PDF generation failed:', error);
      return fail(c, 500, 'PDF_FAILED', 'PDF 生成失败，请确认服务器已安装 Chrome 或 Edge 并设置 QW_CHROME_PATH');
    }
  });

  // -------------------------------------------------------------------------
  // 形式发票（PI）：签发 / 列表 / 详情 / 打印 / PDF / 赢单 / 作废
  // -------------------------------------------------------------------------
  app.post('/api/quotes/:id/proforma-invoices', async (c) => {
    const forbidden = requirePermission(c, 'pi.issue');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(schema.quotes).where(eq(schema.quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (!canAccessOwner(db, c.get('user'), quote.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (quote.status !== 'sent') {
      return fail(c, 409, 'QUOTE_NOT_SENT', '只有已发送的报价版本才能签发 PI；请先生成正式版本并标记发送');
    }
    const activePi = db
      .select({ id: schema.proformaInvoices.id })
      .from(schema.proformaInvoices)
      .where(and(eq(schema.proformaInvoices.quoteId, id), inArray(schema.proformaInvoices.status, ['issued', 'won'])))
      .limit(1)
      .get();
    if (activePi) return fail(c, 409, 'PI_ACTIVE', '该报价已存在有效或已赢单的 PI');
    const parsed = await parseBody(c, issuePiSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    if (data.templateCode && !templateExists(db, data.templateCode)) return fail(c, 400, 'INVALID_TEMPLATE', '打印模板不存在或已删除');
    const versionRow = data.versionNo ? getVersionRow(db, id, data.versionNo) : getLatestVersionRow(db, id);
    if (!versionRow) return fail(c, 404, 'VERSION_NOT_FOUND', '来源报价版本不存在');
    let versionSnapshot;
    try {
      versionSnapshot = parseVersionSnapshot(versionRow.snapshotJson);
    } catch {
      return fail(c, 500, 'SNAPSHOT_CORRUPT', '版本快照损坏，无法签发 PI');
    }
    const piNo = nextPiNo(db);
    const now = nowIso();
    const piDoc = buildPiDocument(versionSnapshot.doc, {
      piNo,
      issuedAt: now,
      ...(data.language ? { language: data.language } : {}),
      ...(data.templateCode ? { templateCode: data.templateCode, templateOptions: getTemplateOptions(db, data.templateCode) } : {}),
    });
    const user = c.get('user');
    const inserted = db.transaction((tx) => {
      const row = tx
        .insert(schema.proformaInvoices)
        .values({
          piNo,
          quoteId: id,
          quoteVersionId: versionRow.id,
          versionNo: versionRow.versionNo,
          snapshotJson: JSON.stringify(piDoc),
          language: piDoc.language,
          templateCode: piDoc.templateCode,
          currency: piDoc.currency,
          totalAmount: piDoc.totals.totalAmount,
          customerId: quote.customerId,
          customerName: piDoc.customer?.name ?? '',
          status: 'issued',
          issuedBy: user.id,
          issuedAt: now,
          createdAt: now,
        })
        .returning()
        .get();
      tx.update(schema.quotes).set({ status: 'pi_issued', updatedAt: now }).where(eq(schema.quotes.id, id)).run();
      return row;
    });
    writeAudit(db, user.id, 'PI_ISSUE', 'proforma_invoice', inserted.id, { piNo: inserted.piNo, quoteId: id, versionNo: versionRow.versionNo, totalAmount: inserted.totalAmount });
    return c.json({ pi: piSummary(inserted), quote: buildQuoteDetail(db, id, user) }, 201);
  });

  app.get('/api/proforma-invoices', (c) => {
    const forbidden = requirePermission(c, 'quotes.view');
    if (forbidden) return forbidden;
    const rows = db
      .select()
      .from(schema.proformaInvoices)
      .orderBy(desc(schema.proformaInvoices.issuedAt), desc(schema.proformaInvoices.id))
      .all();
    const quoteRows = db.select({ id: schema.quotes.id, quoteNo: schema.quotes.quoteNo, ownerId: schema.quotes.ownerId }).from(schema.quotes).all();
    const quoteMap = new Map(quoteRows.map((q) => [q.id, q.quoteNo]));
    const ownerMap = new Map(quoteRows.map((q) => [q.id, q.ownerId]));
    const user = c.get('user');
    return c.json({
      pis: rows
        .filter((row) => canAccessOwner(db, user, ownerMap.get(row.quoteId) ?? null))
        .map((row) => ({ ...piSummary(row), quoteNo: quoteMap.get(row.quoteId) ?? '' })),
    });
  });

  app.get('/api/proforma-invoices/:id', (c) => {
    const forbidden = requirePermission(c, 'quotes.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', 'PI ID 不合法');
    const row = db.select().from(schema.proformaInvoices).where(eq(schema.proformaInvoices.id, id)).get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '形式发票不存在');
    const quote = db.select({ quoteNo: schema.quotes.quoteNo, ownerId: schema.quotes.ownerId }).from(schema.quotes).where(eq(schema.quotes.id, row.quoteId)).get();
    if (!canAccessOwner(db, c.get('user'), quote?.ownerId ?? null)) return fail(c, 404, 'NOT_FOUND', '形式发票不存在');
    let doc: DocumentSnapshot | null = null;
    try {
      doc = JSON.parse(row.snapshotJson) as DocumentSnapshot;
    } catch {
      doc = null;
    }
    return c.json({ pi: { ...piSummary(row), quoteNo: quote?.quoteNo ?? '', doc } });
  });

  app.get('/api/proforma-invoices/:id/print', (c) => {
    const forbidden = requirePermission(c, 'quotes.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', 'PI ID 不合法');
    const row = db.select().from(schema.proformaInvoices).where(eq(schema.proformaInvoices.id, id)).get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '形式发票不存在');
    const ownerRow = db.select({ ownerId: schema.quotes.ownerId }).from(schema.quotes).where(eq(schema.quotes.id, row.quoteId)).get();
    if (!canAccessOwner(db, c.get('user'), ownerRow?.ownerId ?? null)) return fail(c, 404, 'NOT_FOUND', '形式发票不存在');
    try {
      const doc = JSON.parse(row.snapshotJson) as DocumentSnapshot;
      const lang = languageFrom(c.req.query('lang'));
      const frozenDoc = doc.templateOptions ? doc : { ...doc, templateOptions: getTemplateOptions(db, doc.templateCode) };
      return c.html(renderDocumentHtml({ ...frozenDoc, language: lang ?? doc.language }));
    } catch {
      return fail(c, 500, 'SNAPSHOT_CORRUPT', 'PI 快照损坏');
    }
  });

  app.get('/api/proforma-invoices/:id/pdf', async (c) => {
    const forbidden = requirePermission(c, 'quotes.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', 'PI ID 不合法');
    const row = db.select().from(schema.proformaInvoices).where(eq(schema.proformaInvoices.id, id)).get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '形式发票不存在');
    const ownerRow = db.select({ ownerId: schema.quotes.ownerId }).from(schema.quotes).where(eq(schema.quotes.id, row.quoteId)).get();
    if (!canAccessOwner(db, c.get('user'), ownerRow?.ownerId ?? null)) return fail(c, 404, 'NOT_FOUND', '形式发票不存在');
    try {
      const doc = JSON.parse(row.snapshotJson) as DocumentSnapshot;
      const lang = languageFrom(c.req.query('lang'));
      const frozenDoc = doc.templateOptions ? doc : { ...doc, templateOptions: getTemplateOptions(db, doc.templateCode) };
      const pdf = await htmlToPdf(renderDocumentHtml({ ...frozenDoc, language: lang ?? doc.language }));
      return c.body(new Uint8Array(pdf), 200, pdfHeaders(row.piNo + '.pdf', c.req.query('inline') === '1'));
    } catch (error) {
      console.error('[qw-server] PI PDF generation failed:', error);
      return fail(c, 500, 'PDF_FAILED', 'PDF 生成失败，请确认服务器已安装 Chrome 或 Edge');
    }
  });

  app.post('/api/proforma-invoices/:id/won', async (c) => {
    const forbidden = requirePermission(c, 'pi.win');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', 'PI ID 不合法');
    const row = db.select().from(schema.proformaInvoices).where(eq(schema.proformaInvoices.id, id)).get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '形式发票不存在');
    const ownerRow = db.select({ ownerId: schema.quotes.ownerId }).from(schema.quotes).where(eq(schema.quotes.id, row.quoteId)).get();
    if (!canAccessOwner(db, c.get('user'), ownerRow?.ownerId ?? null)) return fail(c, 404, 'NOT_FOUND', '形式发票不存在');
    if (row.status !== 'issued') return fail(c, 409, 'PI_NOT_ISSUED', '仅待确认（issued）状态的 PI 可以标记赢单');
    const parsed = await parseBody(c, wonSchema);
    if (!parsed.ok) return parsed.response;
    const now = nowIso();
    const updated = db.transaction((tx) => {
      const updatedRow = tx
        .update(schema.proformaInvoices)
        .set({ status: 'won', wonAt: now, wonNote: parsed.data.note || null })
        .where(eq(schema.proformaInvoices.id, id))
        .returning()
        .get();
      tx.update(schema.quotes).set({ status: 'won', updatedAt: now }).where(eq(schema.quotes.id, row.quoteId)).run();
      return updatedRow;
    });
    writeAudit(db, c.get('user').id, 'PI_WON', 'proforma_invoice', id, { piNo: row.piNo, note: parsed.data.note || '' });
    return c.json({ pi: piSummary(updated) });
  });

  app.post('/api/proforma-invoices/:id/cancel', async (c) => {
    const forbidden = requirePermission(c, 'pi.win');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', 'PI ID 不合法');
    const row = db.select().from(schema.proformaInvoices).where(eq(schema.proformaInvoices.id, id)).get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '形式发票不存在');
    const ownerRow = db.select({ ownerId: schema.quotes.ownerId }).from(schema.quotes).where(eq(schema.quotes.id, row.quoteId)).get();
    if (!canAccessOwner(db, c.get('user'), ownerRow?.ownerId ?? null)) return fail(c, 404, 'NOT_FOUND', '形式发票不存在');
    if (row.status !== 'issued') return fail(c, 409, 'PI_NOT_ISSUED', '仅待确认（issued）状态的 PI 可以作废');
    const parsed = await parseBody(c, cancelSchema);
    if (!parsed.ok) return parsed.response;
    const now = nowIso();
    const updated = db.transaction((tx) => {
      const updatedRow = tx
        .update(schema.proformaInvoices)
        .set({ status: 'cancelled', cancelledAt: now, cancelReason: parsed.data.reason || null })
        .where(eq(schema.proformaInvoices.id, id))
        .returning()
        .get();
      tx.update(schema.quotes).set({ status: 'sent', updatedAt: now }).where(eq(schema.quotes.id, row.quoteId)).run();
      // 作废 PI 后自动撤回其对外分享链接，避免旧单据继续被访问
      tx.update(schema.shareLinks)
        .set({ status: 'revoked', revokedAt: now })
        .where(
          and(
            eq(schema.shareLinks.docType, 'proforma_invoice'),
            eq(schema.shareLinks.docId, id),
            inArray(schema.shareLinks.status, ['active', 'paused']),
          ),
        )
        .run();
      return updatedRow;
    });
    writeAudit(db, c.get('user').id, 'PI_CANCEL', 'proforma_invoice', id, { piNo: row.piNo, reason: parsed.data.reason || '' });
    return c.json({ pi: piSummary(updated) });
  });
}
