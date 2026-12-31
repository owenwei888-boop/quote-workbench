import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { shareLinks } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { closePdfBrowser } from '../src/documents/pdf.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;

function todayQuoteNo(seq: string): string {
  const d = new Date();
  return `QW-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${seq}`;
}

const BUYER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 BuyerBrowser/126.0';
const BOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const FORBIDDEN = ['采购底价', '预估总成本', '预估总利润', '成本加成率', '毛利率', '内部毛利测算', 'unitCost', 'markupPct'];

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db;
  sqlite = opened.sqlite;
  runMigrations(db);
  seedContainers(db);
  seedDemoData(db);
  seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
});

afterAll(async () => {
  await closePdfBrowser();
  sqlite.close();
});

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return firstCookie(res, 'qw_session');
}

function getSetCookies(res: Response): string[] {
  const headers = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function firstCookie(res: Response, name: string): string {
  const raw = getSetCookies(res).find((c) => c.startsWith(name + '='));
  return raw ? raw.split(';')[0]! : '';
}

function req(
  cookie: string | null,
  path: string,
  init: { method?: string; body?: unknown; form?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (cookie) headers.Cookie = cookie;
  let payload: string | undefined;
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(init.body);
  }
  if (init.form !== undefined) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    payload = init.form;
  }
  return Promise.resolve(
    app.request(path, { method: init.method ?? 'GET', headers, ...(payload !== undefined ? { body: payload } : {}) }),
  );
}

function assertNoForbidden(text: string): void {
  for (const key of FORBIDDEN) expect(text.includes(key), '不应包含：' + key).toBe(false);
}

async function getLinks(): Promise<{ id: number; token: string; path: string; status: string; stats: Record<string, number | string | null>; passwordProtected: boolean; allowDownload: boolean; docType: string }[]> {
  const res = await req(adminCookie, '/api/share-links');
  expect(res.status).toBe(200);
  return ((await res.json()) as { shareLinks: never[] }).shareLinks;
}

describe('安全分享短链（报价版本 / PI）', () => {
  it('权限与候选：sales 不能管理短链；仅已发送版本 / 有效 PI 可分享', async () => {
    expect((await req(salesCookie, '/api/share-links')).status).toBe(403);
    expect((await req(salesCookie, '/api/share-links', { method: 'POST', body: {} })).status).toBe(403);

    // 初始只有草稿 → 没有可分享候选
    const before = (await (await req(adminCookie, '/api/share-links/candidates')).json()) as { candidates: unknown[] };
    expect(before.candidates).toEqual([]);

    // 草稿不能直接生成分享链接
    const draftShare = await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'quotation', docId: 2, versionNo: 1 } });
    expect(draftShare.status).toBe(404);
    expect(((await draftShare.json()) as { error: string }).error).toBe('DOCUMENT_NOT_FOUND');

    // 发出正式版本 v1
    const issued = await req(adminCookie, '/api/quotes/2/issue-version', { method: 'POST', body: { language: 'en', templateCode: 'modern' } });
    expect(issued.status).toBe(201);
    const candidates = (await (await req(adminCookie, '/api/share-links/candidates')).json()) as {
      candidates: { key: string; docType: string; docId: number; docNo: string }[];
    };
    expect(candidates.candidates).toHaveLength(1);
    expect(candidates.candidates[0]).toMatchObject({ key: 'quotation:2:1', docType: 'quotation', docId: 2, docNo: todayQuoteNo('002') });
  });

  it('密码保护 → 解锁 → 文档渲染 → 统计过滤内部预览与爬虫 → PDF 下载计数', async () => {
    const future = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    const created = await req(adminCookie, '/api/share-links', {
      method: 'POST',
      body: { docType: 'quotation', docId: 2, versionNo: 1, password: 'open123', allowDownload: true, expiresAt: future },
    });
    expect(created.status).toBe(201);
    const link = ((await created.json()) as { shareLink: { id: number; token: string; path: string; passwordProtected: boolean; status: string; allowDownload: boolean; stats: { views: number } } }).shareLink;
    expect(link.passwordProtected).toBe(true);
    expect(link.status).toBe('active');
    expect(link.allowDownload).toBe(true);
    expect(link.stats.views).toBe(0);
    expect(link.token.length).toBeGreaterThanOrEqual(24);
    expect(link.path).toBe('/s/' + link.token);

    // 未解锁：只看到密码页，不泄露文档内容
    const locked = await req(null, link.path, { headers: { 'User-Agent': BUYER_UA } });
    expect(locked.status).toBe(200);
    const lockedHtml = await locked.text();
    expect(lockedHtml).toContain('该文件受密码保护');
    expect(lockedHtml).toContain('name="password"');
    expect(lockedHtml).toContain('/s/' + link.token + '/unlock');
    expect(lockedHtml.includes('QUOTATION')).toBe(false);
    expect(lockedHtml.includes('Sunrise Irrigation')).toBe(false);
    expect(lockedHtml.includes('USD 2,315')).toBe(false);

    // 未解锁直接请求 PDF：跳回密码页
    const pdfLocked = await req(null, link.path + '/pdf', { headers: { 'User-Agent': BUYER_UA } });
    expect(pdfLocked.status).toBe(303);
    expect(pdfLocked.headers.get('location')).toBe(link.path);

    // 错误密码
    const wrong = await req(null, link.path + '/unlock', { method: 'POST', form: 'password=wrong-pass', headers: { 'User-Agent': BUYER_UA } });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain('密码不正确');

    // 正确密码 → 303 + 访问 Cookie
    const unlock = await req(null, link.path + '/unlock', { method: 'POST', form: 'password=open123', headers: { 'User-Agent': BUYER_UA } });
    expect(unlock.status).toBe(303);
    expect(unlock.headers.get('location')).toBe(link.path);
    const accessCookie = firstCookie(unlock, 'qw_share_access');
    expect(accessCookie).toContain('qw_share_access=');

    // 买家首次打开：渲染正式报价单 + 设置访客 Cookie + 计入 1 次浏览
    const view1 = await req(accessCookie, link.path, { headers: { 'User-Agent': BUYER_UA } });
    expect(view1.status).toBe(200);
    const html1 = await view1.text();
    for (const expected of ['QUOTATION', 'Sunrise Irrigation Ltd.', 'USD 2,315.00', 'public-bar', '下载 PDF', 'tpl-modern']) {
      expect(html1.includes(expected), '分享页缺少：' + expected).toBe(true);
    }
    assertNoForbidden(html1);
    const vidCookie = firstCookie(view1, 'qw_vid');
    expect(vidCookie).toContain('qw_vid=');
    const buyerJar = accessCookie + '; ' + vidCookie;

    // 同一访客第二次打开：views=2, unique=1
    const view2 = await req(buyerJar, link.path, { headers: { 'User-Agent': BUYER_UA } });
    expect(view2.status).toBe(200);
    expect((await view2.text()).includes('QUOTATION')).toBe(true);

    // 内部员工（带有效登录会话）访问：可看但不计数
    const internal = await req(accessCookie + '; ' + adminCookie, link.path, { headers: { 'User-Agent': BUYER_UA } });
    expect(internal.status).toBe(200);
    expect((await internal.text()).includes('QUOTATION')).toBe(true);

    // 爬虫访问：不计数
    const bot = await req(accessCookie, link.path, { headers: { 'User-Agent': BOT_UA } });
    expect(bot.status).toBe(200);

    let links = await getLinks();
    let current = links.find((l) => l.id === link.id)!;
    expect(current.stats).toMatchObject({ views: 2, uniqueVisitors: 1, downloads: 0 });
    expect(current.stats.lastViewedAt).toBeTruthy();

    // 下载 PDF：合法字节 + downloads=1；内部下载不计数
    const pdf = await req(buyerJar, link.path + '/pdf', { headers: { 'User-Agent': BUYER_UA } });
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type') ?? '').toContain('application/pdf');
    expect(pdf.headers.get('content-disposition') ?? '').toContain(todayQuoteNo('002') + '.pdf');
    const pdfBuf = Buffer.from(await pdf.arrayBuffer());
    expect(pdfBuf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfBuf.length).toBeGreaterThan(15000);
    const internalPdf = await req(accessCookie + '; ' + adminCookie, link.path + '/pdf', { headers: { 'User-Agent': BUYER_UA } });
    expect(internalPdf.status).toBe(200);

    links = await getLinks();
    current = links.find((l) => l.id === link.id)!;
    expect(current.stats).toMatchObject({ views: 2, uniqueVisitors: 1, downloads: 1 });
  }, 30000);

  it('生命周期：暂停 / 恢复 / 撤回 / 删除后公开页变为中性失效页；关闭下载时不提供 PDF', async () => {
    const links = await getLinks();
    const link = links.find((l) => l.docType === 'quotation' && l.passwordProtected)!;
    const accessCookie = '';
    // 直接通过公开页验证：需要重新解锁；用错误/无 Cookie 看到的都是中性/密码页，先测暂停后的中性页
    const paused = await req(adminCookie, '/api/share-links/' + link.id + '/pause', { method: 'POST' });
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as { shareLink: { status: string } }).shareLink.status).toBe('paused');
    const pausedPage = await req(null, link.path, { headers: { 'User-Agent': BUYER_UA } });
    expect(pausedPage.status).toBe(200);
    const pausedHtml = await pausedPage.text();
    expect(pausedHtml).toContain('链接已失效或暂不可用');
    expect(pausedHtml.includes('QUOTATION')).toBe(false);
    expect(pausedHtml.includes('Sunrise')).toBe(false);
    const pausedPdf = await req(null, link.path + '/pdf', { headers: { 'User-Agent': BUYER_UA } });
    expect(pausedPdf.headers.get('content-type') ?? '').toContain('text/html');
    expect(await pausedPdf.text()).toContain('链接已失效');

    const resumed = await req(adminCookie, '/api/share-links/' + link.id + '/resume', { method: 'POST' });
    expect(resumed.status).toBe(200);
    expect(((await resumed.json()) as { shareLink: { status: string } }).shareLink.status).toBe('active');
    // 恢复后回到密码页（未带访问 Cookie）
    expect(await (await req(null, link.path, { headers: { 'User-Agent': BUYER_UA } })).text()).toContain('该文件受密码保护');
    void accessCookie;

    const revoked = await req(adminCookie, '/api/share-links/' + link.id + '/revoke', { method: 'POST' });
    expect(revoked.status).toBe(200);
    const revokedBody = (await revoked.json()) as { shareLink: { status: string; revokedAt: string | null } };
    expect(revokedBody.shareLink.status).toBe('revoked');
    expect(revokedBody.shareLink.revokedAt).toBeTruthy();
    expect(await (await req(null, link.path, { headers: { 'User-Agent': BUYER_UA } })).text()).toContain('链接已失效');
    const resumeAgain = await req(adminCookie, '/api/share-links/' + link.id + '/resume', { method: 'POST' });
    expect(resumeAgain.status).toBe(409);
    expect((await req(adminCookie, '/api/share-links/' + link.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/share-links/' + link.id, { method: 'DELETE' })).status).toBe(404);

    // 不设密码但关闭下载
    const noDl = await req(adminCookie, '/api/share-links', {
      method: 'POST',
      body: { docType: 'quotation', docId: 2, versionNo: 1, allowDownload: false },
    });
    expect(noDl.status).toBe(201);
    const noDlLink = ((await noDl.json()) as { shareLink: { id: number; path: string; allowDownload: boolean } }).shareLink;
    expect(noDlLink.allowDownload).toBe(false);
    const open = await req(null, noDlLink.path, { headers: { 'User-Agent': BUYER_UA } });
    expect(open.status).toBe(200);
    const openHtml = await open.text();
    expect(openHtml).toContain('QUOTATION');
    expect(openHtml).toContain('不提供下载');
    const pdfDenied = await req(null, noDlLink.path + '/pdf', { headers: { 'User-Agent': BUYER_UA } });
    expect(pdfDenied.status).toBe(403);
    expect(await pdfDenied.text()).toContain('仅支持在线查看');
    expect((await req(adminCookie, '/api/share-links/' + noDlLink.id, { method: 'DELETE' })).status).toBe(200);
  });

  it('有效期：过期链接返回中性失效页；创建时拒绝过去时间与过短密码', async () => {
    const past = await req(adminCookie, '/api/share-links', {
      method: 'POST',
      body: { docType: 'quotation', docId: 2, versionNo: 1, expiresAt: '2020-01-01T00:00:00.000Z' },
    });
    expect(past.status).toBe(400);
    expect(((await past.json()) as { error: string }).error).toBe('INVALID_EXPIRY');
    const shortPw = await req(adminCookie, '/api/share-links', {
      method: 'POST',
      body: { docType: 'quotation', docId: 2, versionNo: 1, password: 'abc' },
    });
    expect(shortPw.status).toBe(400);
    expect(((await shortPw.json()) as { error: string }).error).toBe('INVALID_PASSWORD');
    const missing = await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'quotation', docId: 999, versionNo: 1 } });
    expect(missing.status).toBe(404);

    const created = await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'quotation', docId: 2, versionNo: 1 } });
    expect(created.status).toBe(201);
    const link = ((await created.json()) as { shareLink: { id: number; path: string } }).shareLink;
    db.update(shareLinks).set({ expiresAt: '2020-01-01T00:00:00.000Z' }).where(eq(shareLinks.id, link.id)).run();
    const page = await req(null, link.path, { headers: { 'User-Agent': BUYER_UA } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('链接已失效或暂不可用');
    expect(html.includes('QUOTATION')).toBe(false);
    // 过期链接可恢复吗？resume 仅对 paused 有效；active 但过期仍不可访问
    expect((await req(adminCookie, '/api/share-links/' + link.id, { method: 'DELETE' })).status).toBe(200);
  });

  it('PI 分享：可访问冻结快照；PI 作废后其分享链接自动撤回', async () => {
    const issuedPi = await req(adminCookie, '/api/quotes/2/proforma-invoices', { method: 'POST', body: { language: 'en', templateCode: 'modern' } });
    expect(issuedPi.status).toBe(201);
    const pi = ((await issuedPi.json()) as { pi: { id: number; piNo: string } }).pi;

    const candidates = (await (await req(adminCookie, '/api/share-links/candidates')).json()) as { candidates: { key: string; docType: string; docId: number }[] };
    expect(candidates.candidates.some((x) => x.key === 'pi:' + pi.id && x.docType === 'proforma_invoice')).toBe(true);

    const created = await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'proforma_invoice', docId: pi.id } });
    expect(created.status).toBe(201);
    const link = ((await created.json()) as { shareLink: { id: number; path: string; docNo: string; passwordProtected: boolean } }).shareLink;
    expect(link.docNo).toBe(pi.piNo);
    expect(link.passwordProtected).toBe(false);

    const page = await req(null, link.path, { headers: { 'User-Agent': BUYER_UA } });
    expect(page.status).toBe(200);
    const html = await page.text();
    for (const expected of ['PROFORMA INVOICE', pi.piNo, 'Sunrise Irrigation Ltd.', 'USD 2,315.00', 'public-bar']) {
      expect(html.includes(expected), 'PI 分享页缺少：' + expected).toBe(true);
    }
    assertNoForbidden(html);
    const pdf = await req(null, link.path + '/pdf', { headers: { 'User-Agent': BUYER_UA } });
    expect(pdf.status).toBe(200);
    const pdfBuf = Buffer.from(await pdf.arrayBuffer());
    expect(pdfBuf.subarray(0, 5).toString()).toBe('%PDF-');

    // 作废 PI → 分享链接自动撤回
    const cancelled = await req(adminCookie, '/api/proforma-invoices/' + pi.id + '/cancel', { method: 'POST', body: { reason: '客户取消订单' } });
    expect(cancelled.status).toBe(200);
    const afterCancel = await req(null, link.path, { headers: { 'User-Agent': BUYER_UA } });
    const afterHtml = await afterCancel.text();
    expect(afterHtml).toContain('链接已失效或暂不可用');
    expect(afterHtml.includes('PROFORMA INVOICE')).toBe(false);
    const links = await getLinks();
    expect(links.find((l) => l.id === link.id)!.status).toBe('revoked');
  }, 30000);

  it('密码页按 docType 显示准确文案；HTTPS 解锁 Cookie 带 Secure，HTTP 不带', async () => {
    const checkPasswordLink = async (body: Record<string, unknown>, expectedLabel: string) => {
      const created = await req(adminCookie, '/api/share-links', {
        method: 'POST',
        body: { ...body, password: 'open123' },
      });
      expect(created.status, JSON.stringify(body)).toBe(201);
      const link = ((await created.json()) as { shareLink: { id: number; token: string; path: string } }).shareLink;
      const locked = await req(null, link.path, { headers: { 'User-Agent': BUYER_UA } });
      expect(locked.status).toBe(200);
      const html = await locked.text();
      expect(html).toContain('该文件受密码保护');
      expect(html).toContain(expectedLabel);
      if (expectedLabel !== '商业报价单 · Quotation') expect(html).not.toContain('商业报价单 · Quotation');

      const httpsUnlock = await req(null, link.path + '/unlock', {
        method: 'POST',
        form: 'password=open123',
        headers: { 'User-Agent': BUYER_UA, 'X-Forwarded-Proto': 'https, http' },
      });
      expect(httpsUnlock.status).toBe(303);
      const secureCookie = getSetCookies(httpsUnlock).find((c) => c.startsWith('qw_share_access=')) ?? '';
      expect(secureCookie).toContain('qw_share_access=');
      expect(secureCookie).toMatch(/;\s*Secure/i);
      expect(secureCookie).toContain('HttpOnly');

      const httpUnlock = await req(null, link.path + '/unlock', {
        method: 'POST',
        form: 'password=open123',
        headers: { 'User-Agent': BUYER_UA },
      });
      expect(httpUnlock.status).toBe(303);
      const httpCookie = getSetCookies(httpUnlock).find((c) => c.startsWith('qw_share_access=')) ?? '';
      expect(httpCookie).toContain('qw_share_access=');
      expect(httpCookie).not.toMatch(/;\s*Secure/i);

      expect((await req(adminCookie, '/api/share-links/' + link.id, { method: 'DELETE' })).status).toBe(200);
      return link;
    };

    await checkPasswordLink({ docType: 'quotation', docId: 2, versionNo: 1 }, '商业报价单 · Quotation');

    const piRes = await req(adminCookie, '/api/quotes/2/proforma-invoices', {
      method: 'POST',
      body: { language: 'en', templateCode: 'modern' },
    });
    expect(piRes.status).toBe(201);
    const pi = ((await piRes.json()) as { pi: { id: number } }).pi;
    await checkPasswordLink({ docType: 'proforma_invoice', docId: pi.id }, '形式发票 PI · Proforma Invoice');
    expect((await req(adminCookie, '/api/proforma-invoices/' + pi.id + '/cancel', { method: 'POST', body: { reason: 'test cleanup' } })).status).toBe(200);

    await checkPasswordLink(
      { docType: 'datasheet', productIds: [1], language: 'en', brand: 'neutral', paper: 'A4' },
      '产品技术规格书 · Technical Datasheet',
    );

    const form = new FormData();
    form.set('space', 'public');
    form.set('file', new File(['share secret file'], 'v0222-drive-secret.txt', { type: 'text/plain' }));
    const uploadRes = await app.request('/api/drive/files', { method: 'POST', headers: { Cookie: adminCookie }, body: form });
    expect(uploadRes.status).toBe(201);
    const fileId = ((await uploadRes.json()) as { file: { id: number } }).file.id;
    await checkPasswordLink({ docType: 'drive_asset', docId: fileId }, '企业云盘文件 · Drive File');
    expect((await req(adminCookie, '/api/drive/files/' + fileId, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/files/' + fileId + '/purge', { method: 'DELETE' })).status).toBe(200);

    await checkPasswordLink(
      { docType: 'external_url', targetUrl: 'https://example.com/password-target', title: '外部资料' },
      '外部链接 · External Link',
    );
  }, 30000);
});
