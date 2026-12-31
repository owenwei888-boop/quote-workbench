import { and, asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { aiEngines, type AiEngineRow } from '../db/schema.js';
import { fail, nowIso, parseBody, parseId, requirePermission, type AppEnv } from '../lib/http.js';
import { assertSafeOutboundUrl, OutboundSecurityError } from '../lib/ssrf.js';
import { writeAudit } from '../services/audit.js';
import { decryptAiKey, aiKeyMask, encryptAiKey } from '../services/ai/crypto.js';
import {
  AiProtocolError,
  DEFAULT_BASE_URLS,
  DEFAULT_MODELS,
  chatNonStream,
  listModels,
  transcribe,
  type AiProtocol,
  type AudioProtocol,
  type TextProtocol,
} from '../services/ai/protocols.js';
import {
  getAiSettings,
  getUserDraftTranslate,
  saveAiSettings,
  setUserDraftTranslate,
} from '../services/ai/settings.js';

const KIND_PROTOCOLS: Record<'text' | 'audio', AiProtocol[]> = {
  text: ['deepseek', 'gemini', 'anthropic', 'openai_compat'],
  audio: ['whisper_compat', 'gemini_audio'],
};

const engineBaseSchema = z.object({
  kind: z.enum(['text', 'audio']),
  protocol: z.enum(['deepseek', 'gemini', 'anthropic', 'openai_compat', 'whisper_compat', 'gemini_audio']),
  name: z.string().trim().min(1, '引擎名称必填').max(100),
  baseUrl: z.string().trim().max(500).optional().default(''),
  model: z.string().trim().max(200).optional().default(''),
  apiKey: z.string().max(500).optional().default(''),
  clearApiKey: z.boolean().optional().default(false),
  enabled: z.boolean().optional().default(true),
  isPrimary: z.boolean().optional().default(false),
  extra: z.record(z.string(), z.unknown()).optional().default({}),
});

// 独立更新 schema：所有字段可选且无 default，仅更新显式传入字段（避免 partial 触发 default 覆盖）。
const engineUpdateSchema = z.object({
  kind: z.enum(['text', 'audio']).optional(),
  protocol: z.enum(['deepseek', 'gemini', 'anthropic', 'openai_compat', 'whisper_compat', 'gemini_audio']).optional(),
  name: z.string().trim().min(1, '引擎名称必填').max(100).optional(),
  baseUrl: z.string().trim().max(500).optional(),
  model: z.string().trim().max(200).optional(),
  apiKey: z.string().max(500).optional(),
  clearApiKey: z.boolean().optional(),
  enabled: z.boolean().optional(),
  isPrimary: z.boolean().optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

const aiSettingsSchema = z.object({
  inboundAutoTranslate: z.boolean().optional(),
  draftTranslate: z.boolean().optional(),
  workingLanguage: z.string().trim().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/, '工作语言格式不正确').max(20).optional(),
});

function parseExtra(row: AiEngineRow): Record<string, unknown> {
  try {
    const value = JSON.parse(row.extraJson) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function engineToJson(db: AppDb, row: AiEngineRow) {
  return {
    id: row.id,
    kind: row.kind,
    protocol: row.protocol,
    name: row.name,
    baseUrl: row.baseUrl,
    model: row.model,
    enabled: row.enabled,
    isPrimary: row.isPrimary,
    extra: parseExtra(row),
    hasApiKey: Boolean(row.apiKeyEnc),
    apiKeyMask: aiKeyMask(db, row.apiKeyEnc),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function sanitizeError(error: unknown, secret?: string): string {
  let message = error instanceof Error ? error.message : String(error);
  if (secret && secret.length > 0) message = message.split(secret).join('****');
  return message.replace(/\b(sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+)\b/g, '****').slice(0, 240);
}

function silentWav(): Buffer {
  return Buffer.from('UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=', 'base64');
}

export function registerAiRoutes(app: Hono<AppEnv>, db: AppDb): void {
  const testing = new Set<number>();

  app.get('/api/ai/engines', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const kind = c.req.query('kind');
    const rows = kind === 'text' || kind === 'audio'
      ? db.select().from(aiEngines).where(eq(aiEngines.kind, kind)).orderBy(asc(aiEngines.id)).all()
      : db.select().from(aiEngines).orderBy(asc(aiEngines.kind), asc(aiEngines.id)).all();
    return c.json({ engines: rows.map((row) => engineToJson(db, row)) });
  });

  app.post('/api/ai/engines', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, engineBaseSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    if (!KIND_PROTOCOLS[data.kind].includes(data.protocol)) return fail(c, 400, 'INVALID_PROTOCOL', '协议与引擎类型不匹配');
    const apiKey = data.apiKey.trim();
    if (!apiKey) return fail(c, 400, 'API_KEY_REQUIRED', '首次新增引擎需要填写 API Key');
    const baseUrl = data.baseUrl || DEFAULT_BASE_URLS[data.protocol];
    try { await assertSafeOutboundUrl(baseUrl); }
    catch (error) {
      if (error instanceof OutboundSecurityError) return fail(c, 400, 'INVALID_BASE_URL', error.message);
      throw error;
    }
    const now = nowIso();
    const row = db.transaction((tx) => {
      if (data.isPrimary) tx.update(aiEngines).set({ isPrimary: false, updatedAt: now }).where(and(eq(aiEngines.kind, data.kind), eq(aiEngines.isPrimary, true))).run();
      return tx
        .insert(aiEngines)
        .values({
          kind: data.kind,
          protocol: data.protocol,
          name: data.name,
          baseUrl,
          model: data.model || DEFAULT_MODELS[data.protocol],
          apiKeyEnc: encryptAiKey(db, apiKey),
          enabled: data.enabled,
          isPrimary: data.isPrimary,
          extraJson: JSON.stringify(data.extra ?? {}),
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
    });
    writeAudit(db, c.get('user').id, 'AI_ENGINE_CREATE', 'ai_engine', row.id, { kind: row.kind, protocol: row.protocol, isPrimary: row.isPrimary, hasApiKey: true });
    return c.json({ engine: engineToJson(db, row) }, 201);
  });

  app.put('/api/ai/engines/:id', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '引擎 ID 不合法');
    const existing = db.select().from(aiEngines).where(eq(aiEngines.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', 'AI 引擎不存在');
    const parsed = await parseBody(c, engineUpdateSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const kind = data.kind ?? existing.kind;
    const protocol = data.protocol ?? existing.protocol;
    if (!KIND_PROTOCOLS[kind].includes(protocol)) return fail(c, 400, 'INVALID_PROTOCOL', '协议与引擎类型不匹配');
    const apiKey = data.apiKey?.trim() ?? '';
    const nextBaseUrl = data.baseUrl !== undefined ? (data.baseUrl || DEFAULT_BASE_URLS[protocol]) : existing.baseUrl;
    try { await assertSafeOutboundUrl(nextBaseUrl); }
    catch (error) {
      if (error instanceof OutboundSecurityError) return fail(c, 400, 'INVALID_BASE_URL', error.message);
      throw error;
    }
    let apiKeyEnc = existing.apiKeyEnc;
    if (data.clearApiKey) apiKeyEnc = '';
    else if (apiKey) apiKeyEnc = encryptAiKey(db, apiKey);
    const nextPrimary = data.isPrimary ?? existing.isPrimary;
    if (data.enabled === false && nextPrimary) return fail(c, 400, 'PRIMARY_MUST_ENABLED', '主引擎不能停用，请先切换主引擎');
    const now = nowIso();
    const row = db.transaction((tx) => {
      if (nextPrimary) {
        tx.update(aiEngines)
          .set({ isPrimary: false, updatedAt: now })
          .where(and(eq(aiEngines.kind, kind), eq(aiEngines.isPrimary, true)))
          .run();
      }
      return tx
        .update(aiEngines)
        .set({
          kind,
          protocol,
          name: data.name ?? existing.name,
          baseUrl: nextBaseUrl,
          model: data.model !== undefined ? (data.model || DEFAULT_MODELS[protocol]) : existing.model,
          apiKeyEnc,
          enabled: data.enabled ?? existing.enabled,
          isPrimary: nextPrimary,
          extraJson: data.extra !== undefined ? JSON.stringify(data.extra) : existing.extraJson,
          updatedAt: now,
        })
        .where(eq(aiEngines.id, id))
        .returning()
        .get();
    });
    writeAudit(db, c.get('user').id, 'AI_ENGINE_UPDATE', 'ai_engine', id, { kind: row.kind, protocol: row.protocol, isPrimary: row.isPrimary, hasApiKey: Boolean(row.apiKeyEnc) });
    return c.json({ engine: engineToJson(db, row) });
  });

  app.delete('/api/ai/engines/:id', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '引擎 ID 不合法');
    const existing = db.select().from(aiEngines).where(eq(aiEngines.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', 'AI 引擎不存在');
    db.delete(aiEngines).where(eq(aiEngines.id, id)).run();
    writeAudit(db, c.get('user').id, 'AI_ENGINE_DELETE', 'ai_engine', id, { kind: existing.kind, wasPrimary: existing.isPrimary });
    return c.json({ ok: true });
  });

  app.post('/api/ai/engines/:id/test', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '引擎 ID 不合法');
    const engine = db.select().from(aiEngines).where(eq(aiEngines.id, id)).get();
    if (!engine) return fail(c, 404, 'NOT_FOUND', 'AI 引擎不存在');
    if (testing.has(id)) return c.json({ ok: false, latencyMs: 0, inProgress: true, error: '该引擎正在测试中，请稍候查看结果' });
    testing.add(id);
    const started = Date.now();
    let apiKey = '';
    try {
      apiKey = engine.apiKeyEnc ? decryptAiKey(db, engine.apiKeyEnc) : '';
      if (!apiKey) throw new AiProtocolError('AI_KEY_MISSING', '尚未配置 API Key');
      if (engine.kind === 'text') {
        await chatNonStream({
          protocol: engine.protocol as TextProtocol,
          baseUrl: engine.baseUrl,
          apiKey,
          model: engine.model,
          messages: [{ role: 'user', content: 'Reply with OK.' }],
          maxTokens: 8,
          timeoutMs: 15_000,
        });
      } else {
        await transcribe({
          protocol: engine.protocol as AudioProtocol,
          baseUrl: engine.baseUrl,
          apiKey,
          model: engine.model,
          file: { bytes: silentWav(), filename: 'connectivity.wav', mimeType: 'audio/wav' },
          timeoutMs: 15_000,
        });
      }
      return c.json({ ok: true, latencyMs: Date.now() - started });
    } catch (error) {
      return c.json({ ok: false, latencyMs: Date.now() - started, error: sanitizeError(error, apiKey) });
    } finally {
      testing.delete(id);
    }
  });

  app.post('/api/ai/engines/:id/models', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '引擎 ID 不合法');
    const engine = db.select().from(aiEngines).where(eq(aiEngines.id, id)).get();
    if (!engine) return fail(c, 404, 'NOT_FOUND', 'AI 引擎不存在');
    let apiKey = '';
    try {
      apiKey = engine.apiKeyEnc ? decryptAiKey(db, engine.apiKeyEnc) : '';
      const models = await listModels({ protocol: engine.protocol as AiProtocol, baseUrl: engine.baseUrl, apiKey });
      return c.json({ models });
    } catch (error) {
      return c.json({ models: [], hint: '拉取模型列表失败：' + sanitizeError(error, apiKey) });
    }
  });

  app.get('/api/ai/settings', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    return c.json({ settings: getAiSettings(db) });
  });

  app.put('/api/ai/settings', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, aiSettingsSchema);
    if (!parsed.ok) return parsed.response;
    const settings = saveAiSettings(db, parsed.data);
    writeAudit(db, c.get('user').id, 'AI_SETTINGS_UPDATE', 'settings', 'ai', { inboundAutoTranslate: settings.inboundAutoTranslate, draftTranslate: settings.draftTranslate, workingLanguage: settings.workingLanguage });
    return c.json({ settings });
  });

  app.get('/api/me/ai-settings', (c) => {
    const user = c.get('user');
    const global = getAiSettings(db);
    return c.json({ settings: { draftTranslate: global.draftTranslate && getUserDraftTranslate(db, user.id), globalDraftTranslate: global.draftTranslate, workingLanguage: global.workingLanguage, inboundAutoTranslate: global.inboundAutoTranslate } });
  });

  app.put('/api/me/ai-settings', async (c) => {
    const parsed = await parseBody(c, z.object({ draftTranslate: z.boolean() }));
    if (!parsed.ok) return parsed.response;
    const user = c.get('user');
    const global = getAiSettings(db);
    if (parsed.data.draftTranslate && !global.draftTranslate) return fail(c, 403, 'AI_DRAFT_TRANSLATE_DISABLED', '管理员尚未开启全局草稿翻译开关');
    setUserDraftTranslate(db, user.id, parsed.data.draftTranslate);
    return c.json({ settings: { draftTranslate: parsed.data.draftTranslate, globalDraftTranslate: global.draftTranslate } });
  });

}
