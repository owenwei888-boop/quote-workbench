import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { closePdfBrowser } from '../src/documents/pdf.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
function req(cookie: string | null, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(path, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
}
async function json<T>(res: Response): Promise<T> { return (await res.json()) as T; }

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
afterAll(async () => { await closePdfBrowser(); sqlite.close(); });

describe('报价模板工作室', () => {
  it('内置模板可读；自定义模板支持 CRUD、默认模板、字段/纸张/版式/配色渲染与快照冻结', async () => {
    const builtins = await json<{ templates: { code: string; isSystem: boolean; isDefault: boolean }[] }>(await req(adminCookie, '/api/quote-templates'));
    expect(builtins.templates.map((t) => t.code)).toEqual(['classic', 'modern']);
    expect(builtins.templates.every((t) => t.isSystem)).toBe(true);
    expect(builtins.templates.find((t) => t.code === 'classic')?.isDefault).toBe(true);

    // 销售只读，不能新建
    expect((await req(salesCookie, '/api/quote-templates', { method: 'POST', body: { name: '越权模板' } })).status).toBe(403);

    const createRes = await req(adminCookie, '/api/quote-templates', {
      method: 'POST',
      body: {
        name: '欧洲客户 · Letter 极简版', language: 'en', headerStyle: 'modern', layout: 'single', paper: 'Letter',
        accentColor: '#ff5500', visibleFields: ['bank'], defaultTermTemplateId: 2, isDefault: true, active: true,
      },
    });
    expect(createRes.status).toBe(201);
    const tpl = (await json<{ template: { id: number; code: string; visibleFields: string[]; isDefault: boolean } }>(createRes)).template;
    expect(tpl.visibleFields).toEqual(['bank']);
    expect(tpl.code).toMatch(/^tpl_/);

    const afterCreate = await json<{ templates: { code: string; isDefault: boolean; isSystem: boolean }[] }>(await req(adminCookie, '/api/quote-templates'));
    expect(afterCreate.templates.find((t) => t.code === tpl.code)).toMatchObject({ isDefault: true, isSystem: false });
    expect(afterCreate.templates.find((t) => t.code === 'classic')?.isDefault).toBe(false);

    // 默认打印模板的 defaultTermTemplateId 会用于新建报价
    const qRes = await req(adminCookie, '/api/quotes', { method: 'POST', body: { customerId: 1, title: '模板工作室测试报价' } });
    expect(qRes.status).toBe(201);
    const quote = (await json<{ quote: { id: number; termTemplateId: number } }>(qRes)).quote;
    expect(quote.termTemplateId).toBe(2);
    expect((await req(adminCookie, '/api/quotes/' + quote.id + '/items', { method: 'POST', body: { productId: 1, qty: 10 } })).status).toBe(201);

    // 用自定义模板实时打印：Letter / 单页连续 / 橙色 / 仅银行字段
    const liveHtml = await (await req(adminCookie, '/api/quotes/' + quote.id + '/print?lang=en&template=' + encodeURIComponent(tpl.code))).text();
    expect(liveHtml).toContain('size: Letter');
    expect(liveHtml).toContain('layout-single');
    expect(liveHtml).toContain('#ff5500');
    expect(liveHtml).toContain('BANK INFORMATION');
    expect(liveHtml).not.toContain('<div class="item-sku">');
    expect(liveHtml).not.toContain('TERMS &amp; CONDITIONS');
    expect(liveHtml).not.toContain('Customer Acceptance');

    // 无效模板码拒绝生成版本
    const badIssue = await req(adminCookie, '/api/quotes/' + quote.id + '/issue-version', { method: 'POST', body: { templateCode: 'not_exists' } });
    expect(badIssue.status).toBe(400);
    expect((await json<{ error: string }>(badIssue)).error).toBe('INVALID_TEMPLATE');

    // 生成 v1：快照冻结模板外观
    const issue = await req(adminCookie, '/api/quotes/' + quote.id + '/issue-version', { method: 'POST', body: { language: 'en', templateCode: tpl.code } });
    expect(issue.status).toBe(201);
    const v1Before = await (await req(adminCookie, '/api/quotes/' + quote.id + '/print?version=1&lang=en')).text();
    expect(v1Before).toContain('#ff5500');
    expect(v1Before).toContain('layout-single');

    // 修改模板后：实时预览使用新样式，但已冻结的 v1 仍保持旧样式
    const edit = await req(adminCookie, '/api/quote-templates/' + tpl.id, {
      method: 'PUT',
      body: { name: '欧洲客户 · 改良版', language: 'en', headerStyle: 'classic', layout: 'standard', paper: 'A4', accentColor: '#16a34a', visibleFields: ['sku', 'terms', 'bank'], defaultTermTemplateId: null, isDefault: true, active: true },
    });
    expect(edit.status).toBe(200);
    const v1After = await (await req(adminCookie, '/api/quotes/' + quote.id + '/print?version=1&lang=en')).text();
    expect(v1After).toContain('#ff5500');
    expect(v1After).toContain('size: Letter');
    expect(v1After).not.toContain('#16a34a');
    const liveAfter = await (await req(adminCookie, '/api/quotes/' + quote.id + '/print?lang=en&template=' + encodeURIComponent(tpl.code))).text();
    expect(liveAfter).toContain('#16a34a');
    expect(liveAfter).toContain('<div class="item-sku">');
    expect(liveAfter).toContain('TERMS &amp; CONDITIONS');

    // 从 v1 签发 PI，可指定同一自定义模板并冻结
    const piRes = await req(adminCookie, '/api/quotes/' + quote.id + '/proforma-invoices', { method: 'POST', body: { versionNo: 1, language: 'en', templateCode: tpl.code } });
    expect(piRes.status).toBe(201);
    const pi = (await json<{ pi: { id: number } }>(piRes)).pi;
    const piHtml = await (await req(adminCookie, '/api/proforma-invoices/' + pi.id + '/print?lang=en')).text();
    expect(piHtml).toContain('PROFORMA INVOICE');
    expect(piHtml).toContain('#16a34a');
    expect(piHtml).toContain('<div class="item-sku">');

    // 删除模板后，历史 v1 快照仍可按冻结外观渲染
    expect((await req(adminCookie, '/api/quote-templates/' + tpl.id, { method: 'DELETE' })).status).toBe(200);
    const v1AfterDelete = await (await req(adminCookie, '/api/quotes/' + quote.id + '/print?version=1&lang=en')).text();
    expect(v1AfterDelete).toContain('#ff5500');
    expect(v1AfterDelete).toContain('layout-single');
    expect((await req(adminCookie, '/api/quote-templates/' + tpl.id, { method: 'PUT', body: { name: 'x' } })).status).toBe(404);
  });
});

