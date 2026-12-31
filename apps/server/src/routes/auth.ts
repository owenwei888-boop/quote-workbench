import { eq, or } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { hashPassword, verifyPassword } from '../auth/password.js';
import { SESSION_COOKIE, SESSION_TTL_SECONDS } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { users } from '../db/schema.js';
import { clientIp, fail, isHttpsRequest, parseBody, type AppEnv } from '../lib/http.js';
import { SlidingWindowLimiter } from '../lib/rate-limit.js';
import { writeAudit } from '../services/audit.js';
import { loadAuthUser } from '../services/rbac.js';
import { createSession, keepOnlyCurrent, listActiveSessions, resolveSession, revokeSession } from '../services/sessions.js';

const loginSchema = z
  .object({
    identifier: z.string().trim().min(1, '请输入用户名或邮箱').max(200).optional(),
    email: z.string().trim().min(1, '请输入邮箱').max(200).optional(),
    password: z.string().min(1, '请输入密码').max(200),
  })
  .refine((data) => Boolean(data.identifier ?? data.email), { message: '请输入用户名或邮箱', path: ['identifier'] });

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, '请输入当前密码').max(200),
  newPassword: z.string().min(6, '新密码至少 6 位').max(100, '新密码不能超过 100 位'),
});

/** 与 index.ts 的演示数据开关口径保持一致。 */
export function isDemoEnabled(): boolean {
  return process.env.QW_SEED_DEMO !== '0' && process.env.QW_SEED_DEMO !== 'false';
}

function cookieOptions(c: Context<AppEnv>, maxAge?: number) {
  return {
    httpOnly: true,
    sameSite: 'Lax' as const,
    path: '/',
    secure: isHttpsRequest(c),
    ...(maxAge !== undefined ? { maxAge } : {}),
  };
}

/** POST /api/auth/login：校验用户名或邮箱+scrypt 密码，签发 HttpOnly 会话 Cookie。 */
export function createLoginHandler(db: AppDb, sessionSecret: string) {
  const failures = new SlidingWindowLimiter(10, 15 * 60 * 1000);
  return async (c: Context<AppEnv>): Promise<Response> => {
    const parsed = await parseBody(c, loginSchema);
    if (!parsed.ok) return parsed.response;
    const identifier = (parsed.data.identifier ?? parsed.data.email ?? '').trim().toLowerCase();
    const ip = clientIp(c);
    const limitKey = identifier + '|' + ip;
    const decision = failures.check(limitKey);
    if (!decision.allowed) {
      c.header('Retry-After', String(decision.retryAfterSec));
      return fail(c, 429, 'RATE_LIMITED', '登录失败过于频繁，请稍后再试');
    }
    const user = db
      .select()
      .from(users)
      .where(or(eq(users.email, identifier), eq(users.username, identifier)))
      .get();
    if (!user || !user.active || !verifyPassword(parsed.data.password, user.passwordHash)) {
      failures.hit(limitKey);
      return fail(c, 401, 'INVALID_CREDENTIALS', '账号或密码不正确');
    }
    failures.reset(limitKey);
    const { token } = createSession(db, { userId: user.id, secret: sessionSecret, userAgent: c.req.header('user-agent') ?? '', ip, ttlSeconds: SESSION_TTL_SECONDS });
    setCookie(c, SESSION_COOKIE, token, cookieOptions(c, SESSION_TTL_SECONDS));
    return c.json({
      user: loadAuthUser(db, user.id) ?? {
        id: user.id,
        name: user.name,
        email: user.email,
        username: user.username,
        role: user.role,
        roleId: null,
        roleIds: [],
        roleName: '',
        departmentId: null,
        dataScope: 'all',
        permissions: [],
      },
    });
  };
}

export function registerAuthRoutes(app: Hono<AppEnv>, db: AppDb, sessionSecret: string): void {
  // /api/auth/me 公开：未登录或会话失效时返回 { user: null, demoEnabled }（200），避免登录页出现无意义的 401 控制台报错
  app.get('/api/auth/me', (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const session = token ? resolveSession(db, token, sessionSecret) : null;
    const demoEnabled = isDemoEnabled();
    if (!session) return c.json({ user: null, demoEnabled });
    const authUser = loadAuthUser(db, session.uid);
    return c.json({ user: authUser, demoEnabled });
  });
  app.post('/api/auth/logout', (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const session = token ? resolveSession(db, token, sessionSecret) : null;
    if (session?.sid) revokeSession(db, session.sid, 'LOGOUT');
    deleteCookie(c, SESSION_COOKIE, cookieOptions(c));
    return c.json({ ok: true });
  });
  app.post('/api/auth/change-password', async (c) => {
    const parsed = await parseBody(c, changePasswordSchema);
    if (!parsed.ok) return parsed.response;
    const authUser = c.get('user');
    const target = db.select().from(users).where(eq(users.id, authUser.id)).get();
    if (!target) return fail(c, 401, 'UNAUTHORIZED', '账号不存在或已停用');
    if (!verifyPassword(parsed.data.currentPassword, target.passwordHash)) {
      return fail(c, 400, 'INVALID_CURRENT_PASSWORD', '当前密码不正确');
    }
    if (parsed.data.newPassword === parsed.data.currentPassword) {
      return fail(c, 400, 'PASSWORD_UNCHANGED', '新密码不能与当前密码相同');
    }
    db.update(users).set({ passwordHash: hashPassword(parsed.data.newPassword) }).where(eq(users.id, target.id)).run();
    const token = getCookie(c, SESSION_COOKIE);
    const session = token ? resolveSession(db, token, sessionSecret) : null;
    keepOnlyCurrent(db, target.id, session?.sid ?? null, 'PASSWORD_CHANGED');
    writeAudit(db, target.id, 'USER_CHANGE_PASSWORD', 'user', target.id, { selfService: true });
    writeAudit(db, target.id, 'SESSION_KICK', 'user', target.id, { reason: 'PASSWORD_CHANGED' });
    return c.json({ ok: true, otherSessionsRevoked: true });
  });

  app.get('/api/me/profile', (c) => {
    const user = c.get('user');
    const row = db.select().from(users).where(eq(users.id, user.id)).get()!;
    return c.json({ profile: { name: row.name, email: row.email, jobTitle: row.jobTitle, mobile: row.mobile, whatsapp: row.whatsapp, wechat: row.wechat } });
  });
  app.put('/api/me/profile', async (c) => {
    const parsed = await parseBody(c, z.object({
      jobTitle: z.string().trim().max(100).optional(), mobile: z.string().trim().max(100).optional(),
      whatsapp: z.string().trim().max(100).optional(), wechat: z.string().trim().max(100).optional(),
    }));
    if (!parsed.ok) return parsed.response;
    const user = c.get('user');
    const patch: Partial<typeof users.$inferInsert> = {};
    for (const key of ['jobTitle', 'mobile', 'whatsapp', 'wechat'] as const) if (parsed.data[key] !== undefined) patch[key] = parsed.data[key];
    db.update(users).set(patch).where(eq(users.id, user.id)).run();
    const row = db.select().from(users).where(eq(users.id, user.id)).get()!;
    return c.json({ profile: { name: row.name, email: row.email, jobTitle: row.jobTitle, mobile: row.mobile, whatsapp: row.whatsapp, wechat: row.wechat } });
  });

  app.get('/api/me/sessions', (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const current = token ? resolveSession(db, token, sessionSecret) : null;
    const rows = listActiveSessions(db, c.get('user').id);
    return c.json({ sessions: rows.map((row) => ({ sid: row.sid.slice(0, 8), userAgent: row.userAgent, ip: row.ip, createdAt: row.createdAt, lastSeenAt: row.lastSeenAt, current: Boolean(current?.sid && current.sid === row.sid) })) });
  });
  app.delete('/api/me/sessions/:sid', (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const current = token ? resolveSession(db, token, sessionSecret) : null;
    const prefix = c.req.param('sid') ?? '';
    const matches = listActiveSessions(db, c.get('user').id).filter((row) => row.sid.startsWith(prefix));
    if (matches.length !== 1) return fail(c, 404, 'SESSION_NOT_FOUND', '会话不存在');
    if (current?.sid === matches[0]!.sid) return fail(c, 409, 'CURRENT_SESSION', '不能手动下线当前设备');
    revokeSession(db, matches[0]!.sid, 'USER_REVOKED');
    writeAudit(db, c.get('user').id, 'SESSION_REVOKED', 'user', c.get('user').id, { sidPrefix: prefix.slice(0, 8) });
    return c.json({ ok: true });
  });
}
