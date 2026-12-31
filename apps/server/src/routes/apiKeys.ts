import { createHash, randomBytes } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { apiKeys, users, type ApiKeyRow } from '../db/schema.js';
import { fail, nowIso, parseBody, parseId, requirePermission, type AppEnv } from '../lib/http.js';
import { writeAudit } from '../services/audit.js';
import { canManageUserAccount } from '../services/rbac.js';

export function hashApiKey(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function generateKey(): { plaintext: string; hash: string; prefix: string } {
  const plaintext = 'qw_live_' + randomBytes(24).toString('base64url');
  return { plaintext, hash: hashApiKey(plaintext), prefix: plaintext.slice(0, 16) };
}

function keyToJson(row: ApiKeyRow, ownerName: string) {
  return {
    id: row.id, name: row.name, profile: row.profile, keyPrefix: row.keyPrefix,
    ownerId: row.ownerId, ownerName, active: row.active, revokedAt: row.revokedAt,
    lastUsedAt: row.lastUsedAt, createdAt: row.createdAt,
  };
}

const createSchema = z.object({
  name: z.string().trim().min(1, '请填写密钥名称').max(80),
  profile: z.enum(['product_import_v1', 'product_export_v1']),
  ownerId: z.number().int().positive().optional(),
});

export function registerApiKeyRoutes(app: Hono<AppEnv>, db: AppDb): void {
  app.get('/api/api-keys', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const userMap = new Map(db.select({ id: users.id, name: users.name }).from(users).all().map((u) => [u.id, u.name]));
    const rows = db.select().from(apiKeys).orderBy(desc(apiKeys.createdAt), desc(apiKeys.id)).all();
    const owners = db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.active, true)).all();
    return c.json({ keys: rows.map((r) => keyToJson(r, userMap.get(r.ownerId) ?? '未知')), owners });
  });

  app.post('/api/api-keys', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, createSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const ownerId = data.ownerId ?? c.get('user').id;
    const owner = db.select({ id: users.id, name: users.name, active: users.active }).from(users).where(eq(users.id, ownerId)).get();
    if (!owner || !owner.active) return fail(c, 404, 'OWNER_NOT_FOUND', '归属员工不存在或已停用');
    if (!canManageUserAccount(db, c.get('user'), ownerId)) {
      return fail(c, 403, 'OWNER_ESCALATION', '不能将 API Key 绑定到权限或数据范围高于当前账号的员工');
    }
    const generated = generateKey();
    const row = db.insert(apiKeys).values({ name: data.name, profile: data.profile, keyHash: generated.hash, keyPrefix: generated.prefix, ownerId, active: true, createdAt: nowIso() }).returning().get();
    writeAudit(db, c.get('user').id, 'API_KEY_CREATE', 'api_key', row.id, { name: row.name, profile: row.profile, ownerId, keyPrefix: row.keyPrefix });
    return c.json({ apiKey: keyToJson(row, owner.name), plaintext: generated.plaintext }, 201);
  });

  app.post('/api/api-keys/:id/rotate', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '密钥 ID 不合法');
    const existing = db.select().from(apiKeys).where(eq(apiKeys.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', 'API Key 不存在');
    if (existing.revokedAt) return fail(c, 409, 'KEY_REVOKED', '已吊销的密钥不能轮换');
    if (!canManageUserAccount(db, c.get('user'), existing.ownerId)) {
      return fail(c, 403, 'OWNER_ESCALATION', '不能轮换归属权限或数据范围高于当前账号的 API Key');
    }
    const generated = generateKey();
    const row = db.update(apiKeys).set({ keyHash: generated.hash, keyPrefix: generated.prefix }).where(eq(apiKeys.id, id)).returning().get();
    const ownerName = db.select({ name: users.name }).from(users).where(eq(users.id, row.ownerId)).get()?.name ?? '未知';
    writeAudit(db, c.get('user').id, 'API_KEY_ROTATE', 'api_key', id, { name: row.name, keyPrefix: row.keyPrefix });
    return c.json({ apiKey: keyToJson(row, ownerName), plaintext: generated.plaintext });
  });

  app.post('/api/api-keys/:id/revoke', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '密钥 ID 不合法');
    const existing = db.select().from(apiKeys).where(eq(apiKeys.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', 'API Key 不存在');
    if (existing.revokedAt) return fail(c, 409, 'KEY_REVOKED', '该密钥已吊销');
    const row = db.update(apiKeys).set({ active: false, revokedAt: nowIso() }).where(eq(apiKeys.id, id)).returning().get();
    const ownerName = db.select({ name: users.name }).from(users).where(eq(users.id, row.ownerId)).get()?.name ?? '未知';
    writeAudit(db, c.get('user').id, 'API_KEY_REVOKE', 'api_key', id, { name: row.name, keyPrefix: row.keyPrefix });
    return c.json({ apiKey: keyToJson(row, ownerName) });
  });
}

