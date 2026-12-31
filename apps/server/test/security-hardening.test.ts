import { spawnSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { getSessionSecret, isStrongSessionSecret } from '../src/auth/session.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { appSettings, conversations, inboxAttachments, messages, roles, shareLinks, users } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { SlidingWindowLimiter } from '../src/lib/rate-limit.js';
import { assertSafeOutboundUrl, OutboundSecurityError, validateOutboundUrl } from '../src/lib/ssrf.js';
import { clientIp } from '../src/lib/http.js';
import { audioUploadDir, legacyAudioUploadDir } from '../src/services/ai/transcribe.js';
import { chatNonStream, AiProtocolError } from '../src/services/ai/protocols.js';
import { sanitizeFromName, smtpAllowInsecureTls } from '../src/services/smtp.js';
import { saveWhatsappConfig } from '../src/services/whatsapp/config.js';
import { MockAiServer } from './utils/mock-ai-server.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(TEST_DIR, '..');
const ROOT_DIR = path.resolve(SERVER_DIR, '..', '..');

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let adminId: number;
let salesCookie: string;

async function login(email: string, password: string, headers: Record<string, string> = {}): Promise<Response> {
  return app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ email, password }),
  });
}

async function cookieFor(email: string, password: string): Promise<string> {
  const res = await login(email, password);
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

function req(cookie: string | null, url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined && !(init.body instanceof FormData) && typeof init.body !== 'string') {
    headers['Content-Type'] = 'application/json';
  }
  const body = init.body instanceof FormData || typeof init.body === 'string'
    ? init.body as BodyInit
    : init.body !== undefined ? JSON.stringify(init.body) : undefined;
  return Promise.resolve(app.request(url, { method: init.method ?? 'GET', headers, ...(body !== undefined ? { body } : {}) }));
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function createRole(body: Record<string, unknown>): Promise<{ id: number; code: string }> {
  const res = await req(adminCookie, '/api/rbac/roles', { method: 'POST', body });
  expect(res.status).toBe(201);
  return (await json<{ role: { id: number; code: string } }>(res)).role;
}

async function createUser(body: Record<string, unknown>): Promise<{ id: number; email: string }> {
  const res = await req(adminCookie, '/api/users', { method: 'POST', body: { password: 'pass1234', ...body } });
  expect(res.status).toBe(201);
  return (await json<{ user: { id: number; email: string } }>(res)).user;
}

async function withProductionOutbound<T>(fn: () => Promise<T>): Promise<T> {
  const saved = {
    NODE_ENV: process.env.NODE_ENV,
    VITEST: process.env.VITEST,
    QW_ALLOW_PRIVATE_OUTBOUND: process.env.QW_ALLOW_PRIVATE_OUTBOUND,
  };
  process.env.NODE_ENV = 'production';
  delete process.env.VITEST;
  process.env.QW_ALLOW_PRIVATE_OUTBOUND = '0';
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db;
  sqlite = opened.sqlite;
  runMigrations(db);
  seedContainers(db);
  seedDemoData(db);
  seedRbac(db);
  app = createApp(db);
  adminCookie = await cookieFor('admin@demo.local', 'admin123');
  salesCookie = await cookieFor('sales@demo.local', 'sales123');
  adminId = db.select({ id: users.id }).from(users).where(eq(users.email, 'admin@demo.local')).get()!.id;
  const issued = await req(adminCookie, '/api/quotes/2/issue-version', { method: 'POST', body: { language: 'en' } });
  expect(issued.status).toBe(201);
});

afterAll(() => {
  sqlite.close();
});

describe('v0.25.1 P0 账号与 API Key 防越权', () => {
  it('非 super_admin 不能修改 / 停用 / 重置超管，也不能分配更高 dataScope 的角色', async () => {
    const hrRole = await createRole({ name: '成员管理员-全范围', description: '', dataScope: 'all', permissions: ['customers.view', 'users.manage'] });
    await createUser({ name: '成员管理员', email: 'hr2@test.local', roleId: hrRole.id });
    const hrCookie = await cookieFor('hr2@test.local', 'pass1234');
    const lowRole = await createRole({ name: '低权限-仅查看', description: '', dataScope: 'self', permissions: ['customers.view'] });
    const low = await createUser({ name: '低权限成员', email: 'low2@test.local', roleId: lowRole.id });

    for (const body of [{ password: 'hacked123456' }, { active: false }, { name: '被篡改' }]) {
      const res = await req(hrCookie, '/api/users/' + adminId, { method: 'PUT', body });
      expect(res.status).toBe(403);
      expect((await json<{ error: string }>(res)).error).toBe('ROLE_ESCALATION');
    }
    const lowOverride = await req(hrCookie, '/api/users/' + low.id, { method: 'PUT', body: { roleId: hrRole.id } });
    expect(lowOverride.status).toBe(200);

    const deptMgrRole = await createRole({ name: '成员管理员-本部门', description: '', dataScope: 'department', permissions: ['customers.view', 'users.manage'] });
    await createUser({ name: '部门成员管理员', email: 'dept-mgr@test.local', roleId: deptMgrRole.id });
    const deptCookie = await cookieFor('dept-mgr@test.local', 'pass1234');
    const allScopeViewer = await createRole({ name: '全公司只读', description: '', dataScope: 'all', permissions: ['customers.view'] });
    const target = await createUser({ name: '全公司只读成员', email: 'all-view@test.local', roleId: lowRole.id });

    const promote = await req(deptCookie, '/api/users/' + target.id, { method: 'PUT', body: { roleId: allScopeViewer.id } });
    expect(promote.status).toBe(403);
    expect((await json<{ error: string }>(promote)).error).toBe('ROLE_ESCALATION');
    const createEscalated = await req(deptCookie, '/api/users', { method: 'POST', body: { name: '越权', email: 'escalated2@test.local', password: 'pass1234', roleId: allScopeViewer.id } });
    expect(createEscalated.status).toBe(403);

    const allScopeUser = await createUser({ name: '全范围员工', email: 'all-scope-user@test.local', roleId: allScopeViewer.id });
    for (const body of [{ active: false }, { password: 'hacked123456' }, { name: '越级修改' }]) {
      expect((await req(deptCookie, '/api/users/' + allScopeUser.id, { method: 'PUT', body })).status).toBe(403);
    }
    expect((await req(hrCookie, '/api/users/' + adminId, { method: 'PUT', body: { password: 'hacked123456' } })).status).toBe(403);
  });

  it('低权限 users.manage 传 roleId:null 清空角色被 ROLE_REQUIRED 拒绝', async () => {
    const hrRole = await createRole({ name: '成员管理员-防清空', description: '', dataScope: 'all', permissions: ['customers.view', 'users.manage'] });
    await createUser({ name: '防清空管理员', email: 'hr-role-null@test.local', roleId: hrRole.id });
    const hrCookie = await cookieFor('hr-role-null@test.local', 'pass1234');
    const lowRole = await createRole({ name: '防清空低权限', description: '', dataScope: 'self', permissions: ['customers.view'] });
    const target = await createUser({ name: '角色清空目标', email: 'role-null@test.local', roleId: lowRole.id });
    const clearRole = await req(hrCookie, '/api/users/' + target.id, { method: 'PUT', body: { roleId: null } });
    expect(clearRole.status).toBe(400);
    expect((await json<{ error: string }>(clearRole)).error).toBe('ROLE_REQUIRED');
  });

  it('API Key 创建与轮换禁止绑定 / 操作权限或 dataScope 高于自身的员工', async () => {
    const keyManagerRole = await createRole({ name: '密钥管理员-全范围', description: '', dataScope: 'all', permissions: ['customers.view', 'settings.manage'] });
    await createUser({ name: '密钥管理员', email: 'key-mgr@test.local', roleId: keyManagerRole.id });
    const keyManagerCookie = await cookieFor('key-mgr@test.local', 'pass1234');
    const lowRole = await createRole({ name: '密钥低权限员工', description: '', dataScope: 'self', permissions: ['customers.view'] });
    const low = await createUser({ name: '低权限密钥归属', email: 'key-low@test.local', roleId: lowRole.id });

    const deniedAdmin = await req(keyManagerCookie, '/api/api-keys', { method: 'POST', body: { name: '越权绑定超管', profile: 'product_export_v1', ownerId: adminId } });
    expect(deniedAdmin.status).toBe(403);
    expect((await json<{ error: string }>(deniedAdmin)).error).toBe('OWNER_ESCALATION');

    const adminKeyRes = await req(adminCookie, '/api/api-keys', { method: 'POST', body: { name: '超管密钥', profile: 'product_export_v1' } });
    expect(adminKeyRes.status).toBe(201);
    const adminKeyId = (await json<{ apiKey: { id: number } }>(adminKeyRes)).apiKey.id;
    const deniedRotate = await req(keyManagerCookie, '/api/api-keys/' + adminKeyId + '/rotate', { method: 'POST' });
    expect(deniedRotate.status).toBe(403);
    expect((await json<{ error: string }>(deniedRotate)).error).toBe('OWNER_ESCALATION');

    const ownKey = await req(keyManagerCookie, '/api/api-keys', { method: 'POST', body: { name: '本人密钥', profile: 'product_export_v1' } });
    expect(ownKey.status).toBe(201);
    const lowerKey = await req(keyManagerCookie, '/api/api-keys', { method: 'POST', body: { name: '低权限员工密钥', profile: 'product_export_v1', ownerId: low.id } });
    expect(lowerKey.status).toBe(201);

    const scopeMgrRole = await createRole({ name: '密钥管理员-本部门', description: '', dataScope: 'department', permissions: ['customers.view', 'settings.manage'] });
    await createUser({ name: '密钥部门管理员', email: 'key-dept@test.local', roleId: scopeMgrRole.id });
    const scopeCookie = await cookieFor('key-dept@test.local', 'pass1234');
    const allScopeRole = await createRole({ name: '密钥全范围只读', description: '', dataScope: 'all', permissions: ['customers.view'] });
    const highOwner = await createUser({ name: '全范围密钥归属', email: 'key-high@test.local', roleId: allScopeRole.id });
    const scopeDenied = await req(scopeCookie, '/api/api-keys', { method: 'POST', body: { name: '范围越权密钥', profile: 'product_export_v1', ownerId: highOwner.id } });
    expect(scopeDenied.status).toBe(403);
  });
});

describe('v0.25.1 P0 生产冷启动与密钥安全', () => {
  it('QW_SEED_DEMO=0 迁移不写入任何演示账号，仅初始化柜型与 RBAC 基础结构', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-migrate-'));
    const dbPath = path.join(tmp, 'empty.db');
    try {
      const tsxCli = path.join(ROOT_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const result = spawnSync(process.execPath, [tsxCli, 'src/db/migrate.ts'], {
        cwd: SERVER_DIR,
        env: { ...process.env, QW_DB_PATH: dbPath, QW_SEED_DEMO: '0' },
        encoding: 'utf8',
      });
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const raw = new Database(dbPath, { readonly: true });
      try {
        expect((raw.prepare('select count(*) as n from users').get() as { n: number }).n).toBe(0);
        expect((raw.prepare("select count(*) as n from users where email like '%@demo.local'").get() as { n: number }).n).toBe(0);
        expect((raw.prepare('select count(*) as n from roles').get() as { n: number }).n).toBe(4);
        expect((raw.prepare('select count(*) as n from departments').get() as { n: number }).n).toBe(4);
        expect((raw.prepare('select count(*) as n from container_specs').get() as { n: number }).n).toBeGreaterThan(0);
      } finally {
        raw.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('拒绝公开占位 / 弱 session secret，兼容合法随机值', () => {
    const saved = process.env.QW_SESSION_SECRET;
    try {
      process.env.QW_SESSION_SECRET = 'CHANGE_ME_LONG_RANDOM_SECRET';
      expect(() => getSessionSecret(db)).toThrow(/不安全/);
      expect(() => createApp(db)).toThrow(/不安全/);
      process.env.QW_SESSION_SECRET = 'a'.repeat(40);
      expect(() => getSessionSecret(db)).toThrow(/不安全/);
      expect(isStrongSessionSecret('secret')).toBe(false);
      const strong = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      expect(isStrongSessionSecret(strong)).toBe(true);
      process.env.QW_SESSION_SECRET = strong;
      expect(getSessionSecret(db)).toBe(strong);
      delete process.env.QW_SESSION_SECRET;
      expect(isStrongSessionSecret(getSessionSecret(db))).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.QW_SESSION_SECRET;
      else process.env.QW_SESSION_SECRET = saved;
    }
  });
});

describe('v0.25.1 P0 SMTP TLS 与邮件头', () => {
  it('fromName 清除 CR/LF 与引号；TLS 校验默认开启，仅显式 env=1 放宽', () => {
    const cleaned = sanitizeFromName('Sales\r\nBcc: attacker@example.com "quoted"');
    expect(cleaned).not.toMatch(/[\r\n"]/);
    expect(cleaned).toContain('Sales');
    const saved = process.env.QW_SMTP_ALLOW_INSECURE_TLS;
    try {
      delete process.env.QW_SMTP_ALLOW_INSECURE_TLS;
      expect(smtpAllowInsecureTls()).toBe(false);
      process.env.QW_SMTP_ALLOW_INSECURE_TLS = '1';
      expect(smtpAllowInsecureTls()).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.QW_SMTP_ALLOW_INSECURE_TLS;
      else process.env.QW_SMTP_ALLOW_INSECURE_TLS = saved;
    }
    const nodemailerPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'node_modules', 'nodemailer', 'package.json'), 'utf8')) as { version: string };
    const [major, minor, patch] = nodemailerPkg.version.split('.').map(Number);
    expect(major! > 11 || (major === 11 && (minor! > 4 || (minor === 4 && patch! >= 1)))).toBe(true);
  });

  it('backup-email 缺少收件人时明确报错退出，不回退占位邮箱', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-mail-'));
    const dbPath = path.join(tmp, 'app.db');
    const backupDir = path.join(tmp, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const secret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    try {
      const key = createHash('sha256').update('quote-workbench:smtp:' + secret).digest();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update('mail-password', 'utf8'), cipher.final()]);
      const passwordEnc = Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
      const rawDb = new Database(dbPath);
      rawDb.exec('create table app_settings (key text primary key, value text not null)');
      rawDb.prepare('insert into app_settings (key, value) values (?, ?)').run('system_smtp_config', JSON.stringify({
        host: 'smtp.example.com', port: 465, secure: true, username: 'system@example.com', passwordEnc,
        fromName: 'Backup\r\nBcc: attacker@example.com', fromEmail: 'system@example.com', backupTo: '', updatedAt: new Date().toISOString(),
      }));
      rawDb.close();
      const env = { ...process.env, QW_DB_PATH: dbPath, QW_BACKUP_DIR: backupDir, QW_SESSION_SECRET: secret, QW_BACKUP_EMAIL_TO: '' };
      const result = spawnSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'backup-email.mjs')], { cwd: ROOT_DIR, env, encoding: 'utf8' });
      expect(result.status).not.toBe(0);
      expect((result.stderr || '') + (result.stdout || '')).toContain('未配置备份收件人');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('v0.25.1 P1 SSRF 防护、限流、权限粒度与输出安全', () => {
  it('拒绝内网 / 回环 / 云元数据 / 非法协议 / IPv4-mapped IPv6，并允许显式本地 Mock', async () => {
    const ip = (...parts: number[]) => parts.join('.');
    const metadataIp = ip(169, 254, 169, 254);
    const blocked = [
      'http://' + ip(127, 0, 0, 1) + '/', 'http://localhost/', 'http://foo.local/', 'http://' + ip(10, 0, 0, 1) + '/', 'http://' + ip(172, 16, 0, 1) + '/',
      'http://' + ip(192, 168, 1, 1) + '/', 'http://' + metadataIp + '/latest/meta-data', 'http://[::1]/', 'http://[fc00::1]/',
      'http://[fe80::1]/', 'http://[::ffff:' + ip(127, 0, 0, 1) + ']/', 'file:///etc/passwd', 'gopher://' + ip(127, 0, 0, 1) + '/',
    ];
    for (const url of blocked) {
      expect(() => validateOutboundUrl(url, { allowPrivate: false }), url).toThrow(OutboundSecurityError);
    }
    expect(validateOutboundUrl('https://example.com/api', { allowPrivate: false }).hostname).toBe('example.com');
    const local = await assertSafeOutboundUrl('http://127.0.0.1:12345/mock', { allowPrivate: true });
    expect(local.port).toBe('12345');
    await expect(assertSafeOutboundUrl('http://127.0.0.1/mock', { allowPrivate: false })).rejects.toMatchObject({ code: 'OUTBOUND_PRIVATE_ADDRESS' });

    const res = await withProductionOutbound(async () => ({
      ai: await req(adminCookie, '/api/ai/engines', { method: 'POST', body: { kind: 'text', protocol: 'openai_compat', name: '内网地址', baseUrl: 'http://' + metadataIp, apiKey: 'k' } }),
      site: await req(adminCookie, '/api/inbox/sites', { method: 'POST', body: { name: '内网站点', probeUrl: 'http://' + metadataIp + '/latest' } }),
      feishu: await req(adminCookie, '/api/integrations/feishu', { method: 'PUT', body: { enabled: true, webhookUrl: 'https://' + metadataIp + '/hook', secret: '' } }),
      smtp: await req(adminCookie, '/api/me/email', { method: 'PUT', body: { host: metadataIp, port: 25, secure: false, username: 'u@example.com', password: 'p', fromName: 'Test', fromEmail: 'u@example.com' } }),
    }));
    expect(res.ai.status).toBe(400);
    expect(res.site.status).toBe(400);
    expect(res.feishu.status).toBe(400);
    expect(res.smtp.status).toBe(400);
  });

  it('AI 上游错误不回显响应体，防盲读内网', async () => {
    const mock = await new MockAiServer().start();
    try {
      mock.enqueue({ status: 500, errorMessage: 'INTERNAL_PRIVATE_BODY_LEAK' });
      let error: unknown;
      try {
        await chatNonStream({ protocol: 'openai_compat', baseUrl: mock.url, apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(AiProtocolError);
      expect((error as Error).message).not.toContain('INTERNAL_PRIVATE_BODY_LEAK');
      expect((error as Error).message).toContain('HTTP 500');
    } finally {
      await mock.close();
    }
  });

  it('站点 probeUrl 为空时固定探测回环地址，伪造 Host 头不会触发外发探测', async () => {
    const created = await req(adminCookie, '/api/inbox/sites', { method: 'POST', body: { name: '空 probeUrl 回归', probeUrl: '' } });
    expect(created.status).toBe(201);
    const { site, token } = await json<{ site: { id: number }; token: string }>(created);
    const originalFetch = globalThis.fetch;
    let requested = '';
    globalThis.fetch = (async (input: string | URL | Request) => {
      requested = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return new Response('ok', { status: 200 });
    }) as typeof fetch;
    try {
      const probed = await req(adminCookie, '/api/inbox/sites/' + site.id + '/probe', { method: 'POST', headers: { Host: 'evil.example' } });
      expect(probed.status).toBe(200);
      expect((await json<{ status: string }>(probed)).status).toBe('green');
      const expected = 'http://127.0.0.1:' + (process.env.PORT ?? '3001') + '/api/public/inquiries/' + token;
      expect(requested).toBe(expected);
      expect(requested).not.toContain('evil.example');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('登录按账号+IP 限流，短链解锁限流，WhatsApp Webhook 请求体超 1MB 返回 413', async () => {
    for (let i = 0; i < 10; i += 1) {
      const res = await login('nobody@test.local', 'wrong-password', { 'X-Forwarded-For': '203.0.113.88' });
      expect(res.status).toBe(401);
    }
    const limited = await login('nobody@test.local', 'wrong-password', { 'X-Forwarded-For': '203.0.113.88' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();

    const linkRes = await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'quotation', docId: 2, versionNo: 1, password: 'open123' } });
    expect(linkRes.status).toBe(201);
    const link = (await json<{ shareLink: { token: string } }>(linkRes)).shareLink;
    for (let i = 0; i < 8; i += 1) {
      const wrong = await app.request('/s/' + link.token + '/unlock', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': '203.0.113.89' }, body: 'password=wrong-pass',
      });
      expect(wrong.status).toBe(401);
    }
    const blocked = await app.request('/s/' + link.token + '/unlock', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': '203.0.113.89' }, body: 'password=wrong-pass',
    });
    expect(blocked.status).toBe(429);

    saveWhatsappConfig(db, { enabled: true, mode: 'direct_webhook', appSecret: 'app-secret', verifyToken: 'verify-token' });
    const huge = 'x'.repeat(1024 * 1024 + 1);
    const tooLarge = await app.request('/api/webhooks/whatsapp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: huge });
    expect(tooLarge.status).toBe(413);
    expect((await json<{ error: string }>(tooLarge)).error).toBe('PAYLOAD_TOO_LARGE');

    const limiter = new SlidingWindowLimiter(2, 1000);
    expect(limiter.hit('k', 1000).allowed).toBe(true);
    expect(limiter.hit('k', 1100).allowed).toBe(true);
    expect(limiter.check('k', 1200).allowed).toBe(false);
    expect(limiter.check('k', 2101).allowed).toBe(true);
  });

  it('信任代理时优先 x-real-ip 且 XFF 取最右侧非空项，未信任代理时忽略代理头', () => {
    const saved = process.env.QW_TRUST_PROXY;
    const fake = (headers: Record<string, string>) => ({ req: { header: (name: string) => headers[name.toLowerCase()] } }) as never;
    try {
      delete process.env.QW_TRUST_PROXY;
      expect(clientIp(fake({ 'x-forwarded-for': '198.51.100.9, 203.0.113.5', 'x-real-ip': '203.0.113.6' }))).toBe('direct');
      process.env.QW_TRUST_PROXY = '1';
      expect(clientIp(fake({ 'x-forwarded-for': '198.51.100.9, 203.0.113.5,  ' }))).toBe('203.0.113.5');
      expect(clientIp(fake({ 'x-forwarded-for': '198.51.100.9, 203.0.113.5', 'x-real-ip': '203.0.113.6' }))).toBe('203.0.113.6');
    } finally {
      if (saved === undefined) delete process.env.QW_TRUST_PROXY;
      else process.env.QW_TRUST_PROXY = saved;
    }
  });

  it('伪造左侧 X-Forwarded-For 无法绕过登录限流', async () => {
    const saved = process.env.QW_TRUST_PROXY;
    process.env.QW_TRUST_PROXY = '1';
    try {
      const rightmost = '203.0.113.200';
      for (let i = 0; i < 10; i += 1) {
        const failed = await login('xff-spoof@test.local', 'wrong-password', { 'X-Forwarded-For': '198.51.100.' + (i + 1) + ', ' + rightmost });
        expect(failed.status).toBe(401);
      }
      const blocked = await login('xff-spoof@test.local', 'wrong-password', { 'X-Forwarded-For': '198.51.100.250, ' + rightmost });
      expect(blocked.status).toBe(429);
    } finally {
      if (saved === undefined) delete process.env.QW_TRUST_PROXY;
      else process.env.QW_TRUST_PROXY = saved;
    }
  });

  it('权限粒度：站点配置仅 settings.manage；AI 写操作与音频上传要求 customers.edit', async () => {
    const viewerRole = await createRole({ name: '消息只读', description: '', dataScope: 'all', permissions: ['customers.view'] });
    await createUser({ name: '消息只读员', email: 'inbox-viewer@test.local', roleId: viewerRole.id });
    const viewerCookie = await cookieFor('inbox-viewer@test.local', 'pass1234');
    expect((await req(viewerCookie, '/api/inbox/config')).status).toBe(403);
    expect((await req(viewerCookie, '/api/inbox/config/rotate', { method: 'POST' })).status).toBe(403);
    expect((await req(salesCookie, '/api/inbox/config')).status).toBe(403);
    expect((await req(salesCookie, '/api/inbox/config/rotate', { method: 'POST' })).status).toBe(403);

    const now = new Date().toISOString();
    const conv = db.insert(conversations).values({ channel: 'website', externalId: 'perm@example.com', subject: 'Perm', contactName: 'Perm Buyer', email: 'perm@example.com', ownerId: null, createdAt: now, updatedAt: now }).returning().get();
    const msg = db.insert(messages).values({ conversationId: conv.id, direction: 'inbound', channel: 'website', senderName: 'Buyer', content: 'Hello', createdAt: now }).returning().get();
    const att = db.insert(inboxAttachments).values({ conversationId: conv.id, kind: 'audio', storedName: 'missing.ogg', mimeType: 'audio/ogg', sizeBytes: 1, createdAt: now }).returning().get();

    expect((await req(viewerCookie, '/api/inbox/conversations/' + conv.id + '/ai/history', { method: 'DELETE' })).status).toBe(403);
    expect((await req(viewerCookie, '/api/inbox/messages/' + msg.id + '/translation', { method: 'PUT', body: { text: '译文', lang: 'zh-CN' } })).status).toBe(403);
    const form = new FormData();
    form.set('file', new File(['x'], 'a.ogg', { type: 'audio/ogg' }));
    expect((await req(viewerCookie, '/api/inbox/conversations/' + conv.id + '/attachments', { method: 'POST', body: form })).status).toBe(403);
    expect((await req(viewerCookie, '/api/inbox/attachments/' + att.id + '/transcript', { method: 'PUT', body: { text: '人工转写' } })).status).toBe(403);
  });

  it('客户文档下载头清洗：无 CR/LF 注入、扩展名白名单、private/no-store/nosniff 保留', async () => {
    const form = new FormData();
    form.set('file', new File(['safe private doc'], 'contract.txt', { type: 'text/plain' }));
    const upload = await req(adminCookie, '/api/customers/1/private-docs', { method: 'POST', body: form });
    expect(upload.status).toBe(201);
    const doc = (await json<{ document: { id: number } }>(upload)).document;
    const rename = await req(adminCookie, '/api/customers/1/private-docs/' + doc.id, { method: 'PUT', body: { name: 'evil"\r\nX-Injected: 1.txt' } });
    expect(rename.status).toBe(200);
    const download = await req(adminCookie, '/api/customers/1/private-docs/' + doc.id + '/download');
    expect(download.status).toBe(200);
    const disposition = download.headers.get('content-disposition') ?? '';
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toContain('attachment; filename="private-doc-' + doc.id + '.txt"');
    expect(disposition).toContain("filename*=UTF-8''");
    expect(disposition).not.toContain('evil"');
    expect(disposition).not.toContain('.txt.txt');
    expect(download.headers.get('cache-control')).toContain('private');
    expect(download.headers.get('cache-control')).toContain('no-store');
    expect(download.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('语音上传目录统一指向仓库 data/uploads/inbox-audio，并保留旧目录回退路径', () => {
    const saved = process.env.QW_UPLOAD_DIR;
    try {
      delete process.env.QW_UPLOAD_DIR;
      expect(path.resolve(audioUploadDir())).toBe(path.join(ROOT_DIR, 'data', 'uploads', 'inbox-audio'));
      expect(path.resolve(legacyAudioUploadDir()!)).toBe(path.join(ROOT_DIR, 'apps', 'data', 'uploads', 'inbox-audio'));
      process.env.QW_UPLOAD_DIR = path.join(ROOT_DIR, '.tmp-test-upload');
      expect(path.resolve(audioUploadDir())).toBe(path.join(ROOT_DIR, '.tmp-test-upload', 'inbox-audio'));
      expect(legacyAudioUploadDir()).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.QW_UPLOAD_DIR;
      else process.env.QW_UPLOAD_DIR = saved;
    }
  });

  it('公开分享页转义元数据、拒绝路径穿越并返回 CSP / nosniff / no-referrer；全局响应带安全头', async () => {
    const created = await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'quotation', docId: 2, versionNo: 1 } });
    expect(created.status).toBe(201);
    const link = (await json<{ shareLink: { id: number; token: string } }>(created)).shareLink;
    const row = db.select().from(shareLinks).where(eq(shareLinks.id, link.id)).get()!;
    const snapshot = JSON.parse(row.snapshotJson) as Record<string, unknown>;
    snapshot.docNo = 'NO<img src=x onerror=alert(1)>';
    snapshot.versionLabel = 'v1<script>alert(1)</script>';
    db.update(shareLinks).set({ snapshotJson: JSON.stringify(snapshot) }).where(eq(shareLinks.id, link.id)).run();
    const page = await app.request('/s/' + link.token);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('NO&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('v1&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'none'");
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');

    const upload = new FormData();
    upload.set('space', 'public');
    upload.set('file', new File(['public asset'], 'public.txt', { type: 'text/plain' }));
    const uploadedRes = await app.request('/api/drive/files', { method: 'POST', headers: { Cookie: adminCookie }, body: upload });
    expect(uploadedRes.status).toBe(201);
    const fileId = ((await uploadedRes.json()) as { file: { id: number } }).file.id;
    const assetLinkRes = await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'drive_asset', docId: fileId, title: '路径测试' } });
    expect(assetLinkRes.status).toBe(201);
    const assetLink = (await json<{ shareLink: { id: number; token: string } }>(assetLinkRes)).shareLink;
    const assetRow = db.select().from(shareLinks).where(eq(shareLinks.id, assetLink.id)).get()!;
    const assetSnapshot = JSON.parse(assetRow.snapshotJson) as Record<string, unknown>;
    assetSnapshot.storedName = '../app.db';
    db.update(shareLinks).set({ snapshotJson: JSON.stringify(assetSnapshot) }).where(eq(shareLinks.id, assetLink.id)).run();
    const traversal = await app.request('/s/' + assetLink.token + '/pdf');
    expect(traversal.status).toBe(200);
    expect(await traversal.text()).toContain('链接已失效或暂不可用');

    const health = await app.request('/api/health');
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(health.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });
});
