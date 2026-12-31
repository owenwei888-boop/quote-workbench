import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
const originalDemoEnv = process.env.QW_SEED_DEMO;

function withJsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'Content-Type': 'application/json', ...extra };
}

function loginRequest(body: Record<string, unknown>, headers: Record<string, string> = {}, url = '/api/auth/login'): Promise<Response> {
  return Promise.resolve(
    app.request(url, {
      method: 'POST',
      headers: withJsonHeaders(headers),
      body: JSON.stringify(body),
    }),
  );
}

async function login(identifier: string, password: string): Promise<string> {
  const res = await loginRequest({ identifier, password });
  expect(res.status, '登录失败：' + identifier).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

function req(
  cookie: string | null,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function createUser(body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await req(adminCookie, '/api/users', {
    method: 'POST',
    body: { password: 'pass1234', role: 'sales', ...body },
  });
  return { status: res.status, body: await json<Record<string, unknown>>(res) };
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
  adminCookie = await login('admin@demo.local', 'admin123');
});

afterEach(() => {
  if (originalDemoEnv === undefined) delete process.env.QW_SEED_DEMO;
  else process.env.QW_SEED_DEMO = originalDemoEnv;
});

afterAll(() => {
  if (originalDemoEnv === undefined) delete process.env.QW_SEED_DEMO;
  else process.env.QW_SEED_DEMO = originalDemoEnv;
  sqlite.close();
});

describe('Track D · 演示账号开关与 Cookie Secure', () => {
  it('/api/auth/me 始终返回 demoEnabled，且与 QW_SEED_DEMO 口径一致', async () => {
    delete process.env.QW_SEED_DEMO;
    const defaultEnabled = await json<{ user: unknown; demoEnabled: boolean }>(await req(null, '/api/auth/me'));
    expect(defaultEnabled).toEqual({ user: null, demoEnabled: true });

    process.env.QW_SEED_DEMO = '1';
    const enabled = await json<{ user: unknown; demoEnabled: boolean }>(await req(null, '/api/auth/me'));
    expect(enabled).toEqual({ user: null, demoEnabled: true });

    process.env.QW_SEED_DEMO = '0';
    const disabled = await json<{ user: unknown; demoEnabled: boolean }>(await req(null, '/api/auth/me'));
    expect(disabled).toEqual({ user: null, demoEnabled: false });

    process.env.QW_SEED_DEMO = 'false';
    const disabledFalse = await json<{ user: unknown; demoEnabled: boolean }>(await req(null, '/api/auth/me'));
    expect(disabledFalse.demoEnabled).toBe(false);

    process.env.QW_SEED_DEMO = '0';
    const loggedIn = await json<{ user: { email: string; username: string | null }; demoEnabled: boolean }>(
      await req(adminCookie, '/api/auth/me'),
    );
    expect(loggedIn.demoEnabled).toBe(false);
    expect(loggedIn.user).toMatchObject({ email: 'admin@demo.local', username: null });
  });

  it('HTTPS 直连与 X-Forwarded-Proto=https 的 login/logout Cookie 都带 Secure；HTTP 不带', async () => {
    const credentials = { identifier: 'admin@demo.local', password: 'admin123' };

    const logoutCookie = async (cookie: string, headers: Record<string, string> = {}) => req(cookie, '/api/auth/logout', { method: 'POST', headers });

    const proxied = await loginRequest(credentials, { 'X-Forwarded-Proto': 'https, http' });
    const proxiedCookie = proxied.headers.get('set-cookie') ?? '';
    expect(proxiedCookie).toContain('qw_session=');
    expect(proxiedCookie).toContain('HttpOnly');
    expect(proxiedCookie).toContain('SameSite=Lax');
    expect(proxiedCookie).toMatch(/;\s*Secure/i);
    await logoutCookie(proxiedCookie.split(';')[0]!);

    const uppercase = await loginRequest(credentials, { 'X-Forwarded-Proto': ' HTTPS ' });
    expect(uppercase.headers.get('set-cookie') ?? '').toMatch(/;\s*Secure/i);
    await logoutCookie((uppercase.headers.get('set-cookie') ?? '').split(';')[0]!);

    const firstHopHttp = await loginRequest(credentials, { 'X-Forwarded-Proto': 'http, https' });
    expect(firstHopHttp.headers.get('set-cookie') ?? '').not.toMatch(/;\s*Secure/i);
    await logoutCookie((firstHopHttp.headers.get('set-cookie') ?? '').split(';')[0]!);

    const directHttps = await app.request('https://quotes.example.com/api/auth/login', {
      method: 'POST',
      headers: withJsonHeaders(),
      body: JSON.stringify(credentials),
    });
    expect(directHttps.status).toBe(200);
    expect(directHttps.headers.get('set-cookie') ?? '').toMatch(/;\s*Secure/i);
    await logoutCookie((directHttps.headers.get('set-cookie') ?? '').split(';')[0]!);

    const localHttp = await app.request('http://127.0.0.1:3001/api/auth/login', {
      method: 'POST',
      headers: withJsonHeaders(),
      body: JSON.stringify(credentials),
    });
    expect(localHttp.status).toBe(200);
    const localCookie = localHttp.headers.get('set-cookie') ?? '';
    expect(localCookie).toContain('HttpOnly');
    expect(localCookie).not.toMatch(/;\s*Secure/i);

    const logoutHttps = await req(localCookie, '/api/auth/logout', {
      method: 'POST',
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    const clearHttps = logoutHttps.headers.get('set-cookie') ?? '';
    expect(clearHttps).toContain('qw_session=');
    expect(clearHttps).toMatch(/Max-Age=0/i);
    expect(clearHttps).toMatch(/;\s*Secure/i);

    const localHttp2 = await app.request('http://127.0.0.1:3001/api/auth/login', {
      method: 'POST',
      headers: withJsonHeaders(),
      body: JSON.stringify(credentials),
    });
    const logoutHttp = await req((localHttp2.headers.get('set-cookie') ?? '').split(';')[0]!, '/api/auth/logout', { method: 'POST' });
    expect(logoutHttp.headers.get('set-cookie') ?? '').not.toMatch(/;\s*Secure/i);
  });
});

describe('Track D · 用户名管理与双登录', () => {
  it('创建/编辑支持 trim + lowercase；冲突 409、非法字符 400、空串清空为 null', async () => {
    const created = await createUser({ name: '示例用户', email: 'user@test.local', username: '  Demo.User-01  ' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const createdUser = created.body.user as { id: number; username: string | null; email: string };
    expect(createdUser).toMatchObject({ username: 'demo.user-01', email: 'user@test.local' });

    const list = await json<{ users: { email: string; username: string | null }[] }>(await req(adminCookie, '/api/users'));
    expect(list.users.find((u) => u.email === 'user@test.local')?.username).toBe('demo.user-01');

    const duplicate = await createUser({ name: '重复用户名', email: 'dupe@test.local', username: 'DEMO.USER-01' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toMatchObject({ error: 'USERNAME_EXISTS', message: '该用户名已被占用' });

    for (const invalid of ['demo@test', 'a', 'ow en', 'a'.repeat(41), 'bad$name']) {
      const res = await createUser({ name: '非法用户名', email: 'invalid-' + invalid.length + '@test.local', username: invalid });
      expect(res.status, invalid).toBe(400);
    }

    const blank = await createUser({ name: '空用户名', email: 'blank@test.local', username: '   ' });
    expect(blank.status).toBe(201);
    const blankUser = blank.body.user as { id: number; username: string | null };
    expect(blankUser.username).toBeNull();

    const conflictUpdate = await req(adminCookie, '/api/users/' + blankUser.id, {
      method: 'PUT',
      body: { username: ' Demo.User-01 ' },
    });
    expect(conflictUpdate.status).toBe(409);
    expect(await json<{ error: string }>(conflictUpdate)).toMatchObject({ error: 'USERNAME_EXISTS' });

    const rename = await req(adminCookie, '/api/users/' + blankUser.id, {
      method: 'PUT',
      body: { username: ' Empty.User ' },
    });
    expect(rename.status).toBe(200);
    expect((await json<{ user: { username: string | null } }>(rename)).user.username).toBe('empty.user');

    const clear = await req(adminCookie, '/api/users/' + blankUser.id, {
      method: 'PUT',
      body: { username: '' },
    });
    expect(clear.status).toBe(200);
    expect((await json<{ user: { username: string | null } }>(clear)).user.username).toBeNull();
  });

  it('identifier 优先、用户名/邮箱双登录与旧 email 请求体兼容；/me 返回 username', async () => {
    await createUser({ name: '双登录测试', email: 'dual-login@test.local', username: 'dual.user' });

    const byUsername = await loginRequest({ identifier: '  DUAL.USER  ', password: 'pass1234' });
    expect(byUsername.status).toBe(200);
    const byUsernameBody = await json<{ user: { email: string; username: string | null } }>(byUsername);
    expect(byUsernameBody.user).toMatchObject({ email: 'dual-login@test.local', username: 'dual.user' });
    const usernameCookie = (byUsername.headers.get('set-cookie') ?? '').split(';')[0]!;

    const me = await json<{ user: { username: string | null }; demoEnabled: boolean }>(await req(usernameCookie, '/api/auth/me'));
    expect(me.user.username).toBe('dual.user');
    expect(typeof me.demoEnabled).toBe('boolean');

    const byEmailIdentifier = await loginRequest({ identifier: 'Dual-Login@test.local', password: 'pass1234' });
    expect(byEmailIdentifier.status).toBe(200);

    const byLegacyEmail = await loginRequest({ email: 'dual-login@test.local', password: 'pass1234' });
    expect(byLegacyEmail.status).toBe(200);

    const priority = await loginRequest({ identifier: 'dual.user', email: 'not-an-account@test.local', password: 'pass1234' });
    expect(priority.status).toBe(200);

    const wrong = await loginRequest({ identifier: 'dual.user', password: 'wrong-pass' });
    expect(wrong.status).toBe(401);
    expect(await json<{ error: string; message: string }>(wrong)).toMatchObject({
      error: 'INVALID_CREDENTIALS',
      message: '账号或密码不正确',
    });

    expect((await loginRequest({ password: 'pass1234' })).status).toBe(400);
  });
});

describe('Track D · 当前用户自助改密', () => {
  it('需登录；校验旧密码、长度与新旧不同；sales 与管理员均可成功且旧/新密码切换正确', async () => {
    expect((await req(null, '/api/auth/change-password', { method: 'POST', body: { currentPassword: 'x', newPassword: 'abcdef' } })).status).toBe(401);

    await createUser({ name: '改密销售', email: 'pw-sales@test.local', username: 'pw.sales', password: 'SalesOld#1234' });
    await createUser({ name: '改密管理员', email: 'pw-admin@test.local', username: 'pw.admin', password: 'AdminOld#1234', role: 'admin' });
    const salesCookie = await login('pw.sales', 'SalesOld#1234');
    const adminUserCookie = await login('pw.admin', 'AdminOld#1234');

    const wrongCurrent = await req(salesCookie, '/api/auth/change-password', {
      method: 'POST',
      body: { currentPassword: 'wrong-current', newPassword: 'SalesNew#5678' },
    });
    expect(wrongCurrent.status).toBe(400);
    expect(await json<{ error: string; message: string }>(wrongCurrent)).toMatchObject({
      error: 'INVALID_CURRENT_PASSWORD',
      message: '当前密码不正确',
    });

    const tooShort = await req(salesCookie, '/api/auth/change-password', {
      method: 'POST',
      body: { currentPassword: 'SalesOld#1234', newPassword: '12345' },
    });
    expect(tooShort.status).toBe(400);

    const tooLong = await req(salesCookie, '/api/auth/change-password', {
      method: 'POST',
      body: { currentPassword: 'SalesOld#1234', newPassword: 'x'.repeat(101) },
    });
    expect(tooLong.status).toBe(400);

    const unchanged = await req(salesCookie, '/api/auth/change-password', {
      method: 'POST',
      body: { currentPassword: 'SalesOld#1234', newPassword: 'SalesOld#1234' },
    });
    expect(unchanged.status).toBe(400);
    expect(await json<{ error: string; message: string }>(unchanged)).toMatchObject({
      error: 'PASSWORD_UNCHANGED',
      message: '新密码不能与当前密码相同',
    });

    const changedSales = await req(salesCookie, '/api/auth/change-password', {
      method: 'POST',
      body: { currentPassword: 'SalesOld#1234', newPassword: 'SalesNew#5678' },
    });
    expect(changedSales.status).toBe(200);
    expect(await json<{ ok: boolean; otherSessionsRevoked: boolean }>(changedSales)).toMatchObject({ ok: true, otherSessionsRevoked: true });

    const changedAdmin = await req(adminUserCookie, '/api/auth/change-password', {
      method: 'POST',
      body: { currentPassword: 'AdminOld#1234', newPassword: 'AdminNew#5678' },
    });
    expect(changedAdmin.status).toBe(200);
    expect(await json<{ ok: boolean; otherSessionsRevoked: boolean }>(changedAdmin)).toMatchObject({ ok: true, otherSessionsRevoked: true });

    for (const [identifier, oldPassword, newPassword] of [
      ['pw.sales', 'SalesOld#1234', 'SalesNew#5678'],
      ['pw.admin', 'AdminOld#1234', 'AdminNew#5678'],
    ]) {
      expect((await loginRequest({ identifier, password: oldPassword })).status).toBe(401);
      expect((await loginRequest({ identifier, password: newPassword })).status).toBe(200);
    }

    // 仅验证改密审计脱敏；/api/users 的密码重置审计早已有其他回归
    await req(adminCookie, '/api/users', {
      method: 'POST',
      body: { name: '审计对照', email: 'audit-guard@test.local', password: 'AuditSecret#9999', role: 'sales' },
    });
    const logsRes = await req(adminCookie, '/api/audit-logs?limit=300');
    expect(logsRes.status).toBe(200);
    const rawLogs = await logsRes.text();
    expect(rawLogs).toContain('USER_CHANGE_PASSWORD');
    for (const secret of ['SalesOld#1234', 'SalesNew#5678', 'AdminOld#1234', 'AdminNew#5678', 'AuditSecret#9999', 'passwordHash', 'scrypt$']) {
      expect(rawLogs.includes(secret), '审计日志不应泄露：' + secret).toBe(false);
    }
    const logs = (JSON.parse(rawLogs) as { logs: { action: string; detail: Record<string, unknown> }[] }).logs;
    const changeLogs = logs.filter((l) => l.action === 'USER_CHANGE_PASSWORD');
    expect(changeLogs).toHaveLength(2);
    for (const log of changeLogs) {
      expect(JSON.stringify(log.detail)).not.toMatch(/password/i);
    }
  });
});

describe('Track D · 0020 迁移与部分唯一索引', () => {
  it('journal 登记 0020；空库迁移后 users.username 可空，NULL 可重复、非空用户名唯一', () => {
    const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    expect(journal.entries.find((entry) => entry.idx === 20)).toMatchObject({ idx: 20, tag: '0020_add_username' });
    expect(journal.entries.at(-1)).toMatchObject({ idx: 23, tag: '0023_whatsapp' });

    const isolated = openDb(':memory:');
    try {
      runMigrations(isolated.db);
      const columns = isolated.sqlite.prepare('PRAGMA table_info(users)').all() as { name: string; type: string; notnull: number }[];
      const usernameColumn = columns.find((column) => column.name === 'username');
      expect(usernameColumn).toMatchObject({ name: 'username', type: 'TEXT', notnull: 0 });

      const indexes = isolated.sqlite.prepare('PRAGMA index_list(users)').all() as { name: string; unique: number; partial: number }[];
      const usernameIndex = indexes.find((index) => index.name === 'uq_users_username');
      expect(usernameIndex).toMatchObject({ name: 'uq_users_username', unique: 1, partial: 1 });
      const indexColumns = isolated.sqlite.prepare('PRAGMA index_info(uq_users_username)').all() as { name: string }[];
      expect(indexColumns.map((column) => column.name)).toEqual(['username']);
      const indexSql = isolated.sqlite
        .prepare("select sql from sqlite_master where type = 'index' and name = 'uq_users_username'")
        .get() as { sql: string };
      expect(indexSql.sql).toMatch(/WHERE\s+username\s+IS\s+NOT\s+NULL/i);

      const insert = isolated.sqlite.prepare(
        'insert into users (name, email, password_hash, role, active, created_at, username) values (?, ?, ?, ?, ?, ?, ?)',
      );
      insert.run('空用户名 A', 'null-a@test.local', 'x', 'sales', 1, '2026-01-01T00:00:00.000Z', null);
      insert.run('空用户名 B', 'null-b@test.local', 'x', 'sales', 1, '2026-01-01T00:00:00.000Z', null);
      insert.run('唯一用户名 A', 'unique-a@test.local', 'x', 'sales', 1, '2026-01-01T00:00:00.000Z', 'unique.user');
      expect(() => insert.run('唯一用户名 B', 'unique-b@test.local', 'x', 'sales', 1, '2026-01-01T00:00:00.000Z', 'unique.user')).toThrow(/UNIQUE/i);
    } finally {
      isolated.sqlite.close();
    }
  });
});
