import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { auditLogs, driveFiles, users } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;
let adminId: number;
let tempDir = '';
const oldUploadDir = process.env.QW_UPLOAD_DIR;
let smtpServer: net.Server;
let smtpPort = 0;
const mails: string[] = [];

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

async function newConversation(name: string, email: string, ip: string): Promise<number> {
  const cfg = await json<{ token: string }>(await req(adminCookie, '/api/inbox/config'));
  const res = await app.request('/api/public/inquiries/' + cfg.token, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify({ name, email, company: 'Test Co', country: 'US', subject: 'Rich test', message: 'Hello' }) });
  expect(res.status).toBe(201);
  const ticket = (await json<{ ticket: string }>(res)).ticket;
  return Number(ticket.replace('INQ-', ''));
}
async function waitMail(count: number): Promise<string> {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) { if (mails.length >= count) return mails[count - 1]!; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error('SMTP timeout');
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-inbox-rich-'));
  process.env.QW_UPLOAD_DIR = tempDir;
  smtpServer = net.createServer((socket) => {
    socket.write('220 localhost ESMTP\r\n');
    let buffer = ''; let dataMode = false; let dataBuf = ''; let authStep = 0;
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (dataMode) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          dataBuf += buffer.slice(0, end); buffer = buffer.slice(end + 5);
          mails.push(dataBuf); dataBuf = ''; dataMode = false; socket.write('250 2.0.0 OK queued\r\n');
          continue;
        }
        const idx = buffer.indexOf('\r\n'); if (idx < 0) return;
        const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 2); const up = line.toUpperCase();
        if (authStep === 1) { authStep = 2; socket.write('334 UGFzc3dvcmQ6\r\n'); continue; }
        if (authStep === 2) { authStep = 0; socket.write('235 2.7.0 Authentication successful\r\n'); continue; }
        if (up.startsWith('EHLO')) socket.write('250-localhost\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 52428800\r\n');
        else if (up.startsWith('HELO')) socket.write('250 localhost\r\n');
        else if (up.startsWith('AUTH LOGIN')) { authStep = 1; socket.write('334 VXNlcm5hbWU6\r\n'); }
        else if (up.startsWith('AUTH PLAIN')) socket.write('235 2.7.0 Authentication successful\r\n');
        else if (up.startsWith('MAIL FROM') || up.startsWith('RCPT TO')) socket.write('250 2.1.0 OK\r\n');
        else if (up.startsWith('DATA')) { dataMode = true; socket.write('354 End data\r\n'); }
        else if (up.startsWith('QUIT')) { socket.write('221 Bye\r\n'); socket.end(); }
        else socket.write('250 OK\r\n');
      }
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => smtpServer.listen(0, '127.0.0.1', resolve));
  const addr = smtpServer.address();
  if (!addr || typeof addr === 'string') throw new Error('smtp bind failed');
  smtpPort = addr.port;
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  adminId = db.select({ id: users.id }).from(users).where(eq(users.email, 'admin@demo.local')).get()!.id;
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
});
beforeEach(() => { mails.length = 0; });
afterAll(async () => {
  await new Promise<void>((resolve) => smtpServer.close(() => resolve()));
  sqlite.close();
  if (oldUploadDir === undefined) delete process.env.QW_UPLOAD_DIR; else process.env.QW_UPLOAD_DIR = oldUploadDir;
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('T-08 C3 消息中心富互动', () => {
  it('附件 multipart 回复、12MB/总大小/MIME 校验、下载鉴权与邮件附带附件', async () => {
    const convId = await newConversation('Attach Buyer', 'attach@buyer.test', '203.0.113.70');
    expect((await req(salesCookie, '/api/inbox/conversations/' + convId + '/claim', { method: 'POST' })).status).toBe(200);
    const pdf = Buffer.from('%PDF-1.4\n%fake pdf body\n');
    const form = new FormData();
    form.append('content', 'Please find attached.');
    form.append('sendEmail', 'false');
    form.append('files', new File([pdf], 'quote.pdf', { type: 'application/pdf' }));
    form.append('files', new File([pdf], 'second.pdf', { type: 'application/pdf' }));
    const res = await req(salesCookie, '/api/inbox/conversations/' + convId + '/messages', { method: 'POST', body: form });
    expect(res.status, await res.clone().text()).toBe(201);
    const body = await json<{ message: { id: number; attachments: { name: string; mimeType: string; sizeBytes: number }[] } }>(res);
    expect(body.message.attachments).toHaveLength(2);
    expect(body.message.attachments[0]).toMatchObject({ name: 'quote.pdf', mimeType: 'application/pdf' });
    expect(JSON.stringify(body)).not.toContain('storedName');
    const down = await req(salesCookie, '/api/inbox/messages/' + body.message.id + '/attachments/0');
    expect(down.status).toBe(200);
    expect(down.headers.get('cache-control')).toContain('no-store');
    expect(down.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await down.arrayBuffer()).equals(pdf)).toBe(true);
    expect((await req(salesCookie, '/api/inbox/messages/' + body.message.id + '/attachments/9')).status).toBe(404);
    expect((await req(null, '/api/inbox/messages/' + body.message.id + '/attachments/0')).status).toBe(401);

    const fake = new FormData(); fake.append('content', 'bad'); fake.append('sendEmail', 'false'); fake.append('files', new File([Buffer.from('not png')], 'fake.png', { type: 'image/png' }));
    expect((await req(salesCookie, '/api/inbox/conversations/' + convId + '/messages', { method: 'POST', body: fake })).status).toBe(400);
    const tooBig = new FormData(); tooBig.append('content', 'big'); tooBig.append('sendEmail', 'false'); tooBig.append('files', new File([Buffer.alloc(12 * 1024 * 1024 + 1)], 'big.pdf', { type: 'application/pdf' }));
    expect((await req(salesCookie, '/api/inbox/conversations/' + convId + '/messages', { method: 'POST', body: tooBig })).status).toBe(400);
    const total = new FormData(); total.append('content', 'total'); total.append('sendEmail', 'false');
    const sevenA = Buffer.alloc(7 * 1024 * 1024, 1); sevenA.write('%PDF-1.4');
    const sevenB = Buffer.alloc(7 * 1024 * 1024, 1); sevenB.write('%PDF-1.4');
    total.append('files', new File([sevenA], 'a.pdf', { type: 'application/pdf' }));
    total.append('files', new File([sevenB], 'b.pdf', { type: 'application/pdf' }));
    expect((await req(salesCookie, '/api/inbox/conversations/' + convId + '/messages', { method: 'POST', body: total })).status).toBe(400);

    // 配置个人 SMTP 后邮件附件直传（Mock SMTP 本地收信）
    const smtpCfg = await req(salesCookie, '/api/me/email', { method: 'PUT', body: { host: '127.0.0.1', port: smtpPort, secure: false, username: 'sales@test.local', password: 'app-pass-123', fromName: 'Sales', fromEmail: 'sales@test.local' } });
    expect(smtpCfg.status).toBe(200);
    const mailForm = new FormData();
    mailForm.append('content', 'Attached quote for you.');
    mailForm.append('sendEmail', 'true');
    mailForm.append('files', new File([pdf], 'mail-quote.pdf', { type: 'application/pdf' }));
    const mailRes = await req(salesCookie, '/api/inbox/conversations/' + convId + '/messages', { method: 'POST', body: mailForm });
    expect(mailRes.status, await mailRes.clone().text()).toBe(201);
    expect((await json<{ delivered: boolean }>(mailRes)).delivered).toBe(true);
    const mail = await waitMail(1);
    expect(mail.toLowerCase()).toContain('filename');
    expect(mail).toContain('mail-quote.pdf');

    const timeline = await json<{ messages: { attachments?: { name: string }[] }[] }>(await req(salesCookie, '/api/inbox/conversations/' + convId));
    expect(timeline.messages.at(-1)!.attachments![0]!.name).toBe('mail-quote.pdf');
  });

  it('快捷插入：云盘公共文件列表、产品卡片零价格；flag UPSERT 置顶排序、标签搜索、release 清 owner 并审计', async () => {
    const now = new Date().toISOString();
    db.insert(driveFiles).values({ space: 'public', folderId: null, name: 'public-catalog.pdf', storedName: 'catalog.pdf', mimeType: 'application/pdf', sizeBytes: 123, uploadedBy: adminId, createdAt: now, deletedAt: null }).run();
    const links = await json<{ files: { id: number; name: string; sizeBytes: number }[] }>(await req(adminCookie, '/api/inbox/drive-links'));
    expect(links.files.some((f) => f.name === 'public-catalog.pdf' && f.sizeBytes === 123)).toBe(true);

    const cardsRes = await req(adminCookie, '/api/inbox/product-cards?ids=1,2');
    expect(cardsRes.status).toBe(200);
    const cardsText = await cardsRes.text();
    const cards = JSON.parse(cardsText) as { cards: { sku: string; markdown: string }[]; markdown: string };
    expect(cards.cards.length).toBeGreaterThan(0);
    expect(cards.markdown).toContain(cards.cards[0]!.sku);
    expect(cardsText).not.toContain('unitCost');
    expect(cardsText).not.toContain('costTiers');
    const tooMany = await req(adminCookie, '/api/inbox/product-cards?ids=1,2,3,4,5,6');
    expect(tooMany.status).toBe(400);

    const first = await newConversation('Pin First', 'pin@buyer.test', '203.0.113.71');
    const second = await newConversation('Pin Second', 'pin2@buyer.test', '203.0.113.72');
    const flags = await req(adminCookie, '/api/inbox/conversations/' + first + '/flags', { method: 'PUT', body: { pinned: true, starred: true } });
    expect(flags.status).toBe(200);
    expect(await json(flags)).toMatchObject({ conversationId: first, pinned: true, starred: true });
    const list = await json<{ conversations: { id: number; pinned: boolean; starred: boolean }[] }>(await req(adminCookie, '/api/inbox/conversations'));
    expect(list.conversations[0]).toMatchObject({ id: first, pinned: true, starred: true });
    expect(list.conversations.findIndex((c) => c.id === first)).toBeLessThan(list.conversations.findIndex((c) => c.id === second));

    expect((await req(adminCookie, '/api/inbox/conversations/' + first + '/meta', { method: 'PUT', body: { labels: ['alpha-tag'] } })).status).toBe(200);
    const searched = await json<{ conversations: { id: number; labels: string[] }[] }>(await req(adminCookie, '/api/inbox/conversations?search=alpha-tag'));
    expect(searched.conversations.find((c) => c.id === first)?.labels).toEqual(['alpha-tag']);

    expect((await req(adminCookie, '/api/inbox/conversations/' + first + '/claim', { method: 'POST' })).status).toBe(200);
    const released = await req(adminCookie, '/api/inbox/conversations/' + first + '/release', { method: 'POST' });
    expect(released.status, await released.clone().text()).toBe(200);
    expect(await json<{ conversation: { ownerId: number | null } }>(released)).toMatchObject({ conversation: { ownerId: null } });
    expect(db.select().from(auditLogs).where(eq(auditLogs.action, 'INBOX_RELEASE')).get()).toBeTruthy();
  });

  it('汇率换算双向 6 位精度，缺率返回 rate:null', async () => {
    const usdCny = await json<{ rate: number | null; converted: number | null }>(await req(salesCookie, '/api/fx/convert?from=USD&to=CNY&amount=100'));
    expect(usdCny.rate).toBe(7.235);
    expect(usdCny.converted).toBe(723.5);
    const cnyUsd = await json<{ rate: number | null; converted: number | null }>(await req(salesCookie, '/api/fx/convert?from=CNY&to=USD&amount=100'));
    expect(cnyUsd.rate).toBe(0.138217);
    expect(cnyUsd.converted).toBe(13.8217);
    const missing = await json<{ rate: number | null; converted: number | null }>(await req(salesCookie, '/api/fx/convert?from=KWD&to=CNY&amount=10'));
    expect(missing).toMatchObject({ rate: null, converted: null });
    expect((await req(salesCookie, '/api/fx/convert?from=USD&to=USD&amount=100')).status).toBe(200);
    expect((await req(salesCookie, '/api/fx/convert?from=US&to=CNY&amount=100')).status).toBe(400);
  });
});
