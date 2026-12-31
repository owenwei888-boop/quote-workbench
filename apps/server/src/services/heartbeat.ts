import { eq } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import { aiEngines, appSettings, inquirySites } from '../db/schema.js';
import { decryptAiKey } from './ai/crypto.js';
import { listModels as defaultListModels, type AiProtocol } from './ai/protocols.js';
import { getSystemSmtp, sendSmtpMail } from './smtp.js';
import { probeSite as defaultProbeSite } from '../routes/sites.js';
import { getWhatsappConfig, isWhatsappReady } from './whatsapp/config.js';
import { testWhatsappConnection } from './whatsapp/graph.js';

export const HEARTBEAT_KEYS = {
  enabled: 'heartbeat_enabled',
  interval: 'heartbeat_interval_minutes',
  emails: 'heartbeat_emails_json',
  status: 'heartbeat_status_json',
} as const;

export type HeartbeatInterval = 15 | 30 | 60;

export interface HeartbeatConfig {
  enabled: boolean;
  intervalMinutes: HeartbeatInterval;
  emails: string[];
}

export interface HeartbeatTargetState {
  kind: 'ai_engine' | 'smtp' | 'site' | 'whatsapp';
  refId: number | string;
  name: string;
  status: 'ok' | 'fail';
  lastOkAt: string | null;
  lastFailAt: string | null;
  lastMessage: string;
  lastAlertAt: string | null;
}

export interface HeartbeatStatus {
  lastRunAt: string | null;
  targets: HeartbeatTargetState[];
}

export interface HeartbeatDeps {
  now?: () => Date;
  listModels?: typeof defaultListModels;
  probeSite?: typeof defaultProbeSite;
  sendMail?: (mail: { to: string[]; subject: string; text: string }) => Promise<void>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALERT_COOLDOWN_MS = 60 * 60 * 1000;

function readKv(db: AppDb, key: string): string | undefined {
  return db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, key)).get()?.value;
}

function writeKv(db: AppDb, key: string, value: string): void {
  db.insert(appSettings).values({ key, value }).onConflictDoUpdate({ target: appSettings.key, set: { value } }).run();
}

function parseEmails(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && EMAIL_RE.test(v.trim())).map((v) => v.trim().toLowerCase()).slice(0, 5);
  } catch {
    return [];
  }
}

export function getHeartbeatConfig(db: AppDb): HeartbeatConfig {
  const intervalRaw = Number(readKv(db, HEARTBEAT_KEYS.interval) ?? '15');
  const intervalMinutes: HeartbeatInterval = intervalRaw === 30 || intervalRaw === 60 ? intervalRaw : 15;
  return {
    enabled: readKv(db, HEARTBEAT_KEYS.enabled) === '1',
    intervalMinutes,
    emails: parseEmails(readKv(db, HEARTBEAT_KEYS.emails)),
  };
}

export function saveHeartbeatConfig(db: AppDb, input: { enabled?: boolean; intervalMinutes?: HeartbeatInterval; emails?: string[] }): HeartbeatConfig {
  const current = getHeartbeatConfig(db);
  const emails = input.emails !== undefined ? [...new Set(input.emails.map((v) => v.trim().toLowerCase()))] : current.emails;
  if (emails.length > 5) throw new Error('最多配置 5 个告警邮箱');
  for (const email of emails) {
    if (email.length > 200 || !EMAIL_RE.test(email)) throw new Error('告警邮箱格式不正确：' + email);
  }
  if (input.enabled !== undefined) writeKv(db, HEARTBEAT_KEYS.enabled, input.enabled ? '1' : '0');
  if (input.intervalMinutes !== undefined) {
    if (![15, 30, 60].includes(input.intervalMinutes)) throw new Error('巡检间隔仅支持 15 / 30 / 60 分钟');
    writeKv(db, HEARTBEAT_KEYS.interval, String(input.intervalMinutes));
  }
  if (input.emails !== undefined) writeKv(db, HEARTBEAT_KEYS.emails, JSON.stringify(emails));
  return getHeartbeatConfig(db);
}

export function getHeartbeatStatus(db: AppDb): HeartbeatStatus {
  const raw = readKv(db, HEARTBEAT_KEYS.status);
  if (!raw) return { lastRunAt: null, targets: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<HeartbeatStatus>;
    return {
      lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : null,
      targets: Array.isArray(parsed.targets) ? parsed.targets.filter((item): item is HeartbeatTargetState => Boolean(item && typeof item === 'object' && typeof (item as HeartbeatTargetState).kind === 'string')) : [],
    };
  } catch {
    return { lastRunAt: null, targets: [] };
  }
}

function sanitizeHeartbeatMessage(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  message = message
    .replace(/\b(sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+)\b/g, '****')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer ****')
    .replace(/(password|pass|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=****');
  return message.slice(0, 240);
}

async function defaultSendMail(db: AppDb, mail: { to: string[]; subject: string; text: string }): Promise<void> {
  const config = getSystemSmtp(db);
  if (!config || mail.to.length === 0) return;
  await sendSmtpMail(config, { to: mail.to.join(','), subject: mail.subject, text: mail.text });
}

interface ProbeResult { status: 'ok' | 'fail'; message: string }

export async function runHeartbeat(db: AppDb, deps: HeartbeatDeps = {}): Promise<HeartbeatStatus> {
  const nowDate = deps.now ? deps.now() : new Date();
  const now = nowDate.toISOString();
  const listModels = deps.listModels ?? defaultListModels;
  const probeSite = deps.probeSite ?? defaultProbeSite;
  const previous = getHeartbeatStatus(db);
  const prevMap = new Map(previous.targets.map((target) => [target.kind + ':' + target.refId, target]));
  const nextTargets: HeartbeatTargetState[] = [];
  const config = getHeartbeatConfig(db);
  const smtpConfigured = Boolean(getSystemSmtp(db));

  const recordResult = async (kind: HeartbeatTargetState['kind'], refId: number | string, name: string, result: ProbeResult): Promise<void> => {
    const key = kind + ':' + refId;
    const prev = prevMap.get(key);
    const state: HeartbeatTargetState = {
      kind,
      refId,
      name,
      status: result.status,
      lastOkAt: result.status === 'ok' ? now : (prev?.lastOkAt ?? null),
      lastFailAt: result.status === 'fail' ? now : (prev?.lastFailAt ?? null),
      lastMessage: sanitizeHeartbeatMessage(result.message),
      lastAlertAt: prev?.lastAlertAt ?? null,
    };
    const isRecovered = result.status === 'ok' && prev?.status === 'fail';
    const lastAlertMs = prev?.lastAlertAt ? new Date(prev.lastAlertAt).getTime() : Number.NaN;
    const cooldownActive = Number.isFinite(lastAlertMs) && nowDate.getTime() - lastAlertMs < ALERT_COOLDOWN_MS;
    const isNewFail = result.status === 'fail' && (!prev || prev.status !== 'fail');
    const isFailReminder = result.status === 'fail' && prev?.status === 'fail' && !cooldownActive;
    if ((isNewFail && !cooldownActive) || isFailReminder || isRecovered) {
      if (!smtpConfigured) {
        console.warn('[heartbeat] target ' + name + ' changed to ' + result.status + ', system SMTP not configured; state saved only');
      } else if (config.emails.length === 0) {
        console.warn('[heartbeat] target ' + name + ' changed to ' + result.status + ', no alert emails configured');
      } else {
        try {
          const verb = isRecovered ? '恢复' : '异常';
          const subject = '[quote-workbench] 心跳巡检' + verb + '：' + name;
          const text = [
            '目标：' + name + '（' + kind + '）',
            '状态：' + (isRecovered ? '已恢复（ok）' : '异常（fail）'),
            '时间：' + now,
            '详情：' + state.lastMessage,
            '',
            '这是一封自动发送的系统巡检通知。',
          ].join('\n');
          if (deps.sendMail) await deps.sendMail({ to: config.emails, subject, text });
          else await defaultSendMail(db, { to: config.emails, subject, text });
          state.lastAlertAt = now;
        } catch (error) {
          console.warn('[heartbeat] alert mail failed for ' + name + ': ' + sanitizeHeartbeatMessage(error));
        }
      }
    }
    nextTargets.push(state);
  };

  // 1) 启用的 AI 引擎：仅调用 /models 之类轻量列表接口，零聊天 Token。
  const engines = db.select().from(aiEngines).where(eq(aiEngines.enabled, true)).all();
  for (const engine of engines) {
    let result: ProbeResult;
    try {
      if (!engine.apiKeyEnc) throw new Error('API Key 未配置');
      const apiKey = decryptAiKey(db, engine.apiKeyEnc);
      await listModels({ protocol: engine.protocol as AiProtocol, baseUrl: engine.baseUrl, apiKey, signal: AbortSignal.timeout(10_000) });
      result = { status: 'ok', message: '模型列表获取成功' };
    } catch (error) {
      result = { status: 'fail', message: sanitizeHeartbeatMessage(error) };
    }
    await recordResult('ai_engine', engine.id, 'AI 引擎 · ' + engine.name, result);
  }

  // 2) 系统 SMTP：仅检查配置存在（不实发邮件）。
  if (smtpConfigured) {
    await recordResult('smtp', 'system', '系统 SMTP', { status: 'ok', message: '系统 SMTP 已配置' });
  }

  // 3) 启用的独立站：复用 C1 probe，单目标失败不影响其他目标。
  const sites = db.select().from(inquirySites).where(eq(inquirySites.active, true)).all();
  for (const site of sites) {
    let result: ProbeResult;
    try {
      const probed = await probeSite(db, site);
      if (probed.status === 'green') result = { status: 'ok', message: probed.message };
      else if (probed.status === 'gray') result = { status: 'ok', message: probed.message || '站点已停用' };
      else result = { status: 'fail', message: probed.message };
    } catch (error) {
      result = { status: 'fail', message: sanitizeHeartbeatMessage(error) };
    }
    await recordResult('site', site.id, '独立站 · ' + site.name, result);
  }

  // 4) WhatsApp 官方通道：仅启用且凭证就绪时探测，零消息费；未启用优雅跳过。
  const waConfig = getWhatsappConfig(db);
  if (isWhatsappReady(waConfig)) {
    let result: ProbeResult;
    try {
      const probed = await testWhatsappConnection(waConfig);
      result = probed.ok ? { status: 'ok', message: 'WhatsApp 连通正常' } : { status: 'fail', message: probed.error ?? 'WhatsApp 连通失败' };
    } catch (error) {
      result = { status: 'fail', message: sanitizeHeartbeatMessage(error) };
    }
    await recordResult('whatsapp', 'config', 'WhatsApp 通道', result);
  }

  const status: HeartbeatStatus = { lastRunAt: now, targets: nextTargets };
  writeKv(db, HEARTBEAT_KEYS.status, JSON.stringify(status));
  return status;
}

/** 60s 粒度到期检查；禁用时直接返回，不触发任何外部探测。 */
export async function heartbeatTick(db: AppDb, deps: HeartbeatDeps = {}): Promise<boolean> {
  const config = getHeartbeatConfig(db);
  if (!config.enabled) return false;
  const nowDate = deps.now ? deps.now() : new Date();
  const status = getHeartbeatStatus(db);
  if (status.lastRunAt) {
    const elapsed = nowDate.getTime() - new Date(status.lastRunAt).getTime();
    if (Number.isFinite(elapsed) && elapsed < config.intervalMinutes * 60_000) return false;
  }
  await runHeartbeat(db, deps);
  return true;
}

export function startHeartbeatTimer(db: AppDb): NodeJS.Timeout {
  const timer = setInterval(() => {
    void heartbeatTick(db).catch((error) => console.warn('[heartbeat] tick failed:', error instanceof Error ? error.message : String(error)));
  }, 60_000);
  timer.unref?.();
  return timer;
}
