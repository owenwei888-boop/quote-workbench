import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { auditLogs, conversations, roles, users } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { publishConversationEvent, publishShareHot, resetEventClients } from '../src/services/events.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let adminId: number;
let outsiderCookie: string;

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
function req(cookie: string | null, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(path, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
}
async function json<T>(res: Response): Promise<T> { return (await res.json()) as T; }

interface SseHandle {
  res: Response;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  readEvent(timeoutMs?: number): Promise<{ event: string; data: any; raw: string } | null>;
  cancel(): Promise<void>;
}
async function openSse(cookie?: string): Promise<SseHandle> {
  const res = await Promise.resolve(app.request('/api/v1/events/stream', { headers: cookie ? { Cookie: cookie } : {} }));
  if (!res.body) return { res, reader: null as any, readEvent: async () => null, cancel: async () => {} };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let done = false;
  void (async () => {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
      }
    } catch { /* ignore */ } finally { done = true; }
  })();
  async function readEvent(timeoutMs = 1500): Promise<{ event: string; data: any; raw: string } | null> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const sep = buffer.indexOf('\n\n');
      if (sep >= 0) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        if (raw.startsWith(':')) continue; // comment/connected/ping
        let event = 'message';
        const dataLines: string[] = [];
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        const dataText = dataLines.join('\n');
        let data: any = dataText;
        try { data = JSON.parse(dataText); } catch { /* raw */ }
        return { event, data, raw };
      }
      if (done || Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  return { res, reader, readEvent, cancel: async () => { try { await reader.cancel(); } catch { /* ignore */ } } };
}

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  const now = new Date().toISOString();
  const selfRole = db.insert(roles).values({ code: 'wave2_sse_self', name: 'SSE 范围外', description: 'test', dataScope: 'self', permissionsJson: JSON.stringify(['customers.view']), isSystem: false, createdAt: now, updatedAt: now }).returning().get();
  db.insert(users).values({ name: '范围外观众', email: 'sse-outsider@test.local', passwordHash: hashPassword('outsider123'), role: 'sales', roleId: selfRole.id, departmentId: 1, active: true }).run();
  adminId = db.select({ id: users.id }).from(users).where(eq(users.email, 'admin@demo.local')).get()!.id;
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  outsiderCookie = await login('sse-outsider@test.local', 'outsider123');
});
afterAll(() => { resetEventClients(); sqlite.close(); });

describe('T-07 C2 SSE 事件流', () => {
  it('未登录 401 JSON 并写 EVENTS_UNAUTH 审计；登录连接收到 inquiry_new 且负载白名单零隐私', async () => {
    const unauth = await req(null, '/api/v1/events/stream');
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('content-type') ?? '').toContain('application/json');
    expect((await json<{ error: string }>(unauth)).error).toBe('UNAUTHORIZED');
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'EVENTS_UNAUTH')).get()).toBeTruthy();

    const sse = await openSse(adminCookie);
    expect(sse.res.status).toBe(200);
    expect(sse.res.headers.get('content-type')).toContain('text/event-stream');
    const cfg = await json<{ token: string }>(await req(adminCookie, '/api/inbox/config'));
    const submitted = await app.request('/api/public/inquiries/' + cfg.token, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.201' }, body: JSON.stringify({ name: 'SSE Buyer', email: 'sse-private@test.local', phone: '+1 555', country: 'USA', message: 'Need pumps', subject: 'Pump' }),
    });
    expect(submitted.status).toBe(201);
    const frame = await sse.readEvent(2000);
    expect(frame?.event).toBe('inquiry_new');
    expect(Object.keys(frame!.data).sort()).toEqual(['channel', 'contactName', 'conversationId', 'country']);
    expect(frame!.data).toMatchObject({ contactName: 'SSE Buyer', country: 'USA', channel: 'website' });
    expect(frame!.raw).not.toContain('sse-private@test.local');
    expect(frame!.raw).not.toContain('+1 555');

    // 继续测试 message_new / transcript_done 与范围隔离
    const convId = frame!.data.conversationId as number;
    db.update(conversations).set({ ownerId: adminId }).where(eq(conversations.id, convId)).run();
    const adminMessage = await req(adminCookie, '/api/inbox/conversations/' + convId + '/messages', { method: 'POST', body: { content: 'hello sse', sendEmail: false } });
    expect(adminMessage.status).toBe(201);
    const messageFrame = await sse.readEvent(2000);
    expect(messageFrame?.event).toBe('message_new');
    expect(Object.keys(messageFrame!.data).sort()).toEqual(['conversationId', 'direction', 'messageId']);
    expect(messageFrame!.data).toMatchObject({ conversationId: convId, direction: 'outbound' });

    publishConversationEvent(db, convId, 'transcript_done', { attachmentId: 42, conversationId: convId });
    const transcriptFrame = await sse.readEvent(2000);
    expect(transcriptFrame?.event).toBe('transcript_done');
    expect(transcriptFrame?.data).toEqual({ attachmentId: 42, conversationId: convId });

    publishShareHot(db, adminId, { shareLinkId: 7, label: '报价单' });
    const shareFrame = await sse.readEvent(2000);
    expect(shareFrame?.event).toBe('share_hot');
    expect(shareFrame?.data).toEqual({ shareLinkId: 7, label: '报价单' });

    // 断开后 publish 不抛错
    await sse.cancel();
    expect(() => publishConversationEvent(db, convId, 'message_new', { conversationId: convId, messageId: 99, direction: 'inbound' })).not.toThrow();
  });

  it('无权 self-scope sales 收不到他人私密会话事件；公海 inquiry_new 仅推全员可见成员', async () => {
    const outsider = await openSse(outsiderCookie);
    const now = new Date().toISOString();
    const conv = db.insert(conversations).values({ channel: 'website', externalId: 'private@x.com', subject: 'Private', contactName: 'Private Buyer', email: 'private@x.com', status: 'open', ownerId: adminId, unreadCount: 0, sourceMetaJson: '{}', createdAt: now, updatedAt: now }).returning().get();
    publishConversationEvent(db, conv.id, 'message_new', { conversationId: conv.id, messageId: 1, direction: 'inbound' });
    expect(await outsider.readEvent(250)).toBeNull();

    // 公海 inquiry_new 也不应推给 self-scope 用户
    const admin = await openSse(adminCookie);
    const cfg = await json<{ token: string }>(await req(adminCookie, '/api/inbox/config'));
    const submitted = await app.request('/api/public/inquiries/' + cfg.token, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.202' }, body: JSON.stringify({ name: 'Public Buyer', email: 'pub@test.local', message: 'public' }) });
    expect(submitted.status).toBe(201);
    expect((await admin.readEvent(1500))?.event).toBe('inquiry_new');
    expect(await outsider.readEvent(250)).toBeNull();
    await admin.cancel();
    await outsider.cancel();
  });
});
