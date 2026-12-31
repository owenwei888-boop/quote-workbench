import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import nodemailer from 'nodemailer';
import type { AppDb } from '../db/index.js';
import { appSettings } from '../db/schema.js';
import { getSessionSecret } from '../auth/session.js';
import { assertSafeOutboundHost, OutboundSecurityError } from '../lib/ssrf.js';

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  fromName: string;
  fromEmail: string;
  backupTo?: string;
  updatedAt: string;
}

interface StoredSmtp {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  passwordEnc: string;
  fromName: string;
  fromEmail: string;
  backupTo?: string;
  updatedAt: string;
}

export class SmtpError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SmtpError';
    this.code = code;
  }
}

function cryptoKey(db: AppDb): Buffer {
  return createHash('sha256').update('quote-workbench:smtp:' + getSessionSecret(db)).digest();
}
function encrypt(db: AppDb, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', cryptoKey(db), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}
function decrypt(db: AppDb, packed: string): string {
  const buf = Buffer.from(packed, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', cryptoKey(db), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

export function userSmtpKey(userId: number): string {
  return 'user_smtp_' + userId;
}
export const SYSTEM_SMTP_KEY = 'system_smtp_config';

function readStored(db: AppDb, key: string): StoredSmtp | null {
  const row = db.select().from(appSettings).where(eq(appSettings.key, key)).get();
  if (!row) return null;
  try { return JSON.parse(row.value) as StoredSmtp; } catch { return null; }
}

export function getSmtpConfig(db: AppDb, key: string): SmtpConfig | null {
  const row = readStored(db, key);
  if (!row) return null;
  try {
    return {
      host: row.host, port: row.port, secure: row.secure, username: row.username,
      password: decrypt(db, row.passwordEnc), fromName: row.fromName, fromEmail: row.fromEmail,
      backupTo: row.backupTo, updatedAt: row.updatedAt,
    };
  } catch {
    return null;
  }
}

export function getUserSmtp(db: AppDb, userId: number): SmtpConfig | null {
  return getSmtpConfig(db, userSmtpKey(userId));
}
export function getSystemSmtp(db: AppDb): SmtpConfig | null {
  return getSmtpConfig(db, SYSTEM_SMTP_KEY);
}

export function smtpToPublic(config: SmtpConfig | null, extra: Record<string, unknown> = {}) {
  if (!config) return { configured: false, ...extra };
  return {
    configured: true, host: config.host, port: config.port, secure: config.secure,
    username: config.username, hasPassword: Boolean(config.password), fromName: config.fromName,
    fromEmail: config.fromEmail, ...(config.backupTo !== undefined ? { backupTo: config.backupTo } : {}),
    updatedAt: config.updatedAt, ...extra,
  };
}

const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function smtpAllowInsecureTls(): boolean {
  return process.env.QW_SMTP_ALLOW_INSECURE_TLS === '1';
}

/** 清洗 fromName，移除 CR/LF 与引号，防止邮件头注入。 */
export function sanitizeFromName(name: string | undefined | null): string {
  return String(name ?? '').replace(/[\r\n"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
}

export function saveSmtpConfig(db: AppDb, key: string, input: {
  host: string; port: number; secure: boolean; username: string; password?: string;
  fromName?: string; fromEmail: string; backupTo?: string;
}): SmtpConfig {
  const host = input.host.trim();
  if (!host || /\s/.test(host)) throw new SmtpError('INVALID_SMTP', 'SMTP 服务器地址不正确');
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw new SmtpError('INVALID_SMTP', 'SMTP 端口必须为 1–65535');
  const username = input.username.trim();
  if (!username) throw new SmtpError('INVALID_SMTP', '邮箱账号不能为空');
  const fromEmail = input.fromEmail.trim().toLowerCase();
  if (!emailRe.test(fromEmail)) throw new SmtpError('INVALID_SMTP', '发件邮箱格式不正确');
  const existing = getSmtpConfig(db, key);
  const password = input.password && input.password.trim() !== '' ? input.password.trim() : (existing?.password ?? '');
  if (!password) throw new SmtpError('INVALID_SMTP', 'SMTP 授权码 / 应用专用密码不能为空');
  const backupTo = input.backupTo?.trim() ?? existing?.backupTo ?? '';
  if (backupTo && !emailRe.test(backupTo)) throw new SmtpError('INVALID_SMTP', '备份收件邮箱格式不正确');
  const now = new Date().toISOString();
  const stored: StoredSmtp = {
    host, port: input.port, secure: input.secure, username, passwordEnc: encrypt(db, password),
    fromName: sanitizeFromName(input.fromName ?? existing?.fromName ?? ''), fromEmail, backupTo, updatedAt: now,
  };
  db.insert(appSettings).values({ key, value: JSON.stringify(stored) })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: JSON.stringify(stored) } }).run();
  return { ...stored, password } as SmtpConfig;
}

export function deleteSmtpConfig(db: AppDb, key: string): void {
  db.delete(appSettings).where(eq(appSettings.key, key)).run();
}

function fromHeader(config: SmtpConfig): string {
  const name = sanitizeFromName(config.fromName);
  const addr = config.fromEmail || config.username;
  return name ? '"' + name + '" <' + addr + '>' : addr;
}

export async function sendSmtpMail(config: SmtpConfig, mail: {
  to: string; subject: string; text: string; html?: string;
  attachments?: { filename: string; content: Buffer; contentType?: string }[];
}) {
  if (!config.password) throw new SmtpError('SMTP_NOT_CONFIGURED', 'SMTP 授权码未配置');
  try {
    await assertSafeOutboundHost(config.host);
  } catch (error) {
    if (error instanceof OutboundSecurityError) throw new SmtpError('SMTP_HOST_BLOCKED', error.message);
    throw error;
  }
  const transporter = nodemailer.createTransport({
    host: config.host, port: config.port, secure: config.secure,
    auth: { user: config.username, pass: config.password },
    connectionTimeout: 12000, greetingTimeout: 10000, socketTimeout: 20000,
    tls: { rejectUnauthorized: !smtpAllowInsecureTls() },
  });
  try {
    const info = await transporter.sendMail({
      from: fromHeader(config), to: mail.to, subject: mail.subject, text: mail.text,
      ...(mail.html ? { html: mail.html } : {}), ...(mail.attachments ? { attachments: mail.attachments } : {}),
    });
    if (info.rejected && info.rejected.length > 0) throw new SmtpError('SMTP_REJECTED', '收件人被服务器拒绝：' + info.rejected.join(', '));
    return { messageId: info.messageId, accepted: info.accepted as string[], response: info.response };
  } catch (error) {
    if (error instanceof SmtpError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    throw new SmtpError('SMTP_SEND_FAILED', '邮件发送失败：' + msg);
  } finally {
    transporter.close();
  }
}

export async function sendUserMail(db: AppDb, userId: number, mail: {
  to: string; subject: string; text: string;
  attachments?: { filename: string; content: Buffer; contentType?: string }[];
}) {
  const config = getUserSmtp(db, userId);
  if (!config) throw new SmtpError('EMAIL_NOT_CONFIGURED', '当前账号尚未绑定个人邮箱，请先到「个人邮箱」完成 SMTP 配置');
  return sendSmtpMail(config, mail);
}

