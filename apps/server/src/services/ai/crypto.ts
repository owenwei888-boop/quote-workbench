import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { AppDb } from '../../db/index.js';
import { getSessionSecret } from '../../auth/session.js';

/** D1：与 SMTP 同构，不新增环境变量；轮换 session secret 会使已存 Key 失效，需要重配。 */
function aiCryptoKey(db: AppDb): Buffer {
  return createHash('sha256').update('quote-workbench:ai:' + getSessionSecret(db)).digest();
}

export function encryptAiKey(db: AppDb, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', aiCryptoKey(db), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

export function decryptAiKey(db: AppDb, packed: string): string {
  const buf = Buffer.from(packed, 'base64');
  if (buf.length < 29) throw new Error('AI_KEY_INVALID');
  const decipher = createDecipheriv('aes-256-gcm', aiCryptoKey(db), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

export function aiKeyMask(db: AppDb, packed: string): string {
  if (!packed) return '';
  try {
    const plain = decryptAiKey(db, packed);
    return plain ? '****' + plain.slice(-4) : '';
  } catch {
    return '';
  }
}

const SCOPED_PREFIX = 'qwenc:v1:';

function scopedKey(db: AppDb, domain: string): Buffer {
  return createHash('sha256').update('quote-workbench:' + domain + ':' + getSessionSecret(db)).digest();
}

/** 域隔离的字段加密（用于飞书等非 AI 凭据）；带前缀以兼容旧明文。 */
export function encryptScopedSecret(db: AppDb, domain: string, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', scopedKey(db, domain), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return SCOPED_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

export function isScopedSecret(value: string): boolean {
  return value.startsWith(SCOPED_PREFIX);
}

/** 解密带前缀的新格式；旧明文原样返回，供生产平滑过渡。 */
export function decryptScopedSecret(db: AppDb, domain: string, stored: string): string {
  if (!stored || !isScopedSecret(stored)) return stored;
  const buf = Buffer.from(stored.slice(SCOPED_PREFIX.length), 'base64');
  if (buf.length < 29) throw new Error('SCOPED_SECRET_INVALID');
  const decipher = createDecipheriv('aes-256-gcm', scopedKey(db, domain), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}
