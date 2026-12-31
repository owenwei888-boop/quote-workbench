import { createHmac } from 'node:crypto';
import { and, asc, eq, inArray, isNull, lte } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import { appSettings, customerFollowups, customers, users, type ShareLinkRow } from '../db/schema.js';
import { decryptScopedSecret, encryptScopedSecret } from './ai/crypto.js';
import { assertSafeOutboundUrl, OutboundSecurityError } from '../lib/ssrf.js';

export const FEISHU_EVENTS = [
  'quote_version',
  'approval_submit',
  'approval_decide',
  'shortlink_first',
  'shortlink_hot',
  'followup_due',
  'inquiry_new',
] as const;
export type FeishuEvent = (typeof FEISHU_EVENTS)[number];

export const FEISHU_EVENT_LABELS: Record<FeishuEvent, string> = {
  quote_version: '报价发出 / 新版本生成',
  approval_submit: '报价提交审批',
  approval_decide: '报价审批通过或驳回',
  shortlink_first: '买家首次打开短链',
  shortlink_hot: '短链达到热意向',
  followup_due: '客户跟进到期提醒',
  inquiry_new: '独立站新询盘',
};

const KEY_ENABLED = 'feishu_enabled';
const KEY_WEBHOOK = 'feishu_webhook_url';
const KEY_SECRET = 'feishu_secret';
const KEY_EVENTS = 'feishu_events';
const KEY_BASE_URL = 'feishu_public_base_url';
const ALL_KEYS = [KEY_ENABLED, KEY_WEBHOOK, KEY_SECRET, KEY_EVENTS, KEY_BASE_URL] as const;
const FEISHU_SECRET_DOMAIN = 'feishu:secret';
const FEISHU_WEBHOOK_DOMAIN = 'feishu:webhook';

export interface FeishuConfig {
  enabled: boolean;
  webhookUrl: string;
  secret: string;
  publicBaseUrl: string;
  events: Record<FeishuEvent, boolean>;
}

export interface FeishuCardInput {
  title: string;
  template?: 'blue' | 'green' | 'orange' | 'red' | 'purple' | 'turquoise' | 'grey';
  lines: string[];
  path?: string;
}

export interface FeishuMessage extends FeishuCardInput {
  /** 配置里没有工作台地址时用于拼接链接，例如请求来源 http://localhost:3001 */
  fallbackOrigin?: string;
}

function defaultEvents(): Record<FeishuEvent, boolean> {
  return {
    quote_version: true,
    approval_submit: true,
    approval_decide: true,
    shortlink_first: true,
    shortlink_hot: true,
    followup_due: true,
    inquiry_new: true,
  };
}

export function normalizeFeishuBaseUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return '';
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return (u.origin + u.pathname).replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function validateFeishuWebhookUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return '';
  try {
    const u = new URL(value);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
    if (u.protocol === 'https:' || (u.protocol === 'http:' && local)) return value;
    return null;
  } catch {
    return null;
  }
}

export function loadFeishuConfig(db: AppDb): FeishuConfig {
  const rows = db.select().from(appSettings).where(inArray(appSettings.key, [...ALL_KEYS])).all();
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const events = defaultEvents();
  try {
    const parsed = JSON.parse(map.get(KEY_EVENTS) ?? '{}') as Record<string, unknown>;
    for (const key of FEISHU_EVENTS) {
      if (typeof parsed[key] === 'boolean') events[key] = parsed[key] as boolean;
    }
  } catch {
    // 配置损坏时退回默认全部开启
  }
  const readValue = (domain: string, value: string): string => {
    if (!value) return '';
    try { return decryptScopedSecret(db, domain, value); } catch { return ''; }
  };
  return {
    enabled: map.get(KEY_ENABLED) === 'true',
    webhookUrl: readValue(FEISHU_WEBHOOK_DOMAIN, map.get(KEY_WEBHOOK) ?? ''),
    secret: readValue(FEISHU_SECRET_DOMAIN, map.get(KEY_SECRET) ?? ''),
    publicBaseUrl: map.get(KEY_BASE_URL) ?? '',
    events,
  };
}

export function saveFeishuConfig(db: AppDb, config: FeishuConfig): void {
  const entries: [string, string][] = [
    [KEY_ENABLED, config.enabled ? 'true' : 'false'],
    [KEY_WEBHOOK, config.webhookUrl ? encryptScopedSecret(db, FEISHU_WEBHOOK_DOMAIN, config.webhookUrl) : ''],
    [KEY_SECRET, config.secret ? encryptScopedSecret(db, FEISHU_SECRET_DOMAIN, config.secret) : ''],
    [KEY_EVENTS, JSON.stringify(config.events)],
    [KEY_BASE_URL, config.publicBaseUrl],
  ];
  db.transaction((tx) => {
    for (const [key, value] of entries) {
      tx.insert(appSettings)
        .values({ key, value })
        .onConflictDoUpdate({ target: appSettings.key, set: { value } })
        .run();
    }
  });
}

export function buildFeishuCard(input: FeishuCardInput, baseUrl: string): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [
    { tag: 'div', text: { tag: 'lark_md', content: input.lines.join('\n') } },
  ];
  if (input.path && baseUrl) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '打开报价工作台' },
          type: 'primary',
          url: baseUrl + (input.path.startsWith('/') ? input.path : '/' + input.path),
        },
      ],
    });
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: input.title },
      template: input.template ?? 'blue',
    },
    elements,
  };
}

export function feishuSign(secret: string, timestamp: string): string {
  const stringToSign = timestamp + '\n' + secret;
  return createHmac('sha256', stringToSign).update('').digest('base64');
}

export async function sendFeishuCard(config: FeishuConfig, card: FeishuCardInput, baseUrl: string): Promise<{ ok: boolean; error?: string }> {
  if (!config.webhookUrl) return { ok: false, error: '未配置飞书机器人 Webhook' };
  const payload: Record<string, unknown> = {
    msg_type: 'interactive',
    card: buildFeishuCard(card, baseUrl),
  };
  if (config.secret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    payload.timestamp = timestamp;
    payload.sign = feishuSign(config.secret, timestamp);
  }
  try {
    await assertSafeOutboundUrl(config.webhookUrl);
    const res = await fetch(config.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    });
    const text = await res.text();
    let data: Record<string, unknown> | null = null;
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = null;
    }
    if (!res.ok) return { ok: false, error: '飞书接口 HTTP ' + res.status };
    const code = data?.code ?? data?.StatusCode;
    if (typeof code === 'number' && code !== 0) {
      const msg = String(data?.msg ?? data?.StatusMessage ?? '未知错误');
      return { ok: false, error: '飞书返回错误（' + code + '）：' + msg };
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof OutboundSecurityError) return { ok: false, error: '飞书 Webhook 地址被安全策略拒绝：' + error.message };
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: '飞书通知发送失败：' + message };
  }
}

/** 异步发送，不阻塞业务请求；未配置或事件关闭时直接跳过。 */
export function notifyFeishu(db: AppDb, event: FeishuEvent, message: FeishuMessage): boolean {
  const config = loadFeishuConfig(db);
  if (!config.enabled || !config.webhookUrl || !config.events[event]) return false;
  const baseUrl = config.publicBaseUrl || message.fallbackOrigin || '';
  void sendFeishuCard(config, message, baseUrl).then((res) => {
    if (!res.ok) console.warn('[qw-server] feishu notify failed:', event, res.error);
  });
  return true;
}

export async function sendFeishuTest(db: AppDb): Promise<{ ok: boolean; error?: string }> {
  const config = loadFeishuConfig(db);
  if (!config.webhookUrl) return { ok: false, error: '请先填写并保存飞书机器人 Webhook' };
  const baseUrl = config.publicBaseUrl || '';
  return sendFeishuCard(
    config,
    {
      title: '飞书机器人连接成功',
      template: 'green',
      lines: [
        '**报价工作台 · 飞书联动测试**',
        '后续的报价发出、审批、短链意向与客户跟进提醒将发送到本群。',
      ],
    },
    baseUrl,
  );
}

export function formatShanghaiTime(value: string | Date = new Date()): string {
  const date = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: process.env.QW_TIMEZONE?.trim() || 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date).replace(/\//g, '-');
}

export function formatMoneyText(currency: string | null | undefined, amount: number | null | undefined): string {
  const value = Number(amount ?? 0);
  const text = Number.isFinite(value)
    ? value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : '0.00';
  return (currency ? currency + ' ' : '') + text;
}

export function shanghaiToday(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: process.env.QW_TIMEZONE?.trim() || 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return get('year') + '-' + get('month') + '-' + get('day');
}

/** 定时任务：把已到期且尚未提醒过的客户跟进发到飞书，成功后标记 reminder_sent_at 防止重复。 */
export async function runDueFollowupReminders(db: AppDb, today: string = shanghaiToday()): Promise<{ sent: number; failed: number; skipped: boolean }> {
  const config = loadFeishuConfig(db);
  if (!config.enabled || !config.webhookUrl || !config.events.followup_due) return { sent: 0, failed: 0, skipped: true };
  const rows = db
    .select({
      id: customerFollowups.id,
      customerId: customerFollowups.customerId,
      content: customerFollowups.content,
      nextFollowAt: customerFollowups.nextFollowAt,
      customerName: customers.name,
      ownerName: users.name,
    })
    .from(customerFollowups)
    .innerJoin(customers, eq(customerFollowups.customerId, customers.id))
    .leftJoin(users, eq(customers.ownerId, users.id))
    .where(and(isNull(customerFollowups.reminderSentAt), lte(customerFollowups.nextFollowAt, today)))
    .orderBy(asc(customerFollowups.nextFollowAt), asc(customerFollowups.id))
    .limit(20)
    .all();
  let sent = 0;
  let failed = 0;
  const baseUrl = config.publicBaseUrl || '';
  for (const row of rows) {
    const snippet = row.content.length > 120 ? row.content.slice(0, 120) + '…' : row.content;
    const res = await sendFeishuCard(
      config,
      {
        title: '客户跟进提醒 · ' + row.customerName,
        template: 'orange',
        lines: [
          '**客户：**' + row.customerName,
          '**计划跟进：**' + (row.nextFollowAt ?? ''),
          '**负责人：**' + (row.ownerName || '未分配'),
          '**最近跟进：**' + snippet,
        ],
        path: '/customers',
      },
      baseUrl,
    );
    if (!res.ok) {
      failed += 1;
      console.warn('[qw-server] feishu followup reminder failed:', res.error);
      break;
    }
    db.update(customerFollowups).set({ reminderSentAt: new Date().toISOString() }).where(eq(customerFollowups.id, row.id)).run();
    sent += 1;
  }
  return { sent, failed, skipped: false };
}

export function feishuShortLinkMessage(link: ShareLinkRow, title: string, template: FeishuCardInput['template'], lines: string[]): FeishuMessage {
  return { title, template, lines, path: '/s/' + link.token };
}

