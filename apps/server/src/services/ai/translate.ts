import { eq } from 'drizzle-orm';
import type { AppDb } from '../../db/index.js';
import { conversations, messages } from '../../db/schema.js';
import { chatViaGateway, AiGatewayError, AiNotConfiguredError } from './gateway.js';
import { getAiSettings } from './settings.js';

const TRADITIONAL_HINTS = /[體國學發後裡為與門車書長東陽實點語說時會來個們開關這樣還過對應無從產區價買賣]/;

/** 轻量源语种预判：区分简繁中文；纯数字/单位/型号返回 null。 */
export function detectLang(textInput: string): string | null {
  const text = textInput.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '');
  if (!text) return null;
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';
  if (/[\uac00-\ud7af]/.test(text)) return 'ko';
  if (/[\u4e00-\u9fff]/.test(text)) return TRADITIONAL_HINTS.test(text) ? 'zh-TW' : 'zh-CN';
  if (/[\u0400-\u04ff]/.test(text)) return 'ru';
  if (/[\u0600-\u06ff]/.test(text)) return 'ar';
  if (/^[A-Za-z0-9._\/#+\-×*:(),\s]+$/.test(text)) {
    const tokens = text.trim().split(/\s+/);
    const unitOnly = /^(?:pcs?|sets?|units?|pumps?|w|kw|v|hz|mm|cm|m|kg|g|usd|eur|cny|fob|cif|moq|inch|inches)$/i;
    const natural = tokens.some((token) => /[a-z]{2,}/.test(token) && /[A-Za-z]{3,}/.test(token) && !unitOnly.test(token));
    if (!natural) return null;
  }
  if (/[ñ¿¡]/.test(text) || /\b(?:hola|gracias|necesito|por favor|cotización|cantidad)\b/i.test(text)) return 'es';
  if (/[äöüß]/i.test(text) || /\b(?:hallo|danke|brauche|angebot|menge)\b/i.test(text)) return 'de';
  if (/[àâçèéêëîïôùûüÿœ]/i.test(text) || /\b(?:bonjour|merci|besoin|devis|quantité)\b/i.test(text)) return 'fr';
  if (/[ãõ]/i.test(text) || /\b(?:olá|obrigado|preciso|cotação|quantidade)\b/i.test(text)) return 'pt';
  return 'en';
}

export function normalizeLang(lang: string | null | undefined): string {
  return String(lang ?? '').trim().replace(/_/g, '-').toLowerCase();
}

export function sameLang(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normalizeLang(a);
  const y = normalizeLang(b);
  if (!x || !y) return false;
  if (x.startsWith('zh') || y.startsWith('zh')) return x === y;
  return x.split('-')[0] === y.split('-')[0];
}

export function shouldSkipTranslation(text: string, targetLang: string): { skip: boolean; detected: string | null } {
  const detected = detectLang(text);
  return { detected, skip: detected === null || sameLang(detected, targetLang) };
}

export async function translateText(db: AppDb, options: { text: string; targetLang: string; actorId?: number | null }): Promise<{ translation: string; detected: string | null; skipped: boolean }> {
  const { detected, skip } = shouldSkipTranslation(options.text, options.targetLang);
  if (skip) return { translation: options.text, detected, skipped: true };
  const result = await chatViaGateway(db, {
    kind: 'text',
    stream: false,
    actorId: options.actorId ?? null,
    maxTokens: 1800,
    messages: [
      { role: 'system', content: 'You are a professional B2B foreign-trade translator. Translate the user text into ' + options.targetLang + '. Preserve model numbers, quantities, units, product names and formatting. Output only the translation, with no explanation.' },
      { role: 'user', content: options.text },
    ],
  });
  return { translation: (result.text ?? '').trim(), detected, skipped: false };
}

/** 入站消息落库后的异步翻译；任何失败只 warn，绝不阻断入站主链路。 */
export async function translateInboundMessage(db: AppDb, conversationId: number, messageId: number): Promise<void> {
  try {
    const settings = getAiSettings(db);
    if (!settings.inboundAutoTranslate) return;
    const message = db.select().from(messages).where(eq(messages.id, messageId)).get();
    if (!message || message.conversationId !== conversationId || message.direction !== 'inbound') return;
    const target = settings.workingLanguage || 'zh-CN';
    const { detected, skip } = shouldSkipTranslation(message.content, target);
    if (detected && !message.lang) db.update(messages).set({ lang: detected }).where(eq(messages.id, messageId)).run();
    if (skip || message.translationText || message.translationLocked) return;
    const result = await translateText(db, { text: message.content, targetLang: target, actorId: null });
    const latest = db.select().from(messages).where(eq(messages.id, messageId)).get();
    if (!latest || latest.translationLocked || latest.translationText) return;
    db.update(messages).set({ translationText: result.translation, translationLang: target, lang: detected ?? latest.lang }).where(eq(messages.id, messageId)).run();
  } catch (error) {
    if (!(error instanceof AiNotConfiguredError)) {
      console.warn('[ai] inbound translation skipped:', error instanceof AiGatewayError ? error.code : error instanceof Error ? error.message : String(error));
    }
  }
}

export function resolveReplyLang(db: AppDb, conversationId: number, fallback = 'en'): string {
  const conv = db.select().from(conversations).where(eq(conversations.id, conversationId)).get();
  if (conv?.replyLang && conv.replyLangLocked) return conv.replyLang;
  if (conv?.replyLang) return conv.replyLang;
  const latestInbound = db.select().from(messages).where(eq(messages.conversationId, conversationId)).all().filter((row) => row.direction === 'inbound').pop();
  return detectLang(latestInbound?.content ?? '') ?? fallback;
}
