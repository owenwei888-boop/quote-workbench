import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import { userSessions, type UserSessionRow } from '../db/schema.js';
import { signSession, verifySession, SESSION_TTL_SECONDS } from '../auth/session.js';
import { nowIso } from '../lib/http.js';

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 创建服务端会话；同一用户最多 3 个活跃会话，超出先挤出 last_seen_at 最旧的一条。 */
export function createSession(db: AppDb, opts: { userId: number; secret: string; userAgent?: string; ip?: string; ttlSeconds?: number }): { token: string; sid: string } {
  const sid = randomUUID();
  const token = signSession(opts.userId, opts.secret, opts.ttlSeconds ?? SESSION_TTL_SECONDS, sid);
  const now = nowIso();
  db.transaction((tx) => {
    const active = tx.select().from(userSessions).where(and(eq(userSessions.userId, opts.userId), isNull(userSessions.revokedAt))).orderBy(asc(userSessions.lastSeenAt), asc(userSessions.id)).all();
    const overflow = active.length - 2;
    for (let i = 0; i < overflow; i += 1) {
      tx.update(userSessions).set({ revokedAt: now, revokeReason: 'SESSION_LIMIT' }).where(eq(userSessions.id, active[i]!.id)).run();
    }
    tx.insert(userSessions).values({
      userId: opts.userId, sid, tokenHash: hashToken(token),
      userAgent: (opts.userAgent ?? '').slice(0, 300), ip: (opts.ip ?? '').slice(0, 100),
      createdAt: now, lastSeenAt: now, revokedAt: null, revokeReason: '',
    }).run();
  });
  return { token, sid };
}

export interface ResolvedSession { uid: number; sid: string | null; legacy: boolean; row?: UserSessionRow }

/** 验签并解析服务端会话；无 sid 的存量 Cookie 兼容放行至自然过期。 */
export function resolveSession(db: AppDb, token: string, secret: string): ResolvedSession | null {
  const payload = verifySession(token, secret);
  if (!payload) return null;
  if (!payload.sid) return { uid: payload.uid, sid: null, legacy: true };
  const row = db.select().from(userSessions).where(and(eq(userSessions.sid, payload.sid), eq(userSessions.userId, payload.uid))).get();
  if (!row || row.revokedAt) return null;
  const last = new Date(row.lastSeenAt).getTime();
  if (!Number.isFinite(last) || Date.now() - last > 60_000) {
    db.update(userSessions).set({ lastSeenAt: nowIso() }).where(eq(userSessions.id, row.id)).run();
  }
  return { uid: payload.uid, sid: payload.sid, legacy: false, row };
}

export function revokeSession(db: AppDb, sid: string, reason: string): void {
  db.update(userSessions).set({ revokedAt: nowIso(), revokeReason: reason }).where(and(eq(userSessions.sid, sid), isNull(userSessions.revokedAt))).run();
}

export function revokeAllForUser(db: AppDb, userId: number, reason: string): void {
  db.update(userSessions).set({ revokedAt: nowIso(), revokeReason: reason }).where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt))).run();
}

export function keepOnlyCurrent(db: AppDb, userId: number, currentSid: string | null, reason: string): void {
  const rows = db.select().from(userSessions).where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt))).all();
  const now = nowIso();
  for (const row of rows) {
    if (currentSid && row.sid === currentSid) continue;
    db.update(userSessions).set({ revokedAt: now, revokeReason: reason }).where(eq(userSessions.id, row.id)).run();
  }
}

export function listActiveSessions(db: AppDb, userId: number): UserSessionRow[] {
  return db.select().from(userSessions).where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt))).orderBy(asc(userSessions.createdAt), asc(userSessions.id)).all();
}
