import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { desc, eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { hashPassword, verifyPassword } from '../auth/password.js';
import { SESSION_COOKIE, verifySession } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import * as schema from '../db/schema.js';
import { htmlToPdf } from '../documents/pdf.js';
import { renderDocumentHtml } from '../documents/render.js';
import { getLatestVersionRow, getVersionRow, parseVersionSnapshot } from '../documents/service.js';
import type { DocumentSnapshot } from '../documents/types.js';
import { clientIp, fail, isHttpsRequest, nowIso, parseBody, parseId, requirePermission, type AppContext, type AppEnv } from '../lib/http.js';
import { SlidingWindowLimiter } from '../lib/rate-limit.js';
import { writeAudit } from '../services/audit.js';
import { canAccessOwner, getScopedOwnerIds } from '../services/rbac.js';
import { buildDatasheetHtml } from '../services/datasheets.js';
import { formatShanghaiTime, notifyFeishu } from '../services/feishu.js';
import { publishShareHot } from '../services/events.js';

const ACCESS_COOKIE = 'qw_share_access';
const VISITOR_COOKIE = 'qw_vid';
const BOT_RE = /bot|crawl|spider|slurp|bingpreview|headless|curl|wget|python-requests|node-fetch/i;
const DOC_TYPE_NOTIFY_LABELS: Record<string, string> = {
  quotation: '商业报价单',
  proforma_invoice: '形式发票 PI',
  datasheet: '产品规格书',
  drive_asset: '云盘公共资料',
  external_url: '外部链接',
};
const PASSWORD_DOC_LABELS: Record<string, string> = {
  quotation: '商业报价单 · Quotation',
  proforma_invoice: '形式发票 PI · Proforma Invoice',
  datasheet: '产品技术规格书 · Technical Datasheet',
  drive_asset: '企业云盘文件 · Drive File',
  external_url: '外部链接 · External Link',
};
const UPLOAD_DIR = process.env.QW_UPLOAD_DIR?.trim()
  ? path.resolve(process.env.QW_UPLOAD_DIR.trim())
  : fileURLToPath(new URL('../../../../data/uploads', import.meta.url));

const PUBLIC_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; script-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function renderDriveAssetPage(name: string, token: string, allowDownload: boolean): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="robots" content="noindex, nofollow" /><title>文件下载</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#edf1fa;color:#1e293b;font-family:"Segoe UI","Microsoft YaHei",Arial,sans-serif}.card{width:min(460px,calc(100% - 32px));padding:30px;border-radius:20px;background:#fff;box-shadow:0 20px 50px rgba(30,64,175,.12);text-align:center}.ico{width:54px;height:54px;margin:0 auto 14px;border-radius:16px;display:flex;align-items:center;justify-content:center;background:#eff6ff;color:#2563eb;font-size:24px}h1{font-size:17px;margin:0 0 8px;word-break:break-all}p{font-size:12.5px;color:#64748b;line-height:1.7;margin:0 0 18px}a.btn{display:inline-flex;align-items:center;justify-content:center;height:42px;padding:0 22px;border-radius:11px;background:linear-gradient(120deg,#2563eb,#4f46e5);color:#fff;text-decoration:none;font-weight:600;font-size:13px}</style></head><body><div class="card"><div class="ico">▣</div><h1>${escapeHtmlAttr(name)}</h1><p>企业资料安全分享 · 受控访问</p>${allowDownload ? '<a class="btn" href="/s/' + escapeHtmlAttr(token) + '/pdf">下载文件 · Download</a>' : '<p>发送方已关闭下载，仅支持在线查看。</p>'}</div></body></html>`;
}

const createShareSchema = z.object({
  docType: z.enum(['quotation', 'proforma_invoice', 'datasheet', 'drive_asset', 'external_url']),
  docId: z.number().int().nonnegative().optional().default(0),
  versionNo: z.number().int().positive().optional(),
  targetUrl: z.string().trim().max(1000).optional(),
  productIds: z.array(z.number().int().positive()).max(60).optional(),
  title: z.string().trim().max(200).optional(),
  language: z.enum(['zh', 'en']).optional(),
  brand: z.enum(['official', 'neutral']).optional(),
  paper: z.enum(['A4', 'Letter']).optional(),
  gallery: z.boolean().optional().default(true),
  groupId: z.number().int().positive().nullable().optional(),
  utm: z.object({
    source: z.string().trim().max(120).optional().default(''),
    medium: z.string().trim().max(120).optional().default(''),
    campaign: z.string().trim().max(160).optional().default(''),
    term: z.string().trim().max(120).optional().default(''),
    content: z.string().trim().max(120).optional().default(''),
  }).optional(),
  ogTitle: z.string().trim().max(200).optional().default(''),
  ogDescription: z.string().trim().max(500).optional().default(''),
  password: z.string().max(64).optional().default(''),
  expiresAt: z.string().trim().nullable().optional(),
  allowDownload: z.boolean().optional().default(true),
});

interface LinkStats {
  views: number;
  uniqueVisitors: number;
  downloads: number;
  lastViewedAt: string | null;
}

const EMPTY_STATS: LinkStats = { views: 0, uniqueVisitors: 0, downloads: 0, lastViewedAt: null };

function accessValue(link: schema.ShareLinkRow, secret: string): string {
  return createHmac('sha256', secret).update('share-access:' + link.id + ':' + link.token).digest('base64url');
}

function hasAccess(c: Context<AppEnv>, link: schema.ShareLinkRow, secret: string): boolean {
  const got = getCookie(c, ACCESS_COOKIE);
  if (!got) return false;
  const expected = accessValue(link, secret);
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isInternal(c: Context<AppEnv>, secret: string): boolean {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return false;
  return verifySession(token, secret) !== null;
}

function linkUnavailable(link: schema.ShareLinkRow): boolean {
  if (link.status !== 'active') return true;
  if (link.expiresAt && new Date(link.expiresAt).getTime() <= Date.now()) return true;
  return false;
}

/** 记录访问事件：登录员工预览与常见爬虫/无头浏览器不计入买家统计。 */
function trackEvent(db: AppDb, c: Context<AppEnv>, linkId: number, eventType: 'view' | 'download', secret: string): void {
  if (isInternal(c, secret)) return;
  const ua = c.req.header('user-agent') ?? '';
  if (BOT_RE.test(ua)) return;
  let vid = getCookie(c, VISITOR_COOKIE);
  if (!vid || !/^[A-Za-z0-9-]{16,64}$/.test(vid)) {
    vid = randomUUID();
    setCookie(c, VISITOR_COOKIE, vid, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 180 * 24 * 60 * 60 });
  }
  const beforeStats = statsByLink(db).get(linkId) ?? { ...EMPTY_STATS };
  db.insert(schema.shareLinkEvents)
    .values({ linkId, eventType, visitorKey: vid, userAgent: ua.slice(0, 300), createdAt: nowIso() })
    .run();
  const link = db.select().from(schema.shareLinks).where(eq(schema.shareLinks.id, linkId)).get();
  if (!link) return;
  const afterStats = statsByLink(db).get(linkId) ?? beforeStats;
  const origin = new URL(c.req.url).origin;
  const title = link.label || DOC_TYPE_NOTIFY_LABELS[link.docType] || '分享文件';
  const statLine = '**访问统计：**浏览 ' + afterStats.views + ' · 独立访客 ' + afterStats.uniqueVisitors + ' · 下载 ' + afterStats.downloads;
  const baseLines = [
    '**分享类型：**' + (DOC_TYPE_NOTIFY_LABELS[link.docType] ?? link.docType),
    '**分享内容：**' + title,
    statLine,
    '**最近访问：**' + formatShanghaiTime(afterStats.lastViewedAt ?? new Date()),
  ];
  if (eventType === 'view' && beforeStats.views === 0) {
    notifyFeishu(db, 'shortlink_first', {
      title: '短链首次访问 · ' + title,
      template: 'blue',
      lines: baseLines,
      path: '/s/' + link.token,
      fallbackOrigin: origin,
    });
  }
  const beforeHeat = heatFor(link, beforeStats);
  const afterHeat = heatFor(link, afterStats);
  if (beforeHeat.level !== 'hot' && afterHeat.level === 'hot') {
    notifyFeishu(db, 'shortlink_hot', {
      title: '热意向提醒 · ' + title,
      template: 'red',
      lines: [...baseLines, '**意向热度：**' + afterHeat.label + '（' + afterHeat.score + ' 分）'],
      path: '/s/' + link.token,
      fallbackOrigin: origin,
    });
    publishShareHot(db, link.createdBy ?? null, { shareLinkId: link.id, label: title });
  }
}

function publicHeaders(c: Context<AppEnv>): void {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Content-Security-Policy', PUBLIC_CSP);
}

function publicHtml(c: Context<AppEnv>, html: string, status: 200 | 401 | 403 | 410 | 429 = 200): Response {
  publicHeaders(c);
  return c.html(html, status);
}

// ---------------------------------------------------------------------------
// 公开页面（服务端渲染，无需登录）
// ---------------------------------------------------------------------------
function renderNeutralPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>链接不可用</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px;
      font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", Arial, sans-serif;
      background-color: #edf1fa;
      background-image: radial-gradient(rgba(100,116,139,.13) 1px, transparent 1px), radial-gradient(900px 520px at 8% 0%, rgba(147,197,253,.55), transparent 62%), radial-gradient(800px 500px at 96% 100%, rgba(196,181,253,.45), transparent 60%);
      background-size: 22px 22px, auto, auto; color: #1e293b; }
    .card { width: 100%; max-width: 440px; padding: 34px 30px; border-radius: 22px; background: rgba(255,255,255,.78); border: 1px solid rgba(255,255,255,.85);
      box-shadow: 0 24px 60px rgba(30,64,175,.12); backdrop-filter: blur(18px); text-align: center; }
    .icon { width: 52px; height: 52px; margin: 0 auto 16px; border-radius: 16px; display: flex; align-items: center; justify-content: center;
      background: linear-gradient(135deg, #2563eb, #4f46e5); color: #fff; font-size: 24px; box-shadow: 0 10px 24px rgba(37,99,235,.28); }
    h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.2px; }
    p { margin: 10px 0 0; font-size: 13px; line-height: 1.7; color: #64748b; }
    .en { margin-top: 4px; font-size: 12px; color: #94a3b8; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">⌁</div>
    <h1>链接已失效或暂不可用</h1>
    <p>该分享链接可能已被暂停、撤回，或已超过有效期。如需继续查看，请联系发送方重新获取链接。</p>
    <p class="en">This link is no longer available. Please contact the sender for a new link.</p>
  </div>
</body>
</html>`;
}

function renderPasswordPage(link: schema.ShareLinkRow, error: string | null): string {
  const docLabel = PASSWORD_DOC_LABELS[link.docType] ?? '受保护文件 · Protected File';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>受密码保护的商业文件</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px;
      font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", Arial, sans-serif;
      background-color: #edf1fa;
      background-image: radial-gradient(rgba(100,116,139,.13) 1px, transparent 1px), radial-gradient(900px 520px at 8% 0%, rgba(147,197,253,.55), transparent 62%), radial-gradient(800px 500px at 96% 100%, rgba(196,181,253,.45), transparent 60%);
      background-size: 22px 22px, auto, auto; color: #1e293b; }
    .card { width: 100%; max-width: 420px; padding: 32px 30px; border-radius: 22px; background: rgba(255,255,255,.8); border: 1px solid rgba(255,255,255,.9);
      box-shadow: 0 24px 60px rgba(30,64,175,.12); backdrop-filter: blur(18px); }
    .icon { width: 48px; height: 48px; border-radius: 15px; display: flex; align-items: center; justify-content: center;
      background: linear-gradient(135deg, #2563eb, #4f46e5); color: #fff; font-size: 22px; box-shadow: 0 10px 24px rgba(37,99,235,.25); margin-bottom: 16px; }
    h1 { margin: 0; font-size: 19px; font-weight: 700; }
    .sub { margin: 6px 0 0; font-size: 12.5px; line-height: 1.65; color: #64748b; }
    label { display: block; margin: 20px 0 6px; font-size: 12px; font-weight: 600; color: #475569; }
    input[type=password] { width: 100%; height: 42px; padding: 0 12px; border-radius: 11px; border: 1px solid #cbd5e1; background: #fff; font-size: 14px; outline: none; }
    input[type=password]:focus { border-color: #2563eb; box-shadow: 0 0 0 3px rgba(37,99,235,.15); }
    button { margin-top: 14px; width: 100%; height: 42px; border: 0; border-radius: 11px; background: linear-gradient(120deg, #2563eb, #4f46e5); color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; box-shadow: 0 8px 20px rgba(37,99,235,.25); }
    .err { margin-top: 12px; padding: 8px 11px; border-radius: 9px; background: #fff1f2; border: 1px solid #fecdd3; color: #be123c; font-size: 12px; }
    .foot { margin-top: 18px; font-size: 11px; color: #94a3b8; text-align: center; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">🔒</div>
    <h1>该文件受密码保护</h1>
    <p class="sub">请输入发送方提供的访问密码后查看 <b>${docLabel}</b>。</p>
    <form method="post" action="/s/${link.token}/unlock">
      <label for="share-password">访问密码 / Access password</label>
      <input id="share-password" name="password" type="password" autocomplete="off" autofocus required placeholder="请输入访问密码" />
      <button type="submit">查看文件 · View document</button>
    </form>
    ${error ? `<div class="err">${error}</div>` : ''}
    <div class="foot">商业机密 · 请勿转发 · Confidential</div>
  </div>
</body>
</html>`;
}

function renderDisabledDownloadPage(): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>仅支持在线查看</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#edf1fa;color:#1e293b;font-family:"Segoe UI","PingFang SC","Microsoft YaHei",Arial,sans-serif}.card{max-width:420px;margin:20px;padding:30px;border-radius:20px;background:#fff;box-shadow:0 20px 50px rgba(30,64,175,.12);text-align:center}h1{font-size:18px;margin:0 0 8px}p{font-size:13px;line-height:1.7;color:#64748b;margin:0}</style></head>
<body><div class="card"><h1>该文件仅支持在线查看</h1><p>发送方已关闭此分享链接的下载功能。如需 PDF 文件，请联系发送方。</p><p style="margin-top:6px;font-size:12px;color:#94a3b8">Online viewing only. Download is disabled by the sender.</p></div></body></html>`;
}

const PUBLIC_BAR_CSS = `
.public-bar { position: sticky; top: 0; z-index: 20; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 18px;
  background: rgba(255,255,255,.88); backdrop-filter: blur(14px); border-bottom: 1px solid rgba(226,232,240,.9);
  font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", Arial, sans-serif; font-size: 12.5px; color: #334155; }
.public-bar .pb-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
.public-bar .pb-dot { width: 8px; height: 8px; border-radius: 50%; background: linear-gradient(135deg,#2563eb,#6366f1); flex: none; }
.public-bar .pb-title { font-weight: 700; color: #0f172a; white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.public-bar .pb-meta { color: #64748b; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.public-bar .pb-btn { display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 14px; border-radius: 10px; color: #fff; text-decoration: none; font-weight: 600; font-size: 12.5px;
  background: linear-gradient(120deg,#2563eb,#4f46e5); box-shadow: 0 6px 16px rgba(37,99,235,.25); white-space: nowrap; flex: none; }
.public-bar > :last-child { flex: none; }
.public-bar .pb-note { color: #64748b; font-size: 12px; white-space: nowrap; }
@media (max-width: 700px) { .public-bar .pb-meta { display: none; } }
@media print { .public-bar { display: none !important; } body { padding: 0 !important; background: #fff !important; } }
`;

function renderPublicDocumentPage(doc: DocumentSnapshot, link: schema.ShareLinkRow): string {
  const base = renderDocumentHtml(doc);
  const title = doc.docType === 'proforma_invoice' ? '形式发票 · Proforma Invoice' : '商业报价单 · Quotation';
  const docNo = escapeHtmlAttr(String(doc.docNo ?? ''));
  const versionLabel = escapeHtmlAttr(String(doc.versionLabel ?? ''));
  const right = link.allowDownload
    ? `<a class="pb-btn" href="/s/${escapeHtmlAttr(link.token)}/pdf">⤓ 下载 PDF / Download</a>`
    : `<span class="pb-note">在线预览 · 不提供下载 / View only</span>`;
  const bar = `<div class="public-bar"><div class="pb-left"><span class="pb-dot"></span><span class="pb-title">${title}</span><span class="pb-meta">· ${docNo} · ${versionLabel}</span></div><div>${right}</div></div>`;
  return base
    .replace('</head>', '<style>' + PUBLIC_BAR_CSS + '</style></head>')
    .replace('<div class="sheet">', bar + '<div class="sheet">');
}

function renderPublicDatasheetPage(doc: Record<string, any>, link: schema.ShareLinkRow): string {
  const base = String(doc.html ?? renderNeutralPage());
  const inferredCount = (base.match(/<article class="card">/g) ?? []).length;
  const productCount = typeof doc.productCount === 'number' ? doc.productCount : inferredCount;
  const paper = doc.paper === 'Letter' ? 'Letter' : 'A4';
  const right = link.allowDownload
    ? `<a class="pb-btn" href="/s/${escapeHtmlAttr(link.token)}/pdf">⤓ 下载 PDF / Download</a>`
    : `<span class="pb-note">在线预览 · 不提供下载 / View only</span>`;
  const bar = `<div class="public-bar"><div class="pb-left"><span class="pb-dot"></span><span class="pb-title">产品技术规格书 · Technical Datasheet</span><span class="pb-meta">· 共 ${productCount} 款产品 · ${paper}</span></div><div>${right}</div></div>`;
  return base
    .replace('</head>', '<style>' + PUBLIC_BAR_CSS + '</style></head>')
    .replace('<body>', '<body>' + bar);
}

// ---------------------------------------------------------------------------
// 管理端序列化 / 统计
// ---------------------------------------------------------------------------
function statsByLink(db: AppDb): Map<number, LinkStats> {
  const events = db.select().from(schema.shareLinkEvents).all();
  const map = new Map<number, LinkStats>();
  for (const event of events) {
    let s = map.get(event.linkId);
    if (!s) {
      s = { views: 0, uniqueVisitors: 0, downloads: 0, lastViewedAt: null };
      map.set(event.linkId, s);
    }
    if (event.eventType === 'view') {
      s.views += 1;
      if (!s.lastViewedAt || event.createdAt > s.lastViewedAt) s.lastViewedAt = event.createdAt;
    } else {
      s.downloads += 1;
    }
  }
  const visitors = new Map<number, Set<string>>();
  for (const event of events) {
    if (event.eventType !== 'view') continue;
    const set = visitors.get(event.linkId) ?? new Set<string>();
    set.add(event.visitorKey);
    visitors.set(event.linkId, set);
  }
  for (const [linkId, set] of visitors) {
    const s = map.get(linkId);
    if (s) s.uniqueVisitors = set.size;
  }
  return map;
}

function parseDocSafe(row: schema.ShareLinkRow): Record<string, any> | null {
  try {
    return JSON.parse(row.snapshotJson) as Record<string, any>;
  } catch {
    return null;
  }
}

interface Heat { level: 'cold' | 'warm' | 'hot'; label: string; score: number }
function heatFor(row: schema.ShareLinkRow, stats: LinkStats): Heat {
  if (row.docType === 'external_url') return { level: 'cold', label: '外部跳转', score: Math.min(100, stats.views * 5) };
  const score = Math.min(100, stats.views * 10 + stats.uniqueVisitors * 15 + stats.downloads * 20);
  if (stats.downloads > 0 || stats.views >= 5 || stats.uniqueVisitors >= 3) return { level: 'hot', label: '热意向', score };
  if (stats.views >= 2 || stats.uniqueVisitors >= 2) return { level: 'warm', label: '温意向', score };
  return { level: 'cold', label: '冷意向', score };
}

function linkToApi(row: schema.ShareLinkRow, stats: LinkStats) {
  const doc = parseDocSafe(row);
  const isHtml = doc?.__html === true;
  const isDrive = doc?.__drive === true;
  const isExternal = doc?.__external === true || row.docType === 'external_url';
  const heat = heatFor(row, stats);
  return {
    id: row.id,
    token: row.token,
    path: '/s/' + row.token,
    docType: row.docType,
    docId: row.docId,
    versionNo: row.versionNo,
    label: row.label,
    docNo: doc?.docNo ?? (isDrive ? 'DRIVE-' + doc?.fileId : isHtml ? 'DATASHEET' : isExternal ? 'EXTERNAL' : ''),
    versionLabel: doc?.versionLabel ?? (row.versionNo ? 'v' + row.versionNo : ''),
    customerName: doc?.customer?.name ?? (isDrive ? doc?.name ?? '' : ''),
    currency: doc?.currency ?? '',
    totalAmount: doc?.totals?.totalAmount ?? 0,
    language: doc?.language ?? 'en',
    templateCode: doc?.templateCode ?? 'classic',
    passwordProtected: Boolean(row.passwordHash),
    expiresAt: row.expiresAt,
    allowDownload: row.allowDownload,
    status: row.status,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    groupId: row.groupId,
    targetUrl: row.targetUrl,
    ogTitle: row.ogTitle,
    ogDescription: row.ogDescription,
    heat,
    stats,
  };
}

function getShareLink(db: AppDb, id: number): schema.ShareLinkRow | undefined {
  return db.select().from(schema.shareLinks).where(eq(schema.shareLinks.id, id)).get();
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 给公开分享页注入 OG / Twitter 分享卡片元信息（WhatsApp、LinkedIn、Telegram 等抓取首屏 head）。 */
function injectOgTags(html: string, link: schema.ShareLinkRow): string {
  const doc = parseDocSafe(link);
  const title = link.ogTitle || link.label || String(doc?.title ?? '') || DOC_TYPE_NOTIFY_LABELS[link.docType] || '安全分享';
  const description = link.ogDescription || '通过安全短链分享的商业资料，受访问控制与浏览追踪保护。';
  const path = '/s/' + link.token;
  const tags = [
    '<meta property="og:title" content="' + escapeHtmlAttr(title) + '" />',
    '<meta property="og:description" content="' + escapeHtmlAttr(description) + '" />',
    '<meta property="og:type" content="website" />',
    '<meta property="og:url" content="' + escapeHtmlAttr(path) + '" />',
    '<meta name="twitter:card" content="summary" />',
    '<meta name="twitter:title" content="' + escapeHtmlAttr(title) + '" />',
    '<meta name="twitter:description" content="' + escapeHtmlAttr(description) + '" />',
  ].join('');
  return html.includes('</head>') ? html.replace('</head>', tags + '</head>') : html;
}

function renderExternalPreviewPage(link: schema.ShareLinkRow, url: string): string {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>' + escapeHtmlAttr(link.label || '外部链接') + '</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#edf1fa;color:#1e293b;font-family:"Segoe UI","Microsoft YaHei",Arial,sans-serif}.card{width:min(520px,calc(100% - 32px));padding:30px;border-radius:20px;background:#fff;box-shadow:0 20px 50px rgba(30,64,175,.12);text-align:center}h1{font-size:18px;margin:0 0 8px}p{font-size:13px;color:#64748b;line-height:1.7;word-break:break-all}.btn{display:inline-flex;align-items:center;justify-content:center;height:42px;padding:0 22px;border-radius:11px;background:#2563eb;color:#fff;text-decoration:none;font-weight:600;font-size:13px}</style></head><body><div class="card"><h1>' + escapeHtmlAttr(link.label || '外部链接') + '</h1><p>' + escapeHtmlAttr(url) + '</p><p>只读预览 · 公开访问时跳转到此地址</p><a class="btn" href="' + escapeHtmlAttr(url) + '" rel="noreferrer">打开目标地址</a></div></body></html>';
}

/** 渲染分享落地页；preview=true 用于已登录内部只读预览，不校验密码、不计买家统计。 */
function renderSharePage(c: Context<AppEnv>, db: AppDb, link: schema.ShareLinkRow, sessionSecret: string, preview: boolean): Response {
  const doc = parseDocSafe(link);
  if (!doc) return publicHtml(c, renderNeutralPage());
  if (!preview) trackEvent(db, c, link.id, 'view', sessionSecret);
  if (doc.__external === true || link.docType === 'external_url') {
    const url = String(doc.url ?? link.targetUrl ?? '');
    if (!/^https?:\/\//i.test(url)) return publicHtml(c, renderNeutralPage());
    if (preview) return publicHtml(c, injectOgTags(renderExternalPreviewPage(link, url), link));
    return c.redirect(url, 302);
  }
  let html: string;
  if (doc.__drive === true) html = renderDriveAssetPage(link.label || String(doc.name ?? '文件'), link.token, link.allowDownload);
  else if (doc.__html === true) html = link.docType === 'datasheet' ? renderPublicDatasheetPage(doc, link) : String(doc.html ?? renderNeutralPage());
  else html = renderPublicDocumentPage(doc as unknown as DocumentSnapshot, link);
  return publicHtml(c, injectOgTags(html, link));
}

export function registerShareRoutes(app: Hono<AppEnv>, db: AppDb, sessionSecret: string): void {
  const unlockFailures = new SlidingWindowLimiter(8, 10 * 60 * 1000);
  // =========================================================================
  // 公开访问路由（/s/:token）
  // =========================================================================
  app.get('/s/:token/pdf', async (c) => {
    const link = db.select().from(schema.shareLinks).where(eq(schema.shareLinks.token, c.req.param('token'))).get();
    if (!link || linkUnavailable(link)) return publicHtml(c, renderNeutralPage());
    if (link.passwordHash && !hasAccess(c, link, sessionSecret)) {
      return c.redirect('/s/' + link.token, 303);
    }
    if (!link.allowDownload) return publicHtml(c, renderDisabledDownloadPage(), 403);
    const doc = parseDocSafe(link);
    if (!doc) return publicHtml(c, renderNeutralPage());
    try {
      if (doc.__external === true || link.docType === 'external_url') {
        const url = String(doc.url ?? link.targetUrl ?? '');
        if (!/^https?:\/\//i.test(url)) return publicHtml(c, renderNeutralPage());
        trackEvent(db, c, link.id, 'download', sessionSecret);
        return c.redirect(url, 302);
      }
      if (doc.__drive === true) {
        const storedName = String(doc.storedName ?? '');
        if (!storedName || path.basename(storedName) !== storedName) return publicHtml(c, renderNeutralPage());
        const extRaw = path.extname(storedName).toLowerCase();
        const ext = /^\.[a-z0-9]{1,10}$/.test(extRaw) ? extRaw : '';
        const filePath = path.join(UPLOAD_DIR, storedName);
        if (!fs.existsSync(filePath)) return publicHtml(c, renderNeutralPage());
        trackEvent(db, c, link.id, 'download', sessionSecret);
        publicHeaders(c);
        return c.body(new Uint8Array(fs.readFileSync(filePath)), 200, {
          'Content-Type': String(doc.mimeType || 'application/octet-stream'),
          'Content-Disposition': 'attachment; filename="asset-' + Number(doc.fileId || 0) + ext + '"',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Robots-Tag': 'noindex, nofollow',
        });
      }
      if (doc.__html === true) {
        const pdf = await htmlToPdf(String(doc.html ?? ''));
        trackEvent(db, c, link.id, 'download', sessionSecret);
        publicHeaders(c);
        return c.body(new Uint8Array(pdf), 200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="datasheet.pdf"',
          'Cache-Control': 'no-store',
          'X-Robots-Tag': 'noindex, nofollow',
        });
      }
      const pdf = await htmlToPdf(renderDocumentHtml(doc as unknown as DocumentSnapshot));
      trackEvent(db, c, link.id, 'download', sessionSecret);
      publicHeaders(c);
      return c.body(new Uint8Array(pdf), 200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="' + doc.docNo.replace(/[^A-Za-z0-9._-]/g, '_') + '.pdf"',
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
      });
    } catch (error) {
      console.error('[qw-server] public share PDF failed:', error);
      return publicHtml(c, renderNeutralPage(), 403);
    }
  });

  app.post('/s/:token/unlock', async (c) => {
    const link = db.select().from(schema.shareLinks).where(eq(schema.shareLinks.token, c.req.param('token'))).get();
    if (!link || linkUnavailable(link)) return publicHtml(c, renderNeutralPage());
    if (!link.passwordHash) return c.redirect('/s/' + link.token, 303);
    const limitKey = link.id + '|' + clientIp(c);
    const decision = unlockFailures.check(limitKey);
    if (!decision.allowed) {
      c.header('Retry-After', String(decision.retryAfterSec));
      return publicHtml(c, renderPasswordPage(link, '尝试过于频繁，请稍后再试 / Too many attempts. Please try again later.'), 429);
    }
    let password = '';
    try {
      const body = await c.req.parseBody();
      password = typeof body.password === 'string' ? body.password : '';
    } catch {
      password = '';
    }
    if (!verifyPassword(password, link.passwordHash)) {
      unlockFailures.hit(limitKey);
      return publicHtml(c, renderPasswordPage(link, '密码不正确，请重试 / Incorrect password.'), 401);
    }
    unlockFailures.reset(limitKey);
    setCookie(c, ACCESS_COOKIE, accessValue(link, sessionSecret), {
      httpOnly: true,
      sameSite: 'Lax',
      secure: isHttpsRequest(c),
      path: '/s',
      maxAge: 12 * 60 * 60,
    });
    return c.redirect('/s/' + link.token, 303);
  });

  app.get('/s/:token', (c) => {
    const link = db.select().from(schema.shareLinks).where(eq(schema.shareLinks.token, c.req.param('token'))).get();
    if (!link || linkUnavailable(link)) return publicHtml(c, renderNeutralPage());
    if (link.passwordHash && !hasAccess(c, link, sessionSecret)) {
      return publicHtml(c, renderPasswordPage(link, null));
    }
    return renderSharePage(c, db, link, sessionSecret, false);
  });

  // 管理员只读预览：内部登录会话会被统计逻辑过滤，且不校验访问密码、不写入买家统计。
  app.get('/api/share-links/:id/preview', (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '短链 ID 不合法');
    const link = getShareLink(db, id);
    if (!link || !canAccessOwner(db, c.get('user'), link.createdBy)) return fail(c, 404, 'NOT_FOUND', '分享链接不存在');
    if (linkUnavailable(link)) return publicHtml(c, renderNeutralPage());
    return renderSharePage(c, db, link, sessionSecret, true);
  });

  // =========================================================================
  // 管理端 API（管理员）
  // =========================================================================
  app.get('/api/share-links', (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const statsMap = statsByLink(db);
    const allRows = db.select().from(schema.shareLinks).orderBy(desc(schema.shareLinks.createdAt), desc(schema.shareLinks.id)).all();
    const scopeIds = getScopedOwnerIds(db, c.get('user'));
    const rows = scopeIds === null ? allRows : allRows.filter((row) => row.createdBy !== null && scopeIds.includes(row.createdBy));
    return c.json({ shareLinks: rows.map((row) => linkToApi(row, statsMap.get(row.id) ?? { ...EMPTY_STATS })) });
  });

  app.get('/api/share-links/candidates', (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const quoteRows = db.select().from(schema.quotes).all();
    const quoteMap = new Map(quoteRows.map((q) => [q.id, q]));
    const user = c.get('user');
    const versionRows = db
      .select()
      .from(schema.quoteVersions)
      .orderBy(desc(schema.quoteVersions.createdAt), desc(schema.quoteVersions.versionNo))
      .all();
    const candidates: Record<string, unknown>[] = [];
    for (const row of versionRows) {
      let doc: DocumentSnapshot;
      try {
        doc = parseVersionSnapshot(row.snapshotJson).doc;
      } catch {
        continue;
      }
      const quote = quoteMap.get(row.quoteId);
      if (!canAccessOwner(db, user, quote?.ownerId ?? null)) continue;
      candidates.push({
        key: 'quotation:' + row.quoteId + ':' + row.versionNo,
        docType: 'quotation',
        docId: row.quoteId,
        versionNo: row.versionNo,
        docNo: doc.docNo,
        versionLabel: 'v' + row.versionNo,
        title: quote?.title ?? '',
        customerName: doc.customer?.name ?? '',
        currency: doc.currency,
        totalAmount: doc.totals.totalAmount,
        language: doc.language,
        templateCode: doc.templateCode,
        createdAt: row.createdAt,
      });
    }
    const piRows = db
      .select()
      .from(schema.proformaInvoices)
      .orderBy(desc(schema.proformaInvoices.issuedAt), desc(schema.proformaInvoices.id))
      .all();
    for (const pi of piRows) {
      if (pi.status === 'cancelled') continue;
      const quote = quoteMap.get(pi.quoteId);
      if (!canAccessOwner(db, user, quote?.ownerId ?? null)) continue;
      candidates.push({
        key: 'pi:' + pi.id,
        docType: 'proforma_invoice',
        docId: pi.id,
        docNo: pi.piNo,
        versionLabel: (quote?.quoteNo ?? '') + ' v' + pi.versionNo,
        title: pi.customerName,
        customerName: pi.customerName,
        currency: pi.currency,
        totalAmount: pi.totalAmount,
        language: pi.language,
        templateCode: pi.templateCode,
        createdAt: pi.issuedAt,
      });
    }
    candidates.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const driveAssets = db.select().from(schema.driveFiles).orderBy(desc(schema.driveFiles.createdAt)).all()
      .filter((f) => f.space === 'public' && !f.deletedAt)
      .map((f) => ({ id: f.id, name: f.name, sizeBytes: f.sizeBytes, mimeType: f.mimeType }));
    return c.json({ candidates, driveAssets });
  });

  app.post('/api/share-links', async (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, createShareSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;

    let doc: Record<string, any>;
    let label = '';
    let targetUrl: string | null = null;
    let docId = data.docId;
    const actor = c.get('user');
    if (data.groupId !== undefined && data.groupId !== null) {
      const group = db.select({ id: schema.shareGroups.id }).from(schema.shareGroups).where(eq(schema.shareGroups.id, data.groupId)).get();
      if (!group) return fail(c, 404, 'GROUP_NOT_FOUND', '短链分组不存在');
    }
    if (data.docType === 'external_url') {
      if (!data.targetUrl || !/^https?:\/\//i.test(data.targetUrl)) return fail(c, 400, 'INVALID_URL', '外部链接需以 http:// 或 https:// 开头');
      let finalUrl = data.targetUrl;
      try {
        const u = new URL(data.targetUrl);
        if (data.utm) {
          for (const key of ['source', 'medium', 'campaign', 'term', 'content'] as const) {
            const value = data.utm[key]?.trim();
            if (value) u.searchParams.set('utm_' + key, value);
          }
        }
        finalUrl = u.toString();
      } catch {
        return fail(c, 400, 'INVALID_URL', '外部链接格式不正确');
      }
      targetUrl = finalUrl;
      docId = 0;
      doc = { __external: true, url: targetUrl, utm: data.utm ?? null };
      label = data.title || targetUrl;
    } else if (data.docType === 'drive_asset') {
      const file = db.select().from(schema.driveFiles).where(eq(schema.driveFiles.id, data.docId)).get();
      if (!file || file.space !== 'public' || file.deletedAt) return fail(c, 404, 'DOCUMENT_NOT_FOUND', '可分享的公共空间文件不存在');
      doc = { __drive: true, fileId: file.id, name: file.name, storedName: file.storedName, mimeType: file.mimeType, sizeBytes: file.sizeBytes };
      label = data.title || file.name;
    } else if (data.docType === 'datasheet') {
      if (!data.productIds || data.productIds.length === 0) return fail(c, 400, 'EMPTY_DATASHEET', '请先选择产品再生成规格书短链');
      const html = buildDatasheetHtml(db, {
        ids: data.productIds,
        lang: data.language,
        brand: data.brand,
        paper: data.paper,
        title: data.title || undefined,
        gallery: data.gallery,
      });
      doc = {
        __html: true,
        title: data.title || '产品技术规格书',
        html,
        productCount: data.productIds.length,
        paper: data.paper ?? 'A4',
      };
      docId = 0;
      label = data.title || '产品技术规格书';
    } else if (data.docType === 'quotation') {
      const quoteRow = db.select({ ownerId: schema.quotes.ownerId }).from(schema.quotes).where(eq(schema.quotes.id, data.docId)).get();
      if (!quoteRow || !canAccessOwner(db, actor, quoteRow.ownerId)) return fail(c, 404, 'DOCUMENT_NOT_FOUND', '可分享的报价版本不存在：请先把草稿生成正式版本并标记已发送');
      const versionRow = data.versionNo
        ? getVersionRow(db, data.docId, data.versionNo)
        : getLatestVersionRow(db, data.docId);
      if (!versionRow) {
        return fail(c, 404, 'DOCUMENT_NOT_FOUND', '可分享的报价版本不存在：请先把草稿生成正式版本并标记已发送');
      }
      try {
        doc = parseVersionSnapshot(versionRow.snapshotJson).doc;
      } catch {
        return fail(c, 500, 'SNAPSHOT_CORRUPT', '报价版本快照损坏');
      }
      label = (doc.customer?.name ? doc.customer.name + ' · ' : '') + doc.docNo + ' ' + doc.versionLabel;
    } else {
      const pi = db.select().from(schema.proformaInvoices).where(eq(schema.proformaInvoices.id, data.docId)).get();
      if (!pi) return fail(c, 404, 'DOCUMENT_NOT_FOUND', '形式发票不存在');
      const quoteRow = db.select({ ownerId: schema.quotes.ownerId }).from(schema.quotes).where(eq(schema.quotes.id, pi.quoteId)).get();
      if (!canAccessOwner(db, actor, quoteRow?.ownerId ?? null)) return fail(c, 404, 'DOCUMENT_NOT_FOUND', '形式发票不存在');
      if (pi.status === 'cancelled') return fail(c, 409, 'PI_CANCELLED', '该 PI 已作废，不能生成分享链接');
      try {
        doc = JSON.parse(pi.snapshotJson) as DocumentSnapshot;
      } catch {
        return fail(c, 500, 'SNAPSHOT_CORRUPT', 'PI 快照损坏');
      }
      label = pi.piNo + (pi.customerName ? ' · ' + pi.customerName : '');
    }

    let expiresAt: string | null = null;
    if (data.expiresAt && data.expiresAt.trim() !== '') {
      const d = new Date(data.expiresAt);
      if (Number.isNaN(d.getTime())) return fail(c, 400, 'INVALID_EXPIRY', '有效期时间格式不正确');
      if (d.getTime() <= Date.now()) return fail(c, 400, 'INVALID_EXPIRY', '有效期必须晚于当前时间');
      expiresAt = d.toISOString();
    }

    let passwordHash: string | null = null;
    if (data.password && data.password.length > 0) {
      if (data.password.length < 4) return fail(c, 400, 'INVALID_PASSWORD', '访问密码至少 4 位');
      passwordHash = hashPassword(data.password);
    }

    const token = randomBytes(24).toString('base64url');
    const now = nowIso();
    const inserted = db
      .insert(schema.shareLinks)
      .values({
        token,
        docType: data.docType,
        docId,
        versionNo: data.docType === 'quotation' ? (data.versionNo ?? 1) : null,
        label,
        snapshotJson: JSON.stringify(doc),
        passwordHash,
        expiresAt,
        allowDownload: data.allowDownload,
        status: 'active',
        createdBy: c.get('user').id,
        createdAt: now,
        revokedAt: null,
        groupId: data.groupId ?? null,
        targetUrl,
        ogTitle: data.ogTitle,
        ogDescription: data.ogDescription,
      })
      .returning()
      .get();
    writeAudit(db, c.get('user').id, 'SHARE_CREATE', 'share_link', inserted.id, {
      docType: data.docType,
      docId,
      label,
      passwordProtected: Boolean(passwordHash),
      allowDownload: data.allowDownload,
    });
    return c.json({ shareLink: linkToApi(inserted, { ...EMPTY_STATS }) }, 201);
  });

  app.get('/api/share-groups', (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const groups = db.select().from(schema.shareGroups).orderBy(schema.shareGroups.sortOrder, schema.shareGroups.id).all();
    return c.json({ groups });
  });

  app.post('/api/share-groups', async (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, z.object({ name: z.string().trim().min(1).max(80), description: z.string().trim().max(300).optional().default(''), sortOrder: z.number().int().min(0).max(9999).optional().default(0) }));
    if (!parsed.ok) return parsed.response;
    const row = db.insert(schema.shareGroups).values({ ...parsed.data, createdAt: nowIso() }).returning().get();
    return c.json({ group: row }, 201);
  });

  app.put('/api/share-groups/:id', async (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '分组 ID 不合法');
    const existing = db.select().from(schema.shareGroups).where(eq(schema.shareGroups.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '分组不存在');
    const parsed = await parseBody(c, z.object({ name: z.string().trim().min(1).max(80), description: z.string().trim().max(300).optional().default(''), sortOrder: z.number().int().min(0).max(9999).optional().default(0) }));
    if (!parsed.ok) return parsed.response;
    const row = db.update(schema.shareGroups).set(parsed.data).where(eq(schema.shareGroups.id, id)).returning().get();
    return c.json({ group: row });
  });

  app.delete('/api/share-groups/:id', (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '分组 ID 不合法');
    const existing = db.select().from(schema.shareGroups).where(eq(schema.shareGroups.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '分组不存在');
    db.update(schema.shareLinks).set({ groupId: null }).where(eq(schema.shareLinks.groupId, id)).run();
    db.delete(schema.shareGroups).where(eq(schema.shareGroups.id, id)).run();
    return c.json({ ok: true });
  });

  app.post('/api/share-links/:id/pause', (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '短链 ID 不合法');
    const row = getShareLink(db, id);
    if (!row || !canAccessOwner(db, c.get('user'), row.createdBy)) return fail(c, 404, 'NOT_FOUND', '分享链接不存在');
    if (row.status !== 'active') return fail(c, 409, 'INVALID_STATUS', '仅生效中的链接可以暂停');
    const updated = db.update(schema.shareLinks).set({ status: 'paused' }).where(eq(schema.shareLinks.id, id)).returning().get();
    return c.json({ shareLink: linkToApi(updated, statsByLink(db).get(id) ?? { ...EMPTY_STATS }) });
  });

  app.post('/api/share-links/:id/resume', (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '短链 ID 不合法');
    const row = getShareLink(db, id);
    if (!row || !canAccessOwner(db, c.get('user'), row.createdBy)) return fail(c, 404, 'NOT_FOUND', '分享链接不存在');
    if (row.status !== 'paused') return fail(c, 409, 'INVALID_STATUS', '仅已暂停的链接可以恢复');
    const updated = db.update(schema.shareLinks).set({ status: 'active' }).where(eq(schema.shareLinks.id, id)).returning().get();
    return c.json({ shareLink: linkToApi(updated, statsByLink(db).get(id) ?? { ...EMPTY_STATS }) });
  });

  app.post('/api/share-links/:id/revoke', (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '短链 ID 不合法');
    const row = getShareLink(db, id);
    if (!row || !canAccessOwner(db, c.get('user'), row.createdBy)) return fail(c, 404, 'NOT_FOUND', '分享链接不存在');
    if (row.status === 'revoked') return fail(c, 409, 'INVALID_STATUS', '该链接已撤回');
    const updated = db
      .update(schema.shareLinks)
      .set({ status: 'revoked', revokedAt: nowIso() })
      .where(eq(schema.shareLinks.id, id))
      .returning()
      .get();
    writeAudit(db, c.get('user').id, 'SHARE_REVOKE', 'share_link', id, { label: row.label });
    return c.json({ shareLink: linkToApi(updated, statsByLink(db).get(id) ?? { ...EMPTY_STATS }) });
  });

  app.delete('/api/share-links/:id', (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '短链 ID 不合法');
    const row = getShareLink(db, id);
    if (!row || !canAccessOwner(db, c.get('user'), row.createdBy)) return fail(c, 404, 'NOT_FOUND', '分享链接不存在');
    db.delete(schema.shareLinks).where(eq(schema.shareLinks.id, id)).run();
    return c.json({ ok: true });
  });

  app.post('/api/share-links/:id/expire', (c) => {
    const forbidden = requirePermission(c, 'share.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '短链 ID 不合法');
    const row = getShareLink(db, id);
    if (!row || !canAccessOwner(db, c.get('user'), row.createdBy)) return fail(c, 404, 'NOT_FOUND', '分享链接不存在');
    if (row.status === 'revoked') return fail(c, 409, 'INVALID_STATUS', '该链接已撤回');
    const updated = db.update(schema.shareLinks).set({ status: 'active', expiresAt: nowIso() }).where(eq(schema.shareLinks.id, id)).returning().get();
    writeAudit(db, c.get('user').id, 'SHARE_EXPIRE', 'share_link', id, { label: row.label });
    return c.json({ shareLink: linkToApi(updated, statsByLink(db).get(id) ?? { ...EMPTY_STATS }) });
  });
}
