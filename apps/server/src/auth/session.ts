import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import { appSettings } from '../db/schema.js';

export const SESSION_COOKIE = 'qw_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface SessionPayload {
  uid: number;
  sid?: string;
  exp: number;
}

/** 无状态 HMAC 签名会话：base64url(payload).base64url(hmac-sha256)。 */
export function signSession(userId: number, secret: string, ttlSeconds: number = SESSION_TTL_SECONDS, sid?: string): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = Buffer.from(JSON.stringify({ uid: userId, ...(sid ? { sid } : {}), exp } satisfies SessionPayload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySession(token: string, secret: string): SessionPayload | null {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!payload || !sig) return null;

  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<SessionPayload>;
    if (!Number.isInteger(parsed.uid) || typeof parsed.exp !== 'number') return null;
    if (parsed.exp * 1000 <= Date.now()) return null;
    if (parsed.sid !== undefined && typeof parsed.sid !== 'string') return null;
    return { uid: parsed.uid as number, ...(parsed.sid ? { sid: parsed.sid } : {}), exp: parsed.exp };
  } catch {
    return null;
  }
}

/**
 * 会话签名密钥：优先环境变量 QW_SESSION_SECRET；否则在 app_settings 里懒生成并复用（重启后登录态不失效）。
 */
export function isStrongSessionSecret(secret: string): boolean {
  const value = secret.trim();
  if (value.length < 32) return false;
  const lower = value.toLowerCase();
  const weakMarkers = ['change_me', 'changeme', 'replace_me', 'replaceme', 'your_secret', 'your-secret', 'placeholder', 'example', 'default_secret', 'default-secret'];
  if (weakMarkers.some((marker) => lower.includes(marker))) return false;
  if (/^(secret|password|admin|demo|test|dev|default|sample|local)[-_0-9a-z!@#$%^&*]*$/.test(lower)) return false;
  if (/^(.{1,8})\1+$/.test(value)) return false;
  return true;
}

export function getSessionSecret(db: AppDb): string {
  const fromEnv = process.env.QW_SESSION_SECRET?.trim();
  if (fromEnv) {
    if (!isStrongSessionSecret(fromEnv)) {
      throw new Error('QW_SESSION_SECRET 不安全（拒绝公开占位串或明显弱串）；请改用至少 32 位随机值，例如 openssl rand -hex 32');
    }
    return fromEnv;
  }

  const existing = db.select().from(appSettings).where(eq(appSettings.key, 'session_secret')).get();
  if (existing) {
    if (!isStrongSessionSecret(existing.value)) {
      throw new Error('app_settings.session_secret 不安全（拒绝公开占位串或明显弱串）；请改用至少 32 位随机值');
    }
    return existing.value;
  }

  const secret = randomBytes(32).toString('hex');
  db.insert(appSettings).values({ key: 'session_secret', value: secret }).onConflictDoNothing().run();
  return secret;
}
