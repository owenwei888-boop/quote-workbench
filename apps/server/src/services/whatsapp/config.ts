import { eq } from 'drizzle-orm';
import type { AppDb } from '../../db/index.js';
import { appSettings } from '../../db/schema.js';
import { decryptAiKey, encryptAiKey } from '../ai/crypto.js';
import { nowIso } from '../../lib/http.js';

export const WHATSAPP_CONFIG_KEY = 'whatsapp_config';
export const WHATSAPP_RELAY_CURSOR_KEY = 'whatsapp_relay_cursor';
export const DEFAULT_GRAPH_BASE_URL = 'https://graph.facebook.com';

export type WhatsappMode = 'direct_webhook' | 'relay_pull';

export class WhatsappNotConfiguredError extends Error {
  code = 'WHATSAPP_NOT_CONFIGURED';
  constructor(message = 'WhatsApp 通道未启用或凭证未配置') {
    super(message);
    this.name = 'WhatsappNotConfiguredError';
  }
}

interface StoredWhatsappConfig {
  enabled: boolean;
  mode: WhatsappMode;
  phoneNumberId: string;
  wabaId: string;
  graphApiVersion: string;
  accessTokenEnc: string;
  appSecretEnc: string;
  verifyTokenEnc: string;
  relayEndpointUrl: string;
  relaySecretEnc: string;
  relayPullIntervalSec: number;
  outboundProxyUrlEnc: string;
  /** 内部可选覆盖：测试 Mock / 自建代理；生产默认空，不读取环境变量 */
  graphBaseUrl?: string;
  updatedAt: string;
}

export interface WhatsappConfig {
  enabled: boolean;
  mode: WhatsappMode;
  phoneNumberId: string;
  wabaId: string;
  graphApiVersion: string;
  accessToken: string;
  appSecret: string;
  verifyToken: string;
  relayEndpointUrl: string;
  relaySecret: string;
  relayPullIntervalSec: number;
  outboundProxyUrl: string;
  graphBaseUrl: string;
  updatedAt: string;
}

export interface WhatsappConfigInput {
  enabled?: boolean;
  mode?: WhatsappMode;
  phoneNumberId?: string;
  wabaId?: string;
  graphApiVersion?: string;
  accessToken?: string;
  clearAccessToken?: boolean;
  appSecret?: string;
  clearAppSecret?: boolean;
  verifyToken?: string;
  clearVerifyToken?: boolean;
  relayEndpointUrl?: string;
  relaySecret?: string;
  clearRelaySecret?: boolean;
  relayPullIntervalSec?: number;
  outboundProxyUrl?: string;
  clearOutboundProxyUrl?: boolean;
  graphBaseUrl?: string;
}

function defaultStored(): StoredWhatsappConfig {
  return {
    enabled: false,
    mode: 'direct_webhook',
    phoneNumberId: '',
    wabaId: '',
    graphApiVersion: 'v21.0',
    accessTokenEnc: '',
    appSecretEnc: '',
    verifyTokenEnc: '',
    relayEndpointUrl: '',
    relaySecretEnc: '',
    relayPullIntervalSec: 5,
    outboundProxyUrlEnc: '',
    graphBaseUrl: '',
    updatedAt: '',
  };
}

function readStored(db: AppDb): StoredWhatsappConfig {
  const row = db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, WHATSAPP_CONFIG_KEY)).get();
  if (!row) return defaultStored();
  try {
    const parsed = JSON.parse(row.value) as Partial<StoredWhatsappConfig>;
    return {
      ...defaultStored(),
      ...parsed,
      enabled: Boolean(parsed.enabled),
      mode: parsed.mode === 'relay_pull' ? 'relay_pull' : 'direct_webhook',
      graphApiVersion: typeof parsed.graphApiVersion === 'string' && /^v\d+\.\d+$/.test(parsed.graphApiVersion) ? parsed.graphApiVersion : 'v21.0',
      relayPullIntervalSec: typeof parsed.relayPullIntervalSec === 'number' && parsed.relayPullIntervalSec >= 3 && parsed.relayPullIntervalSec <= 60 ? parsed.relayPullIntervalSec : 5,
    };
  } catch {
    return defaultStored();
  }
}

function decryptSafe(db: AppDb, packed: string | undefined): string {
  if (!packed) return '';
  try { return decryptAiKey(db, packed); } catch { return ''; }
}

function storedToConfig(db: AppDb, stored: StoredWhatsappConfig): WhatsappConfig {
  return {
    enabled: stored.enabled,
    mode: stored.mode,
    phoneNumberId: stored.phoneNumberId || '',
    wabaId: stored.wabaId || '',
    graphApiVersion: stored.graphApiVersion || 'v21.0',
    accessToken: decryptSafe(db, stored.accessTokenEnc),
    appSecret: decryptSafe(db, stored.appSecretEnc),
    verifyToken: decryptSafe(db, stored.verifyTokenEnc),
    relayEndpointUrl: stored.relayEndpointUrl || '',
    relaySecret: decryptSafe(db, stored.relaySecretEnc),
    relayPullIntervalSec: stored.relayPullIntervalSec || 5,
    outboundProxyUrl: decryptSafe(db, stored.outboundProxyUrlEnc),
    graphBaseUrl: stored.graphBaseUrl || '',
    updatedAt: stored.updatedAt || '',
  };
}

/** 内部读取（含解密明文，仅服务端调用；任何 API 不得直接返回此对象）。 */
export function getWhatsappConfig(db: AppDb): WhatsappConfig {
  return storedToConfig(db, readStored(db));
}

export function isWhatsappReady(config: Pick<WhatsappConfig, 'enabled' | 'phoneNumberId' | 'accessToken'>): boolean {
  return Boolean(config.enabled && config.phoneNumberId.trim() && config.accessToken.trim());
}

export function requireWhatsappConfig(db: AppDb): WhatsappConfig {
  const config = getWhatsappConfig(db);
  if (!isWhatsappReady(config)) throw new WhatsappNotConfiguredError();
  return config;
}

function maskOf(db: AppDb, packed: string): string {
  const plain = decryptSafe(db, packed);
  return plain ? '****' + plain.slice(-4) : '';
}

export function whatsappConfigToPublic(db: AppDb, source?: WhatsappConfig) {
  const stored = readStored(db);
  const config = source ?? storedToConfig(db, stored);
  return {
    enabled: config.enabled,
    mode: config.mode,
    phoneNumberId: config.phoneNumberId,
    wabaId: config.wabaId,
    graphApiVersion: config.graphApiVersion,
    relayEndpointUrl: config.relayEndpointUrl,
    relayPullIntervalSec: config.relayPullIntervalSec,
    graphBaseUrl: config.graphBaseUrl,
    updatedAt: config.updatedAt,
    hasAccessToken: Boolean(stored.accessTokenEnc),
    accessTokenMask: maskOf(db, stored.accessTokenEnc),
    hasAppSecret: Boolean(stored.appSecretEnc),
    appSecretMask: maskOf(db, stored.appSecretEnc),
    hasVerifyToken: Boolean(stored.verifyTokenEnc),
    verifyTokenMask: maskOf(db, stored.verifyTokenEnc),
    hasRelaySecret: Boolean(stored.relaySecretEnc),
    relaySecretMask: maskOf(db, stored.relaySecretEnc),
    hasOutboundProxyUrl: Boolean(stored.outboundProxyUrlEnc),
    outboundProxyUrlMask: maskOf(db, stored.outboundProxyUrlEnc),
    configured: isWhatsappReady(config),
  };
}

function nextSecret(db: AppDb, existing: string, plain: string | undefined, clear: boolean | undefined): string {
  if (clear) return '';
  if (plain !== undefined && plain.trim() !== '') return encryptAiKey(db, plain.trim());
  return existing;
}

export function saveWhatsappConfig(db: AppDb, input: WhatsappConfigInput): WhatsappConfig {
  const current = readStored(db);
  const next: StoredWhatsappConfig = {
    ...current,
    enabled: input.enabled ?? current.enabled,
    mode: input.mode ?? current.mode,
    phoneNumberId: input.phoneNumberId !== undefined ? input.phoneNumberId.trim() : current.phoneNumberId,
    wabaId: input.wabaId !== undefined ? input.wabaId.trim() : current.wabaId,
    graphApiVersion: input.graphApiVersion !== undefined ? input.graphApiVersion.trim() : current.graphApiVersion,
    relayEndpointUrl: input.relayEndpointUrl !== undefined ? input.relayEndpointUrl.trim() : current.relayEndpointUrl,
    relayPullIntervalSec: input.relayPullIntervalSec ?? current.relayPullIntervalSec,
    graphBaseUrl: input.graphBaseUrl !== undefined ? input.graphBaseUrl.trim().replace(/\/+$/, '') : (current.graphBaseUrl ?? ''),
    accessTokenEnc: nextSecret(db, current.accessTokenEnc, input.accessToken, input.clearAccessToken),
    appSecretEnc: nextSecret(db, current.appSecretEnc, input.appSecret, input.clearAppSecret),
    verifyTokenEnc: nextSecret(db, current.verifyTokenEnc, input.verifyToken, input.clearVerifyToken),
    relaySecretEnc: nextSecret(db, current.relaySecretEnc, input.relaySecret, input.clearRelaySecret),
    outboundProxyUrlEnc: nextSecret(db, current.outboundProxyUrlEnc, input.outboundProxyUrl, input.clearOutboundProxyUrl),
    updatedAt: nowIso(),
  };
  db.insert(appSettings).values({ key: WHATSAPP_CONFIG_KEY, value: JSON.stringify(next) })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: JSON.stringify(next) } }).run();
  return storedToConfig(db, next);
}

export function getRelayCursor(db: AppDb): string {
  return db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, WHATSAPP_RELAY_CURSOR_KEY)).get()?.value ?? '0';
}

export function setRelayCursor(db: AppDb, cursor: string): void {
  db.insert(appSettings).values({ key: WHATSAPP_RELAY_CURSOR_KEY, value: cursor })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: cursor } }).run();
}
