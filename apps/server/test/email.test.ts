import net from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { appSettings } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { closePdfBrowser } from '../src/documents/pdf.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;
let smtpServer: net.Server;
let smtpPort = 0;
const mails: string[] = [];

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
  smtpServer = net.createServer((socket) => {
    socket.write('220 localhost ESMTP\r\n');
    let buffer = '';
    let dataMode = false;
    let dataBuf = '';
    let authStep = 0;
    const processBuf = () => {
      for (;;) {
        if (dataMode) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          dataBuf += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          mails.push(dataBuf); dataBuf = ''; dataMode = false;
          socket.write('250 2.0.0 OK queued\r\n');
          continue;
        }
        const idx = buffer.indexOf('\r\n');
        if (idx < 0) return;
        const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 2);
        const up = line.toUpperCase();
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
    };
    socket.on('data', (chunk) => { buffer += chunk.toString('utf8'); processBuf(); });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => smtpServer.listen(0, '127.0.0.1', resolve));
  const addr = smtpServer.address();
  if (!addr || typeof addr === 'string') throw new Error('smtp bind failed');
  smtpPort = addr.port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => smtpServer.close(() => resolve()));
  await closePdfBrowser();
  sqlite.close();
});

beforeEach(() => { mails.length = 0; });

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
async function waitMail(count: number): Promise<string> {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (mails.length >= count) return mails[count - 1]!;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('等待 SMTP 邮件超时，当前收到 ' + mails.length + ' 封');
}
const personalBody = () => ({ host: '127.0.0.1', port: smtpPort, secure: false, username: 'sales@test.local', password: 'app-pass-123', fromName: 'Sales Demo', fromEmail: 'sales@test.local' });
const systemBody = () => ({ host: '127.0.0.1', port: smtpPort, secure: false, username: 'system@test.local', password: 'system-pass-456', fromName: 'Backup Bot', fromEmail: 'system@test.local', backupTo: 'backup@example.com' });
function submitInquiry(token: string, body: Record<string, unknown>): Promise<Response> {
  return Promise.resolve(app.request('/api/public/inquiries/' + token, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' }, body: JSON.stringify(body) }));
}

describe('个人邮箱绑定与实际发信', () => {
  it('个人 SMTP 配置加密保存、测试发信；普通销售不能改系统邮箱', async () => {
    const init = await req(salesCookie, '/api/me/email');
    expect(init.status).toBe(200);
    const initBody = (await init.json()) as { config: { configured: boolean }; presets: { id: string; host: string }[] };
    expect(initBody.config.configured).toBe(false);
    expect(initBody.presets.some((p) => p.host === 'smtp.exmail.qq.com')).toBe(true);
    expect(initBody.presets.some((p) => p.host === 'smtp.qiye.aliyun.com')).toBe(true);

    expect((await req(salesCookie, '/api/me/email', { method: 'PUT', body: { ...personalBody(), port: 70000 } })).status).toBe(400);
    const saved = await req(salesCookie, '/api/me/email', { method: 'PUT', body: personalBody() });
    expect(saved.status).toBe(200);
    const savedText = await saved.text();
    expect(savedText).not.toContain('app-pass-123');
    expect(JSON.parse(savedText).config.hasPassword).toBe(true);
    const stored = db.select().from(appSettings).where(eq(appSettings.key, 'user_smtp_2')).get();
    // 销售用户 ID 可能不是 2，按实际 key 查；保证数据库任何 smtp 配置不出现明文
    const all = db.select().from(appSettings).all().filter((r) => r.key.includes('smtp'));
    expect(all.length).toBeGreaterThan(0);
    expect(JSON.stringify(all)).not.toContain('app-pass-123');
    void stored;

    const tested = await req(salesCookie, '/api/me/email/test', { method: 'POST', body: {} });
    expect(tested.status).toBe(200);
    const mail = await waitMail(1);
    expect(mail).toContain('To: sales@test.local');
    expect(mail).toContain('sales@test.local');
    expect(mail.toLowerCase()).toContain('subject:');

    expect((await req(salesCookie, '/api/settings/email')).status).toBe(403);
    expect((await req(salesCookie, '/api/settings/email', { method: 'PUT', body: systemBody() })).status).toBe(403);
  });

  it('系统发件邮箱：管理员配置、测试发送到备份邮箱', async () => {
    const init = (await (await req(adminCookie, '/api/settings/email')).json()) as { config: { configured: boolean; backupTo: string } };
    expect(init.config.configured).toBe(false);
    expect(init.config.backupTo).toBe('backup@example.com');
    const saved = await req(adminCookie, '/api/settings/email', { method: 'PUT', body: systemBody() });
    expect(saved.status).toBe(200);
    expect((await saved.text())).not.toContain('system-pass-456');
    const tested = await req(adminCookie, '/api/settings/email/test', { method: 'POST', body: {} });
    expect(tested.status).toBe(200);
    const body = (await tested.json()) as { ok: boolean; to: string };
    expect(body.to).toBe('backup@example.com');
    const mail = await waitMail(1);
    expect(mail).toContain('To: backup@example.com');
    const rawBody = (mail.split('\r\n\r\n')[1] ?? '').replace(/\r?\n/g, '');
    expect(Buffer.from(rawBody, 'base64').toString('utf8')).toContain('系统发件邮箱');
  });

  it('消息中心回复客户：通过当前业务员邮箱实际发送；未配置邮箱时拒绝发送且不写记录', async () => {
    const cfg = (await (await req(adminCookie, '/api/inbox/config')).json()) as { token: string };
    const token = cfg.token;
    // 确保销售个人邮箱已配置（依赖上一用例，重存一次保证独立性）
    expect((await req(salesCookie, '/api/me/email', { method: 'PUT', body: personalBody() })).status).toBe(200);
    const sub = await submitInquiry(token, { name: 'Buyer One', email: 'buyer1@test.local', subject: 'Pump price', message: 'Please quote 100 pcs' });
    expect(sub.status).toBe(201);
    const convId = Number(((await sub.json()) as { ticket: string }).ticket.replace('INQ-', ''));
    expect((await req(salesCookie, '/api/inbox/conversations/' + convId + '/claim', { method: 'POST' })).status).toBe(200);
    const sent = await req(salesCookie, '/api/inbox/conversations/' + convId + '/messages', { method: 'POST', body: { content: 'Dear Buyer, our quotation is attached in the next email.' } });
    expect(sent.status).toBe(201);
    const sentBody = (await sent.json()) as { delivered: boolean };
    expect(sentBody.delivered).toBe(true);
    const mail = await waitMail(1);
    expect(mail).toContain('To: buyer1@test.local');
    expect(mail).toContain('Re: Pump price');
    expect(mail).toContain('our quotation is attached');

    // 解绑后发送应失败，且不插入 outbound 记录
    expect((await req(salesCookie, '/api/me/email', { method: 'DELETE' })).status).toBe(200);
    const sub2 = await submitInquiry(token, { name: 'Buyer Two', email: 'buyer2@test.local', subject: 'Second inquiry', message: 'Need catalog' });
    const conv2 = Number(((await sub2.json()) as { ticket: string }).ticket.replace('INQ-', ''));
    expect((await req(salesCookie, '/api/inbox/conversations/' + conv2 + '/claim', { method: 'POST' })).status).toBe(200);
    const failed = await req(salesCookie, '/api/inbox/conversations/' + conv2 + '/messages', { method: 'POST', body: { content: 'Should fail send' } });
    expect(failed.status).toBe(409);
    expect(((await failed.json()) as { error: string }).error).toBe('EMAIL_NOT_CONFIGURED');
    const detail = (await (await req(salesCookie, '/api/inbox/conversations/' + conv2)).json()) as { messages: { direction: string }[] };
    expect(detail.messages).toHaveLength(1);
    // 恢复配置后 sendEmail:false 只记录不发送
    expect((await req(salesCookie, '/api/me/email', { method: 'PUT', body: personalBody() })).status).toBe(200);
    const recordOnly = await req(salesCookie, '/api/inbox/conversations/' + conv2 + '/messages', { method: 'POST', body: { content: 'Recorded only', sendEmail: false } });
    expect(recordOnly.status).toBe(201);
    expect(((await recordOnly.json()) as { delivered: boolean }).delivered).toBe(false);

    // 真实 SMTP 故障仍返回 502（与配置缺失 409 区分）
    const closedPort = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        if (!addr || typeof addr === 'string') {
          probe.close();
          reject(new Error('failed to reserve closed SMTP port'));
          return;
        }
        const port = addr.port;
        probe.close((err) => (err ? reject(err) : resolve(port)));
      });
    });
    expect((await req(salesCookie, '/api/me/email', { method: 'PUT', body: { ...personalBody(), port: closedPort } })).status).toBe(200);
    const smtpFailed = await req(salesCookie, '/api/inbox/conversations/' + conv2 + '/messages', { method: 'POST', body: { content: 'Should fail SMTP connection' } });
    expect(smtpFailed.status).toBe(502);
    expect(((await smtpFailed.json()) as { error: string }).error).toBe('SMTP_SEND_FAILED');
    const afterSmtpFailure = (await (await req(salesCookie, '/api/inbox/conversations/' + conv2)).json()) as { messages: { direction: string }[] };
    expect(afterSmtpFailure.messages).toHaveLength(2);
  });
});

