import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { aiChatMessages, aiEngines, conversations, inboxAttachments, messages } from '../db/schema.js';
import { fail, nowIso, parseBody, parseId, requirePermission, type AppContext, type AppEnv, type AuthUser } from '../lib/http.js';
import { canAccessOwner } from '../services/rbac.js';
import { AiGatewayError, AiNotConfiguredError, chatViaGateway, transcribeViaGateway } from '../services/ai/gateway.js';
import { buildProductContext, formatConversationContext, formatProductContext, loadConversationContext, type ContextScope } from '../services/ai/context.js';
import { getAiSettings, isDraftTranslateAllowed } from '../services/ai/settings.js';
import { resolveReplyLang, shouldSkipTranslation, translateText } from '../services/ai/translate.js';
import { MAX_AUDIO_BYTES, SYNC_AUDIO_BYTES, audioUploadDir, detectAudio, legacyAudioUploadDir, runTranscriptionTask } from '../services/ai/transcribe.js';
import { publishConversationEvent } from '../services/events.js';
import { whatsappMediaDir } from '../services/whatsapp/webhook.js';

const CONTEXT_CHAR_LIMIT = 24_000;
const activeStreams = new Map<string, { controller: AbortController; conversationId: number }>();

interface ConversationAccessFailure { ok: false; status: 400 | 401 | 403 | 404 | 409; code: string; message: string }
interface ConversationAccessSuccess { ok: true; row: typeof conversations.$inferSelect }

function canViewConversation(db: AppDb, user: AuthUser, ownerId: number | null): boolean {
  if (ownerId === null) return true;
  return canAccessOwner(db, user, ownerId);
}

function loadConversationAccess(db: AppDb, user: AuthUser, conversationId: number, replyOnly = false): ConversationAccessSuccess | ConversationAccessFailure {
  const row = db.select().from(conversations).where(eq(conversations.id, conversationId)).get();
  if (!row) return { ok: false, status: 404, code: 'NOT_FOUND', message: '会话不存在' };
  if (!canViewConversation(db, user, row.ownerId)) return { ok: false, status: 403, code: 'FORBIDDEN', message: '无权访问该会话' };
  if (replyOnly && row.ownerId !== user.id) return { ok: false, status: 403, code: 'FORBIDDEN', message: '仅可对本人负责的会话执行回复类 AI 操作' };
  return { ok: true, row };
}

function accessFail(c: AppContext, result: ConversationAccessFailure): Response {
  return fail(c, result.status, result.code, result.message);
}

function aiErrorResponse(c: AppContext, error: unknown): Response {
  if (error instanceof AiNotConfiguredError) return fail(c, 409, 'AI_NOT_CONFIGURED', error.message);
  if (error instanceof AiGatewayError) return fail(c, 502, error.code || 'AI_GATEWAY_FAILED', error.message);
  throw error;
}

function parseConversationId(c: Context<AppEnv>): number | null {
  return parseId(c.req.param('id') ?? '');
}

function replyLangSchema() {
  return z.string().trim().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/, '语种格式不正确').max(20);
}

const chatSchema = z.object({
  question: z.string().trim().min(1, '问题不能为空').max(4000, '问题不能超过 4000 字'),
  scope: z.union([z.literal(20), z.literal(50), z.literal(100), z.literal('all')]).optional().default(20),
  productIds: z.array(z.number().int().positive()).max(5, '最多选择 5 款参考产品').optional().default([]),
  includeDraft: z.boolean().optional().default(true),
});

const writeSchema = z.object({
  mode: z.enum(['polish', 'concise', 'formal', 'draft_reply']),
  text: z.string().max(5000, '草稿不能超过 5000 字').optional().default(''),
});

function sse(event: string, data: unknown): string {
  return 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
}

function parseDraft(raw: string, includeDraft: boolean): { body: string; draft?: { text: string; textZh: string } } {
  if (!includeDraft) return { body: raw.trim() };
  const draftIdx = raw.indexOf('---DRAFT---');
  if (draftIdx < 0) return { body: raw.trim() };
  const body = raw.slice(0, draftIdx).trim();
  const rest = raw.slice(draftIdx + '---DRAFT---'.length);
  const zhIdx = rest.indexOf('---DRAFT_ZH---');
  const draftText = (zhIdx >= 0 ? rest.slice(0, zhIdx) : rest).trim();
  const draftZh = (zhIdx >= 0 ? rest.slice(zhIdx + '---DRAFT_ZH---'.length) : '').trim();
  if (!draftText && !draftZh) return { body };
  return { body, draft: { text: draftText, textZh: draftZh } };
}

function attachmentToJson(row: typeof inboxAttachments.$inferSelect) {
  return {
    id: row.id,
    conversationId: row.conversationId,
    kind: row.kind,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    durationSec: row.durationSec,
    transcriptStatus: row.transcriptStatus,
    transcriptText: row.transcriptText,
    transcriptLang: row.transcriptLang,
    transcriptLocked: row.transcriptLocked,
    transcriptOpId: row.transcriptOpId,
    transcriptedAt: row.transcriptedAt,
    uploadedBy: row.uploadedBy,
    createdAt: row.createdAt,
    audioUrl: '/api/inbox/attachments/' + row.id + '/audio',
    fileUrl: '/api/inbox/attachments/' + row.id + '/file',
  };
}

function resolveAttachmentFile(storedName: string): string | null {
  if (!storedName || path.basename(storedName) !== storedName) return null;
  const legacy = legacyAudioUploadDir();
  for (const dir of [audioUploadDir(), ...(legacy ? [legacy] : []), whatsappMediaDir()]) {
    const candidate = path.join(dir, storedName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function getAttachmentWithAccess(db: AppDb, user: AuthUser, id: number): { ok: true; row: typeof inboxAttachments.$inferSelect } | ConversationAccessFailure {
  const row = db.select().from(inboxAttachments).where(eq(inboxAttachments.id, id)).get();
  if (!row) return { ok: false, status: 404, code: 'NOT_FOUND', message: '音频附件不存在' };
  const conv = db.select().from(conversations).where(eq(conversations.id, row.conversationId)).get();
  if (!conv) return { ok: false, status: 404, code: 'NOT_FOUND', message: '会话不存在' };
  if (!canViewConversation(db, user, conv.ownerId)) return { ok: false, status: 403, code: 'FORBIDDEN', message: '无权访问该音频' };
  return { ok: true, row };
}

export function registerInboxAiRoutes(app: Hono<AppEnv>, db: AppDb): void {
  // ================= AI-2 Copilot =================
  app.post('/api/inbox/conversations/:id/ai/chat', async (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const id = parseConversationId(c);
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const user = c.get('user');
    const access = loadConversationAccess(db, user, id);
    if (!access.ok) return accessFail(c, access);
    const parsed = await parseBody(c, chatSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const textEngines = db.select({ id: aiEngines.id }).from(aiEngines).where(and(eq(aiEngines.kind, 'text'), eq(aiEngines.enabled, true))).all();
    if (textEngines.length === 0) return fail(c, 409, 'AI_NOT_CONFIGURED', '尚未配置文本 AI 引擎，请管理员到设置 → AI 引擎完成配置');

    const context = loadConversationContext(db, id, data.scope as ContextScope);
    let contextText = formatConversationContext(context);
    if (contextText.length > 16_000) contextText = contextText.slice(0, 4_000) + '\n…（中间内容过长已截断）…\n' + contextText.slice(-12_000);
    const productText = formatProductContext(buildProductContext(db, data.productIds));
    const systemPrompt = [
      '你是外贸报价工作台的销售 Copilot。请基于下列会话上下文回答用户问题；不要编造未提供的价格、成本、利润、供应商或内部备注。',
      '如需给出建议回复草稿，必须在正文之后按以下格式输出：',
      '---DRAFT---',
      '{客户语种建议回复}',
      '---DRAFT_ZH---',
      '{中文翻译}',
      '\n[会话上下文]\n' + contextText,
      ...(productText ? ['[参考选品公开字段（仅 AI 参考，不会发给客户）]\n' + productText] : []),
    ].join('\n');
    const historyRows = db.select().from(aiChatMessages).where(eq(aiChatMessages.conversationId, id)).orderBy(asc(aiChatMessages.id)).all();
    let budget = Math.max(0, CONTEXT_CHAR_LIMIT - systemPrompt.length - data.question.length);
    const chosenHistory: { role: 'user' | 'assistant'; content: string }[] = [];
    for (let i = historyRows.length - 1; i >= 0; i -= 1) {
      const row = historyRows[i]!;
      if (row.content.length > budget) break;
      budget -= row.content.length;
      chosenHistory.unshift({ role: row.role, content: row.content });
    }
    const aiMessages = [
      { role: 'system' as const, content: systemPrompt },
      ...chosenHistory.map((row) => ({ role: row.role, content: row.content })),
      { role: 'user' as const, content: data.question },
    ];
    const requestId = randomUUID();
    const now = nowIso();
    const userMessageId = db.insert(aiChatMessages).values({
      conversationId: id,
      role: 'user',
      content: data.question,
      metaJson: JSON.stringify({ scope: data.scope, readCount: context.readCount, productIds: data.productIds, model: '', truncated: false, requestId }),
      createdBy: user.id,
      createdAt: now,
    }).returning({ id: aiChatMessages.id }).get().id;

    const abortController = new AbortController();
    activeStreams.set(requestId, { controller: abortController, conversationId: id });
    const onRequestAbort = () => abortController.abort();
    if (c.req.raw.signal.aborted) abortController.abort();
    else c.req.raw.signal.addEventListener('abort', onRequestAbort, { once: true });
    const encoder = new TextEncoder();
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const emit = (event: string, payload: unknown) => {
          if (closed) return;
          try { controller.enqueue(encoder.encode(sse(event, payload))); } catch { closed = true; }
        };
        let raw = '';
        let gatewayModel = '';
        let assistantSaved = false;
        try {
          const gateway = await chatViaGateway(db, {
            kind: 'text',
            messages: aiMessages,
            stream: true,
            signal: abortController.signal,
            maxTokens: 2048,
            actorId: user.id,
          });
          gatewayModel = gateway.model;
          emit('meta', { requestId, model: gateway.model, readCount: context.readCount });
          let finishReason = 'stop';
          if (gateway.iterable) {
            for await (const chunk of gateway.iterable) {
              if (chunk.delta) {
                raw += chunk.delta;
                emit('delta', { text: chunk.delta });
              }
              if (chunk.finishReason) finishReason = chunk.finishReason;
            }
          }
          const parsedOutput = parseDraft(raw, data.includeDraft);
          const truncated = finishReason === 'length';
          if (parsedOutput.draft) emit('draft', parsedOutput.draft);
          const assistantContent = parsedOutput.body || raw.trim();
          db.insert(aiChatMessages).values({
            conversationId: id,
            role: 'assistant',
            content: assistantContent,
            metaJson: JSON.stringify({ scope: data.scope, readCount: context.readCount, productIds: data.productIds, model: gateway.model, truncated }),
            createdBy: user.id,
            createdAt: nowIso(),
          }).run();
          assistantSaved = true;
          emit('done', { truncated });
        } catch (error) {
          if (abortController.signal.aborted) {
            if (raw.length > 0) {
              const parsedOutput = parseDraft(raw, data.includeDraft);
              const assistantContent = parsedOutput.body || raw.trim();
              if (assistantContent.length > 0) {
                db.insert(aiChatMessages).values({
                  conversationId: id,
                  role: 'assistant',
                  content: assistantContent,
                  metaJson: JSON.stringify({ scope: data.scope, readCount: context.readCount, productIds: data.productIds, model: gatewayModel, truncated: false, aborted: true }),
                  createdBy: user.id,
                  createdAt: nowIso(),
                }).run();
                assistantSaved = true;
              }
            }
            emit('error', { requestId, message: '已停止生成' });
          } else {
            const code = error instanceof AiGatewayError ? error.code : (error instanceof AiNotConfiguredError ? error.code : 'AI_CHAT_FAILED');
            emit('error', { requestId, message: '[' + code + '] AI 生成失败，请稍后重试' });
          }
          if (!assistantSaved) {
            db.delete(aiChatMessages).where(and(eq(aiChatMessages.id, userMessageId), eq(aiChatMessages.conversationId, id), eq(aiChatMessages.role, 'user'))).run();
          }
        } finally {
          activeStreams.delete(requestId);
          c.req.raw.signal.removeEventListener('abort', onRequestAbort);
          if (!closed) {
            closed = true;
            try { controller.close(); } catch { /* ignore */ }
          }
        }
      },
      cancel() {
        closed = true;
        abortController.abort();
        activeStreams.delete(requestId);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  });

  app.post('/api/inbox/conversations/:id/ai/stop', async (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const id = parseConversationId(c);
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const access = loadConversationAccess(db, c.get('user'), id);
    if (!access.ok) return accessFail(c, access);
    const parsed = await parseBody(c, z.object({ requestId: z.string().trim().min(1).max(100) }));
    if (!parsed.ok) return parsed.response;
    const active = activeStreams.get(parsed.data.requestId);
    if (!active || active.conversationId !== id) return c.json({ ok: true, stopped: false });
    active.controller.abort();
    return c.json({ ok: true, stopped: true });
  });

  app.get('/api/inbox/conversations/:id/ai/history', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const id = parseConversationId(c);
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const access = loadConversationAccess(db, c.get('user'), id);
    if (!access.ok) return accessFail(c, access);
    const rows = db.select().from(aiChatMessages).where(eq(aiChatMessages.conversationId, id)).orderBy(asc(aiChatMessages.id)).all();
    return c.json({ history: rows.map((row) => {
      let meta: Record<string, unknown> = {};
      try { meta = JSON.parse(row.metaJson) as Record<string, unknown>; } catch { meta = {}; }
      return { id: row.id, role: row.role, content: row.content, meta, createdBy: row.createdBy, createdAt: row.createdAt };
    }) });
  });

  app.delete('/api/inbox/conversations/:id/ai/history', (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseConversationId(c);
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const access = loadConversationAccess(db, c.get('user'), id);
    if (!access.ok) return accessFail(c, access);
    db.delete(aiChatMessages).where(eq(aiChatMessages.conversationId, id)).run();
    return c.json({ ok: true });
  });

  // ================= AI-3 翻译 =================
  app.post('/api/inbox/messages/:messageId/translate', async (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const messageId = parseId(c.req.param('messageId'));
    if (messageId === null) return fail(c, 400, 'INVALID_ID', '消息 ID 不合法');
    const message = db.select().from(messages).where(eq(messages.id, messageId)).get();
    if (!message) return fail(c, 404, 'NOT_FOUND', '消息不存在');
    const access = loadConversationAccess(db, c.get('user'), message.conversationId);
    if (!access.ok) return accessFail(c, access);
    if (message.translationLocked) return fail(c, 409, 'TRANSLATION_LOCKED', '译文已人工修正锁定，请先解除锁定再重译');
    const parsed = await parseBody(c, z.object({ targetLang: replyLangSchema().optional(), force: z.boolean().optional().default(false) }).optional());
    if (!parsed.ok) return parsed.response;
    const targetLang = parsed.data?.targetLang || getAiSettings(db).workingLanguage || 'zh-CN';
    const check = shouldSkipTranslation(message.content, targetLang);
    try {
      const payload = check.skip && !parsed.data?.force ? { translation: message.content, lang: targetLang, detected: check.detected, skipped: true } : await (async () => {
        const result = await translateText(db, { text: message.content, targetLang, actorId: c.get('user').id });
        if (!result.skipped) {
          db.update(messages).set({ lang: result.detected ?? message.lang, translationText: result.translation, translationLang: targetLang }).where(and(eq(messages.id, messageId), eq(messages.translationLocked, false))).run();
        }
        return { translation: result.translation, lang: targetLang, detected: result.detected, skipped: result.skipped };
      })();
      return c.json(payload);
    } catch (error) {
      return aiErrorResponse(c, error);
    }
  });

  app.put('/api/inbox/messages/:messageId/translation', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const messageId = parseId(c.req.param('messageId'));
    if (messageId === null) return fail(c, 400, 'INVALID_ID', '消息 ID 不合法');
    const message = db.select().from(messages).where(eq(messages.id, messageId)).get();
    if (!message) return fail(c, 404, 'NOT_FOUND', '消息不存在');
    const access = loadConversationAccess(db, c.get('user'), message.conversationId);
    if (!access.ok) return accessFail(c, access);
    const parsed = await parseBody(c, z.object({ text: z.string().trim().min(1, '译文不能为空').max(5000), lang: replyLangSchema().optional() }));
    if (!parsed.ok) return parsed.response;
    const lang = parsed.data.lang || message.translationLang || getAiSettings(db).workingLanguage || 'zh-CN';
    db.update(messages).set({ translationText: parsed.data.text, translationLang: lang, translationLocked: true }).where(eq(messages.id, messageId)).run();
    return c.json({ message: { id: messageId, translationText: parsed.data.text, translationLang: lang, translationLocked: true } });
  });

  app.post('/api/inbox/conversations/:id/ai/translate-draft', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseConversationId(c);
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const user = c.get('user');
    const access = loadConversationAccess(db, user, id, true);
    if (!access.ok) return accessFail(c, access);
    const parsed = await parseBody(c, z.object({ text: z.string().trim().min(1, '草稿不能为空').max(5000), targetLang: replyLangSchema().optional() }));
    if (!parsed.ok) return parsed.response;
    if (!isDraftTranslateAllowed(db, user.id)) return fail(c, 403, 'AI_DRAFT_TRANSLATE_DISABLED', '管理员或当前账号尚未开启草稿翻译开关');
    const targetLang = parsed.data.targetLang || resolveReplyLang(db, id, 'en');
    const check = shouldSkipTranslation(parsed.data.text, targetLang);
    if (check.skip) return c.json({ translation: parsed.data.text, targetLang, detected: check.detected, skipped: true });
    try {
      const result = await translateText(db, { text: parsed.data.text, targetLang, actorId: user.id });
      return c.json({ translation: result.translation, targetLang, detected: result.detected, skipped: result.skipped });
    } catch (error) {
      return aiErrorResponse(c, error);
    }
  });

  app.put('/api/inbox/conversations/:id/reply-lang', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseConversationId(c);
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const access = loadConversationAccess(db, c.get('user'), id, true);
    if (!access.ok) return accessFail(c, access);
    const parsed = await parseBody(c, z.object({ lang: replyLangSchema().nullable(), locked: z.boolean().optional() }));
    if (!parsed.ok) return parsed.response;
    const locked = parsed.data.lang !== null && (parsed.data.locked ?? true);
    db.update(conversations).set({ replyLang: parsed.data.lang, replyLangLocked: locked, updatedAt: nowIso() }).where(eq(conversations.id, id)).run();
    return c.json({ conversationId: id, replyLang: parsed.data.lang, replyLangLocked: locked });
  });

  // ================= AI-4 写作 / AI-5 提取 / 备注 =================
  app.post('/api/inbox/conversations/:id/ai/write', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseConversationId(c);
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const user = c.get('user');
    const access = loadConversationAccess(db, user, id, true);
    if (!access.ok) return accessFail(c, access);
    const parsed = await parseBody(c, writeSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    if (data.mode !== 'draft_reply' && !data.text.trim()) return fail(c, 400, 'VALIDATION', '润色类模式需要提供草稿文本');
    let prompt: string;
    let userContent: string;
    if (data.mode === 'draft_reply') {
      const ctx = loadConversationContext(db, id, 20);
      const targetLang = resolveReplyLang(db, id, 'en');
      prompt = '你是外贸业务员的回复助手。请根据会话与语音转写内容，撰写一段可直接发送给客户的跟进回复；不要编造价格、成本、利润或未确认的承诺，不要自动发送。目标语种：' + targetLang + '。只输出回复正文。';
      userContent = formatConversationContext(ctx) + '\n\n请生成跟进草稿。';
    } else {
      const label = data.mode === 'polish' ? '润色' : data.mode === 'concise' ? '精简' : '正式化';
      prompt = '你是外贸商务写作助手。请将用户输入草稿进行' + label + '处理；保持事实、数字、型号不变，不增加价格、成本或未确认承诺，只输出处理后的文本。';
      userContent = data.text;
    }
    try {
      const result = await chatViaGateway(db, { kind: 'text', stream: false, actorId: user.id, maxTokens: 1800, messages: [{ role: 'system', content: prompt }, { role: 'user', content: userContent }] });
      return c.json({ conversationId: id, text: (result.text ?? '').trim() });
    } catch (error) {
      return aiErrorResponse(c, error);
    }
  });

  app.post('/api/inbox/conversations/:id/ai/extract', async (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const id = parseConversationId(c);
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const user = c.get('user');
    const access = loadConversationAccess(db, user, id);
    if (!access.ok) return accessFail(c, access);
    const ctx = loadConversationContext(db, id, 'all');
    const prompt = '请从会话消息与语音转写中提取买家采购需求，按清晰分段组织可能涉及：产品/型号、数量、技术规格、目的港、贸易条款、交期。只输出实际提及的信息；未提及的字段必须直接省略，严禁输出“未提及/未说明/N/A”等占位行。不要编造或推测。';
    try {
      const result = await chatViaGateway(db, { kind: 'text', stream: false, actorId: user.id, maxTokens: 1200, messages: [{ role: 'system', content: prompt }, { role: 'user', content: formatConversationContext(ctx) }] });
      return c.json({ conversationId: id, content: (result.text ?? '').trim().slice(0, 2000) });
    } catch (error) {
      return aiErrorResponse(c, error);
    }
  });

  app.put('/api/inbox/conversations/:id/notes', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseConversationId(c);
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const access = loadConversationAccess(db, c.get('user'), id);
    if (!access.ok) return accessFail(c, access);
    const parsed = await parseBody(c, z.object({ content: z.string().max(2000, '内部备注不能超过 2000 字'), replyLang: replyLangSchema().nullable().optional(), replyLangLocked: z.boolean().optional() }));
    if (!parsed.ok) return parsed.response;
    const patch: Record<string, unknown> = { internalNote: parsed.data.content.trim(), updatedAt: nowIso() };
    if (parsed.data.replyLang !== undefined) { patch.replyLang = parsed.data.replyLang; patch.replyLangLocked = parsed.data.replyLang !== null && (parsed.data.replyLangLocked ?? true); }
    else if (parsed.data.replyLangLocked !== undefined) patch.replyLangLocked = parsed.data.replyLangLocked;
    db.update(conversations).set(patch).where(eq(conversations.id, id)).run();
    const row = db.select().from(conversations).where(eq(conversations.id, id)).get()!;
    return c.json({ conversationId: id, internalNote: row.internalNote, replyLang: row.replyLang, replyLangLocked: row.replyLangLocked });
  });

  // ================= AI-6 语音附件与转写 =================
  app.post('/api/inbox/conversations/:id/attachments', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseConversationId(c);
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const user = c.get('user');
    const access = loadConversationAccess(db, user, id);
    if (!access.ok) return accessFail(c, access);
    let form: Record<string, unknown>;
    try { form = await c.req.parseBody(); } catch { return fail(c, 400, 'INVALID_FORM', '上传表单解析失败'); }
    const raw = form.file;
    if (!raw || typeof raw === 'string' || Array.isArray(raw) || typeof (raw as { arrayBuffer?: unknown }).arrayBuffer !== 'function') return fail(c, 400, 'NO_FILE', '请选择音频文件');
    const file = raw as File;
    if (file.size <= 0) return fail(c, 400, 'EMPTY_FILE', '音频文件不能为空');
    if (file.size > MAX_AUDIO_BYTES) return fail(c, 400, 'FILE_TOO_LARGE', '音频文件不能超过 25MB');
    const originalName = file.name || 'audio';
    const ext = path.extname(originalName).toLowerCase();
    if (!['.ogg', '.mp3', '.m4a', '.wav', '.webm'].includes(ext)) return fail(c, 400, 'INVALID_AUDIO', '仅支持 OGG / MP3 / M4A / WAV / WEBM 音频');
    const bytes = Buffer.from(await file.arrayBuffer());
    const kind = detectAudio(bytes);
    if (!kind || kind.ext !== ext) return fail(c, 400, 'INVALID_AUDIO', '音频内容与扩展名不匹配或不是受支持的音频格式');
    const dir = audioUploadDir();
    fs.mkdirSync(dir, { recursive: true });
    const storedName = randomUUID() + kind.ext;
    fs.writeFileSync(path.join(dir, storedName), bytes);
    const row = db.insert(inboxAttachments).values({
      conversationId: id,
      kind: 'audio',
      storedName,
      mimeType: kind.mimeType,
      sizeBytes: bytes.length,
      transcriptStatus: 'none',
      transcriptLocked: false,
      transcriptOpId: 0,
      uploadedBy: user.id,
      createdAt: nowIso(),
    }).returning().get();
    return c.json({ attachment: attachmentToJson(row) }, 201);
  });

  app.get('/api/inbox/attachments/:id/audio', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '附件 ID 不合法');
    const access = getAttachmentWithAccess(db, c.get('user'), id);
    if (!access.ok) return accessFail(c, access);
    const filePath = resolveAttachmentFile(access.row.storedName);
    if (!filePath) return fail(c, 404, 'FILE_MISSING', '音频文件不存在');
    return new Response(new Uint8Array(fs.readFileSync(filePath)), {
      status: 200,
      headers: {
        'Content-Type': access.row.mimeType,
        'Content-Length': String(access.row.sizeBytes),
        'Content-Disposition': 'inline; filename="audio-' + access.row.id + path.extname(access.row.storedName) + '"',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.get('/api/inbox/attachments/:id/file', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '附件 ID 不合法');
    const access = getAttachmentWithAccess(db, c.get('user'), id);
    if (!access.ok) return accessFail(c, access);
    const filePath = resolveAttachmentFile(access.row.storedName);
    if (!filePath) return fail(c, 404, 'FILE_MISSING', '媒体文件不存在');
    const inline = access.row.kind === 'image' || access.row.kind === 'audio';
    const ext = path.extname(access.row.storedName).replace(/[^A-Za-z0-9.]/g, '');
    return new Response(new Uint8Array(fs.readFileSync(filePath)), {
      status: 200,
      headers: {
        'Content-Type': access.row.mimeType || 'application/octet-stream',
        'Content-Length': String(access.row.sizeBytes),
        'Content-Disposition': (inline ? 'inline' : 'attachment') + '; filename="attachment-' + access.row.id + ext + '"',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.post('/api/inbox/attachments/:id/transcribe', async (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '附件 ID 不合法');
    const user = c.get('user');
    const access = getAttachmentWithAccess(db, user, id);
    if (!access.ok) return accessFail(c, access);
    if (access.row.transcriptLocked) return fail(c, 409, 'TRANSCRIPT_LOCKED', '转写文本已人工修正锁定，不能覆盖');
    const filePath = resolveAttachmentFile(access.row.storedName);
    if (!filePath) return fail(c, 404, 'FILE_MISSING', '音频文件不存在');
    const bytes = fs.readFileSync(filePath);
    const operationId = access.row.transcriptOpId + 1;
    db.update(inboxAttachments).set({ transcriptStatus: 'pending', transcriptOpId: operationId, transcriptText: null, transcriptedAt: null }).where(and(eq(inboxAttachments.id, id), eq(inboxAttachments.transcriptLocked, false))).run();
    const file = { bytes, filename: 'audio' + path.extname(access.row.storedName), mimeType: access.row.mimeType };
    const isShort = bytes.length <= SYNC_AUDIO_BYTES && (access.row.durationSec === null || access.row.durationSec <= 120);
    if (!isShort) {
      void runTranscriptionTask(db, id, operationId, file, user.id);
      return c.json({ status: 'pending', operationId });
    }
    try {
      const result = await transcribeViaGateway(db, { file, actorId: user.id });
      const now = nowIso();
      const updated = db.update(inboxAttachments)
        .set({ transcriptStatus: 'done', transcriptText: result.text, transcriptLang: result.lang ?? null, transcriptedAt: now })
        .where(and(eq(inboxAttachments.id, id), eq(inboxAttachments.transcriptOpId, operationId), eq(inboxAttachments.transcriptLocked, false)))
        .run();
      if (updated.changes > 0) publishConversationEvent(db, access.row.conversationId, 'transcript_done', { attachmentId: id, conversationId: access.row.conversationId });
      return c.json({ status: 'done', text: result.text, lang: result.lang ?? null, operationId });
    } catch (error) {
      db.update(inboxAttachments).set({ transcriptStatus: 'failed' }).where(and(eq(inboxAttachments.id, id), eq(inboxAttachments.transcriptOpId, operationId))).run();
      return aiErrorResponse(c, error);
    }
  });

  app.put('/api/inbox/attachments/:id/transcript', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '附件 ID 不合法');
    const access = getAttachmentWithAccess(db, c.get('user'), id);
    if (!access.ok) return accessFail(c, access);
    const parsed = await parseBody(c, z.object({ text: z.string().trim().min(1, '转写文本不能为空').max(10000) }));
    if (!parsed.ok) return parsed.response;
    db.update(inboxAttachments)
      .set({ transcriptText: parsed.data.text, transcriptStatus: 'done', transcriptLocked: true, transcriptedAt: nowIso() })
      .where(eq(inboxAttachments.id, id))
      .run();
    return c.json({ attachment: attachmentToJson({ ...access.row, transcriptText: parsed.data.text, transcriptStatus: 'done', transcriptLocked: true }) });
  });
}
