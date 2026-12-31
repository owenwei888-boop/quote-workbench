import { and, asc, eq, inArray } from 'drizzle-orm';
import type { AppDb } from '../../db/index.js';
import { conversations, inboxAttachments, messages, productVariants, products } from '../../db/schema.js';
import { parseJsonArray, parseJsonObject } from '../../lib/http.js';
import { parseSpecs } from '../quotes.js';

export interface ProductContextVariant {
  sku: string;
  nameZh: string;
  nameEn: string;
  specs: Record<string, string>;
  unit: string;
  moq: number | null;
}

export interface ProductContextItem {
  sku: string;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  specs: Record<string, string>;
  unit: string;
  moq: number | null;
  hsCode: string;
  packaging: {
    model: string;
    carton: { lengthCm: number | null; widthCm: number | null; heightCm: number | null; pcsPerCarton: number | null; grossWeightKg: number | null; netWeightKg: number | null };
    detail: Record<string, unknown>;
  };
  variants: ProductContextVariant[];
}

const PACKAGING_EXTRA_KEYS = new Set([
  'palletLengthCm', 'palletWidthCm', 'palletHeightCm', 'pcsPerPallet',
  'rollLengthM', 'rollWidthCm', 'rollDiameterCm', 'pcsPerRoll',
  'grossWeightKg', 'qtyPerSet', 'lengthCm', 'widthCm', 'heightCm', 'name',
]);

function safePackagingDetail(json: string): Record<string, unknown> {
  const raw = parseJsonObject<Record<string, unknown>>(json, {});
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (PACKAGING_EXTRA_KEYS.has(key) && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null)) result[key] = value;
  }
  if (Array.isArray(raw.boxes)) {
    result.boxes = raw.boxes.slice(0, 20).map((box) => {
      const b = box && typeof box === 'object' ? box as Record<string, unknown> : {};
      return Object.fromEntries(Object.entries(b).filter(([key, value]) => PACKAGING_EXTRA_KEYS.has(key) && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null)));
    });
  }
  return result;
}

/** D5 红线：仅白名单产品公开字段，绝不包含 unitCost/costTiers/defaultPrice/defaultCurrency/supplier。 */
export function buildProductContext(db: AppDb, ids: number[]): ProductContextItem[] {
  if (ids.length === 0) return [];
  const rows = db.select().from(products).where(inArray(products.id, ids)).all();
  const map = new Map(rows.map((row) => [row.id, row]));
  const variantRows = db
    .select()
    .from(productVariants)
    .where(and(inArray(productVariants.productId, ids), eq(productVariants.active, true)))
    .orderBy(asc(productVariants.id))
    .all();
  const variantsByProduct = new Map<number, ProductContextVariant[]>();
  for (const row of variantRows) {
    const list = variantsByProduct.get(row.productId) ?? [];
    list.push({
      sku: row.sku,
      nameZh: row.nameZh,
      nameEn: row.nameEn,
      specs: parseSpecs(row.specsJson),
      unit: row.unit,
      moq: row.moq,
    });
    variantsByProduct.set(row.productId, list);
  }
  return ids.flatMap((id) => {
    const p = map.get(id);
    if (!p || !p.active) return [];
    return [{
      sku: p.sku,
      nameZh: p.nameZh,
      nameEn: p.nameEn,
      descZh: p.descZh,
      descEn: p.descEn,
      specs: parseSpecs(p.specsJson),
      unit: p.unit,
      moq: p.moq,
      hsCode: p.hsCode,
      packaging: {
        model: p.packagingModel,
        carton: {
          lengthCm: p.cartonLCm,
          widthCm: p.cartonWCm,
          heightCm: p.cartonHCm,
          pcsPerCarton: p.pcsPerCarton,
          grossWeightKg: p.grossWeightKg,
          netWeightKg: p.netWeightKg,
        },
        detail: safePackagingDetail(p.packagingJson),
      },
      variants: variantsByProduct.get(id) ?? [],
    }];
  });
}

export type ContextScope = 20 | 50 | 100 | 'all';

export interface ConversationContextMessage {
  id: number;
  direction: 'inbound' | 'outbound';
  senderName: string;
  createdAt: string;
  content: string;
  translationText: string | null;
  translationLang: string | null;
}

export interface ConversationContextAudio {
  id: number;
  status: string;
  transcriptText: string | null;
  transcriptLang: string | null;
  transcriptLocked: boolean;
  placeholder: string;
}

export interface ConversationContext {
  conversation: { contactName: string; companyName: string; country: string; channel: string; subject: string; replyLang: string | null; replyLangLocked: boolean };
  messages: ConversationContextMessage[];
  audios: ConversationContextAudio[];
  readCount: number;
}

function safeConversation(row: typeof conversations.$inferSelect): ConversationContext['conversation'] {
  return {
    contactName: row.contactName,
    companyName: row.companyName,
    country: row.country,
    channel: row.channel,
    subject: row.subject,
    replyLang: row.replyLang,
    replyLangLocked: row.replyLangLocked,
  };
}

/** 会话上下文白名单：不含 email/phone/internal_note/成本，自动保留首条 inbound 与语音转写。 */
export function loadConversationContext(db: AppDb, conversationId: number, scope: ContextScope = 20): ConversationContext {
  const conv = db.select().from(conversations).where(eq(conversations.id, conversationId)).get();
  if (!conv) throw new Error('CONVERSATION_NOT_FOUND');
  const all = db.select().from(messages).where(eq(messages.conversationId, conversationId)).orderBy(asc(messages.id)).all();
  let selected = scope === 'all' ? all : all.slice(-scope);
  const firstInbound = all.find((row) => row.direction === 'inbound');
  if (firstInbound && !selected.some((row) => row.id === firstInbound.id)) selected = [firstInbound, ...selected];
  const audioRows = db.select().from(inboxAttachments).where(eq(inboxAttachments.conversationId, conversationId)).orderBy(asc(inboxAttachments.id)).all();
  return {
    conversation: safeConversation(conv),
    messages: selected.map((row) => ({
      id: row.id,
      direction: row.direction,
      senderName: row.senderName,
      createdAt: row.createdAt,
      content: row.content,
      translationText: row.translationText,
      translationLang: row.translationLang,
    })),
    audios: audioRows.slice(-10).map((row) => ({
      id: row.id,
      status: row.transcriptStatus,
      transcriptText: row.transcriptStatus === 'done' ? row.transcriptText : null,
      transcriptLang: row.transcriptLang,
      transcriptLocked: row.transcriptLocked,
      placeholder: row.transcriptStatus === 'done' ? '' : '[音频附件 #' + row.id + '，尚未转写]',
    })),
    readCount: selected.length,
  };
}

export function formatConversationContext(ctx: ConversationContext): string {
  const lines: string[] = [];
  const c = ctx.conversation;
  lines.push('会话信息：' + [c.contactName, c.companyName, c.country, c.channel, c.subject].filter(Boolean).join(' · '));
  if (ctx.messages.length > 0) {
    lines.push('消息记录（实际读取 ' + ctx.readCount + ' 条）：');
    for (const m of ctx.messages) {
      lines.push('[' + (m.direction === 'inbound' ? '客户' : '我方') + ' · ' + m.senderName + ' · ' + m.createdAt + '] ' + m.content);
      if (m.translationText) lines.push('  [工作语言译文] ' + m.translationText);
    }
  }
  for (const audio of ctx.audios) {
    if (audio.transcriptText) lines.push('[语音转写 #' + audio.id + (audio.transcriptLang ? ' ' + audio.transcriptLang : '') + '] ' + audio.transcriptText);
    else if (audio.placeholder) lines.push(audio.placeholder);
  }
  return lines.join('\n');
}

export function formatProductContext(items: ProductContextItem[]): string {
  if (items.length === 0) return '';
  return JSON.stringify(items);
}
