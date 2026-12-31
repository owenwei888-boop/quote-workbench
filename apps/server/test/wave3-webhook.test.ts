import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, desc, eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { auditLogs, conversations, customers, inboxAttachments, messages, roles, users } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { resetGatewayState } from '../src/services/ai/gateway.js';
import { whatsappMediaDir } from '../src/services/whatsapp/webhook.js';
import { MockMetaServer, sign } from './utils/mock-meta-server.js';
import { MockAiServer } from './utils/mock-ai-server.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let adminId: number;
let outsiderCookie: string;
let mock: MockMetaServer;
let aiMock: MockAiServer;
let tempDir = '';
const oldUploadDir = process.env.QW_UPLOAD_DIR;

const APP_SECRET = 'webhook-app-secret-5678';
const VERIFY_TOKEN = 'webhook-verify-token-9012';

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
function req(cookie: string | null, url: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(url, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
}
async function json<T>(res: Response): Promise<T> { return (await res.json()) as T; }

async function configureWa(input: Record<string, unknown> = {}) {
  const res = await req(adminCookie, '/api/whatsapp/config', { method: 'PUT', body: {
    enabled: true, mode: 'direct_webhook', phoneNumberId: 'phone-1', wabaId: 'waba-1', graphApiVersion: 'v21.0',
    accessToken: 'wa-access-token-1234', appSecret: APP_SECRET, verifyToken: VERIFY_TOKEN,
    relayEndpointUrl: 'https://relay.example/pull', relaySecret: 'relay-secret-9999', relayPullIntervalSec: 5, graphBaseUrl: mock.url,
    ...input,
  } });
  expect(res.status, await res.clone().text()).toBe(200);
}

function webhookPost(raw: string, signature?: string): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signature !== undefined) headers['X-Hub-Signature-256'] = signature;
  return Promise.resolve(app.request('/api/webhooks/whatsapp', { method: 'POST', headers, body: raw }));
}
function signedPost(payload: unknown): Promise<Response> {
  const raw = JSON.stringify(payload);
  return webhookPost(raw, sign(raw, APP_SECRET));
}

function textPayload(wamid: string, body: string, waId = '15551234567', name = 'WA Buyer'): unknown {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba-1', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { display_phone_number: '15550001111', phone_number_id: 'phone-1' },
      contacts: [{ profile: { name }, wa_id: waId }],
      messages: [{ from: waId, id: wamid, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body } }],
    } }] }],
  };
}

interface SseHandle { reader: ReadableStreamDefaultReader<Uint8Array>; readEvent(timeoutMs?: number): Promise<{ event: string; data: any; raw: string } | null>; cancel(): Promise<void>; }
async function openSse(cookie: string): Promise<SseHandle> {
  const res = await Promise.resolve(app.request('/api/v1/events/stream', { headers: { Cookie: cookie } }));
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = ''; let done = false;
  void (async () => { try { while (true) { const c = await reader.read(); if (c.done) break; buffer += decoder.decode(c.value, { stream: true }).replace(/\r\n/g, '\n'); } } catch { /* ignore */ } finally { done = true; } })();
  async function readEvent(timeoutMs = 1500) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const sep = buffer.indexOf('\n\n');
      if (sep >= 0) {
        const raw = buffer.slice(0, sep); buffer = buffer.slice(sep + 2);
        if (raw.startsWith(':')) continue;
        let event = 'message'; const dataLines: string[] = [];
        for (const line of raw.split('\n')) { if (line.startsWith('event:')) event = line.slice(6).trim(); else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart()); }
        let data: any = dataLines.join('\n'); try { data = JSON.parse(data); } catch { /* raw */ }
        return { event, data, raw };
      }
      if (done || Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  return { reader, readEvent, cancel: async () => { try { await reader.cancel(); } catch { /* ignore */ } } };
}

const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const pdfBytes = Buffer.from('%PDF-1.4\nhello meta pdf\n');
const oggBytes = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(32, 1)]);
const mp4Bytes = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(16, 2)]);

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-wa-webhook-'));
  process.env.QW_UPLOAD_DIR = tempDir;
  mock = await new MockMetaServer().start();
  aiMock = await new MockAiServer().start();
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  const now = new Date().toISOString();
  const selfRole = db.insert(roles).values({ code: 'wave3_self', name: 'WA 范围外', description: 'test', dataScope: 'self', permissionsJson: JSON.stringify(['customers.view', 'customers.edit']), isSystem: false, createdAt: now, updatedAt: now }).returning().get();
  db.insert(users).values({ name: '范围外', email: 'wa-outsider@test.local', passwordHash: hashPassword('outside123'), role: 'sales', roleId: selfRole.id, departmentId: 1, active: true }).run();
  adminId = db.select({ id: users.id }).from(users).where(eq(users.email, 'admin@demo.local')).get()!.id;
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  outsiderCookie = await login('wa-outsider@test.local', 'outside123');
});
beforeEach(() => { mock.reset(); aiMock.reset(); resetGatewayState(); });
afterAll(async () => {
  await mock.close(); await aiMock.close(); sqlite.close();
  if (oldUploadDir === undefined) delete process.env.QW_UPLOAD_DIR; else process.env.QW_UPLOAD_DIR = oldUploadDir;
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('T-04 W-2 WhatsApp Webhook 管线', () => {
  it('GET 验证 challenge / 错 token 403 / 未启用 403 / relay_pull 403；POST 原始字节 HMAC、坏签名 401+审计、不留正文', async () => {
    await configureWa({ enabled: false });
    const validQuery = '?hub.mode=subscribe&hub.verify_token=' + encodeURIComponent(VERIFY_TOKEN) + '&hub.challenge=123456';
    expect((await req(null, '/api/webhooks/whatsapp' + validQuery)).status).toBe(403);
    await configureWa();
    const challenge = await req(null, '/api/webhooks/whatsapp' + validQuery);
    expect(challenge.status).toBe(200);
    expect(await challenge.text()).toBe('123456');
    expect((await req(null, '/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=bad&hub.challenge=1')).status).toBe(403);

    // 原始字节验签：带非规范空格/换行仍用原串签名
    const raw = '{ "object" : "whatsapp_business_account" , "entry" : [] }';
    const bad = await webhookPost(raw, 'sha256=' + '0'.repeat(64));
    expect(bad.status).toBe(401);
    const audit = db.select().from(auditLogs).where(and(eq(auditLogs.action, 'WHATSAPP_WEBHOOK_REJECT'), eq(auditLogs.detailJson, '{"reason":"INVALID_SIGNATURE","method":"POST"}'))).get();
    expect(audit).toBeTruthy();
    expect(audit!.detailJson).not.toContain('whatsapp_business_account');
    const good = await webhookPost(raw, sign(raw, APP_SECRET));
    expect(good.status).toBe(200);
    expect(await good.text()).toBe('EVENT_RECEIVED');

    // relay_pull：GET/POST 一律 403
    await configureWa({ mode: 'relay_pull' });
    expect((await req(null, '/api/webhooks/whatsapp' + validQuery)).status).toBe(403);
    expect((await signedPost(textPayload('wamid.relay.1', 'blocked'))).status).toBe(403);
    expect(db.select().from(messages).where(eq(messages.externalMessageId, 'wamid.relay.1')).get()).toBeUndefined();
  });

  it('合法文本入站：公海 whatsapp 会话、wamid 幂等去重、不写 CRM、SSE inquiry_new 零隐私、异步翻译不阻断 200', async () => {
    await configureWa();
    // 配置 Mock AI 自动翻译
    const engine = await req(adminCookie, '/api/ai/engines', { method: 'POST', body: { kind: 'text', protocol: 'openai_compat', name: 'WA 翻译引擎', baseUrl: aiMock.url, model: 'mock-model-a', apiKey: 'test-mock-key-translate-1234', enabled: true, isPrimary: true } });
    expect(engine.status).toBe(201);
    await req(adminCookie, '/api/ai/settings', { method: 'PUT', body: { inboundAutoTranslate: true, workingLanguage: 'zh-CN' } });
    aiMock.enqueue({ delayMs: 250, text: '你好世界' });
    const customerCountBefore = db.select().from(customers).all().length;
    const sse = await openSse(adminCookie);
    const started = Date.now();
    const res = await signedPost(textPayload('wamid.text.1', 'Hello from WhatsApp', '15551234567', 'WA Buyer'));
    const elapsed = Date.now() - started;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('EVENT_RECEIVED');
    expect(elapsed).toBeLessThan(200);

    const conv = db.select().from(conversations).where(and(eq(conversations.channel, 'whatsapp'), eq(conversations.externalId, '15551234567'))).get()!;
    expect(conv).toMatchObject({ channel: 'whatsapp', externalId: '15551234567', contactName: 'WA Buyer', ownerId: null, status: 'open' });
    expect(conv.lastInboundAt).toBeTruthy();
    expect(db.select().from(customers).all().length).toBe(customerCountBefore);
    const msg = db.select().from(messages).where(eq(messages.externalMessageId, 'wamid.text.1')).get()!;
    expect(msg).toMatchObject({ conversationId: conv.id, direction: 'inbound', channel: 'whatsapp', content: 'Hello from WhatsApp', deliveryStatus: '' });
    expect(msg.translationText).toBeNull(); // 异步翻译未完成，不阻断回执

    const frame = await sse.readEvent(1500);
    expect(frame?.event).toBe('inquiry_new');
    expect(Object.keys(frame!.data).sort()).toEqual(['channel', 'contactName', 'conversationId', 'country']);
    expect(frame!.data).toMatchObject({ conversationId: conv.id, contactName: 'WA Buyer', country: '', channel: 'whatsapp' });
    expect(frame!.raw).not.toContain('15551234567');
    expect(frame!.raw).not.toContain('Hello from WhatsApp');
    await sse.cancel();

    // 等待异步翻译落库
    for (let i = 0; i < 30; i += 1) {
      const latest = db.select().from(messages).where(eq(messages.id, msg.id)).get()!;
      if (latest.translationText) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(db.select().from(messages).where(eq(messages.id, msg.id)).get()!.translationText).toBe('你好世界');

    // 重复 wamid 幂等
    const dup = await signedPost(textPayload('wamid.text.1', 'Hello from WhatsApp', '15551234567', 'WA Buyer'));
    expect(dup.status).toBe(200);
    expect(db.select().from(messages).where(eq(messages.externalMessageId, 'wamid.text.1')).all()).toHaveLength(1);
    expect(db.select().from(conversations).all().filter((c) => c.externalId === '15551234567')).toHaveLength(1);
  });

  it('状态回执 sent/delivered/read/failed 更新对应出站消息', async () => {
    await configureWa();
    const now = new Date().toISOString();
    const conv = db.insert(conversations).values({ channel: 'whatsapp', externalId: '15559990000', subject: 'status', contactName: 'Status', status: 'open', ownerId: adminId, unreadCount: 0, lastMessageAt: now, lastInboundAt: now, sourceMetaJson: '{}', createdAt: now, updatedAt: now }).returning().get();
    const out = db.insert(messages).values({ conversationId: conv.id, direction: 'outbound', channel: 'whatsapp', senderName: 'Admin', content: 'Hi', externalMessageId: 'wamid.out.status', deliveryStatus: 'queued', createdAt: now }).returning().get();
    for (const status of ['sent', 'delivered', 'read']) {
      const res = await signedPost({ entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.out.status', status, timestamp: String(Math.floor(Date.now() / 1000)) }] } }] }] });
      expect(res.status).toBe(200);
      expect(db.select().from(messages).where(eq(messages.id, out.id)).get()!.deliveryStatus).toBe(status);
    }
    const failedPayload = { entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.out.status', status: 'failed', errors: [{ title: 'Recipient unavailable', message: 'bad number' }] }] } }] }] };
    expect((await signedPost(failedPayload)).status).toBe(200);
    expect(db.select().from(messages).where(eq(messages.id, out.id)).get()).toMatchObject({ deliveryStatus: 'failed', deliveryError: 'Recipient unavailable' });
    expect((await signedPost({ entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.unknown', status: 'read' }] } }] }] })).status).toBe(200);
  });

  it('入站媒体四类严格魔数私有落盘、附件鉴权下载；伪造魔数标失败；公开路径 404', async () => {
    await configureWa();
    mock.setMedia('img-ok', pngBytes, 'image/png');
    mock.setMedia('doc-ok', pdfBytes, 'application/pdf');
    mock.setMedia('voice-ok', oggBytes, 'audio/ogg');
    mock.setMedia('video-ok', mp4Bytes, 'video/mp4');
    mock.setMedia('img-fake', Buffer.from('<html>not an image</html>'), 'image/png');
    const ts = String(Math.floor(Date.now() / 1000));
    const payload = { entry: [{ changes: [{ value: {
      metadata: { phone_number_id: 'phone-1' }, contacts: [{ profile: { name: 'Media Buyer' }, wa_id: '15557778888' }],
      messages: [
        { from: '15557778888', id: 'wamid.img.ok', timestamp: ts, type: 'image', image: { id: 'img-ok', mime_type: 'image/png', caption: 'photo caption' } },
        { from: '15557778888', id: 'wamid.doc.ok', timestamp: ts, type: 'document', document: { id: 'doc-ok', mime_type: 'application/pdf', filename: 'Contract.pdf' } },
        { from: '15557778888', id: 'wamid.voice.ok', timestamp: ts, type: 'voice', voice: { id: 'voice-ok', mime_type: 'audio/ogg' } },
        { from: '15557778888', id: 'wamid.video.ok', timestamp: ts, type: 'video', video: { id: 'video-ok', mime_type: 'video/mp4' } },
        { from: '15557778888', id: 'wamid.img.fake', timestamp: ts, type: 'image', image: { id: 'img-fake', mime_type: 'image/png' } },
      ],
    } }] }] };
    expect((await signedPost(payload)).status).toBe(200);
    // 等待异步媒体全部处理
    for (let i = 0; i < 80; i += 1) {
      const rows = db.select().from(messages).all().filter((m) => ['wamid.img.ok', 'wamid.doc.ok', 'wamid.voice.ok', 'wamid.video.ok', 'wamid.img.fake'].includes(m.externalMessageId));
      if (rows.length === 5 && rows.filter((m) => m.attachmentsJson !== '[]').length === 4 && rows.find((m) => m.externalMessageId === 'wamid.img.fake')!.content.includes('媒体拉取失败')) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const rows = db.select().from(messages).all().filter((m) => m.externalMessageId.startsWith('wamid.') && ['wamid.img.ok', 'wamid.doc.ok', 'wamid.voice.ok', 'wamid.video.ok', 'wamid.img.fake'].includes(m.externalMessageId));
    const byId = new Map(rows.map((m) => [m.externalMessageId, m]));
    const attachments = db.select().from(inboxAttachments).all();
    expect(attachments.map((a) => a.kind).sort()).toEqual(['audio', 'document', 'image', 'video']);
    for (const [key, kind] of [['wamid.img.ok', 'image'], ['wamid.doc.ok', 'document'], ['wamid.voice.ok', 'audio'], ['wamid.video.ok', 'video']] as const) {
      const meta = JSON.parse(byId.get(key)!.attachmentsJson) as { attachmentId: number; kind: string; mimeType: string }[];
      expect(meta).toHaveLength(1);
      expect(meta[0]).toMatchObject({ kind });
      const att = attachments.find((a) => a.id === meta[0]!.attachmentId)!;
      expect(fs.existsSync(path.join(whatsappMediaDir(), att.storedName))).toBe(true);
    }
    const fake = byId.get('wamid.img.fake')!;
    expect(fake.content).toContain('[媒体拉取失败]');
    expect(fake.attachmentsJson).toBe('[]');
    const imgMsg = byId.get('wamid.img.ok')!;
    expect(imgMsg.content).toContain('photo caption');
    const voiceAtt = attachments.find((a) => a.kind === 'audio')!;
    expect(voiceAtt.mimeType).toBe('audio/ogg');

    // 会话归到 admin 后：未登录 401、self-scope 403、管理员 200 且 private/no-store/nosniff
    const conv = db.select().from(conversations).where(eq(conversations.id, imgMsg.conversationId)).get()!;
    db.update(conversations).set({ ownerId: adminId }).where(eq(conversations.id, conv.id)).run();
    const imgAtt = attachments.find((a) => a.kind === 'image')!;
    expect((await req(null, '/api/inbox/attachments/' + imgAtt.id + '/file')).status).toBe(401);
    expect((await req(outsiderCookie, '/api/inbox/attachments/' + imgAtt.id + '/file')).status).toBe(403);
    const download = await req(adminCookie, '/api/inbox/attachments/' + imgAtt.id + '/file');
    expect(download.status).toBe(200);
    expect(download.headers.get('cache-control')).toContain('private');
    expect(download.headers.get('cache-control')).toContain('no-store');
    expect(download.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await download.arrayBuffer()).equals(pngBytes)).toBe(true);
    expect((await req(adminCookie, '/uploads/inbox-wa-media/' + imgAtt.storedName)).status).toBe(404);
  });
});
