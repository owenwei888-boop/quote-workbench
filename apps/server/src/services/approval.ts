import { desc, eq, inArray } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import { appSettings, quoteApprovals, type QuoteApprovalRow } from '../db/schema.js';

/** 报价毛利率低于该百分比（或预估利润为负）时，必须先通过审批才能生成正式版本。 */
export const APPROVAL_MIN_GROSS_MARGIN_PCT = 10;
const SETTING_MIN_MARGIN = 'quote_approval_min_gross_margin_pct';
const SETTING_BLOCK_SELF = 'quote_approval_block_self_approval';

export interface ApprovalSettings {
  minGrossMarginPct: number;
  blockSelfApproval: boolean;
}

export const DEFAULT_APPROVAL_SETTINGS: ApprovalSettings = {
  minGrossMarginPct: APPROVAL_MIN_GROSS_MARGIN_PCT,
  blockSelfApproval: false,
};

export function getApprovalSettings(db: AppDb): ApprovalSettings {
  const rows = db
    .select()
    .from(appSettings)
    .where(inArray(appSettings.key, [SETTING_MIN_MARGIN, SETTING_BLOCK_SELF]))
    .all();
  const values = new Map(rows.map((r) => [r.key, r.value]));
  const marginRaw = values.get(SETTING_MIN_MARGIN);
  const margin = marginRaw === undefined ? NaN : Number(marginRaw);
  const blockRaw = values.get(SETTING_BLOCK_SELF);
  return {
    minGrossMarginPct: Number.isFinite(margin) && margin >= 0 && margin <= 100 ? margin : DEFAULT_APPROVAL_SETTINGS.minGrossMarginPct,
    blockSelfApproval: blockRaw === 'true' || blockRaw === '1',
  };
}

export function saveApprovalSettings(db: AppDb, next: ApprovalSettings): ApprovalSettings {
  db.transaction((tx) => {
    tx.insert(appSettings)
      .values({ key: SETTING_MIN_MARGIN, value: String(next.minGrossMarginPct) })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: String(next.minGrossMarginPct) } })
      .run();
    tx.insert(appSettings)
      .values({ key: SETTING_BLOCK_SELF, value: next.blockSelfApproval ? 'true' : 'false' })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: next.blockSelfApproval ? 'true' : 'false' } })
      .run();
  });
  return getApprovalSettings(db);
}

export interface ApprovalMetrics {
  itemCount: number;
  totalAmount: number;
  totalCost: number;
  totalProfit: number;
  grossMarginPct: number | null;
}

export interface ApprovalEvaluation {
  required: boolean;
  reasons: string[];
}

export function evaluateApproval(
  metrics: ApprovalMetrics,
  minGrossMarginPct: number = APPROVAL_MIN_GROSS_MARGIN_PCT,
): ApprovalEvaluation {
  const reasons: string[] = [];
  if (metrics.itemCount === 0) return { required: false, reasons };
  if (metrics.totalProfit < 0) reasons.push('预估总利润为负');
  if (metrics.grossMarginPct !== null && metrics.grossMarginPct < minGrossMarginPct) {
    reasons.push('毛利率低于 ' + minGrossMarginPct + '% 的最低要求');
  }
  return { required: reasons.length > 0, reasons };
}

export function getLatestQuoteApproval(db: AppDb, quoteId: number): QuoteApprovalRow | undefined {
  return db
    .select()
    .from(quoteApprovals)
    .where(eq(quoteApprovals.quoteId, quoteId))
    .orderBy(desc(quoteApprovals.id))
    .limit(1)
    .get();
}

export function approvalToJson(
  row: QuoteApprovalRow,
  names: Map<number, string>,
  includeMetrics: boolean,
) {
  return {
    id: row.id,
    quoteId: row.quoteId,
    status: row.status,
    triggerReason: row.triggerReason,
    requestNote: row.requestNote,
    requestedBy: row.requestedBy !== null ? { id: row.requestedBy, name: names.get(row.requestedBy) ?? '未知用户' } : null,
    requestedAt: row.requestedAt,
    decidedBy: row.decidedBy !== null ? { id: row.decidedBy, name: names.get(row.decidedBy) ?? '未知用户' } : null,
    decidedAt: row.decidedAt,
    decisionNote: row.decisionNote,
    ...(includeMetrics
      ? {
          totalAmount: row.totalAmount,
          totalCost: row.totalCost,
          totalProfit: row.totalProfit,
          grossMarginPct: row.grossMarginPct,
        }
      : {}),
  };
}

