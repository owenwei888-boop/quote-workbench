import { createHmac, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { AppDb } from '../db/index.js';
import { fail, type AppEnv } from '../lib/http.js';
import { writeAudit } from '../services/audit.js';
import { getWhatsappConfig } from '../services/whatsapp/config.js';
import { processWhatsappWebhook } from '../services/whatsapp/webhook.js';

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function reject(db: AppDb, method: string, reason: string): void {
  writeAudit(db, null, 'WHATSAPP_WEBHOOK_REJECT', 'whatsapp', 'webhook', { reason, method });
}

export function registerWebhookRoutes(app: Hono<AppEnv>, db: AppDb): void {
  const MAX_WEBHOOK_BYTES = 1024 * 1024;
  app.get('/api/webhooks/whatsapp', (c) => {
    const config = getWhatsappConfig(db);
    if (!config.enabled || config.mode !== 'direct_webhook') {
      reject(db, 'GET', !config.enabled ? 'NOT_ENABLED' : 'RELAY_MODE');
      return fail(c, 403, 'WEBHOOK_FORBIDDEN', 'WhatsApp Webhook 未启用或当前为中继拉取模式');
    }
    const mode = c.req.query('hub.mode') ?? '';
    const token = c.req.query('hub.verify_token') ?? '';
    const challenge = c.req.query('hub.challenge') ?? '';
    if (mode !== 'subscribe' || !config.verifyToken || !safeEqual(token, config.verifyToken)) {
      reject(db, 'GET', mode !== 'subscribe' ? 'INVALID_MODE' : 'INVALID_VERIFY_TOKEN');
      return fail(c, 403, 'WEBHOOK_FORBIDDEN', 'Webhook 验证失败');
    }
    return c.text(challenge, 200);
  });

  app.post('/api/webhooks/whatsapp', async (c) => {
    const config = getWhatsappConfig(db);
    if (!config.enabled || config.mode !== 'direct_webhook') {
      reject(db, 'POST', !config.enabled ? 'NOT_ENABLED' : 'RELAY_MODE');
      return fail(c, 403, 'WEBHOOK_FORBIDDEN', 'WhatsApp Webhook 未启用或当前为中继拉取模式');
    }
    if (!config.appSecret) {
      reject(db, 'POST', 'APP_SECRET_MISSING');
      return fail(c, 401, 'INVALID_SIGNATURE', 'Webhook 签名校验失败');
    }
    const declaredLength = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > MAX_WEBHOOK_BYTES) {
      reject(db, 'POST', 'BODY_TOO_LARGE');
      return fail(c, 413, 'PAYLOAD_TOO_LARGE', 'Webhook 请求体不能超过 1MB');
    }
    const stream = c.req.raw.body;
    let raw = Buffer.alloc(0);
    if (stream) {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          total += chunk.value.byteLength;
          if (total > MAX_WEBHOOK_BYTES) {
            try { await reader.cancel(); } catch { /* ignore */ }
            reject(db, 'POST', 'BODY_TOO_LARGE');
            return fail(c, 413, 'PAYLOAD_TOO_LARGE', 'Webhook 请求体不能超过 1MB');
          }
          chunks.push(chunk.value);
        }
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
      raw = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    }
    const header = c.req.header('x-hub-signature-256') ?? '';
    const expected = 'sha256=' + createHmac('sha256', config.appSecret).update(raw).digest('hex');
    if (!header || !safeEqual(header.trim().toLowerCase(), expected)) {
      reject(db, 'POST', 'INVALID_SIGNATURE');
      return fail(c, 401, 'INVALID_SIGNATURE', 'Webhook 签名校验失败');
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      reject(db, 'POST', 'INVALID_JSON');
      return fail(c, 400, 'INVALID_JSON', 'Webhook 请求体不是合法 JSON');
    }
    processWhatsappWebhook(db, payload);
    return c.text('EVENT_RECEIVED', 200);
  });
}
