import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { whatsappTemplates } from '../db/schema.js';
import { fail, nowIso, parseBody, requirePermission, type AppEnv } from '../lib/http.js';
import { assertSafeOutboundUrl, OutboundSecurityError } from '../lib/ssrf.js';
import { writeAudit } from '../services/audit.js';
import {
  requireWhatsappConfig,
  saveWhatsappConfig,
  whatsappConfigToPublic,
  WhatsappNotConfiguredError,
} from '../services/whatsapp/config.js';
import { fetchApprovedTemplates, sanitizeWhatsappError, testWhatsappConnection, WhatsappGraphError } from '../services/whatsapp/graph.js';

const secretOptional = z.string().max(2000).optional();

const configSchema = z.object({
  enabled: z.boolean().optional(),
  mode: z.enum(['direct_webhook', 'relay_pull']).optional(),
  phoneNumberId: z.string().trim().max(100).optional(),
  wabaId: z.string().trim().max(100).optional(),
  graphApiVersion: z.string().trim().regex(/^v\d+\.\d+$/, 'Graph API 版本格式应为 v数字.数字').max(20).optional(),
  accessToken: secretOptional,
  clearAccessToken: z.boolean().optional(),
  appSecret: secretOptional,
  clearAppSecret: z.boolean().optional(),
  verifyToken: secretOptional,
  clearVerifyToken: z.boolean().optional(),
  relayEndpointUrl: z.string().trim().max(500).optional(),
  relaySecret: secretOptional,
  clearRelaySecret: z.boolean().optional(),
  relayPullIntervalSec: z.number().int().min(3, '中继拉取间隔最少 3 秒').max(60, '中继拉取间隔最多 60 秒').optional(),
  outboundProxyUrl: z.string().max(1000).optional(),
  clearOutboundProxyUrl: z.boolean().optional(),
  graphBaseUrl: z.string().trim().max(500).optional(),
}).superRefine((data, ctx) => {
  if (data.relayEndpointUrl && data.relayEndpointUrl !== '') {
    try { const url = new URL(data.relayEndpointUrl); if (!['http:', 'https:'].includes(url.protocol)) throw new Error('bad'); }
    catch { ctx.addIssue({ code: 'custom', path: ['relayEndpointUrl'], message: '中继地址必须是合法 http(s) URL' }); }
  }
  if (data.graphBaseUrl && data.graphBaseUrl !== '') {
    try { const url = new URL(data.graphBaseUrl); if (!['http:', 'https:'].includes(url.protocol)) throw new Error('bad'); }
    catch { ctx.addIssue({ code: 'custom', path: ['graphBaseUrl'], message: 'Graph Base URL 必须是合法 http(s) URL' }); }
  }
});

function requestOrigin(c: { req: { header: (name: string) => string | undefined; url: string } }): string {
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || new URL(c.req.url).protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host') || c.req.header('host') || new URL(c.req.url).host;
  return proto + '://' + host;
}

export function registerWhatsappRoutes(app: Hono<AppEnv>, db: AppDb): void {
  let testing = false;

  app.get('/api/whatsapp/config', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    return c.json({ config: whatsappConfigToPublic(db) });
  });

  app.put('/api/whatsapp/config', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, configSchema);
    if (!parsed.ok) return parsed.response;
    for (const [field, value] of [['relayEndpointUrl', parsed.data.relayEndpointUrl], ['graphBaseUrl', parsed.data.graphBaseUrl]] as const) {
      if (!value) continue;
      try { await assertSafeOutboundUrl(value); }
      catch (error) {
        if (error instanceof OutboundSecurityError) return fail(c, 400, 'INVALID_WHATSAPP_CONFIG', field + ': ' + error.message);
        throw error;
      }
    }
    try {
      saveWhatsappConfig(db, parsed.data);
    } catch (error) {
      return fail(c, 400, 'INVALID_WHATSAPP_CONFIG', sanitizeWhatsappError(error));
    }
    const config = whatsappConfigToPublic(db);
    writeAudit(db, c.get('user').id, 'WHATSAPP_CONFIG_UPDATE', 'whatsapp', 'config', {
      enabled: config.enabled, mode: config.mode, hasAccessToken: config.hasAccessToken, hasAppSecret: config.hasAppSecret,
      hasVerifyToken: config.hasVerifyToken, hasRelaySecret: config.hasRelaySecret, hasOutboundProxyUrl: config.hasOutboundProxyUrl,
    });
    return c.json({ config });
  });

  app.get('/api/whatsapp/webhook-url', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const url = requestOrigin(c) + '/api/webhooks/whatsapp';
    return c.json({ url, webhookUrl: url });
  });

  app.post('/api/whatsapp/test', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    let config;
    try { config = requireWhatsappConfig(db); }
    catch (error) {
      if (error instanceof WhatsappNotConfiguredError) return fail(c, 409, error.code, error.message);
      throw error;
    }
    if (testing) return c.json({ ok: false, latencyMs: 0, inProgress: true, error: '该 WhatsApp 配置正在测试中，请稍候查看结果' });
    testing = true;
    try {
      const result = await testWhatsappConnection(config);
      writeAudit(db, c.get('user').id, 'WHATSAPP_TEST', 'whatsapp', 'config', { ok: result.ok, latencyMs: result.latencyMs });
      return c.json(result);
    } finally {
      testing = false;
    }
  });

  app.post('/api/whatsapp/sync-templates', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    let config;
    try { config = requireWhatsappConfig(db); }
    catch (error) {
      if (error instanceof WhatsappNotConfiguredError) return fail(c, 409, error.code, error.message);
      throw error;
    }
    if (!config.wabaId) return fail(c, 409, 'WHATSAPP_NOT_CONFIGURED', '尚未配置 wabaId，无法同步 Meta 模板');
    try {
      const { approved, total } = await fetchApprovedTemplates(config);
      const now = nowIso();
      db.transaction((tx) => {
        for (const item of approved) {
          const name = String(item?.name ?? '').trim();
          const language = String(item?.language ?? '').trim();
          if (!name || !language) continue;
          tx.insert(whatsappTemplates).values({
            wabaId: config.wabaId,
            name,
            language,
            category: String(item?.category ?? ''),
            status: 'APPROVED',
            componentsJson: JSON.stringify(Array.isArray(item?.components) ? item.components : []),
            createdAt: now,
            updatedAt: now,
          }).onConflictDoUpdate({
            target: [whatsappTemplates.wabaId, whatsappTemplates.name, whatsappTemplates.language],
            set: {
              category: String(item?.category ?? ''),
              status: 'APPROVED',
              componentsJson: JSON.stringify(Array.isArray(item?.components) ? item.components : []),
              updatedAt: now,
            },
          }).run();
        }
      });
      writeAudit(db, c.get('user').id, 'WHATSAPP_TEMPLATES_SYNC', 'whatsapp', 'templates', { synced: approved.length, total });
      return c.json({ synced: approved.length, total });
    } catch (error) {
      const message = sanitizeWhatsappError(error, config);
      if (error instanceof WhatsappGraphError) return fail(c, 502, 'WHATSAPP_GRAPH_ERROR', message);
      return fail(c, 502, 'WHATSAPP_GRAPH_ERROR', message);
    }
  });
}
