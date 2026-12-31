#!/usr/bin/env node
/** 每周备份邮件：读取系统发件邮箱配置（基础资料 → 系统邮箱），把最近一次备份发送到指定邮箱。
 * 环境变量：QW_DB_PATH、QW_BACKUP_DIR、QW_BACKUP_EMAIL_TO（可选覆盖）、QW_BACKUP_EMAIL_MAX_MB（默认 18）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDecipheriv, createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const nodemailer = require('nodemailer');

const DB_PATH = path.resolve(process.env.QW_DB_PATH || '/srv/quote-workbench/data/app.db');
const BACKUP_DIR = path.resolve(process.env.QW_BACKUP_DIR || '/srv/backups/quote-workbench');
const MAX_MB = Math.max(1, Number(process.env.QW_BACKUP_EMAIL_MAX_MB || 18) || 18);

function decrypt(secret, packed) {
  const buf = Buffer.from(packed, 'base64');
  const key = createHash('sha256').update('quote-workbench:smtp:' + secret).digest();
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

async function main() {
  if (!fs.existsSync(DB_PATH)) throw new Error('数据库不存在：' + DB_PATH);
  const db = new Database(DB_PATH, { readonly: true });
  let cfg; let secret;
  try {
    const secretRow = db.prepare("select value from app_settings where key='session_secret'").get();
    secret = process.env.QW_SESSION_SECRET?.trim() || secretRow?.value || '';
    const cfgRow = db.prepare("select value from app_settings where key='system_smtp_config'").get();
    if (cfgRow?.value) cfg = JSON.parse(cfgRow.value);
  } finally { db.close(); }
  if (!cfg || !cfg.passwordEnc) {
    console.warn('[backup-email] 跳过：系统发件邮箱尚未配置（基础资料 → 系统邮箱）');
    return;
  }
  if (!secret) throw new Error('缺少 session_secret，无法解密 SMTP 授权码');
  const password = decrypt(secret, cfg.passwordEnc);
  const to = (process.env.QW_BACKUP_EMAIL_TO || cfg.backupTo || '').trim();
  if (!to) throw new Error('未配置备份收件人：请设置 QW_BACKUP_EMAIL_TO 或在系统邮箱中填写备份收件邮箱');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error('备份收件邮箱格式不正确：' + to);
  const dirs = fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^backup-\d{8}-\d{6}$/.test(d.name)).map((d) => d.name).sort().reverse();
  if (dirs.length === 0) throw new Error('没有可用备份目录：' + BACKUP_DIR);
  const latestName = dirs[0];
  const latest = path.join(BACKUP_DIR, latestName);
  const dbFile = path.join(latest, 'app.db');
  if (!fs.existsSync(dbFile)) throw new Error('最新备份缺少 app.db：' + latest);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-backup-mail-'));
  try {
    const attachments = [
      { filename: 'app.db', content: fs.readFileSync(dbFile), contentType: 'application/octet-stream' },
    ];
    const uploadsDir = path.join(latest, 'uploads');
    const manifestFile = path.join(latest, 'manifest.json');
    let manifest = null;
    if (fs.existsSync(manifestFile)) {
      manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      attachments.push({ filename: 'manifest.json', content: Buffer.from(JSON.stringify(manifest, null, 2)), contentType: 'application/json' });
    }
    let skippedUploads = false;
    if (fs.existsSync(uploadsDir)) {
      const archive = path.join(tmp, 'uploads.tar.gz');
      execFileSync('tar', ['-czf', archive, '-C', uploadsDir, '.'], { stdio: 'pipe' });
      const totalBytes = attachments.reduce((sum, a) => sum + a.content.length, 0) + fs.statSync(archive).size;
      if (totalBytes <= MAX_MB * 1024 * 1024) {
        attachments.push({ filename: 'uploads.tar.gz', content: fs.readFileSync(archive), contentType: 'application/gzip' });
      } else {
        skippedUploads = true;
      }
    }
    const fromName = String(cfg.fromName || '报价工作台备份').replace(/[\r\n"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || '报价工作台备份';
    const from = '"' + fromName + '" <' + (cfg.fromEmail || cfg.username) + '>';
    const transporter = nodemailer.createTransport({
      host: cfg.host, port: cfg.port, secure: Boolean(cfg.secure), auth: { user: cfg.username, pass: password },
      connectionTimeout: 15000, greetingTimeout: 12000, socketTimeout: 30000,
      tls: { rejectUnauthorized: process.env.QW_SMTP_ALLOW_INSECURE_TLS !== '1' },
    });
    const lines = [
      '报价工作台每周自动备份',
      '',
      '备份时间：' + latestName,
      '数据库：app.db（已通过 integrity_check）',
      skippedUploads
        ? '上传目录：压缩后超过邮件附件上限 ' + MAX_MB + 'MB，本次未附带；服务器本机仍有完整增量备份。'
        : '上传目录：uploads.tar.gz',
      manifest ? '文件数：' + manifest.files?.uploads_files + ' 个；逻辑大小：' + manifest.files?.uploads_bytes + ' 字节' : '',
      '',
      '如需从邮件附件恢复：停服务 → 解压上传目录到 /srv/quote-workbench/data/uploads → 用 app.db 覆盖 data/app.db → 启动服务。',
    ].filter((x) => x !== '');
    const info = await transporter.sendMail({
      from, to,
      subject: '[报价工作台] 每周备份 ' + latestName.slice(7),
      text: lines.join('\n'),
      attachments,
    });
    console.log('[backup-email] OK to=' + to + ' backup=' + latestName + ' attachments=' + attachments.map((a) => a.filename).join(',') + ' messageId=' + info.messageId + (skippedUploads ? ' (uploads skipped: too large)' : ''));
    transporter.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error('[backup-email] FAILED:', error instanceof Error ? error.stack || error.message : error); process.exit(1); });

