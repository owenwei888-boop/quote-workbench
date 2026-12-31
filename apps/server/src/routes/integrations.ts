import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { fail, parseBody, requirePermission, type AppEnv } from '../lib/http.js';
import { assertSafeOutboundUrl, OutboundSecurityError } from '../lib/ssrf.js';
import { writeAudit } from '../services/audit.js';
import {
  FEISHU_EVENTS,
  FEISHU_EVENT_LABELS,
  loadFeishuConfig,
  normalizeFeishuBaseUrl,
  saveFeishuConfig,
  sendFeishuTest,
  validateFeishuWebhookUrl,
  type FeishuConfig,
} from '../services/feishu.js';

const configSchema = z.object({
  enabled: z.boolean().optional().default(false),
  webhookUrl: z.string().trim().max(800).optional().default(''),
  secret: z.string().trim().max(200).optional().default(''),
  clearSecret: z.boolean().optional().default(false),
  clearWebhookUrl: z.boolean().optional().default(false),
  publicBaseUrl: z.string().trim().max(300).optional().default(''),
  events: z.record(z.string(), z.boolean()).optional().default({}),
});

function configToJson(config: FeishuConfig) {
  return {
    enabled: config.enabled,
    hasWebhookUrl: Boolean(config.webhookUrl),
    webhookUrlMask: config.webhookUrl ? '****' + config.webhookUrl.slice(-4) : '',
    hasSecret: Boolean(config.secret),
    secretMask: config.secret ? '****' + config.secret.slice(-4) : '',
    publicBaseUrl: config.publicBaseUrl,
    events: config.events,
    eventLabels: FEISHU_EVENT_LABELS,
  };
}

export function registerIntegrationRoutes(app: Hono<AppEnv>, db: AppDb): void {
  app.get('/api/integrations/feishu', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    return c.json({ config: configToJson(loadFeishuConfig(db)) });
  });

  app.put('/api/integrations/feishu', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, configSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const webhookUrl = validateFeishuWebhookUrl(data.webhookUrl);
    if (webhookUrl === null) return fail(c, 400, 'INVALID_WEBHOOK', '飞书 Webhook 需为 https:// 地址（本机测试可用 http://127.0.0.1）');
    if (webhookUrl && !/^https?:\/\//i.test(webhookUrl)) return fail(c, 400, 'INVALID_WEBHOOK', '飞书 Webhook 地址不正确');
    if (webhookUrl) {
      try { await assertSafeOutboundUrl(webhookUrl); }
      catch (error) {
        if (error instanceof OutboundSecurityError) return fail(c, 400, 'INVALID_WEBHOOK', error.message);
        throw error;
      }
    }
    const publicBaseUrl = normalizeFeishuBaseUrl(data.publicBaseUrl);
    if (publicBaseUrl === null) return fail(c, 400, 'INVALID_BASE_URL', '工作台访问地址需为 http:// 或 https:// 开头');
    const before = loadFeishuConfig(db);
    const events = { ...before.events };
    for (const key of FEISHU_EVENTS) {
      if (typeof data.events[key] === 'boolean') events[key] = data.events[key] as boolean;
    }
    const next: FeishuConfig = {
      enabled: data.enabled,
      webhookUrl: data.clearWebhookUrl ? '' : (webhookUrl || before.webhookUrl),
      secret: data.clearSecret ? '' : (data.secret || before.secret),
      publicBaseUrl,
      events,
    };
    saveFeishuConfig(db, next);
    writeAudit(db, c.get('user').id, 'FEISHU_CONFIG_UPDATE', 'settings', 'feishu', {
      enabled: next.enabled,
      hasWebhook: Boolean(next.webhookUrl),
      hasSecret: Boolean(next.secret),
      publicBaseUrl: next.publicBaseUrl,
      events: next.events,
    });
    return c.json({ config: configToJson(next) });
  });

  app.post('/api/integrations/feishu/test', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const result = await sendFeishuTest(db);
    if (!result.ok) {
      return c.json({ ok: false, error: result.error, message: result.error }, result.error === '请先填写并保存飞书机器人 Webhook' ? 400 : 502);
    }
    return c.json({ ok: true });
  });
}

