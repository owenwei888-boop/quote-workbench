import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { users } from '../db/schema.js';
import { fail, parseBody, requirePermission, type AppEnv } from '../lib/http.js';
import { assertSafeOutboundHost, OutboundSecurityError } from '../lib/ssrf.js';
import { writeAudit } from '../services/audit.js';
import {
  SmtpError, SYSTEM_SMTP_KEY, deleteSmtpConfig, getSystemSmtp, getUserSmtp, saveSmtpConfig,
  sendSmtpMail, smtpToPublic, userSmtpKey,
} from '../services/smtp.js';

const PRESETS = [
  { id: 'tencent_exmail', name: '腾讯企业邮', host: 'smtp.exmail.qq.com', port: 465, secure: true },
  { id: 'qq', name: 'QQ 邮箱', host: 'smtp.qq.com', port: 465, secure: true },
  { id: 'aliyun_enterprise', name: '阿里企业邮箱', host: 'smtp.qiye.aliyun.com', port: 465, secure: true },
  { id: 'zoho_cn', name: 'Zoho 邮箱（中国站）', host: 'smtp.zoho.com.cn', port: 465, secure: true },
  { id: 'zoho', name: 'Zoho 邮箱（国际站）', host: 'smtp.zoho.com', port: 465, secure: true },
  { id: '163', name: '网易 163 邮箱', host: 'smtp.163.com', port: 465, secure: true },
  { id: 'gmail', name: 'Gmail', host: 'smtp.gmail.com', port: 587, secure: false },
  { id: 'outlook', name: 'Outlook / Office 365', host: 'smtp.office365.com', port: 587, secure: false },
  { id: 'custom', name: '其他 / 自定义 SMTP', host: '', port: 465, secure: true },
] as const;

const smtpSchema = z.object({
  host: z.string().trim().min(1).max(200),
  port: z.number().int().min(1).max(65535),
  secure: z.boolean().optional().default(true),
  username: z.string().trim().min(1).max(200),
  password: z.string().max(500).optional().default(''),
  fromName: z.string().trim().max(100).optional().default(''),
  fromEmail: z.string().trim().email('发件邮箱格式不正确').max(200),
  backupTo: z.string().trim().max(200).optional(),
});

export function registerEmailRoutes(app: Hono<AppEnv>, db: AppDb): void {
  // ===== 个人邮箱绑定（所有登录员工） =====
  app.get('/api/me/email', (c) => {
    const userId = c.get('user').id;
    return c.json({ config: smtpToPublic(getUserSmtp(db, userId)), presets: PRESETS });
  });

  app.put('/api/me/email', async (c) => {
    const parsed = await parseBody(c, smtpSchema.omit({ backupTo: true }));
    if (!parsed.ok) return parsed.response;
    try {
      await assertSafeOutboundHost(parsed.data.host);
      const config = saveSmtpConfig(db, userSmtpKey(c.get('user').id), parsed.data);
      writeAudit(db, c.get('user').id, 'EMAIL_SETTING_UPDATE', 'user', c.get('user').id, { host: config.host, port: config.port, fromEmail: config.fromEmail, username: config.username, hasPassword: true });
      return c.json({ config: smtpToPublic(config), presets: PRESETS });
    } catch (error) {
      if (error instanceof SmtpError) return fail(c, 400, error.code, error.message);
      if (error instanceof OutboundSecurityError) return fail(c, 400, 'INVALID_SMTP', error.message);
      throw error;
    }
  });

  app.delete('/api/me/email', (c) => {
    deleteSmtpConfig(db, userSmtpKey(c.get('user').id));
    writeAudit(db, c.get('user').id, 'EMAIL_SETTING_DELETE', 'user', c.get('user').id, {});
    return c.json({ ok: true });
  });

  app.post('/api/me/email/test', async (c) => {
    const config = getUserSmtp(db, c.get('user').id);
    if (!config) return fail(c, 409, 'EMAIL_NOT_CONFIGURED', '请先保存个人邮箱配置');
    const parsed = await parseBody(c, z.object({ to: z.string().trim().email('测试收件邮箱格式不正确').optional() }));
    if (!parsed.ok) return parsed.response;
    try {
      const result = await sendSmtpMail(config, {
        to: parsed.data.to || config.fromEmail,
        subject: '[报价工作台] 个人邮箱发信测试',
        text: '这是一封来自报价工作台个人邮箱绑定的测试邮件。收到说明你的 SMTP 配置可用，之后回复客户邮件将从该邮箱发出。',
      });
      return c.json({ ok: true, to: parsed.data.to || config.fromEmail, messageId: result.messageId });
    } catch (error) {
      if (error instanceof SmtpError) return fail(c, 502, error.code, error.message);
      throw error;
    }
  });

  // ===== 系统发件邮箱（仅 settings.manage，用于每周备份邮件 / 系统通知） =====
  app.get('/api/settings/email', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const config = getSystemSmtp(db);
    return c.json({ config: smtpToPublic(config, { backupTo: config?.backupTo || 'backup@example.com' }), presets: PRESETS });
  });

  app.put('/api/settings/email', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, smtpSchema);
    if (!parsed.ok) return parsed.response;
    try {
      await assertSafeOutboundHost(parsed.data.host);
      const config = saveSmtpConfig(db, SYSTEM_SMTP_KEY, parsed.data);
      writeAudit(db, c.get('user').id, 'SYSTEM_EMAIL_UPDATE', 'settings', 'system_smtp', { host: config.host, port: config.port, fromEmail: config.fromEmail, backupTo: config.backupTo || '', hasPassword: true });
      return c.json({ config: smtpToPublic(config), presets: PRESETS });
    } catch (error) {
      if (error instanceof SmtpError) return fail(c, 400, error.code, error.message);
      if (error instanceof OutboundSecurityError) return fail(c, 400, 'INVALID_SMTP', error.message);
      throw error;
    }
  });

  app.delete('/api/settings/email', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    deleteSmtpConfig(db, SYSTEM_SMTP_KEY);
    writeAudit(db, c.get('user').id, 'SYSTEM_EMAIL_DELETE', 'settings', 'system_smtp', {});
    return c.json({ ok: true });
  });

  app.post('/api/settings/email/test', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const config = getSystemSmtp(db);
    if (!config) return fail(c, 409, 'EMAIL_NOT_CONFIGURED', '请先保存系统发件邮箱配置');
    try {
      const to = config.backupTo || config.fromEmail;
      const result = await sendSmtpMail(config, {
        to,
        subject: '[报价工作台] 系统发件邮箱测试',
        text: '这是一封系统发件邮箱连通性测试邮件。配置可用后，每周备份将发送到：' + to,
      });
      return c.json({ ok: true, to, messageId: result.messageId });
    } catch (error) {
      if (error instanceof SmtpError) return fail(c, 502, error.code, error.message);
      throw error;
    }
  });
}

