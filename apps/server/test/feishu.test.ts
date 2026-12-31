import { createServer, type Server } from 'node:http';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { appSettings, customerFollowups } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { closePdfBrowser } from '../src/documents/pdf.js';
import { feishuSign, runDueFollowupReminders, shanghaiToday } from '../src/services/feishu.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;
let hookServer: Server;
let hookUrl = '';
const received: { body: Record<string, any>; headers: Record<string, string | string[] | undefined> }[] = [];
const createdFileIds: number[] = [];
const createdLinkIds: number[] = [];
const createdQuoteIds: number[] = [];
const BUYER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 BuyerBrowser/126.0';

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

  hookServer = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { received.push({ body: JSON.parse(raw) as Record<string, any>, headers: req.headers }); } catch { /* ignore */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, msg: 'success' }));
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  const address = hookServer.address();
  if (!address || typeof address === 'string') throw new Error('hook server did not bind');
  hookUrl = 'http://127.0.0.1:' + address.port + '/hook';
});

afterAll(async () => {
  for (const id of createdLinkIds) await req(adminCookie, '/api/share-links/' + id, { method: 'DELETE' });
  for (const id of createdFileIds) {
    await req(adminCookie, '/api/drive/files/' + id, { method: 'DELETE' });
    await req(adminCookie, '/api/drive/files/' + id + '/purge', { method: 'DELETE' });
  }
  for (const id of createdQuoteIds) await req(adminCookie, '/api/quotes/' + id, { method: 'DELETE' });
  await new Promise<void>((resolve) => hookServer.close(() => resolve()));
  await closePdfBrowser();
  sqlite.close();
});

beforeEach(() => { received.length = 0; });

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

function req(cookie: string | null, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(path, {
    method: init.method ?? 'GET', headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  }));
}

async function uploadPublic(name: string, content: string, type = 'text/plain'): Promise<{ id: number }> {
  const form = new FormData();
  form.set('space', 'public');
  form.set('file', new File([content], name, { type }));
  const res = await app.request('/api/drive/files', { method: 'POST', headers: { Cookie: adminCookie }, body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { file: { id: number } }).file;
}

function publicGet(path: string, ua: string): Promise<Response> {
  return Promise.resolve(app.request(path, { headers: { 'User-Agent': ua } }));
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('等待飞书回调超时，已收到 ' + received.length + ' 条');
}

async function saveConfig(overrides: Record<string, unknown> = {}): Promise<void> {
  const res = await req(adminCookie, '/api/integrations/feishu', {
    method: 'PUT',
    body: {
      enabled: true,
      webhookUrl: hookUrl,
      secret: 'test-secret',
      publicBaseUrl: 'https://quote.example.com',
      events: { quote_version: true, approval_submit: true, approval_decide: true, shortlink_first: true, shortlink_hot: true, followup_due: true },
      ...overrides,
    },
  });
  expect(res.status).toBe(200);
}

describe('飞书群机器人联动', () => {
  it('配置权限、地址校验、签名发送与测试消息', async () => {
    expect((await req(salesCookie, '/api/integrations/feishu')).status).toBe(403);
    expect((await req(salesCookie, '/api/integrations/feishu', { method: 'PUT', body: {} })).status).toBe(403);
    expect((await req(adminCookie, '/api/integrations/feishu/test', { method: 'POST' })).status).toBe(400);

    const bad = await req(adminCookie, '/api/integrations/feishu', { method: 'PUT', body: { enabled: true, webhookUrl: 'http://example.com/hook' } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe('INVALID_WEBHOOK');

    await saveConfig();
    const cfgRes = await req(adminCookie, '/api/integrations/feishu');
    const cfgRaw = await cfgRes.text();
    expect(cfgRaw).not.toContain('test-secret');
    const cfg = JSON.parse(cfgRaw) as { config: { enabled: boolean; hasWebhookUrl: boolean; webhookUrlMask: string; webhookUrl?: string; hasSecret: boolean; secretMask: string; secret?: string; events: Record<string, boolean> } };
    expect(cfg.config.enabled).toBe(true);
    expect(cfg.config.hasWebhookUrl).toBe(true);
    expect(cfg.config.webhookUrl).toBeUndefined();
    expect(cfg.config.webhookUrlMask).toBe('****' + hookUrl.slice(-4));
    expect(cfgRaw).not.toContain(hookUrl);
    expect(cfg.config.hasSecret).toBe(true);
    expect(cfg.config.secretMask).toBe('****cret');
    expect(cfg.config.secret).toBeUndefined();
    expect(cfg.config.events.followup_due).toBe(true);

    const tested = await req(adminCookie, '/api/integrations/feishu/test', { method: 'POST' });
    expect(tested.status).toBe(200);
    const payload = await waitFor(() => received[0]?.body);
    expect(payload.msg_type).toBe('interactive');
    expect(payload.card.header.title.content).toContain('飞书机器人连接成功');
    expect(payload.timestamp).toBeTruthy();
    expect(payload.sign).toBe(feishuSign('test-secret', String(payload.timestamp)));
  });

  it('签名密钥不回显；PUT 留空保留、非空覆盖、clearSecret 清空', async () => {
    const getConfig = async () => {
      const res = await req(adminCookie, '/api/integrations/feishu');
      expect(res.status).toBe(200);
      const raw = await res.text();
      return { raw, body: JSON.parse(raw) as { config: { hasSecret: boolean; secret?: string } } };
    };

    await saveConfig({ secret: 'secret-one' });
    let current = await getConfig();
    expect(current.raw).not.toContain('secret-one');
    expect(current.body.config.hasSecret).toBe(true);
    expect(current.body.config.secret).toBeUndefined();

    // 留空保存：保持既有 secret（验签仍用 secret-one）
    await saveConfig({ secret: '' });
    current = await getConfig();
    expect(current.body.config.hasSecret).toBe(true);
    expect((await req(adminCookie, '/api/integrations/feishu/test', { method: 'POST' })).status).toBe(200);
    const preserved = await waitFor(() => received[0]?.body);
    expect(preserved.sign).toBe(feishuSign('secret-one', String(preserved.timestamp)));

    // 非空覆盖：验签改用 secret-two
    received.length = 0;
    await saveConfig({ secret: 'secret-two' });
    current = await getConfig();
    expect(current.raw).not.toContain('secret-two');
    expect(current.body.config.hasSecret).toBe(true);
    expect((await req(adminCookie, '/api/integrations/feishu/test', { method: 'POST' })).status).toBe(200);
    const overridden = await waitFor(() => received[0]?.body);
    expect(overridden.sign).toBe(feishuSign('secret-two', String(overridden.timestamp)));

    // clearSecret:true 清空；后续发送不带签名
    received.length = 0;
    await saveConfig({ secret: '', clearSecret: true });
    current = await getConfig();
    expect(current.raw).not.toContain('secret-two');
    expect(current.body.config.hasSecret).toBe(false);
    expect((await req(adminCookie, '/api/integrations/feishu/test', { method: 'POST' })).status).toBe(200);
    const cleared = await waitFor(() => received[0]?.body);
    expect(cleared.sign).toBeUndefined();
  });

  it('飞书凭据加密存库、兼容历史明文与留空保留 / 显式清空', async () => {
    // 模拟升级前直接写入的旧明文配置
    for (const [key, value] of [['feishu_enabled', 'true'], ['feishu_webhook_url', hookUrl], ['feishu_secret', 'legacy-plain-secret']] as const) {
      db.insert(appSettings).values({ key, value }).onConflictDoUpdate({ target: appSettings.key, set: { value } }).run();
    }
    const getConfig = async () => {
      const res = await req(adminCookie, '/api/integrations/feishu');
      expect(res.status).toBe(200);
      const raw = await res.text();
      return { raw, body: JSON.parse(raw) as { config: { hasWebhookUrl: boolean; hasSecret: boolean; webhookUrlMask: string; secretMask: string } } };
    };
    let current = await getConfig();
    expect(current.raw).not.toContain(hookUrl);
    expect(current.raw).not.toContain('legacy-plain-secret');
    expect(current.body.config).toMatchObject({ hasWebhookUrl: true, hasSecret: true });

    // 旧明文仍可发送通知（验签使用旧密钥）
    received.length = 0;
    expect((await req(adminCookie, '/api/integrations/feishu/test', { method: 'POST' })).status).toBe(200);
    const legacyPayload = await waitFor(() => received[0]?.body);
    expect(legacyPayload.sign).toBe(feishuSign('legacy-plain-secret', String(legacyPayload.timestamp)));

    // 保存后落库为密文，且接口仍只返回掩码
    await saveConfig({ webhookUrl: hookUrl, secret: 'legacy-plain-secret' });
    current = await getConfig();
    expect(current.raw).not.toContain(hookUrl);
    expect(current.raw).not.toContain('legacy-plain-secret');
    const rows = db.select().from(appSettings).all().filter((row) => row.key === 'feishu_webhook_url' || row.key === 'feishu_secret');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.value.startsWith('qwenc:v1:')).toBe(true);
      expect(row.value).not.toContain(hookUrl);
      expect(row.value).not.toContain('legacy-plain-secret');
    }

    // 留空保留原值
    await saveConfig({ webhookUrl: '', secret: '' });
    current = await getConfig();
    expect(current.body.config).toMatchObject({ hasWebhookUrl: true, hasSecret: true });
    expect((await req(adminCookie, '/api/integrations/feishu/test', { method: 'POST' })).status).toBe(200);

    // 显式清空 Webhook 与密钥
    await saveConfig({ webhookUrl: '', secret: '', clearSecret: true, clearWebhookUrl: true });
    current = await getConfig();
    expect(current.body.config).toMatchObject({ hasWebhookUrl: false, hasSecret: false });
    expect((await req(adminCookie, '/api/integrations/feishu/test', { method: 'POST' })).status).toBe(400);
  });

  it('短链首次访问与热意向各提醒一次，并拼接工作台域名', async () => {
    await saveConfig();
    const file = await uploadPublic('飞书短链资料.txt', 'feishu drive asset');
    createdFileIds.push(file.id);
    const created = await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'drive_asset', docId: file.id, title: '飞书测试画册' } });
    expect(created.status).toBe(201);
    const link = ((await created.json()) as { shareLink: { id: number; token: string } }).shareLink;
    createdLinkIds.push(link.id);

    await publicGet('/s/' + link.token, BUYER_UA + ' First');
    const first = await waitFor(() => received.find((r) => String(r.body.card?.header?.title?.content).includes('短链首次访问')));
    expect(first.body.card.header.title.content).toContain('飞书测试画册');
    const firstAction = (first.body.card.elements as { tag: string; actions?: { url?: string }[] }[]).find((e) => e.tag === 'action');
    expect(firstAction?.actions?.[0]?.url).toBe('https://quote.example.com/s/' + link.token);

    // 再访问一次不重复首次提醒
    await publicGet('/s/' + link.token, BUYER_UA + ' Second');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(received.filter((r) => String(r.body.card?.header?.title?.content).includes('短链首次访问'))).toHaveLength(1);

    // 第 3 个独立访客达到热意向阈值
    await publicGet('/s/' + link.token, BUYER_UA + ' Third');
    const hot = await waitFor(() => received.find((r) => String(r.body.card?.header?.title?.content).includes('热意向提醒')));
    expect(hot.body.card.header.title.content).toContain('飞书测试画册');
    expect(JSON.stringify(hot.body.card.elements)).toContain('热意向');
    await publicGet('/s/' + link.token, BUYER_UA + ' Fourth');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(received.filter((r) => String(r.body.card?.header?.title?.content).includes('热意向提醒'))).toHaveLength(1);
  });

  it('报价发出、提交审批、审批通过与驳回推送卡片且不含成本字段', async () => {
    await saveConfig();
    const issued = await req(adminCookie, '/api/quotes/2/issue-version', { method: 'POST', body: { language: 'en' } });
    expect(issued.status).toBe(201);
    const versionCard = await waitFor(() => received.find((r) => String(r.body.card?.header?.title?.content).includes('报价已发出')));
    expect(JSON.stringify(versionCard.body)).toContain('USD');
    expect(JSON.stringify(versionCard.body)).not.toContain('采购底价');
    expect(JSON.stringify(versionCard.body)).not.toContain('预估总成本');

    const submitted = await req(adminCookie, '/api/quotes/1/submit-approval', { method: 'POST', body: { note: '请主管审批' } });
    expect(submitted.status).toBe(200);
    const submitCard = await waitFor(() => received.find((r) => String(r.body.card?.header?.title?.content).includes('报价待审批')));
    expect(JSON.stringify(submitCard.body)).toContain('请主管审批');

    const approved = await req(adminCookie, '/api/quotes/1/approve', { method: 'POST', body: { note: '同意报价' } });
    expect(approved.status).toBe(200);
    const approveCard = await waitFor(() => received.find((r) => String(r.body.card?.header?.title?.content).includes('报价审批通过')));
    expect(JSON.stringify(approveCard.body)).toContain('同意报价');

    // 复制一份草稿 → 提交 → 驳回
    const dup = await req(adminCookie, '/api/quotes/1/duplicate', { method: 'POST' });
    expect(dup.status).toBe(201);
    const dupId = ((await dup.json()) as { quote: { id: number } }).quote.id;
    createdQuoteIds.push(dupId);
    expect((await req(adminCookie, '/api/quotes/' + dupId + '/submit-approval', { method: 'POST', body: {} })).status).toBe(200);
    const rejected = await req(adminCookie, '/api/quotes/' + dupId + '/reject', { method: 'POST', body: { reason: '利润不足，请调整' } });
    expect(rejected.status).toBe(200);
    const rejectCard = await waitFor(() => received.find((r) => String(r.body.card?.header?.title?.content).includes('报价审批驳回')));
    expect(JSON.stringify(rejectCard.body)).toContain('利润不足，请调整');
  });

  it('客户跟进到期提醒：到期发送一次并标记，不重复提醒', async () => {
    await saveConfig();
    const today = shanghaiToday();
    const added = await req(adminCookie, '/api/customers/1/followups', { method: 'POST', body: { content: '飞书到期提醒测试：确认样品寄送地址', nextFollowAt: today } });
    expect(added.status).toBe(201);
    const followups = (await added.json()) as { followups: { id: number; nextFollowAt: string | null }[] };
    const due = followups.followups.find((f) => f.nextFollowAt === today);
    expect(due).toBeTruthy();

    const firstRun = await runDueFollowupReminders(db, today);
    expect(firstRun.skipped).toBe(false);
    expect(firstRun.sent).toBeGreaterThanOrEqual(1);
    const card = await waitFor(() => received.find((r) => String(r.body.card?.header?.title?.content).includes('客户跟进提醒')));
    expect(JSON.stringify(card.body)).toContain('飞书到期提醒测试');
    const row = db.select().from(customerFollowups).where(eq(customerFollowups.id, due!.id)).get();
    expect(row?.reminderSentAt).toBeTruthy();

    received.length = 0;
    const secondRun = await runDueFollowupReminders(db, today);
    expect(secondRun.sent).toBe(0);
    expect(received).toHaveLength(0);
  });
});

