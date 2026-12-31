import { randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { appSettings, conversations, conversationUserFlags, customers, driveFiles, inboxAttachments, inquirySites, messages, replyTemplates, users, whatsappTemplates } from '../db/schema.js';
import { clientIp, fail, hasPermission, nowIso, parseBody, parseId, parseJsonArray, requirePermission, type AppEnv, type AuthUser } from '../lib/http.js';
import { writeAudit } from '../services/audit.js';
import { notifyFeishu } from '../services/feishu.js';
import { canAccessOwner, getScopedOwnerIds } from '../services/rbac.js';
import { SmtpError, sendUserMail } from '../services/smtp.js';
import { translateInboundMessage } from '../services/ai/translate.js';
import { newInquiryToken } from './sites.js';
import { publishConversationEvent, publishInquiryNew } from '../services/events.js';
import { buildProductContext } from '../services/ai/context.js';
import { INBOX_ATTACHMENT_MAX_BYTES, strictUploadMime } from '../lib/upload-magic.js';
import { findLatestFx } from '../services/quotes.js';
import { getWhatsappConfig, isWhatsappReady, requireWhatsappConfig, WhatsappNotConfiguredError, type WhatsappConfig } from '../services/whatsapp/config.js';
import {
  buildWhatsappTemplateRequest,
  detectWhatsappMedia,
  parseTemplateInfo,
  sanitizeWhatsappError,
  sendWhatsappMediaMessage,
  sendWhatsappTemplate,
  sendWhatsappText,
  uploadWhatsappMedia,
  WA_OUTBOUND_LIMITS,
  WhatsappGraphError,
  type WhatsappMediaKind,
} from '../services/whatsapp/graph.js';
import { whatsappWindowState } from '../services/whatsapp/window.js';

const publicHits = new Map<string, { windowStart: number; count: number }>();
let publicHitsLastPrune = 0;

function prunePublicHits(nowMs: number): void {
  if (nowMs - publicHitsLastPrune < 60_000 && publicHits.size <= 2_000) return;
  publicHitsLastPrune = nowMs;
  const cutoff = nowMs - 120_000;
  for (const [key, bucket] of publicHits) {
    if (bucket.windowStart < cutoff) publicHits.delete(key);
  }
  while (publicHits.size > 5_000) {
    const oldest = publicHits.keys().next().value;
    if (oldest === undefined) break;
    publicHits.delete(oldest);
  }
}

function ensureDefaultSite(db: AppDb, rotate = false) {
  const existing = db.select().from(inquirySites).orderBy(asc(inquirySites.id)).limit(1).get();
  if (existing && !rotate) return existing;
  const now = nowIso();
  if (existing) {
    const token = newInquiryToken();
    return db.update(inquirySites).set({ token, probeStatus: 'gray', probedAt: null, probeMessage: '', updatedAt: now }).where(eq(inquirySites.id, existing.id)).returning().get();
  }
  return db.insert(inquirySites).values({ name: '默认站点', domainsJson: '[]', probeUrl: '', token: newInquiryToken(), active: true, probeStatus: 'gray', probeMessage: '', createdAt: now, updatedAt: now }).returning().get();
}

function matchActiveSite(db: AppDb, token: string) {
  const got = Buffer.from(token);
  for (const site of db.select().from(inquirySites).where(eq(inquirySites.active, true)).orderBy(asc(inquirySites.id)).all()) {
    const expected = Buffer.from(site.token);
    if (got.length === expected.length && timingSafeEqual(got, expected)) return site;
  }
  return null;
}
function requestOrigin(c: Context<AppEnv>): string {
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || new URL(c.req.url).protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host') || c.req.header('host') || new URL(c.req.url).host;
  return proto + '://' + host;
}
function canViewConversation(db: AppDb, user: AuthUser, ownerId: number | null): boolean {
  if (ownerId === null) return true;
  const scope = getScopedOwnerIds(db, user);
  return scope === null || scope.includes(ownerId);
}
function conversationToJson(row: typeof conversations.$inferSelect, ownerName: string | null, customerName: string | null, extras: { pinned?: boolean; starred?: boolean } = {}) {
  return {
    id: row.id, channel: row.channel, externalId: row.externalId, subject: row.subject,
    contactName: row.contactName, companyName: row.companyName, country: row.country, email: row.email, phone: row.phone,
    lastMessagePreview: row.lastMessagePreview, status: row.status, ownerId: row.ownerId, ownerName,
    customerId: row.customerId, customerName, unreadCount: row.unreadCount,
    internalNote: row.internalNote, replyLang: row.replyLang, replyLangLocked: row.replyLangLocked,
    spamState: row.spamState, labels: parseJsonArray<string>(row.labelsJson, []), pinned: Boolean(extras.pinned), starred: Boolean(extras.starred),
    ...(row.channel === 'whatsapp' ? { waWindow: whatsappWindowState(row) } : {}),
    lastMessageAt: row.lastMessageAt, lastInboundAt: row.lastInboundAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

function inboxMessageFilesDir(): string {
  const base = process.env.QW_UPLOAD_DIR?.trim()
    ? path.resolve(process.env.QW_UPLOAD_DIR.trim())
    : fileURLToPath(new URL('../../../../data/uploads', import.meta.url));
  return path.join(base, 'inbox-message-files');
}

interface MessageAttachment {
  name: string;
  mimeType: string;
  sizeBytes: number;
  storedName: string;
  kind?: string;
  attachmentId?: number;
}

function publicAttachments(json: string): Omit<MessageAttachment, 'storedName'>[] {
  return parseJsonArray<MessageAttachment>(json, []).map(({ storedName: _storedName, ...meta }) => meta);
}

function parseBoolField(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === '1') return true;
    if (v === 'false' || v === '0') return false;
  }
  return fallback;
}

function uploadFilesFromForm(value: unknown): File[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter((item): item is File => Boolean(item && typeof item === 'object' && typeof (item as File).arrayBuffer === 'function'));
}

function fxPerCny(db: AppDb, code: string): number | null {
  if (code === 'CNY') return 1;
  const row = findLatestFx(db, code);
  return row && row.rate > 0 ? row.rate : null;
}

function round6(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

const waTemplateInputSchema = z.object({
  name: z.string().trim().min(1, '模板名称必填').max(200),
  language: z.string().trim().min(1, '模板语言必填').max(30),
  variables: z.array(z.string().max(2000)).max(20, '模板变量最多 20 个').optional().default([]),
  headerVariables: z.array(z.string().max(2000)).max(10, '模板页眉变量最多 10 个').optional().default([]),
});

const waSendBaseSchema = z.object({
  content: z.string().max(5000, '消息内容不能超过 5000 字').optional().default(''),
  subject: z.string().trim().max(200).optional().default(''),
  sendEmail: z.boolean().optional().default(false),
  waTemplate: waTemplateInputSchema.optional(),
});
const waSendSchema = waSendBaseSchema.superRefine((data, ctx) => {
  if (!data.waTemplate && !data.content.trim()) {
    ctx.addIssue({ code: 'custom', path: ['content'], message: '消息内容不能为空' });
  }
});

function waMetaKey(messageId: number): string {
  return 'whatsapp_message_meta_' + messageId;
}

function readMessageMeta(db: AppDb, messageId: number): Record<string, unknown> | null {
  const raw = db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, waMetaKey(messageId))).get()?.value;
  if (!raw) return null;
  try { return JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
}

function writeMessageMeta(db: AppDb, messageId: number, meta: Record<string, unknown>): void {
  const value = JSON.stringify(meta);
  db.insert(appSettings).values({ key: waMetaKey(messageId), value }).onConflictDoUpdate({ target: appSettings.key, set: { value } }).run();
}

function whatsappMessageToJson(row: typeof messages.$inferSelect) {
  return {
    id: row.id, direction: row.direction, channel: row.channel, senderName: row.senderName, content: row.content,
    attachments: publicAttachments(row.attachmentsJson),
    deliveryStatus: row.deliveryStatus, deliveryError: row.deliveryError, externalMessageId: row.externalMessageId,
    createdBy: row.createdBy, createdAt: row.createdAt,
  };
}

interface WaPreparedSend {
  mode: 'text' | 'media' | 'template';
  content: string;
  displayContent: string;
  upload?: { name: string; mimeType: string; sizeBytes: number; bytes: Buffer; ext: string; kind: WhatsappMediaKind };
  templatePayload?: { name: string; language: string; components: unknown[] };
  templateInput?: { name: string; language: string; variables: string[]; headerVariables: string[] };
}

function sessionMediaLimitsMessage(kind: WhatsappMediaKind): string {
  if (kind === 'image') return 'WhatsApp 图片不能超过 5MB';
  return 'WhatsApp 音频 / 视频 / 文档不能超过 16MB';
}

async function parseWhatsappSendBody(c: Context<AppEnv>): Promise<{ ok: true; data: { content: string; waTemplate?: { name: string; language: string; variables: string[]; headerVariables: string[] }; files: File[] } } | { ok: false; response: Response }> {
  if ((c.req.header('content-type') ?? '').toLowerCase().includes('multipart/form-data')) {
    let form: Record<string, unknown>;
    try { form = (await c.req.parseBody({ all: true })) as Record<string, unknown>; } catch { return { ok: false, response: fail(c, 400, 'INVALID_FORM', '回复表单解析失败') }; }
    const first = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);
    const rawContent = first(form.content);
    const content = typeof rawContent === 'string' ? rawContent : '';
    const files = [...uploadFilesFromForm(form.files), ...uploadFilesFromForm(form.file)];
    const parsed = waSendBaseSchema.safeParse({ content, sendEmail: parseBoolField(first(form.sendEmail), false) });
    if (!parsed.success) return { ok: false, response: fail(c, 400, 'VALIDATION', parsed.error.issues[0]?.message ?? '回复表单校验失败') };
    if (!parsed.data.content.trim() && files.length === 0) return { ok: false, response: fail(c, 400, 'VALIDATION', '消息内容或附件不能为空') };
    return { ok: true, data: { content: parsed.data.content, files } };
  }
  let raw: unknown;
  try { raw = await c.req.json(); } catch { return { ok: false, response: fail(c, 400, 'INVALID_JSON', '请求体不是合法 JSON') }; }
  const parsed = waSendSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, response: fail(c, 400, 'VALIDATION', parsed.error.issues[0]?.message ?? '消息校验失败') };
  const template = parsed.data.waTemplate;
  return {
    ok: true,
    data: {
      content: parsed.data.content,
      files: [],
      ...(template ? { waTemplate: {
        name: template.name, language: template.language,
        variables: template.variables ?? [], headerVariables: template.headerVariables ?? [],
      } } : {}),
    },
  };
}

function findWhatsappTemplateRow(db: AppDb, config: WhatsappConfig, name: string, language: string) {
  const row = db.select().from(whatsappTemplates).where(and(
    eq(whatsappTemplates.wabaId, config.wabaId),
    eq(whatsappTemplates.name, name),
    eq(whatsappTemplates.language, language),
    eq(whatsappTemplates.status, 'APPROVED'),
  )).get();
  return row;
}

async function deliverWhatsappMessage(db: AppDb, config: WhatsappConfig, localId: number, prepared: WaPreparedSend, row: typeof conversations.$inferSelect): Promise<typeof messages.$inferSelect> {
  try {
    let messageId = '';
    if (prepared.mode === 'template' && prepared.templatePayload) {
      const res = await sendWhatsappTemplate(config, row.externalId, prepared.templatePayload);
      messageId = res.messageId;
    } else if (prepared.mode === 'media' && prepared.upload) {
      const up = await uploadWhatsappMedia(config, prepared.upload.bytes, prepared.upload.mimeType, prepared.upload.name);
      const caption = prepared.content.trim();
      const res = await sendWhatsappMediaMessage(
        config, row.externalId, prepared.upload.kind, up.id,
        prepared.upload.kind === 'document' ? prepared.upload.name : undefined,
        caption || undefined,
      );
      messageId = res.messageId;
    } else {
      const res = await sendWhatsappText(config, row.externalId, prepared.content.trim());
      messageId = res.messageId;
    }
    db.update(messages).set({ deliveryStatus: 'sent', deliveryError: '', externalMessageId: messageId }).where(eq(messages.id, localId)).run();
  } catch (error) {
    const unknown = error instanceof WhatsappGraphError ? error.unknown : false;
    const message = sanitizeWhatsappError(error, config);
    db.update(messages).set({ deliveryStatus: unknown ? 'unknown' : 'failed', deliveryError: message }).where(eq(messages.id, localId)).run();
  }
  return db.select().from(messages).where(eq(messages.id, localId)).get()!;
}

async function prepareWhatsappSend(db: AppDb, config: WhatsappConfig, input: { content: string; waTemplate?: { name: string; language: string; variables: string[]; headerVariables: string[] }; files: File[] }): Promise<{ ok: true; prepared: WaPreparedSend } | { ok: false; response: (c: Context<AppEnv>) => Response }> {
  if (input.waTemplate) {
    if (input.files.length > 0) return { ok: false, response: (c) => fail(c, 400, 'VALIDATION', '模板消息不能同时附带本地媒体文件') };
    const tpl = findWhatsappTemplateRow(db, config, input.waTemplate.name, input.waTemplate.language);
    if (!tpl) return { ok: false, response: (c) => fail(c, 400, 'TEMPLATE_NOT_FOUND', '未找到已同步的 APPROVED 模板，请先同步 Meta 模板') };
    const built = buildWhatsappTemplateRequest(tpl, input.waTemplate.variables, input.waTemplate.headerVariables);
    if (!built.ok) return { ok: false, response: (c) => fail(c, 400, built.code, built.message) };
    return {
      ok: true,
      prepared: { mode: 'template', content: input.content.trim(), displayContent: built.previewText, templatePayload: built.template, templateInput: input.waTemplate },
    };
  }
  if (input.files.length > 1) return { ok: false, response: (c) => fail(c, 400, 'TOO_MANY_ATTACHMENTS', 'WhatsApp 单条消息仅支持一个媒体附件') };
  if (input.files.length === 1) {
    const file = input.files[0]!;
    if (file.size <= 0) return { ok: false, response: (c) => fail(c, 400, 'EMPTY_FILE', '附件不能为空') };
    const bytes = Buffer.from(await file.arrayBuffer());
    const name = path.basename(file.name || 'attachment').replace(/[\\/]/g, '_').slice(0, 200) || 'attachment';
    const detected = detectWhatsappMedia(bytes, file.type, name);
    if (!detected.ok) return { ok: false, response: (c) => fail(c, 400, detected.code, detected.message) };
    if (bytes.length > WA_OUTBOUND_LIMITS[detected.kind]) {
      return { ok: false, response: (c) => fail(c, 400, 'FILE_TOO_LARGE', sessionMediaLimitsMessage(detected.kind)) };
    }
    const caption = input.content.trim();
    const label = detected.kind === 'image' ? '[图片]' : detected.kind === 'audio' ? '[语音]' : detected.kind === 'video' ? '[视频]' : '[文件] ' + name;
    return {
      ok: true,
      prepared: {
        mode: 'media',
        content: caption,
        displayContent: caption || label,
        upload: { name, mimeType: detected.mimeType, sizeBytes: bytes.length, bytes, ext: detected.ext, kind: detected.kind },
      },
    };
  }
  const content = input.content.trim();
  if (!content) return { ok: false, response: (c) => fail(c, 400, 'VALIDATION', '消息内容不能为空') };
  return { ok: true, prepared: { mode: 'text', content, displayContent: content } };
}

async function handleWhatsappConversationMessage(db: AppDb, c: Context<AppEnv>, row: typeof conversations.$inferSelect, user: AuthUser): Promise<Response> {
  let config: WhatsappConfig;
  try { config = requireWhatsappConfig(db); }
  catch (error) { if (error instanceof WhatsappNotConfiguredError) return fail(c, 409, error.code, error.message); throw error; }
  const parsedBody = await parseWhatsappSendBody(c);
  if (!parsedBody.ok) return parsedBody.response;
  const input = parsedBody.data;
  if (!input.waTemplate && whatsappWindowState(row).state === 'expired') {
    return fail(c, 409, 'WHATSAPP_WINDOW_EXPIRED', 'WhatsApp 24 小时免费服务窗口已过期，请先发送审核模板消息重开窗口');
  }
  const preparedRes = await prepareWhatsappSend(db, config, input);
  if (!preparedRes.ok) return preparedRes.response(c);
  const prepared = preparedRes.prepared;
  const storedAttachments: MessageAttachment[] = [];
  let writtenPath: string | null = null;
  try {
    if (prepared.upload) {
      const dir = inboxMessageFilesDir();
      fs.mkdirSync(dir, { recursive: true });
      const storedName = randomUUID() + prepared.upload.ext;
      writtenPath = path.join(dir, storedName);
      fs.writeFileSync(writtenPath, prepared.upload.bytes);
      storedAttachments.push({ name: prepared.upload.name, mimeType: prepared.upload.mimeType, sizeBytes: prepared.upload.sizeBytes, storedName, kind: prepared.upload.kind });
    }
    const now = nowIso();
    const inserted = db.transaction((tx) => {
      const msg = tx.insert(messages).values({
        conversationId: row.id, direction: 'outbound', channel: 'whatsapp', senderName: user.name, content: prepared.displayContent,
        attachmentsJson: JSON.stringify(storedAttachments), externalMessageId: '', deliveryStatus: 'queued', deliveryError: '', createdBy: user.id, createdAt: now,
      }).returning().get();
      tx.update(conversations).set({ lastMessagePreview: prepared.displayContent.slice(0, 160), lastMessageAt: now, updatedAt: now, status: 'open' }).where(eq(conversations.id, row.id)).run();
      return msg;
    });
    if (prepared.mode === 'template' && prepared.templateInput) writeMessageMeta(db, inserted.id, { waTemplate: prepared.templateInput });
    const finalRow = await deliverWhatsappMessage(db, config, inserted.id, prepared, row);
    writeAudit(db, user.id, 'INBOX_REPLY', 'conversation', row.id, { channel: 'whatsapp', length: prepared.displayContent.length, deliveryStatus: finalRow.deliveryStatus, attachments: storedAttachments.length });
    publishConversationEvent(db, row.id, 'message_new', { conversationId: row.id, messageId: finalRow.id, direction: 'outbound' });
    return c.json({ message: whatsappMessageToJson(finalRow), delivered: finalRow.deliveryStatus === 'sent' }, 201);
  } catch (error) {
    if (writtenPath) { try { fs.unlinkSync(writtenPath); } catch { /* ignore */ } }
    throw error;
  }
}

async function handleWhatsappResend(db: AppDb, c: Context<AppEnv>, messageId: number): Promise<Response> {
  const msg = db.select().from(messages).where(eq(messages.id, messageId)).get();
  if (!msg) return fail(c, 404, 'NOT_FOUND', '消息不存在');
  const row = db.select().from(conversations).where(eq(conversations.id, msg.conversationId)).get();
  if (!row || !canViewConversation(db, c.get('user'), row.ownerId)) return fail(c, 404, 'NOT_FOUND', '消息不存在');
  if (msg.channel !== 'whatsapp' || msg.direction !== 'outbound') return fail(c, 409, 'NOT_WHATSAPP_MESSAGE', '仅 WhatsApp 出站消息支持重发');
  if (msg.deliveryStatus === 'unknown') return fail(c, 409, 'DELIVERY_UNKNOWN', '发送结果待确认，请勿盲目重发，请稍候回执同步');
  if (msg.deliveryStatus !== 'failed') return fail(c, 409, 'DELIVERY_NOT_FAILED', '仅发送失败的消息可以重发');
  let config: WhatsappConfig;
  try { config = requireWhatsappConfig(db); }
  catch (error) { if (error instanceof WhatsappNotConfiguredError) return fail(c, 409, error.code, error.message); throw error; }
  const meta = readMessageMeta(db, msg.id);
  if (meta?.waTemplate && typeof meta.waTemplate === 'object') {
    const tplInput = meta.waTemplate as { name: string; language: string; variables?: string[]; headerVariables?: string[] };
    const preparedRes = await prepareWhatsappSend(db, config, {
      content: '', files: [],
      waTemplate: { name: tplInput.name, language: tplInput.language, variables: Array.isArray(tplInput.variables) ? tplInput.variables : [], headerVariables: Array.isArray(tplInput.headerVariables) ? tplInput.headerVariables : [] },
    });
    if (!preparedRes.ok) return preparedRes.response(c);
    db.update(messages).set({ deliveryStatus: 'queued', deliveryError: '' }).where(eq(messages.id, msg.id)).run();
    const finalRow = await deliverWhatsappMessage(db, config, msg.id, preparedRes.prepared, row);
    publishConversationEvent(db, row.id, 'message_new', { conversationId: row.id, messageId: finalRow.id, direction: 'outbound' });
    return c.json({ message: whatsappMessageToJson(finalRow), delivered: finalRow.deliveryStatus === 'sent' });
  }
  if (whatsappWindowState(row).state === 'expired') return fail(c, 409, 'WHATSAPP_WINDOW_EXPIRED', 'WhatsApp 24 小时免费服务窗口已过期，请先发送审核模板消息重开窗口');
  const attachments = parseJsonArray<MessageAttachment>(msg.attachmentsJson, []);
  const first = attachments[0];
  let prepared: WaPreparedSend;
  if (first?.storedName) {
    if (path.basename(first.storedName) !== first.storedName) return fail(c, 404, 'FILE_MISSING', '原附件不存在');
    const filePath = path.join(inboxMessageFilesDir(), first.storedName);
    if (!fs.existsSync(filePath)) return fail(c, 404, 'FILE_MISSING', '原附件不存在，无法重发');
    const bytes = fs.readFileSync(filePath);
    const detected = detectWhatsappMedia(bytes, first.mimeType, first.name);
    if (!detected.ok) return fail(c, 400, detected.code, detected.message);
    prepared = {
      mode: 'media',
      content: msg.content.startsWith('[') ? '' : msg.content,
      displayContent: msg.content,
      upload: { name: first.name, mimeType: detected.mimeType, sizeBytes: bytes.length, bytes, ext: detected.ext, kind: detected.kind },
    };
  } else {
    prepared = { mode: 'text', content: msg.content, displayContent: msg.content };
  }
  db.update(messages).set({ deliveryStatus: 'queued', deliveryError: '' }).where(eq(messages.id, msg.id)).run();
  const finalRow = await deliverWhatsappMessage(db, config, msg.id, prepared, row);
  writeAudit(db, c.get('user').id, 'INBOX_RESEND', 'conversation', row.id, { messageId: msg.id, deliveryStatus: finalRow.deliveryStatus });
  publishConversationEvent(db, row.id, 'message_new', { conversationId: row.id, messageId: finalRow.id, direction: 'outbound' });
  return c.json({ message: whatsappMessageToJson(finalRow), delivered: finalRow.deliveryStatus === 'sent' });
}

const publicInquirySchema = z.object({
  name: z.string().trim().max(120).optional().default(''),
  email: z.string().trim().max(200).optional().default(''),
  phone: z.string().trim().max(80).optional().default(''),
  company: z.string().trim().max(200).optional().default(''),
  country: z.string().trim().max(100).optional().default(''),
  subject: z.string().trim().max(200).optional().default(''),
  message: z.string().trim().min(1, '请填写询盘内容').max(5000, '询盘内容不能超过 5000 字'),
  _website: z.string().max(200).optional().default(''),
});
const messageSchema = z.object({
  content: z.string().trim().min(1, '回复内容不能为空').max(5000, '回复内容不能超过 5000 字'),
  subject: z.string().trim().max(200).optional().default(''),
  sendEmail: z.boolean().optional().default(true),
});
const templateSchema = z.object({ name: z.string().trim().min(1, '模板名称必填').max(80), content: z.string().trim().min(1, '模板内容必填').max(5000), shared: z.boolean().optional().default(false) });

export function registerInboxRoutes(app: Hono<AppEnv>, db: AppDb, _sessionSecret: string): void {
  // ===== 公开：独立站询盘表单 =====
  app.on(['GET', 'HEAD'], '/api/public/inquiries/:token', (c) => {
    const site = matchActiveSite(db, c.req.param('token') ?? '');
    if (!site) return c.json({ error: 'INVALID_TOKEN', message: '询盘表单令牌无效' }, 401);
    return c.json({ ok: true });
  });
  app.post('/api/public/inquiries/:token', async (c) => {
    const site = matchActiveSite(db, c.req.param('token') ?? '');
    if (!site) return c.json({ error: 'INVALID_TOKEN', message: '询盘表单令牌无效' }, 401);
    const ip = clientIp(c);
    const nowMs = Date.now();
    prunePublicHits(nowMs);
    const windowStart = Math.floor(nowMs / 60000) * 60000;
    let bucket = publicHits.get(ip);
    if (!bucket || bucket.windowStart !== windowStart) { bucket = { windowStart, count: 0 }; publicHits.set(ip, bucket); }
    bucket.count += 1;
    if (bucket.count > 10) return c.json({ error: 'RATE_LIMITED', message: '提交过于频繁，请稍后再试' }, 429);
    let raw: unknown;
    try { raw = await c.req.json(); } catch { return c.json({ error: 'INVALID_JSON', message: '请求体不是合法 JSON' }, 400); }
    const parsed = publicInquirySchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: 'VALIDATION', message: parsed.error.issues[0]?.message ?? '表单校验失败' }, 400);
    const d = parsed.data;
    if (d._website.trim() !== '') return c.json({ ok: true, ticket: '' }); // 蜜罐字段：静默丢弃机器人提交
    if (!d.email && !d.phone) return c.json({ error: 'VALIDATION', message: '邮箱与电话至少填写一项' }, 400);
    const now = nowIso();
    const externalId = (d.email || d.phone).toLowerCase();
    const spamRules = parseJsonArray<string>(db.select().from(appSettings).where(eq(appSettings.key, 'inquiry_spam_keywords_json')).get()?.value ?? '[]', ['casino', 'viagra', 'betting', 'crypto loan', 'seo services']);
    const spamText = (d.subject + ' ' + d.message).toLowerCase();
    const spamHit = spamRules.some((keyword) => keyword && spamText.includes(keyword.toLowerCase()));
    const spamMode = db.select().from(appSettings).where(eq(appSettings.key, 'inquiry_spam_mode')).get()?.value === 'spam' ? 'spam' : 'pending';
    const spamState = spamHit ? spamMode : 'normal';
    const created = db.transaction((tx) => {
      const conv = tx.insert(conversations).values({
        channel: 'website', externalId, subject: d.subject || '独立站新询盘',
        contactName: d.name, companyName: d.company, country: d.country, email: d.email, phone: d.phone,
        lastMessagePreview: d.message.slice(0, 160), status: 'open', ownerId: null, unreadCount: 1,
        lastMessageAt: now, lastInboundAt: now, sourceMetaJson: JSON.stringify({ ip, source: 'website_form', siteId: site.id, siteName: site.name }), spamState, createdAt: now, updatedAt: now,
      }).returning().get();
      const msg = tx.insert(messages).values({ conversationId: conv.id, direction: 'inbound', channel: 'website', senderName: d.name || d.email || d.phone, content: d.message, createdAt: now }).returning({ id: messages.id }).get();
      return { conv, messageId: msg.id };
    });
    const inserted = created.conv;
    notifyFeishu(db, 'inquiry_new', {
      title: (spamHit ? '【待审】' : '') + '独立站新询盘 · ' + (inserted.companyName || inserted.contactName || inserted.email || inserted.phone),
      template: 'turquoise',
      lines: [
        '**联系人：**' + (inserted.contactName || '未填写') + (inserted.companyName ? ' · ' + inserted.companyName : ''),
        '**邮箱 / 电话：**' + [inserted.email, inserted.phone].filter(Boolean).join(' / '),
        '**国家 / 主题：**' + (inserted.country || '—') + ' / ' + inserted.subject,
        '**询盘内容：**' + d.message.slice(0, 300),
        '**状态：**未分配公海，等待认领',
      ],
      path: '/inbox',
      fallbackOrigin: requestOrigin(c),
    });
    // D8：消息落库后异步触发翻译，绝不 await，也不让任何异常影响入站响应。
    void translateInboundMessage(db, inserted.id, created.messageId).catch(() => undefined);
    publishInquiryNew(db, { conversationId: inserted.id, contactName: inserted.contactName || '未填写', country: inserted.country || '', channel: inserted.channel });
    return c.json({ ok: true, ticket: 'INQ-' + String(inserted.id).padStart(5, '0') }, 201);
  });

  // ===== 独立站表单接入配置 =====
  app.get('/api/inbox/config', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const token = ensureDefaultSite(db).token;
    const endpoint = requestOrigin(c) + '/api/public/inquiries/' + token;
    return c.json({ token, endpoint, snippet: '<form id="inquiry-form">\n  <input name="name" placeholder="Your name" />\n  <input name="email" type="email" placeholder="Email" required />\n  <input name="phone" placeholder="Phone / WhatsApp" />\n  <input name="company" placeholder="Company" />\n  <input name="country" placeholder="Country" />\n  <input name="subject" placeholder="Subject" />\n  <textarea name="message" placeholder="Your inquiry" required></textarea>\n  <button type="submit">Send Inquiry</button>\n</form>\n<script>\ndocument.getElementById("inquiry-form").addEventListener("submit", async (e) => {\n  e.preventDefault();\n  const data = Object.fromEntries(new FormData(e.target));\n  data._website = "";\n  const res = await fetch("' + endpoint + '", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });\n  alert(res.ok ? "Thank you! Your inquiry has been sent." : "Please check your input.");\n});\n</script>' });
  });
  app.post('/api/inbox/config/rotate', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const site = ensureDefaultSite(db, true);
    const token = site.token;
    writeAudit(db, c.get('user').id, 'INQUIRY_TOKEN_ROTATE', 'settings', 'inquiry_web_token', {});
    return c.json({ token, endpoint: requestOrigin(c) + '/api/public/inquiries/' + token });
  });

  // ===== 会话列表 / 详情 =====
  app.get('/api/inbox/conversations', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const user = c.get('user');
    const scope = getScopedOwnerIds(db, user);
    const filter = c.req.query('filter') ?? 'all';
    const reviewParam = c.req.query('review');
    const review = reviewParam === 'pending' || reviewParam === 'spam' ? reviewParam : 'normal';
    const waWindowFilterRaw = c.req.query('waWindow');
    const waWindowFilter = waWindowFilterRaw === 'open' || waWindowFilterRaw === 'expiring' || waWindowFilterRaw === 'expired' ? waWindowFilterRaw : null;
    const keyword = (c.req.query('search') ?? '').trim().toLowerCase();
    const ownerNames = new Map(db.select({ id: users.id, name: users.name }).from(users).all().map((u) => [u.id, u.name]));
    const customerNames = new Map(db.select({ id: customers.id, name: customers.name }).from(customers).all().map((cu) => [cu.id, cu.name]));
    const flags = new Map(db.select().from(conversationUserFlags).where(eq(conversationUserFlags.userId, user.id)).all().map((flag) => [flag.conversationId, flag]));
    const rows = db.select().from(conversations).orderBy(desc(conversations.lastMessageAt), desc(conversations.id)).all().filter((row) => {
      if (!canViewConversation(db, user, row.ownerId)) return false;
      if (row.spamState !== review) return false;
      if (waWindowFilter && (row.channel !== 'whatsapp' || whatsappWindowState(row).state !== waWindowFilter)) return false;
      if (filter === 'unassigned' && row.ownerId !== null) return false;
      if (filter === 'mine' && row.ownerId !== user.id) return false;
      if (filter === 'archived' && row.status !== 'archived') return false;
      if (filter === 'all' && row.status === 'archived') return false;
      if (filter !== 'archived' && row.status === 'archived' && filter !== 'unassigned') return false;
      if (keyword && ![row.contactName, row.companyName, row.email, row.phone, row.subject, row.lastMessagePreview, row.country, row.labelsJson, row.internalNote].join(' ').toLowerCase().includes(keyword)) return false;
      return true;
    }).sort((a, b) => {
      const ap = flags.get(a.id)?.pinned ? 1 : 0; const bp = flags.get(b.id)?.pinned ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)) || b.id - a.id;
    });
    const counts = { unassigned: 0, mine: 0, all: 0, archived: 0 };
    for (const row of db.select().from(conversations).all()) {
      if (!canViewConversation(db, user, row.ownerId)) continue;
      if (row.status === 'archived') counts.archived += 1;
      else {
        counts.all += 1;
        if (row.ownerId === null) counts.unassigned += 1;
        if (row.ownerId === user.id) counts.mine += 1;
      }
    }
    void scope;
    return c.json({ conversations: rows.map((r) => { const flag = flags.get(r.id); return conversationToJson(r, r.ownerId ? (ownerNames.get(r.ownerId) ?? null) : null, r.customerId ? (customerNames.get(r.customerId) ?? null) : null, { pinned: flag?.pinned, starred: flag?.starred }); }), counts, whatsappEnabled: isWhatsappReady(getWhatsappConfig(db)) });
  });

  app.get('/api/inbox/conversations/:id', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const row = db.select().from(conversations).where(eq(conversations.id, id)).get();
    if (!row || !canViewConversation(db, c.get('user'), row.ownerId)) return fail(c, 404, 'NOT_FOUND', '会话不存在');
    if (row.ownerId === c.get('user').id && row.unreadCount > 0) db.update(conversations).set({ unreadCount: 0 }).where(eq(conversations.id, id)).run();
    const ownerName = row.ownerId ? (db.select({ name: users.name }).from(users).where(eq(users.id, row.ownerId)).get()?.name ?? null) : null;
    const customer = row.customerId ? db.select({ id: customers.id, name: customers.name, country: customers.country, stage: customers.stage, ownerId: customers.ownerId }).from(customers).where(eq(customers.id, row.customerId)).get() : undefined;
    const msgs = db.select().from(messages).where(eq(messages.conversationId, id)).orderBy(asc(messages.id)).all().map((m) => ({ id: m.id, direction: m.direction, channel: m.channel, senderName: m.senderName, content: m.content, lang: m.lang, translationText: m.translationText, translationLang: m.translationLang, translationLocked: m.translationLocked, attachments: parseJsonArray<Record<string, unknown>>(m.attachmentsJson, []).map(({ storedName: _stored, ...meta }) => meta), deliveryStatus: m.deliveryStatus, deliveryError: m.deliveryError, externalMessageId: m.externalMessageId, createdBy: m.createdBy, createdAt: m.createdAt }));
    const attachments = db.select().from(inboxAttachments).where(eq(inboxAttachments.conversationId, id)).orderBy(asc(inboxAttachments.id)).all().map((a) => ({ id: a.id, conversationId: a.conversationId, kind: a.kind, mimeType: a.mimeType, sizeBytes: a.sizeBytes, durationSec: a.durationSec, transcriptStatus: a.transcriptStatus, transcriptText: a.transcriptText, transcriptLang: a.transcriptLang, transcriptLocked: a.transcriptLocked, transcriptOpId: a.transcriptOpId, transcriptedAt: a.transcriptedAt, uploadedBy: a.uploadedBy, createdAt: a.createdAt, audioUrl: '/api/inbox/attachments/' + a.id + '/audio', fileUrl: '/api/inbox/attachments/' + a.id + '/file' }));
    const flag = db.select().from(conversationUserFlags).where(and(eq(conversationUserFlags.userId, c.get('user').id), eq(conversationUserFlags.conversationId, id))).get();
    return c.json({ conversation: conversationToJson({ ...row, unreadCount: row.ownerId === c.get('user').id ? 0 : row.unreadCount }, ownerName, customer?.name ?? null, { pinned: flag?.pinned, starred: flag?.starred }), customer: customer ?? null, messages: msgs, attachments, whatsappEnabled: isWhatsappReady(getWhatsappConfig(db)) });
  });

  app.post('/api/inbox/conversations/:id/claim', (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const row = db.select().from(conversations).where(eq(conversations.id, id)).get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '会话不存在');
    const user = c.get('user');
    if (row.ownerId === user.id) return c.json({ conversation: conversationToJson(row, user.name, null) });
    if (row.ownerId !== null) return fail(c, 409, 'ALREADY_CLAIMED', '该会话已被其他同事认领');
    const now = nowIso();
    const changed = db.update(conversations).set({ ownerId: user.id, updatedAt: now, unreadCount: 0 }).where(and(eq(conversations.id, id), isNull(conversations.ownerId))).run();
    if (changed.changes === 0) return fail(c, 409, 'ALREADY_CLAIMED', '该会话刚被其他同事认领');
    writeAudit(db, user.id, 'INBOX_CLAIM', 'conversation', id, { contact: row.contactName || row.email });
    const updated = db.select().from(conversations).where(eq(conversations.id, id)).get()!;
    return c.json({ conversation: conversationToJson(updated, user.name, null) });
  });

  app.post('/api/inbox/conversations/:id/messages', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const row = db.select().from(conversations).where(eq(conversations.id, id)).get();
    if (!row || !canViewConversation(db, c.get('user'), row.ownerId)) return fail(c, 404, 'NOT_FOUND', '会话不存在');
    if (row.ownerId === null) return fail(c, 409, 'CLAIM_REQUIRED', '请先认领会话再回复');
    if (row.channel === 'whatsapp') return handleWhatsappConversationMessage(db, c, row, c.get('user'));
    let content = '';
    let subject = '';
    let sendEmail = true;
    let pendingFiles: File[] = [];
    if ((c.req.header('content-type') ?? '').toLowerCase().includes('multipart/form-data')) {
      let form: Record<string, unknown>;
      try { form = (await c.req.parseBody({ all: true })) as Record<string, unknown>; } catch { return fail(c, 400, 'INVALID_FORM', '回复表单解析失败'); }
      const first = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);
      const rawContent = first(form.content);
      content = typeof rawContent === 'string' ? rawContent : '';
      const rawSubject = first(form.subject);
      subject = typeof rawSubject === 'string' ? rawSubject : '';
      sendEmail = parseBoolField(first(form.sendEmail), true);
      pendingFiles = [...uploadFilesFromForm(form.files), ...uploadFilesFromForm(form.file)];
    } else {
      const parsed = await parseBody(c, messageSchema);
      if (!parsed.ok) return parsed.response;
      content = parsed.data.content;
      subject = parsed.data.subject;
      sendEmail = parsed.data.sendEmail;
    }
    const checked = messageSchema.safeParse({ content, subject, sendEmail });
    if (!checked.success) return fail(c, 400, 'VALIDATION', checked.error.issues[0]?.message ?? '回复表单校验失败');
    content = checked.data.content;
    subject = checked.data.subject;
    sendEmail = checked.data.sendEmail;
    if (pendingFiles.length > 10) return fail(c, 400, 'TOO_MANY_ATTACHMENTS', '最多添加 10 个附件');
    let totalBytes = 0;
    const uploads: { name: string; mimeType: string; sizeBytes: number; bytes: Buffer; ext: string }[] = [];
    for (const file of pendingFiles) {
      if (file.size <= 0) return fail(c, 400, 'EMPTY_FILE', '附件不能为空');
      if (file.size > INBOX_ATTACHMENT_MAX_BYTES) return fail(c, 400, 'FILE_TOO_LARGE', '单个附件不能超过 12MB');
      totalBytes += file.size;
      if (totalBytes > INBOX_ATTACHMENT_MAX_BYTES) return fail(c, 400, 'ATTACHMENTS_TOO_LARGE', '附件总大小不能超过 12MB');
      const bytes = Buffer.from(await file.arrayBuffer());
      const name = path.basename(file.name || 'attachment').replace(/[\\/]/g, '_').slice(0, 200) || 'attachment';
      const sniffed = strictUploadMime(bytes, file.type, name);
      if ('error' in sniffed) return fail(c, 400, sniffed.error, sniffed.message);
      totalBytes = totalBytes - file.size + bytes.length;
      uploads.push({ name, mimeType: sniffed.mime, sizeBytes: bytes.length, bytes, ext: path.extname(name).replace(/[^A-Za-z0-9.]/g, '').slice(0, 12) });
    }
    const user = c.get('user');
    const now = nowIso();
    const shouldEmail = Boolean(row.email) && sendEmail;
    let delivered = false;
    if (shouldEmail) {
      try {
        await sendUserMail(db, user.id, {
          to: row.email,
          subject: subject.trim() || ('Re: ' + (row.subject || 'Your inquiry')),
          text: content,
          ...(uploads.length > 0 ? { attachments: uploads.map((file) => ({ filename: file.name, content: file.bytes, contentType: file.mimeType })) } : {}),
        });
        delivered = true;
      } catch (error) {
        if (error instanceof SmtpError) {
          return fail(c, error.code === 'EMAIL_NOT_CONFIGURED' ? 409 : 502, error.code, error.message);
        }
        throw error;
      }
    }
    const storedAttachments: MessageAttachment[] = [];
    const writtenPaths: string[] = [];
    try {
      if (uploads.length > 0) {
        const dir = inboxMessageFilesDir();
        fs.mkdirSync(dir, { recursive: true });
        for (const file of uploads) {
          const storedName = randomUUID() + file.ext;
          const target = path.join(dir, storedName);
          fs.writeFileSync(target, file.bytes);
          writtenPaths.push(target);
          storedAttachments.push({ name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes, storedName });
        }
      }
      const inserted = db.transaction((tx) => {
        const msg = tx.insert(messages).values({ conversationId: id, direction: 'outbound', channel: row.channel, senderName: user.name, content, attachmentsJson: JSON.stringify(storedAttachments), createdBy: user.id, createdAt: now }).returning().get();
        tx.update(conversations).set({ lastMessagePreview: content.slice(0, 160), lastMessageAt: now, updatedAt: now, status: 'open' }).where(eq(conversations.id, id)).run();
        return msg;
      });
      writeAudit(db, user.id, 'INBOX_REPLY', 'conversation', id, { channel: row.channel, length: content.length, delivered, attachments: storedAttachments.length });
      publishConversationEvent(db, id, 'message_new', { conversationId: id, messageId: inserted.id, direction: 'outbound' });
      return c.json({ message: { id: inserted.id, direction: inserted.direction, channel: inserted.channel, senderName: inserted.senderName, content: inserted.content, attachments: publicAttachments(inserted.attachmentsJson), createdBy: inserted.createdBy, createdAt: inserted.createdAt }, delivered }, 201);
    } catch (error) {
      for (const filePath of writtenPaths) { try { fs.unlinkSync(filePath); } catch { /* ignore */ } }
      throw error;
    }
  });

  app.get('/api/inbox/messages/:messageId/attachments/:index', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const messageId = parseId(c.req.param('messageId'));
    const index = Number(c.req.param('index'));
    if (messageId === null || !Number.isInteger(index) || index < 0) return fail(c, 400, 'INVALID_ID', '附件参数不合法');
    const msg = db.select().from(messages).where(eq(messages.id, messageId)).get();
    if (!msg) return fail(c, 404, 'NOT_FOUND', '消息不存在');
    const conv = db.select().from(conversations).where(eq(conversations.id, msg.conversationId)).get();
    if (!conv || !canViewConversation(db, c.get('user'), conv.ownerId)) return fail(c, 404, 'NOT_FOUND', '消息不存在');
    const attachment = parseJsonArray<MessageAttachment>(msg.attachmentsJson, [])[index];
    if (!attachment || !attachment.storedName || path.basename(attachment.storedName) !== attachment.storedName) return fail(c, 404, 'FILE_MISSING', '附件不存在');
    const filePath = path.join(inboxMessageFilesDir(), attachment.storedName);
    if (!fs.existsSync(filePath)) return fail(c, 404, 'FILE_MISSING', '附件不存在');
    const ext = path.extname(attachment.storedName).replace(/[^A-Za-z0-9.]/g, '');
    return new Response(new Uint8Array(fs.readFileSync(filePath)), {
      status: 200,
      headers: {
        'Content-Type': attachment.mimeType || 'application/octet-stream',
        'Content-Length': String(attachment.sizeBytes),
        'Content-Disposition': 'attachment; filename="attachment-' + messageId + '-' + index + ext + '"; filename*=UTF-8\'\'' + encodeURIComponent(attachment.name || 'attachment'),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.post('/api/inbox/messages/:messageId/resend', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const messageId = parseId(c.req.param('messageId'));
    if (messageId === null) return fail(c, 400, 'INVALID_ID', '消息 ID 不合法');
    return handleWhatsappResend(db, c, messageId);
  });

  app.post('/api/inbox/conversations/:id/status', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const row = db.select().from(conversations).where(eq(conversations.id, id)).get();
    if (!row || !canViewConversation(db, c.get('user'), row.ownerId)) return fail(c, 404, 'NOT_FOUND', '会话不存在');
    const parsed = await parseBody(c, z.object({ status: z.enum(['open', 'archived']) }));
    if (!parsed.ok) return parsed.response;
    const updated = db.update(conversations).set({ status: parsed.data.status, updatedAt: nowIso() }).where(eq(conversations.id, id)).returning().get();
    writeAudit(db, c.get('user').id, parsed.data.status === 'archived' ? 'INBOX_ARCHIVE' : 'INBOX_REOPEN', 'conversation', id, {});
    return c.json({ conversation: conversationToJson(updated, null, null) });
  });

  app.put('/api/inbox/conversations/:id/flags', async (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const row = db.select().from(conversations).where(eq(conversations.id, id)).get();
    if (!row || !canViewConversation(db, c.get('user'), row.ownerId)) return fail(c, 404, 'NOT_FOUND', '会话不存在');
    const parsed = await parseBody(c, z.object({ pinned: z.boolean().optional(), starred: z.boolean().optional() }));
    if (!parsed.ok) return parsed.response;
    const userId = c.get('user').id;
    const now = nowIso();
    const existing = db.select().from(conversationUserFlags).where(and(eq(conversationUserFlags.userId, userId), eq(conversationUserFlags.conversationId, id))).get();
    if (existing) {
      db.update(conversationUserFlags).set({ ...(parsed.data.pinned !== undefined ? { pinned: parsed.data.pinned } : {}), ...(parsed.data.starred !== undefined ? { starred: parsed.data.starred } : {}), updatedAt: now }).where(eq(conversationUserFlags.id, existing.id)).run();
    } else {
      db.insert(conversationUserFlags).values({ userId, conversationId: id, pinned: parsed.data.pinned ?? false, starred: parsed.data.starred ?? false, updatedAt: now }).run();
    }
    const after = db.select().from(conversationUserFlags).where(and(eq(conversationUserFlags.userId, userId), eq(conversationUserFlags.conversationId, id))).get()!;
    return c.json({ conversationId: id, pinned: after.pinned, starred: after.starred });
  });

  app.put('/api/inbox/conversations/:id/meta', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const row = db.select().from(conversations).where(eq(conversations.id, id)).get();
    if (!row || !canViewConversation(db, c.get('user'), row.ownerId)) return fail(c, 404, 'NOT_FOUND', '会话不存在');
    const parsed = await parseBody(c, z.object({
      labels: z.array(z.string().trim().min(1, '标签不能为空').max(20, '单个标签不能超过 20 字')).max(10, '最多 10 个标签').optional(),
      spamState: z.enum(['normal', 'pending', 'spam']).optional(),
    }));
    if (!parsed.ok) return parsed.response;
    const nextLabels = parsed.data.labels ? [...new Set(parsed.data.labels)] : undefined;
    const updated = db.update(conversations).set({
      ...(nextLabels !== undefined ? { labelsJson: JSON.stringify(nextLabels) } : {}),
      ...(parsed.data.spamState !== undefined ? { spamState: parsed.data.spamState } : {}),
      updatedAt: nowIso(),
    }).where(eq(conversations.id, id)).returning().get();
    return c.json({ conversationId: id, labels: parseJsonArray<string>(updated.labelsJson, []), spamState: updated.spamState });
  });

  app.post('/api/inbox/conversations/:id/release', (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const user = c.get('user');
    const row = db.select().from(conversations).where(eq(conversations.id, id)).get();
    if (!row || !canViewConversation(db, user, row.ownerId)) return fail(c, 404, 'NOT_FOUND', '会话不存在');
    if (row.ownerId !== null && row.ownerId !== user.id && !canAccessOwner(db, user, row.ownerId)) return fail(c, 403, 'FORBIDDEN', '无权退回该会话');
    const now = nowIso();
    const updated = db.transaction((tx) => {
      const result = tx.update(conversations).set({ ownerId: null, unreadCount: 0, updatedAt: now }).where(eq(conversations.id, id)).returning().get();
      writeAudit(tx as unknown as AppDb, user.id, 'INBOX_RELEASE', 'conversation', id, { previousOwnerId: row.ownerId });
      return result;
    });
    return c.json({ ok: true, conversationId: id, conversation: conversationToJson(updated, null, null) });
  });

  app.post('/api/inbox/conversations/:id/convert', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '会话 ID 不合法');
    const row = db.select().from(conversations).where(eq(conversations.id, id)).get();
    if (!row || !canViewConversation(db, c.get('user'), row.ownerId)) return fail(c, 404, 'NOT_FOUND', '会话不存在');
    const parsed = await parseBody(c, z.object({ customerId: z.number().int().positive().optional() }));
    if (!parsed.ok) return parsed.response;
    const user = c.get('user');
    if (row.customerId) {
      const existing = db.select({ id: customers.id, name: customers.name }).from(customers).where(eq(customers.id, row.customerId)).get();
      return c.json({ customer: existing, conversationId: id, alreadyLinked: true });
    }
    if (parsed.data.customerId) {
      const target = db.select().from(customers).where(eq(customers.id, parsed.data.customerId)).get();
      if (!target || !canAccessOwner(db, user, target.ownerId)) return fail(c, 404, 'CUSTOMER_NOT_FOUND', '关联客户不存在');
      db.update(conversations).set({ customerId: target.id, ownerId: row.ownerId ?? user.id, updatedAt: nowIso() }).where(eq(conversations.id, id)).run();
      writeAudit(db, user.id, 'INBOX_CONVERT_LINK', 'conversation', id, { customerId: target.id });
      return c.json({ customer: { id: target.id, name: target.name }, conversationId: id, linked: true });
    }
    if (!hasPermission(user, 'customers.create')) return fail(c, 403, 'FORBIDDEN', '没有新建客户的权限（customers.create）');
    const now = nowIso();
    const ownerId = row.ownerId ?? user.id;
    const contacts = (row.contactName || row.email || row.phone) ? [{ name: row.contactName || row.companyName || row.email || row.phone, email: row.email, phone: row.phone, role: '', primary: true }] : [];
    const created = db.transaction((tx) => {
      const customer = tx.insert(customers).values({
        name: row.companyName || row.contactName || row.email || row.phone || '未命名客户', country: row.country, contactsJson: JSON.stringify(contacts),
        language: 'en', stage: 'new_inquiry', stageUpdatedAt: now, ownerId, note: '来自消息中心询盘：' + (row.subject || ''), active: true, createdAt: now, updatedAt: now,
      }).returning().get();
      tx.update(conversations).set({ customerId: customer.id, ownerId, updatedAt: now }).where(eq(conversations.id, id)).run();
      return customer;
    });
    writeAudit(db, user.id, 'INBOX_CONVERT_CREATE', 'conversation', id, { customerId: created.id });
    return c.json({ customer: { id: created.id, name: created.name }, conversationId: id, created: true }, 201);
  });

  // ===== 快捷插入 / 汇率小工具 =====
  app.get('/api/inbox/drive-links', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const rows = db.select().from(driveFiles)
      .where(and(eq(driveFiles.space, 'public'), isNull(driveFiles.deletedAt)))
      .orderBy(desc(driveFiles.createdAt), desc(driveFiles.id))
      .limit(50)
      .all();
    return c.json({ files: rows.map((row) => ({ id: row.id, name: row.name, sizeBytes: row.sizeBytes, mimeType: row.mimeType })) });
  });

  app.get('/api/inbox/product-cards', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const raw = new URL(c.req.url).searchParams.getAll('ids').flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean);
    const ids: number[] = [];
    for (const value of raw) {
      const id = Number(value);
      if (!Number.isInteger(id) || id <= 0) return fail(c, 400, 'INVALID_ID', '产品 ID 不合法');
      if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length > 5) return fail(c, 400, 'TOO_MANY_PRODUCTS', '最多选择 5 款产品');
    const items = buildProductContext(db, ids);
    const cards = items.map((item) => {
      const title = [item.sku, item.nameZh, item.nameEn].filter(Boolean).join(' · ');
      const lines = ['### ' + title];
      const specs = Object.entries(item.specs).filter(([, value]) => String(value).trim() !== '').map(([key, value]) => key + ': ' + value);
      if (specs.length > 0) lines.push('- 规格：' + specs.join('；'));
      if (item.unit) lines.push('- 单位：' + item.unit);
      if (item.moq !== null) lines.push('- 起订量：' + item.moq);
      const cartonParts = [
        item.packaging.carton.lengthCm !== null ? item.packaging.carton.lengthCm + '×' + (item.packaging.carton.widthCm ?? 0) + '×' + (item.packaging.carton.heightCm ?? 0) + 'cm' : '',
        item.packaging.carton.pcsPerCarton !== null ? '每箱 ' + item.packaging.carton.pcsPerCarton + ' 件' : '',
        item.packaging.carton.grossWeightKg !== null ? '毛重 ' + item.packaging.carton.grossWeightKg + 'kg' : '',
      ].filter(Boolean);
      if (item.packaging.model || cartonParts.length > 0) lines.push('- 包装：' + [item.packaging.model, cartonParts.join('，')].filter(Boolean).join('；'));
      if (item.variants.length > 0) lines.push('- 变体：' + item.variants.map((v) => v.sku).join('、'));
      return { sku: item.sku, nameZh: item.nameZh, nameEn: item.nameEn, markdown: lines.join('\n') };
    });
    const markdown = cards.map((card) => card.markdown).join('\n\n');
    return c.json({ cards, markdown, text: markdown });
  });

  app.get('/api/fx/convert', (c) => {
    const from = (c.req.query('from') ?? '').trim().toUpperCase();
    const to = (c.req.query('to') ?? '').trim().toUpperCase();
    const amount = Number(c.req.query('amount') ?? '0');
    if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) return fail(c, 400, 'INVALID_CURRENCY', '币种需为 3 位字母代码');
    if (!Number.isFinite(amount) || amount < 0) return fail(c, 400, 'INVALID_AMOUNT', '金额必须为非负数');
    if (from === to) return c.json({ from, to, amount, rate: 1, converted: round6(amount) });
    const fromRate = fxPerCny(db, from);
    const toRate = fxPerCny(db, to);
    if (fromRate === null || toRate === null) return c.json({ from, to, amount, rate: null, converted: null, message: '缺少币种汇率，请先在设置中维护汇率' });
    const rate = round6(fromRate / toRate);
    return c.json({ from, to, amount, rate, converted: round6(amount * fromRate / toRate) });
  });

  // ===== 回复模板 =====
  app.get('/api/inbox/whatsapp-templates', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const config = getWhatsappConfig(db);
    if (!isWhatsappReady(config)) return fail(c, 409, 'WHATSAPP_NOT_CONFIGURED', 'WhatsApp 通道未启用或凭证未配置');
    const rows = db.select().from(whatsappTemplates).where(eq(whatsappTemplates.wabaId, config.wabaId)).orderBy(asc(whatsappTemplates.name), asc(whatsappTemplates.language)).all();
    const templates = rows.filter((row) => row.status === 'APPROVED').map((row) => {
      const info = parseTemplateInfo(row.componentsJson);
      return {
        id: row.id, name: row.name, language: row.language, category: row.category, status: row.status,
        components: info.components, bodyText: info.bodyText, bodyVariableCount: info.bodyVariableCount,
        bodyVariableNumbers: info.bodyVariableNumbers, headerType: info.headerType, headerText: info.headerText,
        headerVariableCount: info.headerVariableCount, headerVariableNumbers: info.headerVariableNumbers,
        footerText: info.footerText, updatedAt: row.updatedAt,
      };
    });
    return c.json({ templates, templatesCount: templates.length });
  });

  app.get('/api/inbox/templates', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const user = c.get('user');
    const rows = db.select().from(replyTemplates).where(and(eq(replyTemplates.active, true), or(isNull(replyTemplates.ownerId), eq(replyTemplates.ownerId, user.id)))).orderBy(asc(replyTemplates.id)).all();
    return c.json({ templates: rows.map((r) => ({ id: r.id, name: r.name, content: r.content, ownerId: r.ownerId, shared: r.ownerId === null })) });
  });
  app.post('/api/inbox/templates', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, templateSchema);
    if (!parsed.ok) return parsed.response;
    const user = c.get('user');
    const shared = parsed.data.shared && (hasPermission(user, 'rbac.manage') || user.permissions.includes('*'));
    const now = nowIso();
    const row = db.insert(replyTemplates).values({ name: parsed.data.name, content: parsed.data.content, ownerId: shared ? null : user.id, createdBy: user.id, active: true, createdAt: now, updatedAt: now }).returning().get();
    return c.json({ template: { id: row.id, name: row.name, content: row.content, ownerId: row.ownerId, shared: row.ownerId === null } }, 201);
  });
  app.put('/api/inbox/templates/:id', async (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '模板 ID 不合法');
    const existing = db.select().from(replyTemplates).where(eq(replyTemplates.id, id)).get();
    const user = c.get('user');
    const canManageShared = hasPermission(user, 'rbac.manage') || user.permissions.includes('*');
    if (!existing || ((existing.ownerId === null ? !canManageShared : existing.ownerId !== user.id))) return fail(c, 404, 'NOT_FOUND', '回复模板不存在');
    const parsed = await parseBody(c, templateSchema);
    if (!parsed.ok) return parsed.response;
    const shared = parsed.data.shared && (hasPermission(user, 'rbac.manage') || user.permissions.includes('*'));
    const row = db.update(replyTemplates).set({ name: parsed.data.name, content: parsed.data.content, ownerId: shared ? null : (existing.ownerId === null ? null : user.id), updatedAt: nowIso() }).where(eq(replyTemplates.id, id)).returning().get();
    return c.json({ template: { id: row.id, name: row.name, content: row.content, ownerId: row.ownerId, shared: row.ownerId === null } });
  });
  app.delete('/api/inbox/templates/:id', (c) => {
    const forbidden = requirePermission(c, 'customers.edit');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '模板 ID 不合法');
    const existing = db.select().from(replyTemplates).where(eq(replyTemplates.id, id)).get();
    const user = c.get('user');
    const canManageShared = hasPermission(user, 'rbac.manage') || user.permissions.includes('*');
    if (!existing || (existing.ownerId === null ? !canManageShared : existing.ownerId !== user.id)) return fail(c, 404, 'NOT_FOUND', '回复模板不存在');
    db.update(replyTemplates).set({ active: false, updatedAt: nowIso() }).where(eq(replyTemplates.id, id)).run();
    return c.json({ ok: true });
  });
}

