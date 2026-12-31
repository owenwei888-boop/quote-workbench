import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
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

const FORBIDDEN = ['采购底价', 'unitCost', 'markupPct', 'fixedAddon', '预估总成本', '预估总利润', '成本加成率', '毛利率', '内部毛利测算', '与截图一致'];
const CJK = /[\u4e00-\u9fff]/;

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
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

function req(cookie: string | null, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
}

function assertNoForbidden(text: string): void {
  for (const key of FORBIDDEN) expect(text.includes(key), '不应包含：' + key).toBe(false);
}

async function loginAgain(): Promise<void> {
  // 测试中登出会清除 Cookie，这里保证每次使用前都能拿到有效会话
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
}

describe('正式报价单文档（HTML 预览 + PDF）', () => {
  it('英文 modern 模板：内容完整、无中文、无任何内部成本或备注', async () => {
    const res = await req(adminCookie, '/api/quotes/1/print?lang=en&template=modern');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/html');
    const html = await res.text();
    for (const expected of ['QUOTATION', 'Elite Pump Industry Co., Ltd.', 'Agro Solar Solutions LLC', 'USD 4.98', 'USD 1.66', 'tpl-modern', 'lang-en', 'Bank of China, Taizhou Branch', 'Beneficiary: ', 'TERMS &amp; CONDITIONS']) {
      expect(html.includes(expected), '缺少：' + expected).toBe(true);
    }
    expect(CJK.test(html), '英文文档不应出现中文').toBe(false);
    assertNoForbidden(html);
    expect(html.includes('10.0000')).toBe(false);
  });

  it('中文 classic 模板：中文标签与内容完整，无内部字段', async () => {
    const res = await req(adminCookie, '/api/quotes/1/print?lang=zh&template=classic');
    expect(res.status).toBe(200);
    const html = await res.text();
    for (const expected of ['商业报价单', '精英泵业有限公司', 'Agro Solar Solutions LLC', 'USD 4.98', '合计', 'tpl-classic', 'lang-zh', '收款人：', '条款与说明']) {
      expect(html.includes(expected), '缺少：' + expected).toBe(true);
    }
    assertNoForbidden(html);
    expect(html.includes('10.0000')).toBe(false);
  });

  it('未登录不能获取打印页与 PDF', async () => {
    expect((await req(null, '/api/quotes/1/print')).status).toBe(401);
    expect((await req(null, '/api/quotes/1/pdf')).status).toBe(401);
  });

  it('PDF：英文 classic 与中文 modern 均生成合法 PDF 字节', async () => {
    const en = await req(adminCookie, '/api/quotes/1/pdf?lang=en&template=classic');
    expect(en.status).toBe(200);
    expect(en.headers.get('content-type') ?? '').toContain('application/pdf');
    expect(en.headers.get('content-disposition') ?? '').toContain('attachment');
    const enBuf = Buffer.from(await en.arrayBuffer());
    expect(enBuf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(enBuf.length).toBeGreaterThan(15000);

    const zh = await req(adminCookie, '/api/quotes/1/pdf?lang=zh&template=modern');
    expect(zh.status).toBe(200);
    const zhBuf = Buffer.from(await zh.arrayBuffer());
    expect(zhBuf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(zhBuf.length).toBeGreaterThan(15000);
  }, 30000);
});

describe('报价版本与不可变 PI', () => {
  it('生成正式版本 v1 → sent、锁定编辑；版本列表对 sales 脱敏', async () => {
    await loginAgain();
    const issued = await req(adminCookie, '/api/quotes/2/issue-version', {
      method: 'POST',
      body: { language: 'en', templateCode: 'modern' },
    });
    expect(issued.status).toBe(201);
    const issuedBody = (await issued.json()) as { version: { versionNo: number }; quote: { status: string; canEdit: boolean } };
    expect(issuedBody.version.versionNo).toBe(1);
    expect(issuedBody.quote.status).toBe('sent');
    expect(issuedBody.quote.canEdit).toBe(false);

    // 已发送后不能再直接改表头或加明细
    const put = await req(adminCookie, '/api/quotes/2', { method: 'PUT', body: { title: '改名尝试' } });
    expect(put.status).toBe(409);
    expect(((await put.json()) as { error: string }).error).toBe('QUOTE_NOT_EDITABLE');
    const products = (await (await req(adminCookie, '/api/products')).json()) as { products: { id: number }[] };
    const addItem = await req(adminCookie, '/api/quotes/2/items', { method: 'POST', body: { productId: products.products[0]!.id, qty: 1 } });
    expect(addItem.status).toBe(409);

    const adminVersions = await req(adminCookie, '/api/quotes/2/versions');
    const adminBody = (await adminVersions.json()) as { versions: Record<string, unknown>[] };
    expect(adminBody.versions).toHaveLength(1);
    expect(adminBody.versions[0]).toMatchObject({ versionNo: 1, language: 'en', templateCode: 'modern', itemCount: 4 });
    expect(typeof adminBody.versions[0]!.totalCost).toBe('number');
    expect(typeof adminBody.versions[0]!.totalProfit).toBe('number');

    const salesVersions = await req(salesCookie, '/api/quotes/2/versions');
    const salesBody = (await salesVersions.json()) as { versions: Record<string, unknown>[] };
    expect(salesBody.versions).toHaveLength(1);
    expect(Object.keys(salesBody.versions[0]!)).not.toContain('totalCost');
    expect(Object.keys(salesBody.versions[0]!)).not.toContain('totalProfit');

    // 已发送的报价：打印/PDF 默认取最新版本快照
    const sentHtml = await req(adminCookie, '/api/quotes/2/print?lang=en');
    const sentHtmlText = await sentHtml.text();
    expect(sentHtmlText).toContain('v1');
    expect(sentHtmlText).toContain('USD 2,315.00');
    assertNoForbidden(sentHtmlText);
  });

  it('签发 PI → 冻结快照、报价锁定、禁止删除；sales 可读不可写', async () => {
    const issueRes = await req(adminCookie, '/api/quotes/2/proforma-invoices', {
      method: 'POST',
      body: { language: 'en', templateCode: 'classic' },
    });
    expect(issueRes.status).toBe(201);
    const issueBody = (await issueRes.json()) as {
      pi: { id: number; piNo: string; status: string; quoteId: number; versionNo: number };
      quote: { status: string; canEdit: boolean };
    };
    const pi = issueBody.pi;
    expect(pi.piNo).toMatch(/^PI-\d{8}-\d{3}$/);
    expect(pi.status).toBe('issued');
    expect(issueBody.quote.status).toBe('pi_issued');
    expect(issueBody.quote.canEdit).toBe(false);

    // 详情快照只含客户视角字段
    const detailRes = await req(salesCookie, '/api/proforma-invoices/' + pi.id);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { pi: { doc: Record<string, unknown>; piNo: string; quoteNo: string } };
    expect(detail.pi.piNo).toBe(pi.piNo);
    expect(detail.pi.quoteNo).toBe(todayQuoteNo('002'));
    const docJson = JSON.stringify(detail.pi.doc);
    for (const forbidden of ['unitCost', 'markupPct', 'fixedAddon', 'totalCost', 'totalProfit', 'lineProfit']) {
      expect(docJson.includes(forbidden), 'PI 快照不应包含：' + forbidden).toBe(false);
    }
    const printRes = await req(salesCookie, '/api/proforma-invoices/' + pi.id + '/print');
    const printHtml = await printRes.text();
    for (const expected of ['PROFORMA INVOICE', pi.piNo, 'USD 2,315.00', 'Elite Pump Industry Co., Ltd.', 'Sunrise Irrigation Ltd.', todayQuoteNo('002') + ' v1', 'tpl-classic']) {
      expect(printHtml.includes(expected), 'PI 打印缺少：' + expected).toBe(true);
    }
    expect(CJK.test(printHtml), '英文 PI 不应出现中文').toBe(false);
    assertNoForbidden(printHtml);

    // 中文 PI 也可按语言渲染（内容来自同一冻结快照）
    const printZh = await (await req(salesCookie, '/api/proforma-invoices/' + pi.id + '/print?lang=zh&template=modern')).text();
    expect(printZh).toContain('形式发票');
    expect(printZh).toContain(pi.piNo);
    expect(printZh).toContain('USD 2,315.00');
    assertNoForbidden(printZh);

    // PDF
    const pdfRes = await req(adminCookie, '/api/proforma-invoices/' + pi.id + '/pdf');
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type') ?? '').toContain('application/pdf');
    expect(pdfRes.headers.get('content-disposition') ?? '').toContain(pi.piNo + '.pdf');
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    expect(pdfBuf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfBuf.length).toBeGreaterThan(15000);

    // 锁定：改单 / 派生 / 删除均被拒绝
    expect((await req(adminCookie, '/api/quotes/2', { method: 'PUT', body: { title: 'x' } })).status).toBe(409);
    const revise = await req(adminCookie, '/api/quotes/2/revise', { method: 'POST' });
    expect(revise.status).toBe(409);
    const del = await req(adminCookie, '/api/quotes/2', { method: 'DELETE' });
    expect(del.status).toBe(409);
    expect(((await del.json()) as { error: string }).error).toBe('PI_ACTIVE');

    // 权限：sales 不能签发 / 赢单 / 作废
    expect((await req(salesCookie, '/api/quotes/1/proforma-invoices', { method: 'POST', body: {} })).status).toBe(403);
    expect((await req(salesCookie, '/api/proforma-invoices/' + pi.id + '/won', { method: 'POST', body: {} })).status).toBe(403);
    expect((await req(salesCookie, '/api/proforma-invoices/' + pi.id + '/cancel', { method: 'POST', body: {} })).status).toBe(403);

    // PI 列表包含该单据
    const list = (await (await req(salesCookie, '/api/proforma-invoices')).json()) as { pis: { piNo: string; status: string; quoteNo: string }[] };
    const found = list.pis.find((x) => x.piNo === pi.piNo);
    expect(found).toMatchObject({ status: 'issued', quoteNo: todayQuoteNo('002') });

    // 标记赢单 + 交接备注；之后不能再作废
    const won = await req(adminCookie, '/api/proforma-invoices/' + pi.id + '/won', {
      method: 'POST',
      body: { note: '客户已回签，交期 30 天，定金已安排。' },
    });
    expect(won.status).toBe(200);
    const wonBody = (await won.json()) as { pi: { status: string; wonNote: string; wonAt: string } };
    expect(wonBody.pi.status).toBe('won');
    expect(wonBody.pi.wonNote).toContain('客户已回签');
    expect(wonBody.pi.wonAt).toBeTruthy();
    const quoteAfterWon = (await (await req(adminCookie, '/api/quotes/2')).json()) as { quote: { status: string } };
    expect(quoteAfterWon.quote.status).toBe('won');
    const cancelWon = await req(adminCookie, '/api/proforma-invoices/' + pi.id + '/cancel', { method: 'POST', body: { reason: 'x' } });
    expect(cancelWon.status).toBe(409);
  }, 30000);

  it('作废 PI → 报价回到 sent → 派生新版本 v2 → 改价 → 重新签发新 PI', async () => {
    await loginAgain();
    const issuedV1 = await req(adminCookie, '/api/quotes/1/issue-version', {
      method: 'POST',
      body: { language: 'en', templateCode: 'classic' },
    });
    expect(issuedV1.status).toBe(201);
    const firstPiRes = await req(adminCookie, '/api/quotes/1/proforma-invoices', {
      method: 'POST',
      body: { language: 'en', templateCode: 'modern' },
    });
    expect(firstPiRes.status).toBe(201);
    const firstPi = ((await firstPiRes.json()) as { pi: { id: number; piNo: string; status: string } }).pi;

    const cancel = await req(adminCookie, '/api/proforma-invoices/' + firstPi.id + '/cancel', {
      method: 'POST',
      body: { reason: '客户要求调整数量后重新报价' },
    });
    expect(cancel.status).toBe(200);
    expect(((await cancel.json()) as { pi: { status: string } }).pi.status).toBe('cancelled');
    const afterCancel = (await (await req(adminCookie, '/api/quotes/1')).json()) as { quote: { status: string; canEdit: boolean } };
    expect(afterCancel.quote.status).toBe('sent');
    expect(afterCancel.quote.canEdit).toBe(false);

    // 作废后可以派生新草稿
    const revise = await req(adminCookie, '/api/quotes/1/revise', { method: 'POST' });
    expect(revise.status).toBe(200);
    const revised = (await revise.json()) as { quote: { status: string; canEdit: boolean; items: { id: number; unitCost: number }[] }; fromVersion: number };
    expect(revised.fromVersion).toBe(1);
    expect(revised.quote.status).toBe('draft');
    expect(revised.quote.canEdit).toBe(true);
    expect(revised.quote.items).toHaveLength(3);
    expect(revised.quote.items[0]!.unitCost).toBe(10);

    // 修改第一行数量为 10 并刷新底价 → 9.60 档
    const firstItemId = revised.quote.items[0]!.id;
    const updated = await req(adminCookie, '/api/quotes/1/items/' + firstItemId, {
      method: 'PUT',
      body: { qty: 10, refreshCost: true },
    });
    expect(updated.status).toBe(200);
    const updatedQuote = ((await updated.json()) as { quote: { totals: { totalAmount: number }; items: { unitCost: number; unitPrice: number }[] } }).quote;
    expect(updatedQuote.items[0]).toMatchObject({ unitCost: 9.6, unitPrice: 1.59 });
    expect(updatedQuote.totals.totalAmount).toBe(19.22);

    // 发出 v2（中文 classic）
    const issuedV2 = await req(adminCookie, '/api/quotes/1/issue-version', {
      method: 'POST',
      body: { language: 'zh', templateCode: 'classic' },
    });
    expect(issuedV2.status).toBe(201);
    expect(((await issuedV2.json()) as { version: { versionNo: number } }).version.versionNo).toBe(2);

    // 最新版本打印为 v2 + 新金额；v1 历史版本仍可按版本号查看旧价
    const latestHtml = await (await req(adminCookie, '/api/quotes/1/print?lang=zh')).text();
    expect(latestHtml).toContain('v2');
    expect(latestHtml).toContain('USD 19.22');
    expect(latestHtml).toContain('商业报价单');
    assertNoForbidden(latestHtml);
    const v1Html = await (await req(adminCookie, '/api/quotes/1/print?version=1&lang=en')).text();
    expect(v1Html).toContain('v1');
    expect(v1Html).toContain('USD 4.98');
    assertNoForbidden(v1Html);

    // 基于 v2 签发新 PI（中文、classic）
    const secondPiRes = await req(adminCookie, '/api/quotes/1/proforma-invoices', {
      method: 'POST',
      body: { versionNo: 2, language: 'zh', templateCode: 'classic' },
    });
    expect(secondPiRes.status).toBe(201);
    const secondPi = ((await secondPiRes.json()) as { pi: { id: number; piNo: string; status: string; versionNo: number } }).pi;
    expect(secondPi.piNo).not.toBe(firstPi.piNo);
    expect(secondPi.versionNo).toBe(2);
    expect(secondPi.status).toBe('issued');
    const piZh = await (await req(adminCookie, '/api/proforma-invoices/' + secondPi.id + '/print')).text();
    expect(piZh).toContain('形式发票');
    expect(piZh).toContain('USD 19.22');
    expect(piZh).toContain('v2');
    assertNoForbidden(piZh);

    // PI 列表：quote 1 有一条已作废 + 一条待赢单
    const list = (await (await req(adminCookie, '/api/proforma-invoices')).json()) as { pis: { quoteId: number; status: string }[] };
    const forQuote1 = list.pis.filter((p) => p.quoteId === 1);
    expect(forQuote1).toHaveLength(2);
    expect(forQuote1.map((p) => p.status).sort()).toEqual(['cancelled', 'issued']);
  }, 30000);

  it('边界校验：空报价不能发出；草稿不能直接签发 PI', async () => {
    await loginAgain();
    const customers = (await (await req(adminCookie, '/api/customers')).json()) as { customers: { id: number }[] };
    const created = await req(adminCookie, '/api/quotes', { method: 'POST', body: { customerId: customers.customers[0]!.id } });
    expect(created.status).toBe(201);
    const quote = ((await created.json()) as { quote: { id: number } }).quote;
    const emptyIssue = await req(adminCookie, '/api/quotes/' + quote.id + '/issue-version', { method: 'POST', body: {} });
    expect(emptyIssue.status).toBe(400);
    expect(((await emptyIssue.json()) as { error: string }).error).toBe('EMPTY_QUOTE');
    const piOnDraft = await req(adminCookie, '/api/quotes/' + quote.id + '/proforma-invoices', { method: 'POST', body: {} });
    expect(piOnDraft.status).toBe(409);
    expect(((await piOnDraft.json()) as { error: string }).error).toBe('QUOTE_NOT_SENT');
    // 自己新建的空草稿可删除
    expect((await req(adminCookie, '/api/quotes/' + quote.id, { method: 'DELETE' })).status).toBe(200);
  });
});
