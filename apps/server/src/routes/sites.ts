import { randomBytes } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { inquirySites, type InquirySiteRow } from '../db/schema.js';
import { fail, nowIso, parseBody, parseId, parseJsonArray, requirePermission, type AppEnv } from '../lib/http.js';
import { assertSafeOutboundUrl, OutboundSecurityError, safeFetch } from '../lib/ssrf.js';
import { writeAudit } from '../services/audit.js';

export function newInquiryToken(): string {
  return randomBytes(18).toString('base64url');
}
export function inquirySiteDomains(row: Pick<InquirySiteRow, 'domainsJson'>): string[] {
  return parseJsonArray<string>(row.domainsJson, []).map((d) => d.trim().toLowerCase()).filter(Boolean);
}
export function inquirySiteToJson(row: InquirySiteRow) {
  return {
    id: row.id, name: row.name, domains: inquirySiteDomains(row), probeUrl: row.probeUrl, active: row.active,
    hasToken: Boolean(row.token), tokenMask: row.token ? '****' + row.token.slice(-4) : '',
    probeStatus: row.active ? row.probeStatus : 'gray', probedAt: row.probedAt, probeMessage: row.probeMessage,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

export async function probeSite(db: AppDb, site: InquirySiteRow, fallbackOrigin = 'http://127.0.0.1:' + (process.env.PORT ?? '3001')): Promise<{ status: 'green' | 'red' | 'gray'; message: string }> {
  const now = nowIso();
  if (!site.active) {
    db.update(inquirySites).set({ probeStatus: 'gray', probedAt: now, probeMessage: '站点已停用' }).where(eq(inquirySites.id, site.id)).run();
    return { status: 'gray', message: '站点已停用' };
  }
  const target = site.probeUrl.trim() || (fallbackOrigin.replace(/\/$/, '') + '/api/public/inquiries/' + site.token);
  const customProbe = site.probeUrl.trim() !== '';
  let status: 'green' | 'red' = 'red';
  let message = '';
  try {
    const response = customProbe
      ? await safeFetch(target, { method: 'GET', signal: AbortSignal.timeout(10_000) }, {}, 3)
      : await fetch(target, { method: 'HEAD', signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if (response.ok) { status = 'green'; message = 'HTTP ' + response.status; }
    else { status = 'red'; message = 'HTTP ' + response.status; }
  } catch (error) {
    status = 'red';
    message = (error instanceof Error ? error.message : String(error)).replace(/\b(sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+)\b/g, '****').slice(0, 240);
  }
  db.update(inquirySites).set({ probeStatus: status, probedAt: now, probeMessage: message }).where(eq(inquirySites.id, site.id)).run();
  return { status, message };
}

const siteSchema = z.object({
  name: z.string().trim().min(1, '站点名称必填').max(100),
  domains: z.array(z.string().trim().regex(/^[a-zA-Z0-9.-]+(?::\d+)?$/, '域名格式不正确').max(120)).max(20).optional().default([]),
  probeUrl: z.string().trim().max(500).optional().default(''),
  active: z.boolean().optional().default(true),
  rotateToken: z.boolean().optional().default(false),
});

const siteUpdateSchema = z.object({
  name: z.string().trim().min(1, '站点名称必填').max(100).optional(),
  domains: z.array(z.string().trim().regex(/^[a-zA-Z0-9.-]+(?::\d+)?$/, '域名格式不正确').max(120)).max(20).optional(),
  probeUrl: z.string().trim().max(500).optional(),
  active: z.boolean().optional(),
  rotateToken: z.boolean().optional(),
});

export function registerSiteRoutes(app: Hono<AppEnv>, db: AppDb): void {
  app.get('/api/inbox/sites', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const rows = db.select().from(inquirySites).orderBy(asc(inquirySites.id)).all();
    return c.json({ sites: rows.map(inquirySiteToJson) });
  });

  app.post('/api/inbox/sites', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, siteSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    if (data.probeUrl) {
      try { await assertSafeOutboundUrl(data.probeUrl); }
      catch (error) {
        if (error instanceof OutboundSecurityError) return fail(c, 400, 'INVALID_PROBE_URL', error.message);
        throw error;
      }
    }
    const token = newInquiryToken();
    const now = nowIso();
    const row = db.insert(inquirySites).values({ name: data.name, domainsJson: JSON.stringify(data.domains.map((d) => d.toLowerCase())), probeUrl: data.probeUrl, token, active: data.active, probeStatus: 'gray', probeMessage: '', createdAt: now, updatedAt: now }).returning().get();
    writeAudit(db, c.get('user').id, 'INQUIRY_SITE_CREATE', 'inquiry_site', row.id, { name: row.name, active: row.active });
    return c.json({ site: inquirySiteToJson(row), token }, 201);
  });

  app.put('/api/inbox/sites/:id', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '站点 ID 不合法');
    const existing = db.select().from(inquirySites).where(eq(inquirySites.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '站点不存在');
    const parsed = await parseBody(c, siteUpdateSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const token = data.rotateToken ? newInquiryToken() : existing.token;
    const nextProbeUrl = data.probeUrl ?? existing.probeUrl;
    if (data.probeUrl) {
      try { await assertSafeOutboundUrl(data.probeUrl); }
      catch (error) {
        if (error instanceof OutboundSecurityError) return fail(c, 400, 'INVALID_PROBE_URL', error.message);
        throw error;
      }
    }
    const nextActive = data.active ?? existing.active;
    const resetProbe = Boolean(data.rotateToken || nextProbeUrl !== existing.probeUrl || nextActive !== existing.active);
    const row = db.update(inquirySites).set({
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.domains !== undefined ? { domainsJson: JSON.stringify(data.domains.map((d) => d.toLowerCase())) } : {}),
      ...(data.probeUrl !== undefined ? { probeUrl: data.probeUrl } : {}),
      ...(data.active !== undefined ? { active: data.active } : {}),
      token,
      ...(resetProbe ? { probeStatus: 'gray', probedAt: null, probeMessage: '' } : {}),
      updatedAt: nowIso(),
    }).where(eq(inquirySites.id, id)).returning().get();
    writeAudit(db, c.get('user').id, 'INQUIRY_SITE_UPDATE', 'inquiry_site', id, { name: row.name, active: row.active, rotated: Boolean(data.rotateToken) });
    return c.json({ site: inquirySiteToJson(row), ...(data.rotateToken ? { token } : {}) });
  });

  app.delete('/api/inbox/sites/:id', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '站点 ID 不合法');
    const existing = db.select().from(inquirySites).where(eq(inquirySites.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '站点不存在');
    db.delete(inquirySites).where(eq(inquirySites.id, id)).run();
    writeAudit(db, c.get('user').id, 'INQUIRY_SITE_DELETE', 'inquiry_site', id, { name: existing.name });
    return c.json({ ok: true });
  });

  app.post('/api/inbox/sites/:id/probe', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '站点 ID 不合法');
    const existing = db.select().from(inquirySites).where(eq(inquirySites.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '站点不存在');
    // probeUrl 为空时固定探测本机回环地址，绝不使用可被伪造的 Host 头派生 origin。
    const result = await probeSite(db, existing);
    const row = db.select().from(inquirySites).where(eq(inquirySites.id, id)).get()!;
    return c.json({ site: inquirySiteToJson(row), ...result });
  });
}
