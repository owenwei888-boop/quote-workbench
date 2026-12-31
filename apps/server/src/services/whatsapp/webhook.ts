import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, desc, eq } from 'drizzle-orm';
import type { AppDb } from '../../db/index.js';
import { conversations, inboxAttachments, messages } from '../../db/schema.js';
import { parseJsonArray, nowIso } from '../../lib/http.js';
import { translateInboundMessage } from '../ai/translate.js';
import { publishConversationEvent, publishInquiryNew } from '../events.js';
import { notifyFeishu } from '../feishu.js';
import { getWhatsappConfig, type WhatsappConfig } from './config.js';
import { detectWhatsappMedia, downloadWhatsappMedia, sanitizeWhatsappError, type WhatsappMediaKind } from './graph.js';
import { assertSafeOutboundUrl, OutboundSecurityError } from '../../lib/ssrf.js';
import { getRelayCursor, setRelayCursor } from './config.js';

export function whatsappMediaDir(): string {
  const base = process.env.QW_UPLOAD_DIR?.trim()
    ? path.resolve(process.env.QW_UPLOAD_DIR.trim())
    : fileURLToPath(new URL('../../../../../data/uploads', import.meta.url));
  return path.join(base, 'inbox-wa-media');
}

interface InboundMediaTask {
  conversationId: number;
  messageId: number;
  wamid: string;
  mediaId: string;
  expectedKind: WhatsappMediaKind;
  filename: string;
  incomingType: string;
}

interface AsyncTask {
  conversationId: number;
  messageId: number;
  isNewConversation: boolean;
  contactName: string;
  content: string;
  isText: boolean;
  media?: InboundMediaTask;
}

function eventTime(timestamp: unknown): string {
  const num = Number(timestamp);
  if (Number.isFinite(num) && num > 0) return new Date(num > 10_000_000_000 ? num : num * 1000).toISOString();
  return nowIso();
}

function mediaInfo(message: any): { mediaId: string; expectedKind: WhatsappMediaKind; filename: string; placeholder: string; mimeType: string } | null {
  const type = String(message?.type ?? '');
  const mediaTypes: Record<string, { key: string; kind: WhatsappMediaKind; label: string; fallbackExt: string }> = {
    image: { key: 'image', kind: 'image', label: '[图片消息]', fallbackExt: '.jpg' },
    video: { key: 'video', kind: 'video', label: '[视频消息]', fallbackExt: '.mp4' },
    document: { key: 'document', kind: 'document', label: '[文档消息]', fallbackExt: '.pdf' },
    audio: { key: 'audio', kind: 'audio', label: '[语音消息]', fallbackExt: '.ogg' },
    voice: { key: 'voice', kind: 'audio', label: '[语音消息]', fallbackExt: '.ogg' },
    sticker: { key: 'sticker', kind: 'image', label: '[贴纸消息]', fallbackExt: '.webp' },
  };
  const info = mediaTypes[type];
  if (!info) return null;
  const payload = message[info.key] ?? message.audio ?? message.document ?? message.image ?? message.video ?? message.sticker;
  const mediaId = typeof payload?.id === 'string' ? payload.id : '';
  if (!mediaId) return null;
  const ext = typeof payload?.filename === 'string' && payload.filename.includes('.')
    ? payload.filename.slice(payload.filename.lastIndexOf('.')).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10)
    : info.fallbackExt;
  const filename = typeof payload?.filename === 'string' && payload.filename.trim()
    ? payload.filename.trim().slice(0, 200)
    : 'whatsapp-' + info.key + '-' + mediaId.slice(0, 12) + ext;
  return {
    mediaId,
    expectedKind: info.kind,
    filename,
    placeholder: info.label,
    mimeType: typeof payload?.mime_type === 'string' ? payload.mime_type : '',
  };
}

function messageContent(message: any, media: ReturnType<typeof mediaInfo>): { content: string; isText: boolean } {
  const type = String(message?.type ?? 'unknown');
  if (type === 'text') return { content: String(message?.text?.body ?? '').slice(0, 5000), isText: true };
  if (type === 'button') return { content: String(message?.button?.text ?? '[按钮回复]').slice(0, 5000), isText: true };
  if (type === 'interactive') {
    const text = message?.interactive?.button_reply?.title ?? message?.interactive?.list_reply?.title ?? message?.interactive?.nfm_reply?.response_json ?? '[交互回复]';
    return { content: String(text).slice(0, 5000), isText: true };
  }
  if (media) {
    const caption = typeof message?.[type === 'voice' ? 'audio' : type]?.caption === 'string' ? String(message[type === 'voice' ? 'audio' : type].caption).trim() : '';
    return { content: (caption ? caption + ' ' : '') + media.placeholder, isText: false };
  }
  return { content: '[' + type + ' 消息]', isText: false };
}

function isUniqueConstraintError(error: unknown): boolean {
  const err = error as { code?: string; message?: string } | null;
  return Boolean(err && (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(err.message ?? '')));
}

export function processWhatsappWebhook(db: AppDb, payload: unknown): void {
  const root = payload as { entry?: any[] } | null;
  if (!root || !Array.isArray(root.entry)) return;
  const config = getWhatsappConfig(db);
  const tasks: AsyncTask[] = [];
  for (const entry of root.entry) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change?.value;
      if (!value || typeof value !== 'object') continue;
      const contacts = new Map<string, string>();
      for (const contact of Array.isArray(value.contacts) ? value.contacts : []) {
        const waId = typeof contact?.wa_id === 'string' ? contact.wa_id : '';
        const name = typeof contact?.profile?.name === 'string' ? contact.profile.name.trim() : '';
        if (waId) contacts.set(waId, name || waId);
      }
      const phoneNumberId = typeof value.metadata?.phone_number_id === 'string' ? value.metadata.phone_number_id : config.phoneNumberId;

      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        const wamid = typeof message?.id === 'string' ? message.id.trim() : '';
        const waId = typeof message?.from === 'string' ? message.from.trim() : '';
        if (!wamid || !waId) continue;
        try {
          db.transaction((tx) => {
            const duplicate = tx.select({ id: messages.id }).from(messages).where(eq(messages.externalMessageId, wamid)).limit(1).get();
            if (duplicate) return;
            const contactName = contacts.get(waId) || waId;
            const at = eventTime(message.timestamp);
            const media = mediaInfo(message);
            const { content, isText } = messageContent(message, media);
            let conversation = tx.select().from(conversations).where(and(eq(conversations.channel, 'whatsapp'), eq(conversations.externalId, waId), eq(conversations.status, 'open'))).orderBy(desc(conversations.lastMessageAt), desc(conversations.id)).limit(1).get();
            let isNewConversation = false;
            if (!conversation) {
              isNewConversation = true;
              conversation = tx.insert(conversations).values({
                channel: 'whatsapp',
                externalId: waId,
                subject: 'WhatsApp 询盘',
                contactName,
                companyName: '',
                country: '',
                email: '',
                phone: waId,
                lastMessagePreview: content.slice(0, 160),
                status: 'open',
                ownerId: null,
                customerId: null,
                unreadCount: 1,
                lastMessageAt: at,
                lastInboundAt: at,
                sourceMetaJson: JSON.stringify({ source: 'whatsapp', waId, phoneNumberId }),
                internalNote: '',
                replyLang: null,
                replyLangLocked: false,
                spamState: 'normal',
                labelsJson: '[]',
                createdAt: at,
                updatedAt: at,
              }).returning().get();
            }
            const inserted = tx.insert(messages).values({
              conversationId: conversation.id,
              direction: 'inbound',
              channel: 'whatsapp',
              senderName: contactName,
              content,
              lang: null,
              translationText: null,
              translationLang: null,
              translationLocked: false,
              attachmentsJson: '[]',
              externalMessageId: wamid,
              deliveryStatus: '',
              deliveryError: '',
              createdBy: null,
              createdAt: at,
            }).returning().get();
            if (!isNewConversation) {
              tx.update(conversations).set({
                contactName: conversation.contactName || contactName,
                lastMessagePreview: content.slice(0, 160),
                lastMessageAt: at,
                lastInboundAt: at,
                unreadCount: conversation.unreadCount + 1,
                updatedAt: at,
              }).where(eq(conversations.id, conversation.id)).run();
            }
            tasks.push({
              conversationId: conversation.id,
              messageId: inserted.id,
              isNewConversation,
              contactName,
              content,
              isText,
              ...(media ? { media: { conversationId: conversation.id, messageId: inserted.id, wamid, mediaId: media.mediaId, expectedKind: media.expectedKind, filename: media.filename, incomingType: String(message.type ?? '') } } : {}),
            });
          });
        } catch (error) {
          if (isUniqueConstraintError(error)) continue;
          console.warn('[whatsapp] webhook message sync failed:', sanitizeWhatsappError(error, config));
        }
      }

      for (const status of Array.isArray(value.statuses) ? value.statuses : []) {
        const wamid = typeof status?.id === 'string' ? status.id.trim() : '';
        const nextStatus = typeof status?.status === 'string' ? status.status.trim() : '';
        if (!wamid || !['sent', 'delivered', 'read', 'failed'].includes(nextStatus)) continue;
        try {
          const row = db.select({ id: messages.id }).from(messages).where(eq(messages.externalMessageId, wamid)).get();
          if (!row) continue;
          let deliveryError = '';
          if (nextStatus === 'failed') {
            const first = Array.isArray(status?.errors) ? status.errors[0] : null;
            const raw = first?.title || first?.message || first?.error_data?.details || 'WhatsApp 投递失败';
            deliveryError = String(raw).slice(0, 500);
          }
          db.update(messages).set({ deliveryStatus: nextStatus, deliveryError }).where(eq(messages.id, row.id)).run();
        } catch (error) {
          console.warn('[whatsapp] webhook status sync failed:', sanitizeWhatsappError(error, config));
        }
      }
    }
  }
  if (tasks.length > 0) {
    void Promise.resolve().then(() => runAsyncTasks(db, tasks)).catch((error) => {
      console.warn('[whatsapp] async webhook tasks failed:', sanitizeWhatsappError(error));
    });
  }
}

async function runAsyncTasks(db: AppDb, tasks: AsyncTask[]): Promise<void> {
  const config = getWhatsappConfig(db);
  for (const task of tasks) {
    if (task.isNewConversation) {
      publishInquiryNew(db, { conversationId: task.conversationId, contactName: task.contactName, country: '', channel: 'whatsapp' });
      notifyFeishu(db, 'inquiry_new', {
        title: 'WhatsApp 新询盘 · ' + task.contactName,
        template: 'turquoise',
        lines: [
          '**联系人：**' + task.contactName,
          '**渠道：**WhatsApp 官方通道',
          '**状态：**未分配公海，等待认领',
        ],
        path: '/inbox',
      });
    }
    if (task.media) {
      await processInboundMedia(db, task, config);
    } else {
      publishConversationEvent(db, task.conversationId, 'message_new', { conversationId: task.conversationId, messageId: task.messageId, direction: 'inbound' });
    }
    if (task.isText && task.content.trim()) {
      void translateInboundMessage(db, task.conversationId, task.messageId).catch(() => undefined);
    }
  }
}

async function processInboundMedia(db: AppDb, task: AsyncTask, config: WhatsappConfig): Promise<void> {
  const media = task.media!;
  try {
    const downloaded = await downloadWhatsappMedia(config, media.mediaId);
    const detected = detectWhatsappMedia(downloaded.bytes, downloaded.mimeType, media.filename, media.expectedKind);
    if (!detected.ok) throw new Error(detected.code + ': ' + detected.message);
    const dir = whatsappMediaDir();
    fs.mkdirSync(dir, { recursive: true });
    const storedName = randomUUID() + detected.ext;
    fs.writeFileSync(path.join(dir, storedName), downloaded.bytes);
    const now = nowIso();
    const attachment = db.insert(inboxAttachments).values({
      conversationId: task.conversationId,
      kind: detected.kind,
      storedName,
      mimeType: detected.mimeType,
      sizeBytes: downloaded.bytes.length,
      durationSec: null,
      transcriptStatus: 'none',
      transcriptText: null,
      transcriptLang: null,
      transcriptLocked: false,
      transcriptOpId: 0,
      transcriptedAt: null,
      uploadedBy: null,
      createdAt: now,
    }).returning().get();
    const meta = [{ attachmentId: attachment.id, name: media.filename, mimeType: detected.mimeType, sizeBytes: downloaded.bytes.length, kind: detected.kind }];
    db.update(messages).set({ attachmentsJson: JSON.stringify(meta) }).where(eq(messages.id, task.messageId)).run();
  } catch (error) {
    const current = db.select({ content: messages.content }).from(messages).where(eq(messages.id, task.messageId)).get();
    const nextContent = current?.content ? current.content + ' [媒体拉取失败]' : '[媒体拉取失败]';
    db.update(messages).set({ content: nextContent.slice(0, 5000) }).where(eq(messages.id, task.messageId)).run();
    console.warn('[whatsapp] inbound media failed:', sanitizeWhatsappError(error, config));
  }
  publishConversationEvent(db, task.conversationId, 'message_new', { conversationId: task.conversationId, messageId: task.messageId, direction: 'inbound' });
}

/** 供测试/调试解析消息附件元数据（绝不返回存储路径）。 */
export function publicInboundAttachments(json: string) {
  return parseJsonArray<Record<string, unknown>>(json, []);
}

/** relay_pull 最小拉取协议：GET {relay}?cursor=n + Bearer relaySecret -> {events:[{id,payload}],nextCursor}。 */
export async function runWhatsappRelayPullOnce(db: AppDb, fetchImpl: typeof fetch = fetch): Promise<{ ran: boolean; pulled: number; error?: string }> {
  const config = getWhatsappConfig(db);
  if (!config.enabled || config.mode !== 'relay_pull' || !config.relayEndpointUrl || !config.relaySecret) return { ran: false, pulled: 0 };
  const cursor = getRelayCursor(db);
  let url: URL;
  try {
    url = new URL(config.relayEndpointUrl);
    url.searchParams.set('cursor', cursor);
  } catch {
    return { ran: true, pulled: 0, error: 'INVALID_RELAY_ENDPOINT' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  timer.unref?.();
  try {
    await assertSafeOutboundUrl(url);
    const response = await fetchImpl(url.toString(), { method: 'GET', headers: { Authorization: 'Bearer ' + config.relaySecret, Accept: 'application/json' }, signal: controller.signal, redirect: 'error' });
    if (!response.ok) throw new Error('Relay HTTP ' + response.status);
    const data = await response.json() as { events?: { id?: string; payload?: unknown }[]; nextCursor?: string };
    const events = Array.isArray(data.events) ? data.events : [];
    for (const event of events) {
      if (event && typeof event.payload === 'object' && event.payload !== null) processWhatsappWebhook(db, event.payload);
    }
    if (typeof data.nextCursor === 'string' && data.nextCursor !== '') setRelayCursor(db, data.nextCursor);
    return { ran: true, pulled: events.length };
  } catch (error) {
    if (error instanceof OutboundSecurityError) {
      console.warn('[whatsapp] relay pull blocked:', error.code);
      return { ran: true, pulled: 0, error: error.code };
    }
    const message = sanitizeWhatsappError(error, config);
    console.warn('[whatsapp] relay pull failed:', message);
    return { ran: true, pulled: 0, error: message };
  } finally {
    clearTimeout(timer);
  }
}

export function startWhatsappRelayTimer(db: AppDb): void {
  let stopped = false;
  let handle: NodeJS.Timeout | null = null;
  const schedule = (delayMs: number) => {
    if (stopped) return;
    handle = setTimeout(async () => {
      try { await runWhatsappRelayPullOnce(db); } catch { /* best effort */ }
      const config = getWhatsappConfig(db);
      schedule(config.enabled && config.mode === 'relay_pull' ? Math.max(3, config.relayPullIntervalSec) * 1000 : 5000);
    }, delayMs);
    handle.unref?.();
  };
  schedule(5000);
  void handle;
}
