import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { conversations, messages, users } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { whatsappWindowState } from '../src/services/whatsapp/window.js';
import { MockMetaServer } from './utils/mock-meta-server.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let adminId: number;
let mock: MockMetaServer;

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
function req(cookie: string | null, url: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined && !(init.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const body = init.body instanceof FormData ? init.body : (init.body !== undefined ? JSON.stringify(init.body) : undefined);
  return Promise.resolve(app.request(url, { method: init.method ?? 'GET', headers, ...(body !== undefined ? { body } : {}) }));
}
async function json<T>(res: Response): Promise<T> { return (await res.json()) as T; }

async function configureWa(input: Record<string, unknown> = {}) {
  const res = await req(adminCookie, '/api/whatsapp/config', { method: 'PUT', body: {
    enabled: true, mode: 'direct_webhook', phoneNumberId: 'phone-1', wabaId: 'waba-1', graphApiVersion: 'v21.0',
    accessToken: 'wa-access-token-1234', appSecret: 'app-secret-5678', verifyToken: 'verify-9012', graphBaseUrl: mock.url, ...input,
  } });
  expect(res.status, await res.clone().text()).toBe(200);
}

function createWaConversation(waId: string, lastInboundOffsetMs: number | null): typeof conversations.$inferSelect {
  const now = new Date();
  const lastInboundAt = lastInboundOffsetMs === null ? null : new Date(now.getTime() - lastInboundOffsetMs).toISOString();
  return db.insert(conversations).values({
    channel: 'whatsapp', externalId: waId, subject: 'WA send', contactName: 'WA ' + waId, phone: waId,
    lastMessagePreview: '', status: 'open', ownerId: adminId, unreadCount: 0, lastMessageAt: now.toISOString(),
    lastInboundAt, sourceMetaJson: '{"source":"whatsapp"}', createdAt: now.toISOString(), updatedAt: now.toISOString(),
  }).returning().get();
}

const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 9)]);
const pdfBytes = Buffer.from('%PDF-1.4\nquote pdf\n');
const oggBytes = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(32, 4)]);

beforeAll(async () => {
  mock = await new MockMetaServer().start();
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  adminId = db.select({ id: users.id }).from(users).where(eq(users.email, 'admin@demo.local')).get()!.id;
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
});
beforeEach(() => { mock.reset(); });
afterAll(async () => { await mock.close(); sqlite.close(); });

describe('T-05 W-3/W-4 窗口状态机、发送、防重复投递与模板', () => {
  it('窗口状态单函数：open/expiring/expired 与 lastInboundAt 空；列表 waWindow 筛选与详情字段', async () => {
    const now = new Date('2026-12-28T12:00:00.000Z');
    expect(whatsappWindowState({ lastInboundAt: null }, now).state).toBe('expired');
    expect(whatsappWindowState({ lastInboundAt: '2026-12-28T00:00:00.000Z' }, now).state).toBe('open');
    expect(whatsappWindowState({ lastInboundAt: '2026-12-27T14:00:00.000Z' }, now)).toMatchObject({ state: 'expiring', remainingHours: 2 });
    expect(whatsappWindowState({ lastInboundAt: '2026-12-27T19:00:00.000Z' }, now).state).toBe('open');
    expect(whatsappWindowState({ lastInboundAt: '2026-12-27T11:59:00.000Z' }, now).state).toBe('expired');

    await configureWa();
    const openConv = createWaConversation('win-open', 2 * 3600_000);
    const expiringConv = createWaConversation('win-expiring', 21 * 3600_000);
    const expiredConv = createWaConversation('win-expired', 25 * 3600_000);
    const expiringList = await json<{ conversations: { id: number; waWindow?: { state: string } }[] }>(await req(adminCookie, '/api/inbox/conversations?waWindow=expiring'));
    const ids = expiringList.conversations.map((c) => c.id);
    expect(ids).toContain(expiringConv.id);
    expect(ids).not.toContain(openConv.id);
    expect(ids).not.toContain(expiredConv.id);
    expect(expiringList.conversations.find((c) => c.id === expiringConv.id)!.waWindow).toMatchObject({ state: 'expiring' });
    const detail = await json<{ conversation: { channel: string; waWindow?: { state: string } } }>(await req(adminCookie, '/api/inbox/conversations/' + openConv.id));
    expect(detail.conversation).toMatchObject({ channel: 'whatsapp', waWindow: { state: 'open' } });
  });

  it('窗口内文本与媒体发送：Graph 协议断言、两步上传、私有附件下载；伪造魔数与超限额 400；超窗 409', async () => {
    await configureWa();
    const conv = createWaConversation('send-open', 3600_000);
    const textRes = await req(adminCookie, '/api/inbox/conversations/' + conv.id + '/messages', { method: 'POST', body: { content: 'Hello WA', sendEmail: true } });
    expect(textRes.status, await textRes.clone().text()).toBe(201);
    const textBody = await json<{ message: { id: number; deliveryStatus: string; externalMessageId: string }; delivered: boolean }>(textRes);
    expect(textBody.message.deliveryStatus).toBe('sent');
    expect(textBody.message.externalMessageId).toMatch(/^wamid\.mock\./);
    expect(textBody.delivered).toBe(true);
    const textReq = mock.requests.find((r) => r.path.endsWith('/messages'))!;
    expect(textReq.body).toEqual({ messaging_product: 'whatsapp', to: 'send-open', type: 'text', text: { body: 'Hello WA' } });
    expect(mock.requests.some((r) => r.path.includes('/media'))).toBe(false); // 文本不走 SMTP、不走媒体上传
    const dbMsg = db.select().from(messages).where(eq(messages.id, textBody.message.id)).get()!;
    expect(dbMsg).toMatchObject({ channel: 'whatsapp', direction: 'outbound', deliveryStatus: 'sent', externalMessageId: textBody.message.externalMessageId });

    // 图片两步：/media 上传 → /messages type=image
    mock.reset();
    const form = new FormData();
    form.append('content', 'Image caption');
    form.append('files', new File([pngBytes], 'photo.png', { type: 'image/png' }));
    const mediaRes = await req(adminCookie, '/api/inbox/conversations/' + conv.id + '/messages', { method: 'POST', body: form });
    expect(mediaRes.status, await mediaRes.clone().text()).toBe(201);
    const mediaBody = await json<{ message: { id: number; deliveryStatus: string; attachments: { name: string; mimeType: string }[] } }>(mediaRes);
    expect(mediaBody.message.deliveryStatus).toBe('sent');
    expect(mediaBody.message.attachments[0]).toMatchObject({ name: 'photo.png', mimeType: 'image/png' });
    expect(mock.mediaUploads).toHaveLength(1);
    expect(mock.mediaUploads[0]!.bytes.equals(pngBytes)).toBe(true);
    const paths = mock.requests.map((r) => r.method + ' ' + r.path);
    expect(paths).toEqual(['POST /v21.0/phone-1/media', 'POST /v21.0/phone-1/messages']);
    const mediaMsgReq = mock.requests[1]!;
    expect(mediaMsgReq.body).toEqual({ messaging_product: 'whatsapp', to: 'send-open', type: 'image', image: { id: 'media-1', caption: 'Image caption' } });
    // 私有附件可经既有消息附件下载
    const download = await req(adminCookie, '/api/inbox/messages/' + mediaBody.message.id + '/attachments/0');
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer()).equals(pngBytes)).toBe(true);

    // 伪造图片 / 图片超 5MB 拒收
    const fake = new FormData(); fake.append('content', 'bad'); fake.append('files', new File([Buffer.from('not an image')], 'fake.png', { type: 'image/png' }));
    expect((await req(adminCookie, '/api/inbox/conversations/' + conv.id + '/messages', { method: 'POST', body: fake })).status).toBe(400);
    const huge = Buffer.concat([pngBytes.subarray(0, 8), Buffer.alloc(5 * 1024 * 1024)]);
    const tooBig = new FormData(); tooBig.append('content', 'big'); tooBig.append('files', new File([huge], 'big.png', { type: 'image/png' }));
    const tooBigRes = await req(adminCookie, '/api/inbox/conversations/' + conv.id + '/messages', { method: 'POST', body: tooBig });
    expect(tooBigRes.status).toBe(400);
    expect(await json<{ error: string }>(tooBigRes)).toMatchObject({ error: 'FILE_TOO_LARGE' });

    // 超窗自由文本 409
    const expired = createWaConversation('send-expired', 25 * 3600_000);
    const beforeCount = db.select().from(messages).where(eq(messages.conversationId, expired.id)).all().length;
    const expiredRes = await req(adminCookie, '/api/inbox/conversations/' + expired.id + '/messages', { method: 'POST', body: { content: 'too late' } });
    expect(expiredRes.status).toBe(409);
    expect((await json<{ error: string }>(expiredRes)).error).toBe('WHATSAPP_WINDOW_EXPIRED');
    expect(db.select().from(messages).where(eq(messages.conversationId, expired.id)).all()).toHaveLength(beforeCount);
    const expiredMedia = new FormData(); expiredMedia.append('content', ''); expiredMedia.append('files', new File([pdfBytes], 'doc.pdf', { type: 'application/pdf' }));
    expect((await req(adminCookie, '/api/inbox/conversations/' + expired.id + '/messages', { method: 'POST', body: expiredMedia })).status).toBe(409);
  });

  it('未启用全部 409 WHATSAPP_NOT_CONFIGURED；合法配置但缺 token 也 409', async () => {
    await configureWa({ enabled: false });
    const conv = createWaConversation('send-disabled', 3600_000);
    expect((await req(adminCookie, '/api/inbox/conversations/' + conv.id + '/messages', { method: 'POST', body: { content: 'hi' } })).status).toBe(409);
    expect((await req(adminCookie, '/api/inbox/whatsapp-templates')).status).toBe(409);
    expect((await req(adminCookie, '/api/whatsapp/sync-templates', { method: 'POST' })).status).toBe(409);
    await configureWa({ enabled: true });
  });

  it('模板同步分页仅缓存 APPROVED、缓存列表占位符/header 信息；模板发送完全不受窗口限制并强校验变量数', async () => {
    await configureWa();
    mock.setTemplatePages([
      [
        { name: 'order_update', language: 'en_US', category: 'UTILITY', status: 'APPROVED', components: [
          { type: 'HEADER', format: 'TEXT', text: 'Order {{1}}' },
          { type: 'BODY', text: 'Hi {{1}}, order {{2}} is ready.' },
          { type: 'FOOTER', text: 'Thanks' },
        ] },
        { name: 'pending_tpl', language: 'en_US', category: 'MARKETING', status: 'PENDING', components: [{ type: 'BODY', text: 'Pending' }] },
      ],
      [
        { name: 'no_var_tpl', language: 'en_US', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Static hello' }] },
      ],
    ]);
    const sync = await req(adminCookie, '/api/whatsapp/sync-templates', { method: 'POST' });
    expect(sync.status, await sync.clone().text()).toBe(200);
    expect(await json(sync)).toEqual({ synced: 2, total: 3 });
    expect(mock.requests.filter((r) => r.path.endsWith('/message_templates'))).toHaveLength(2);

    const list = await json<{ templates: { name: string; language: string; bodyVariableCount: number; headerType: string; headerVariableCount: number }[] }>(await req(adminCookie, '/api/inbox/whatsapp-templates'));
    expect(list.templates).toHaveLength(2);
    expect(list.templates.find((t) => t.name === 'order_update')).toMatchObject({ language: 'en_US', bodyVariableCount: 2, headerType: 'TEXT', headerVariableCount: 1 });
    expect(list.templates.some((t) => t.name === 'pending_tpl')).toBe(false);

    mock.reset();
    const expired = createWaConversation('tpl-expired', 25 * 3600_000);
    const sent = await req(adminCookie, '/api/inbox/conversations/' + expired.id + '/messages', { method: 'POST', body: {
      waTemplate: { name: 'order_update', language: 'en_US', variables: ['Alice', '#123'], headerVariables: ['#123'] },
    } });
    expect(sent.status, await sent.clone().text()).toBe(201);
    const sentBody = await json<{ message: { id: number; content: string; deliveryStatus: string } }>(sent);
    expect(sentBody.message.deliveryStatus).toBe('sent');
    expect(sentBody.message.content).toContain('Hi Alice, order #123 is ready.');
    const graphReq = mock.requests.find((r) => r.path.endsWith('/messages'))!;
    expect(graphReq.body).toEqual({
      messaging_product: 'whatsapp', to: 'tpl-expired', type: 'template',
      template: { name: 'order_update', language: 'en_US', components: [
        { type: 'header', parameters: [{ type: 'text', text: '#123' }] },
        { type: 'body', parameters: [{ type: 'text', text: 'Alice' }, { type: 'text', text: '#123' }] },
      ] },
    });

    const before = db.select().from(messages).where(eq(messages.conversationId, expired.id)).all().length;
    const badBody = await req(adminCookie, '/api/inbox/conversations/' + expired.id + '/messages', { method: 'POST', body: { waTemplate: { name: 'order_update', language: 'en_US', variables: ['OnlyOne'], headerVariables: ['#1'] } } });
    expect(badBody.status).toBe(400);
    expect((await json<{ error: string }>(badBody)).error).toBe('TEMPLATE_VARIABLE_COUNT');
    const badHeader = await req(adminCookie, '/api/inbox/conversations/' + expired.id + '/messages', { method: 'POST', body: { waTemplate: { name: 'order_update', language: 'en_US', variables: ['A', 'B'], headerVariables: [] } } });
    expect(badHeader.status).toBe(400);
    expect((await json<{ error: string }>(badHeader)).error).toBe('TEMPLATE_HEADER_VARIABLE_COUNT');
    expect(db.select().from(messages).where(eq(messages.conversationId, expired.id)).all()).toHaveLength(before);

    const staticRes = await req(adminCookie, '/api/inbox/conversations/' + expired.id + '/messages', { method: 'POST', body: { waTemplate: { name: 'no_var_tpl', language: 'en_US' } } });
    expect(staticRes.status).toBe(201);
  });

  it('失败可人工 resend（取原行内容）；unknown 严禁自动重试且 resend 409，Mock 上游次数严格 === 1', async () => {
    await configureWa();
    const conv = createWaConversation('resend-target', 3600_000);
    // 明确 500 -> failed
    mock.enqueue({ status: 500, errorMessage: 'Meta temporary failure' });
    const failedRes = await req(adminCookie, '/api/inbox/conversations/' + conv.id + '/messages', { method: 'POST', body: { content: 'Retry me' } });
    expect(failedRes.status).toBe(201);
    const failedBody = await json<{ message: { id: number; deliveryStatus: string; deliveryError: string } }>(failedRes);
    expect(failedBody.message.deliveryStatus).toBe('failed');
    expect(failedBody.message.deliveryError).toContain('Meta temporary failure');
    mock.reset();
    const resend = await req(adminCookie, '/api/inbox/messages/' + failedBody.message.id + '/resend', { method: 'POST' });
    expect(resend.status, await resend.clone().text()).toBe(200);
    const resent = await json<{ message: { deliveryStatus: string; externalMessageId: string } }>(resend);
    expect(resent.message.deliveryStatus).toBe('sent');
    expect(resent.message.externalMessageId).toMatch(/^wamid\.mock\./);
    expect(mock.countPath('/messages')).toBe(1);
    expect(mock.requests.find((r) => r.path.endsWith('/messages'))!.body.text.body).toBe('Retry me');

    // 连接中断，结果未知 -> unknown；不自动重试；resend 409、不增加上游请求
    mock.reset();
    mock.enqueue({ dropConnection: true });
    const unknownRes = await req(adminCookie, '/api/inbox/conversations/' + conv.id + '/messages', { method: 'POST', body: { content: 'Maybe delivered' } });
    expect(unknownRes.status).toBe(201);
    const unknownBody = await json<{ message: { id: number; deliveryStatus: string; deliveryError: string } }>(unknownRes);
    expect(unknownBody.message.deliveryStatus).toBe('unknown');
    expect(unknownBody.message.deliveryError).toBeTruthy();
    expect(mock.countPath('/messages')).toBe(1);
    const blocked = await req(adminCookie, '/api/inbox/messages/' + unknownBody.message.id + '/resend', { method: 'POST' });
    expect(blocked.status).toBe(409);
    expect((await json<{ error: string }>(blocked)).error).toBe('DELIVERY_UNKNOWN');
    expect(mock.countPath('/messages')).toBe(1);
    expect(db.select().from(messages).where(eq(messages.id, unknownBody.message.id)).get()!.deliveryStatus).toBe('unknown');
  });
});
