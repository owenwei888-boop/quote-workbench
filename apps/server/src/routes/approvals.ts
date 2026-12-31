import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import {
  customers,
  quoteApprovals,
  quoteItems,
  quotes,
  users,
  type QuoteApprovalRow,
  type QuoteRow,
} from '../db/schema.js';
import { fail, hasPermission, nowIso, parseBody, parseId, requirePermission, type AppEnv } from '../lib/http.js';
import { approvalToJson, evaluateApproval, getApprovalSettings, getLatestQuoteApproval, saveApprovalSettings } from '../services/approval.js';
import { calcForItems, buildQuoteDetail, expireDueQuotes, missingCostFxCurrencies } from '../services/quotes.js';
import { getScopedOwnerIds } from '../services/rbac.js';
import { writeAudit } from '../services/audit.js';
import { formatMoneyText, formatShanghaiTime, notifyFeishu } from '../services/feishu.js';

const submitSchema = z.object({
  note: z.string().trim().max(1000, '提交说明不能超过 1000 字').optional().default(''),
});

const approveSchema = z.object({
  note: z.string().trim().max(1000, '审批意见不能超过 1000 字').optional().default(''),
});

const rejectSchema = z.object({
  reason: z.string().trim().min(1, '请填写驳回原因').max(1000, '驳回原因不能超过 1000 字'),
});

const approvalSettingsSchema = z.object({
  minGrossMarginPct: z.number().finite().min(0, '最低毛利率不能小于 0').max(100, '最低毛利率不能大于 100'),
  blockSelfApproval: z.boolean(),
});

function quoteOwnerAllowed(db: AppDb, user: Parameters<typeof getScopedOwnerIds>[1], ownerId: number | null): boolean {
  const ids = getScopedOwnerIds(db, user);
  if (ids === null) return true;
  return ownerId !== null && ids.includes(ownerId);
}

function queueItem(
  row: QuoteApprovalRow,
  quote: QuoteRow,
  customerName: string,
  names: Map<number, string>,
) {
  return {
    ...approvalToJson(row, names, true),
    quoteNo: quote.quoteNo,
    title: quote.title,
    customerName,
    currency: quote.currency,
    ownerId: quote.ownerId,
    ownerName: quote.ownerId !== null ? (names.get(quote.ownerId) ?? '未知用户') : '',
  };
}

export function registerApprovalRoutes(app: Hono<AppEnv>, db: AppDb): void {
  // 审批工作台：待审批 + 最近审批记录；按审批人的数据范围过滤
  app.get('/api/quote-approvals', (c) => {
    const forbidden = requirePermission(c, 'quotes.approve');
    if (forbidden) return forbidden;
    expireDueQuotes(db);
    const user = c.get('user');
    const scopeIds = getScopedOwnerIds(db, user);
    const userRows = db.select({ id: users.id, name: users.name }).from(users).all();
    const names = new Map(userRows.map((u) => [u.id, u.name]));
    const customerRows = db.select({ id: customers.id, name: customers.name }).from(customers).all();
    const customerNames = new Map(customerRows.map((c) => [c.id, c.name]));
    const quoteRows = db.select().from(quotes).all();
    const quoteMap = new Map(quoteRows.map((q) => [q.id, q]));
    const allowedQuoteIds = new Set<number>();
    for (const quote of quoteRows) {
      if (scopeIds === null || (quote.ownerId !== null && scopeIds.includes(quote.ownerId))) allowedQuoteIds.add(quote.id);
    }

    const rows = db.select().from(quoteApprovals).orderBy(desc(quoteApprovals.id)).all();
    const pending: ReturnType<typeof queueItem>[] = [];
    const history: ReturnType<typeof queueItem>[] = [];
    const seenPendingQuotes = new Set<number>();
    for (const row of rows) {
      if (!allowedQuoteIds.has(row.quoteId)) continue;
      const quote = quoteMap.get(row.quoteId);
      if (!quote) continue;
      const customerName = customerNames.get(quote.customerId) ?? '';
      if (row.status === 'pending') {
        if (quote.status !== 'pending_approval' || seenPendingQuotes.has(row.quoteId)) continue;
        seenPendingQuotes.add(row.quoteId);
        pending.push(queueItem(row, quote, customerName, names));
      } else if (history.length < 100) {
        history.push(queueItem(row, quote, customerName, names));
      }
    }
    return c.json({
      pending,
      history,
      settings: getApprovalSettings(db),
      canEditSettings: hasPermission(user, 'settings.manage'),
    });
  });

  // 审批规则配置：审批人可读，改动需 settings.manage
  app.get('/api/quote-approval-settings', (c) => {
    const user = c.get('user');
    if (!hasPermission(user, 'quotes.approve') && !hasPermission(user, 'settings.manage')) {
      return fail(c, 403, 'FORBIDDEN', '没有查看报价审批规则的权限');
    }
    return c.json({ settings: getApprovalSettings(db), canEdit: hasPermission(user, 'settings.manage') });
  });

  app.put('/api/quote-approval-settings', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, approvalSettingsSchema);
    if (!parsed.ok) return parsed.response;
    const before = getApprovalSettings(db);
    const settings = saveApprovalSettings(db, parsed.data);
    writeAudit(db, c.get('user').id, 'APPROVAL_SETTINGS_UPDATE', 'settings', 'quote_approval', { before, after: settings });
    return c.json({ settings });
  });

  app.post('/api/quotes/:id/submit-approval', async (c) => {
    const forbidden = requirePermission(c, 'quotes.submit');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const user = c.get('user');
    if (!quoteOwnerAllowed(db, user, quote.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (quote.status !== 'draft') return fail(c, 409, 'QUOTE_NOT_DRAFT', '仅草稿状态可以提交审批');
    const parsed = await parseBody(c, submitSchema);
    if (!parsed.ok) return parsed.response;
    const items = db.select().from(quoteItems).where(eq(quoteItems.quoteId, id)).all();
    if (items.length === 0) return fail(c, 400, 'EMPTY_QUOTE', '报价单还没有明细，不能提交审批');
    const missingCurrencies = missingCostFxCurrencies(db, items);
    if (missingCurrencies.length > 0) return fail(c, 409, 'PROFIT_UNAVAILABLE', '缺少成本币种 ' + missingCurrencies.join('、') + ' 兑 CNY 的有效汇率，无法准确核算利润并提交审批');
    const calc = calcForItems(items, quote.fxRate, db);
    const approvalSettings = getApprovalSettings(db);
    const evaluation = evaluateApproval({
      itemCount: items.length,
      totalAmount: calc.totalAmount,
      totalCost: calc.totalCost,
      totalProfit: calc.totalProfit,
      grossMarginPct: calc.grossMarginPct,
    }, approvalSettings.minGrossMarginPct);
    const triggerReason = evaluation.required ? evaluation.reasons.join('；') : '主动提交审批';
    const now = nowIso();
    let approvalId = 0;
    db.transaction((tx) => {
      const inserted = tx
        .insert(quoteApprovals)
        .values({
          quoteId: id,
          status: 'pending',
          triggerReason,
          requestNote: parsed.data.note,
          totalAmount: calc.totalAmount,
          totalCost: calc.totalCost,
          totalProfit: calc.totalProfit,
          grossMarginPct: calc.grossMarginPct,
          requestedBy: user.id,
          requestedAt: now,
        })
        .returning()
        .get();
      approvalId = inserted.id;
      tx.update(quotes).set({ status: 'pending_approval', updatedAt: now }).where(eq(quotes.id, id)).run();
    });
    writeAudit(db, user.id, 'QUOTE_SUBMIT_APPROVAL', 'quote', id, {
      approvalId,
      triggerReason,
      totalAmount: calc.totalAmount,
      grossMarginPct: calc.grossMarginPct,
    });
    const customerName = db.select({ name: customers.name }).from(customers).where(eq(customers.id, quote.customerId)).get()?.name;
    notifyFeishu(db, 'approval_submit', {
      title: '报价待审批 · ' + quote.quoteNo,
      template: 'orange',
      lines: [
        '**报价单：**' + quote.quoteNo,
        '**客户：**' + (customerName || '未填写'),
        '**金额：**' + formatMoneyText(quote.currency, calc.totalAmount),
        '**触发原因：**' + triggerReason,
        '**提交人：**' + user.name + (parsed.data.note ? '\n**提交说明：**' + parsed.data.note : ''),
        '**提交时间：**' + formatShanghaiTime(now),
      ],
      path: '/approvals',
      fallbackOrigin: new URL(c.req.url).origin,
    });
    return c.json({ quote: buildQuoteDetail(db, id, user) });
  });

  app.post('/api/quotes/:id/withdraw-approval', (c) => {
    const forbidden = requirePermission(c, 'quotes.submit');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const user = c.get('user');
    if (!quoteOwnerAllowed(db, user, quote.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (quote.status !== 'pending_approval') return fail(c, 409, 'APPROVAL_NOT_PENDING', '仅待审批报价可以撤回');
    const current = getLatestQuoteApproval(db, id);
    if (!current || current.status !== 'pending') return fail(c, 409, 'APPROVAL_NOT_PENDING', '没有可撤回的待审批申请');
    const now = nowIso();
    db.transaction((tx) => {
      tx.update(quoteApprovals)
        .set({ status: 'withdrawn', decidedBy: user.id, decidedAt: now, decisionNote: '提交人撤回' })
        .where(eq(quoteApprovals.id, current.id))
        .run();
      tx.update(quotes).set({ status: 'draft', updatedAt: now }).where(eq(quotes.id, id)).run();
    });
    writeAudit(db, user.id, 'QUOTE_WITHDRAW_APPROVAL', 'quote', id, { approvalId: current.id });
    return c.json({ quote: buildQuoteDetail(db, id, user) });
  });

  app.post('/api/quotes/:id/approve', async (c) => {
    const forbidden = requirePermission(c, 'quotes.approve');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const user = c.get('user');
    if (!quoteOwnerAllowed(db, user, quote.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (quote.status !== 'pending_approval') return fail(c, 409, 'APPROVAL_NOT_PENDING', '仅待审批报价可以通过');
    const parsed = await parseBody(c, approveSchema);
    if (!parsed.ok) return parsed.response;
    const current = getLatestQuoteApproval(db, id);
    if (!current || current.status !== 'pending') return fail(c, 409, 'APPROVAL_NOT_PENDING', '没有待审批申请');
    const approvalSettings = getApprovalSettings(db);
    if (approvalSettings.blockSelfApproval && current.requestedBy === user.id) {
      return fail(c, 403, 'SELF_APPROVAL_FORBIDDEN', '已开启提交人不可自审，请由其他审批人处理');
    }
    const now = nowIso();
    db.transaction((tx) => {
      tx.update(quoteApprovals)
        .set({ status: 'approved', decidedBy: user.id, decidedAt: now, decisionNote: parsed.data.note || null })
        .where(eq(quoteApprovals.id, current.id))
        .run();
      tx.update(quotes).set({ status: 'approved', updatedAt: now }).where(eq(quotes.id, id)).run();
    });
    writeAudit(db, user.id, 'QUOTE_APPROVE', 'quote', id, {
      approvalId: current.id,
      totalAmount: current.totalAmount,
      grossMarginPct: current.grossMarginPct,
    });
    const approvedCustomer = db.select({ name: customers.name }).from(customers).where(eq(customers.id, quote.customerId)).get()?.name;
    notifyFeishu(db, 'approval_decide', {
      title: '报价审批通过 · ' + quote.quoteNo,
      template: 'green',
      lines: [
        '**报价单：**' + quote.quoteNo,
        '**客户：**' + (approvedCustomer || '未填写'),
        '**金额：**' + formatMoneyText(quote.currency, current.totalAmount),
        '**审批人：**' + user.name,
        '**审批意见：**' + (parsed.data.note || '同意'),
        '**审批时间：**' + formatShanghaiTime(now),
      ],
      path: '/quotes/' + id,
      fallbackOrigin: new URL(c.req.url).origin,
    });
    return c.json({ quote: buildQuoteDetail(db, id, user) });
  });

  app.post('/api/quotes/:id/reject', async (c) => {
    const forbidden = requirePermission(c, 'quotes.approve');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '报价单 ID 不合法');
    const quote = db.select().from(quotes).where(eq(quotes.id, id)).get();
    if (!quote) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    const user = c.get('user');
    if (!quoteOwnerAllowed(db, user, quote.ownerId)) return fail(c, 404, 'NOT_FOUND', '报价单不存在');
    if (quote.status !== 'pending_approval') return fail(c, 409, 'APPROVAL_NOT_PENDING', '仅待审批报价可以驳回');
    const parsed = await parseBody(c, rejectSchema);
    if (!parsed.ok) return parsed.response;
    const current = getLatestQuoteApproval(db, id);
    if (!current || current.status !== 'pending') return fail(c, 409, 'APPROVAL_NOT_PENDING', '没有待审批申请');
    const approvalSettings = getApprovalSettings(db);
    if (approvalSettings.blockSelfApproval && current.requestedBy === user.id) {
      return fail(c, 403, 'SELF_APPROVAL_FORBIDDEN', '已开启提交人不可自审，请由其他审批人处理');
    }
    const now = nowIso();
    db.transaction((tx) => {
      tx.update(quoteApprovals)
        .set({ status: 'rejected', decidedBy: user.id, decidedAt: now, decisionNote: parsed.data.reason })
        .where(eq(quoteApprovals.id, current.id))
        .run();
      tx.update(quotes).set({ status: 'draft', updatedAt: now }).where(eq(quotes.id, id)).run();
    });
    writeAudit(db, user.id, 'QUOTE_REJECT', 'quote', id, { approvalId: current.id, reason: parsed.data.reason });
    const rejectedCustomer = db.select({ name: customers.name }).from(customers).where(eq(customers.id, quote.customerId)).get()?.name;
    notifyFeishu(db, 'approval_decide', {
      title: '报价审批驳回 · ' + quote.quoteNo,
      template: 'red',
      lines: [
        '**报价单：**' + quote.quoteNo,
        '**客户：**' + (rejectedCustomer || '未填写'),
        '**金额：**' + formatMoneyText(quote.currency, current.totalAmount),
        '**审批人：**' + user.name,
        '**驳回原因：**' + parsed.data.reason,
        '**审批时间：**' + formatShanghaiTime(now),
      ],
      path: '/quotes/' + id,
      fallbackOrigin: new URL(c.req.url).origin,
    });
    return c.json({ quote: buildQuoteDetail(db, id, user) });
  });
}

