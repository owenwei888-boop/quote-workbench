import { createApp } from '../../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../../src/db/index.js';
import { seedContainers } from '../../src/db/seed.js';
import { seedDemoData } from '../../src/db/seed-demo.js';
import { seedRbac } from '../../src/db/seed-rbac.js';
import { conversations, messages, users } from '../../src/db/schema.js';
import { resetGatewayState } from '../../src/services/ai/gateway.js';
import { MockAiServer } from './mock-ai-server.js';

export interface AiTestContext {
  db: AppDb;
  sqlite: SqliteHandle;
  app: ReturnType<typeof createApp>;
  mock: MockAiServer;
  adminCookie: string;
  salesCookie: string;
  adminId: number;
  req: (cookie: string | null, path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<Response>;
  login: (email: string, password: string) => Promise<string>;
  createEngine: (input: Record<string, unknown>) => Promise<Record<string, any>>;
  submitInquiry: (body: Record<string, unknown>, ip?: string) => Promise<Response>;
  close: () => Promise<void>;
}

export async function setupAiTest(options: { uploadDir?: string } = {}): Promise<AiTestContext> {
  const previousUploadDir = process.env.QW_UPLOAD_DIR;
  if (options.uploadDir) process.env.QW_UPLOAD_DIR = options.uploadDir;
  const mock = await new MockAiServer().start();
  const opened = openDb(':memory:');
  runMigrations(opened.db);
  seedContainers(opened.db);
  seedDemoData(opened.db);
  seedRbac(opened.db);
  const app = createApp(opened.db);
  resetGatewayState();

  const login = async (email: string, password: string): Promise<string> => {
    const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
    if (res.status !== 200) throw new Error('login failed: ' + email + ' ' + res.status);
    return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  };
  const req = (cookie: string | null, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> => {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (cookie) headers.Cookie = cookie;
    if (init.body !== undefined && !(init.body instanceof FormData)) headers['Content-Type'] = 'application/json';
    const body = init.body instanceof FormData ? init.body : (init.body !== undefined ? JSON.stringify(init.body) : undefined);
    return Promise.resolve(app.request(path, { method: init.method ?? 'GET', headers, ...(body !== undefined ? { body } : {}) }));
  };
  const adminCookie = await login('admin@demo.local', 'admin123');
  const salesCookie = await login('sales@demo.local', 'sales123');
  const adminId = opened.db.select({ id: users.id }).from(users).all().find((u) => u.id === Number(opened.sqlite.prepare("select id from users where email='admin@demo.local'").get()?.id))!.id;
  const createEngine = async (input: Record<string, unknown>): Promise<Record<string, any>> => {
    const res = await req(adminCookie, '/api/ai/engines', {
      method: 'POST',
      body: { kind: 'text', protocol: 'openai_compat', name: '测试引擎', baseUrl: mock.url, model: 'mock-model-a', apiKey: 'test-mock-key-1234', ...input },
    });
    if (res.status !== 201) throw new Error('create engine failed: ' + res.status + ' ' + await res.clone().text());
    return ((await res.json()) as { engine: Record<string, any> }).engine;
  };
  const submitInquiry = async (body: Record<string, unknown>, ip = '203.0.113.77'): Promise<Response> => {
    const cfgRes = await req(adminCookie, '/api/inbox/config');
    const token = ((await cfgRes.json()) as { token: string }).token;
    return app.request('/api/public/inquiries/' + token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify(body),
    });
  };
  const close = async (): Promise<void> => {
    await mock.close();
    opened.sqlite.close();
    if (previousUploadDir === undefined) delete process.env.QW_UPLOAD_DIR;
    else process.env.QW_UPLOAD_DIR = previousUploadDir;
  };
  return { db: opened.db, sqlite: opened.sqlite, app, mock, adminCookie, salesCookie, adminId, req, login, createEngine, submitInquiry, close };
}

export function addConversation(db: AppDb, ownerId: number | null, input: { subject?: string; email?: string; phone?: string; company?: string; contact?: string; internalNote?: string } = {}): number {
  const now = new Date().toISOString();
  return db.insert(conversations).values({
    channel: 'website', externalId: input.email || input.phone || 'customer@example.com', subject: input.subject || 'Test inquiry',
    contactName: input.contact || 'Test Buyer', companyName: input.company || 'Test Imports Ltd', country: 'Germany',
    email: input.email || 'buyer@example.com', phone: input.phone || '+49 123456', lastMessagePreview: '', status: 'open',
    ownerId, customerId: null, unreadCount: 0, lastMessageAt: now, lastInboundAt: now, sourceMetaJson: '{}',
    internalNote: input.internalNote || '', createdAt: now, updatedAt: now,
  }).returning().get().id;
}

export function addMessage(db: AppDb, conversationId: number, direction: 'inbound' | 'outbound', content: string, input: { senderName?: string; createdAt?: string } = {}): number {
  return db.insert(messages).values({
    conversationId, direction, channel: 'website', senderName: input.senderName || (direction === 'inbound' ? 'Buyer' : 'Admin'), content,
    createdAt: input.createdAt || new Date().toISOString(),
  }).returning().get().id;
}

export function parseSse(raw: string): { event: string; data: any }[] {
  return raw.split(/\r?\n\r?\n/).map((block) => block.trim()).filter(Boolean).map((block) => {
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    let data: any = dataLines.join('\n');
    try { data = JSON.parse(data); } catch { /* keep raw */ }
    return { event, data };
  });
}
