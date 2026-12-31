import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let approverCookie: string;
let submitterCookie: string;
let scopedApproverCookie: string;

interface QuoteDetailLike {
  id: number;
  quoteNo: string;
  status: string;
  canEdit: boolean;
  canDelete: boolean;
  canSubmitApproval: boolean;
  canWithdrawApproval: boolean;
  canApprove: boolean;
  canIssueVersion: boolean;
  approvalRequired: boolean;
  approvalRuleReasons: string[];
  approvalMinGrossMarginPct: number;
  approvalBlockSelfApproval: boolean;
  approvalSelfBlocked: boolean;
  latestApproval: {
    id: number;
    status: string;
    triggerReason: string;
    requestNote: string;
    decisionNote: string | null;
    requestedBy: { id: number; name: string } | null;
    decidedBy: { id: number; name: string } | null;
  } | null;
  totals: Record<string, number | null>;
  items: Record<string, unknown>[];
}

interface QueueItem {
  id: number;
  quoteId: number;
  quoteNo: string;
  status: string;
  triggerReason: string;
  requestNote: string;
  totalAmount: number;
  totalCost: number;
  totalProfit: number;
  grossMarginPct: number | null;
  requestedBy: { id: number; name: string } | null;
  decidedBy: { id: number; name: string } | null;
  decisionNote: string | null;
}

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status, '登录失败：' + email).toBe(200);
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

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function createRole(body: Record<string, unknown>): Promise<number> {
  const res = await req(adminCookie, '/api/rbac/roles', { method: 'POST', body });
  expect(res.status).toBe(201);
  return (await json<{ role: { id: number } }>(res)).role.id;
}

async function createUser(name: string, email: string, roleId: number): Promise<number> {
  const depts = await json<{ departments: { id: number }[] }>(await req(adminCookie, '/api/rbac/departments'));
  const res = await req(adminCookie, '/api/users', {
    method: 'POST',
    body: { name, email, password: 'pass1234', roleId, departmentId: depts.departments[0]!.id },
  });
  expect(res.status).toBe(201);
  return (await json<{ user: { id: number } }>(res)).user.id;
}

async function newQuote(customerId: number, title: string): Promise<number> {
  const res = await req(submitterCookie, '/api/quotes', { method: 'POST', body: { customerId, title } });
  expect(res.status).toBe(201);
  return (await json<{ quote: QuoteDetailLike }>(res)).quote.id;
}

async function addLine(quoteId: number, body: Record<string, unknown>): Promise<QuoteDetailLike> {
  const res = await req(submitterCookie, '/api/quotes/' + quoteId + '/items', { method: 'POST', body: { productId: 1, qty: 1, ...body } });
  expect(res.status).toBe(201);
  return (await json<{ quote: QuoteDetailLike }>(res)).quote;
}

async function getDetail(cookie: string, quoteId: number): Promise<QuoteDetailLike> {
  const res = await req(cookie, '/api/quotes/' + quoteId);
  expect(res.status).toBe(200);
  return (await json<{ quote: QuoteDetailLike }>(res)).quote;
}

let lowQuoteId = 0;
let customerId = 0;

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

  const approverRoleId = await createRole({
    name: '报价审批人',
    description: '可审批并生成正式版本',
    dataScope: 'all',
    permissions: ['quotes.view', 'quotes.cost.view', 'quotes.approve', 'quotes.issue'],
  });
  const submitterRoleId = await createRole({
    name: '报价提交人',
    description: '可维护客户、编辑报价并提交审批',
    dataScope: 'all',
    permissions: [
      'customers.view', 'customers.create', 'customers.edit', 'products.view',
      'quotes.view', 'quotes.create', 'quotes.edit', 'quotes.cost.view', 'quotes.price.edit', 'quotes.submit', 'quotes.issue',
    ],
  });
  const scopedApproverRoleId = await createRole({
    name: '仅本人审批人',
    description: '仅可审批自己负责的数据',
    dataScope: 'self',
    permissions: ['quotes.view', 'quotes.approve'],
  });
  await createUser('审批人', 'approver@test.local', approverRoleId);
  await createUser('提交人', 'submitter@test.local', submitterRoleId);
  await createUser('范围审批人', 'scoped-approver@test.local', scopedApproverRoleId);
  approverCookie = await login('approver@test.local', 'pass1234');
  submitterCookie = await login('submitter@test.local', 'pass1234');
  scopedApproverCookie = await login('scoped-approver@test.local', 'pass1234');

  const customerRes = await req(submitterCookie, '/api/customers', { method: 'POST', body: { name: '审批测试客户', country: '中国' } });
  expect(customerRes.status).toBe(201);
  customerId = (await json<{ customer: { id: number } }>(customerRes)).customer.id;
  lowQuoteId = await newQuote(customerId, '低毛利审批测试');
});

afterAll(() => {
  sqlite.close();
});

describe('报价审批流', () => {
  it('低毛利草稿触发强制审批：不能直接生成正式版本；提交后锁定；驳回退回草稿', async () => {
    const afterLine = await addLine(lowQuoteId, { priceMode: 'manual', manualUnitPrice: 0.1 });
    expect(afterLine.totals.totalProfit).toBeLessThan(0);
    expect(afterLine.approvalRequired).toBe(true);
    expect(afterLine.approvalRuleReasons.some((r) => r.includes('利润为负'))).toBe(true);
    expect(afterLine.canSubmitApproval).toBe(true);
    expect(afterLine.canIssueVersion).toBe(false);
    expect(afterLine.canApprove).toBe(false);

    const blocked = await req(submitterCookie, '/api/quotes/' + lowQuoteId + '/issue-version', { method: 'POST', body: {} });
    expect(blocked.status).toBe(409);
    expect((await json<{ error: string; reasons: string[] }>(blocked)).error).toBe('APPROVAL_REQUIRED');

    // 无 quotes.submit 的审批人不能代为提交
    expect((await req(approverCookie, '/api/quotes/' + lowQuoteId + '/submit-approval', { method: 'POST', body: {} })).status).toBe(403);

    const submitRes = await req(submitterCookie, '/api/quotes/' + lowQuoteId + '/submit-approval', {
      method: 'POST',
      body: { note: '战略客户首单折扣，申请特批' },
    });
    expect(submitRes.status).toBe(200);
    const pendingQuote = (await json<{ quote: QuoteDetailLike }>(submitRes)).quote;
    expect(pendingQuote.status).toBe('pending_approval');
    expect(pendingQuote.canEdit).toBe(false);
    expect(pendingQuote.canSubmitApproval).toBe(false);
    expect(pendingQuote.canWithdrawApproval).toBe(true);
    expect(pendingQuote.canIssueVersion).toBe(false);
    expect(pendingQuote.latestApproval).toMatchObject({ status: 'pending', requestNote: '战略客户首单折扣，申请特批' });
    expect(pendingQuote.latestApproval?.triggerReason).toContain('预估总利润为负');

    expect((await req(submitterCookie, '/api/quotes/' + lowQuoteId, { method: 'PUT', body: { title: '审批中改名' } })).status).toBe(409);
    expect((await req(submitterCookie, '/api/quotes/' + lowQuoteId + '/issue-version', { method: 'POST', body: {} })).status).toBe(409);
    expect((await req(submitterCookie, '/api/quotes/' + lowQuoteId + '/approve', { method: 'POST', body: {} })).status).toBe(403);

    const queueRes = await req(approverCookie, '/api/quote-approvals');
    expect(queueRes.status).toBe(200);
    const queue = await json<{ pending: QueueItem[]; history: QueueItem[] }>(queueRes);
    const item = queue.pending.find((p) => p.quoteId === lowQuoteId);
    expect(item).toMatchObject({ quoteNo: pendingQuote.quoteNo, status: 'pending' });
    expect(item!.totalProfit).toBeLessThan(0);
    expect(item!.grossMarginPct!).toBeLessThan(10);
    expect(item!.requestedBy?.name).toBe('提交人');
    expect(queue.history.some((h) => h.quoteId === lowQuoteId)).toBe(false);

    const missingReason = await req(approverCookie, '/api/quotes/' + lowQuoteId + '/reject', { method: 'POST', body: {} });
    expect(missingReason.status).toBe(400);

    const rejectRes = await req(approverCookie, '/api/quotes/' + lowQuoteId + '/reject', {
      method: 'POST',
      body: { reason: '折扣过大，请上调价格后重新提交' },
    });
    expect(rejectRes.status).toBe(200);
    const rejected = (await json<{ quote: QuoteDetailLike }>(rejectRes)).quote;
    expect(rejected.status).toBe('draft');
    expect(rejected.latestApproval).toMatchObject({ status: 'rejected', decisionNote: '折扣过大，请上调价格后重新提交' });
    expect(rejected.latestApproval?.decidedBy?.name).toBe('审批人');
    const rejectedForSubmitter = await getDetail(submitterCookie, lowQuoteId);
    expect(rejectedForSubmitter.canEdit).toBe(true);
    expect(rejectedForSubmitter.canSubmitApproval).toBe(true);
    expect((await req(submitterCookie, '/api/quotes/' + lowQuoteId, { method: 'PUT', body: { title: '驳回后已修改标题' } })).status).toBe(200);
  });

  it('重新提交 → 通过 → 生成正式版本；审批记录保留完整历史', async () => {
    const resubmit = await req(submitterCookie, '/api/quotes/' + lowQuoteId + '/submit-approval', {
      method: 'POST',
      body: { note: '已调整说明，仍申请低毛利特批' },
    });
    expect(resubmit.status).toBe(200);
    const again = (await json<{ quote: QuoteDetailLike }>(resubmit)).quote;
    expect(again.status).toBe('pending_approval');
    expect(again.latestApproval?.id).not.toBe(0);

    const approveRes = await req(approverCookie, '/api/quotes/' + lowQuoteId + '/approve', {
      method: 'POST',
      body: { note: '同意首单让利，后续恢复标准价' },
    });
    expect(approveRes.status).toBe(200);
    const approved = (await json<{ quote: QuoteDetailLike }>(approveRes)).quote;
    expect(approved.status).toBe('approved');
    expect(approved.canEdit).toBe(false);
    expect(approved.canIssueVersion).toBe(true);
    expect(approved.latestApproval).toMatchObject({ status: 'approved', decisionNote: '同意首单让利，后续恢复标准价' });
    expect(approved.latestApproval?.decidedBy?.name).toBe('审批人');
    expect((await req(submitterCookie, '/api/quotes/' + lowQuoteId + '/submit-approval', { method: 'POST', body: {} })).status).toBe(409);
    expect((await req(submitterCookie, '/api/quotes/' + lowQuoteId, { method: 'PUT', body: { title: '批准后篡改' } })).status).toBe(409);

    const issue = await req(submitterCookie, '/api/quotes/' + lowQuoteId + '/issue-version', {
      method: 'POST',
      body: { language: 'en', templateCode: 'classic' },
    });
    expect(issue.status).toBe(201);
    const issued = await json<{ quote: QuoteDetailLike; version: { versionNo: number } }>(issue);
    expect(issued.version.versionNo).toBe(1);
    expect(issued.quote.status).toBe('sent');

    const queue = await json<{ pending: QueueItem[]; history: QueueItem[] }>(await req(approverCookie, '/api/quote-approvals'));
    expect(queue.pending.some((p) => p.quoteId === lowQuoteId)).toBe(false);
    const records = queue.history.filter((h) => h.quoteId === lowQuoteId);
    expect(records.map((r) => r.status)).toEqual(['approved', 'rejected']);
    expect(records[0]!.decisionNote).toBe('同意首单让利，后续恢复标准价');
    expect(records[1]!.decisionNote).toBe('折扣过大，请上调价格后重新提交');
  });

  it('正常毛利不被强制拦截；主动提交、撤回待审批、撤回后重新提交', async () => {
    const normalId = await newQuote(customerId, '正常毛利直接发出');
    const normal = await addLine(normalId, { qty: 10 });
    expect(normal.approvalRequired).toBe(false);
    expect(normal.canIssueVersion).toBe(true);
    const issued = await req(submitterCookie, '/api/quotes/' + normalId + '/issue-version', { method: 'POST', body: {} });
    expect(issued.status).toBe(201);

    const voluntaryId = await newQuote(customerId, '正常毛利主动审批');
    const voluntary = await addLine(voluntaryId, { qty: 10 });
    expect(voluntary.approvalRequired).toBe(false);
    const submitted = await req(submitterCookie, '/api/quotes/' + voluntaryId + '/submit-approval', { method: 'POST', body: { note: '条款特殊，主动请主管确认' } });
    expect(submitted.status).toBe(200);
    const pending = (await json<{ quote: QuoteDetailLike }>(submitted)).quote;
    expect(pending.status).toBe('pending_approval');
    expect(pending.latestApproval?.triggerReason).toBe('主动提交审批');
    expect(pending.canIssueVersion).toBe(false);

    const withdraw = await req(submitterCookie, '/api/quotes/' + voluntaryId + '/withdraw-approval', { method: 'POST' });
    expect(withdraw.status).toBe(200);
    const withdrawn = (await json<{ quote: QuoteDetailLike }>(withdraw)).quote;
    expect(withdrawn.status).toBe('draft');
    expect(withdrawn.canEdit).toBe(true);
    expect(withdrawn.canIssueVersion).toBe(true);
    expect(withdrawn.latestApproval).toMatchObject({ status: 'withdrawn', decisionNote: '提交人撤回' });

    // 撤回后可重新提交
    expect((await req(submitterCookie, '/api/quotes/' + voluntaryId + '/submit-approval', { method: 'POST', body: {} })).status).toBe(200);
    const resubmitted = await getDetail(submitterCookie, voluntaryId);
    expect(resubmitted.latestApproval?.status).toBe('pending');

    // 审批数据范围：仅本人审批人看不到提交人的待审批报价，也不能操作
    const scopedQueue = await json<{ pending: QueueItem[] }>(await req(scopedApproverCookie, '/api/quote-approvals'));
    expect(scopedQueue.pending.some((p) => p.quoteId === lowQuoteId || p.quoteId === voluntaryId)).toBe(false);
    expect((await req(scopedApproverCookie, '/api/quotes/' + lowQuoteId + '/approve', { method: 'POST', body: {} })).status).toBe(404);

    const approve = await req(approverCookie, '/api/quotes/' + voluntaryId + '/approve', { method: 'POST', body: {} });
    expect(approve.status).toBe(200);
    expect((await json<{ quote: QuoteDetailLike }>(approve)).quote.canIssueVersion).toBe(true);
  });

  it('审批规则可配置：阈值即时生效；开启提交人不可自审后，本人不能通过或驳回自己的申请', async () => {
    const approverRead = await req(approverCookie, '/api/quote-approval-settings');
    expect(approverRead.status).toBe(200);
    expect(await json<{ settings: { minGrossMarginPct: number; blockSelfApproval: boolean }; canEdit: boolean }>(approverRead)).toEqual({
      settings: { minGrossMarginPct: 10, blockSelfApproval: false },
      canEdit: false,
    });
    const adminRead = await json<{ settings: { minGrossMarginPct: number; blockSelfApproval: boolean }; canEdit: boolean }>(
      await req(adminCookie, '/api/quote-approval-settings'),
    );
    expect(adminRead.settings).toEqual({ minGrossMarginPct: 10, blockSelfApproval: false });
    expect(adminRead.canEdit).toBe(true);

    expect((await req(approverCookie, '/api/quote-approval-settings', { method: 'PUT', body: { minGrossMarginPct: 20, blockSelfApproval: true } })).status).toBe(403);
    expect((await req(adminCookie, '/api/quote-approval-settings', { method: 'PUT', body: { minGrossMarginPct: 101, blockSelfApproval: true } })).status).toBe(400);
    expect((await req(adminCookie, '/api/quote-approval-settings', { method: 'PUT', body: { minGrossMarginPct: -1, blockSelfApproval: true } })).status).toBe(400);

    const savedRes = await req(adminCookie, '/api/quote-approval-settings', {
      method: 'PUT',
      body: { minGrossMarginPct: 30, blockSelfApproval: true },
    });
    expect(savedRes.status).toBe(200);
    expect((await json<{ settings: { minGrossMarginPct: number; blockSelfApproval: boolean } }>(savedRes)).settings).toEqual({ minGrossMarginPct: 30, blockSelfApproval: true });

    const queueWithSettings = await json<{ settings: { minGrossMarginPct: number; blockSelfApproval: boolean } }>(await req(approverCookie, '/api/quote-approvals'));
    expect(queueWithSettings.settings).toEqual({ minGrossMarginPct: 30, blockSelfApproval: true });

    // 默认成本加成 20%（毛利率约 16.7%）原本无需审批；阈值调高到 30% 后立即触发
    const quoteRes = await req(adminCookie, '/api/quotes', { method: 'POST', body: { customerId: 1, title: '规则配置与自审开关测试' } });
    expect(quoteRes.status).toBe(201);
    const quoteId = (await json<{ quote: QuoteDetailLike }>(quoteRes)).quote.id;
    const lineRes = await req(adminCookie, '/api/quotes/' + quoteId + '/items', { method: 'POST', body: { productId: 1, qty: 10 } });
    expect(lineRes.status).toBe(201);
    const draft = (await json<{ quote: QuoteDetailLike }>(lineRes)).quote;
    expect(draft.approvalRequired).toBe(true);
    expect(draft.approvalMinGrossMarginPct).toBe(30);
    expect(draft.approvalBlockSelfApproval).toBe(true);
    expect(draft.approvalRuleReasons.join(' ')).toContain('30%');
    expect(draft.approvalSelfBlocked).toBe(false);

    const submit = await req(adminCookie, '/api/quotes/' + quoteId + '/submit-approval', { method: 'POST', body: { note: '规则配置测试提交' } });
    expect(submit.status).toBe(200);
    const pending = (await json<{ quote: QuoteDetailLike }>(submit)).quote;
    expect(pending.status).toBe('pending_approval');
    expect(pending.canApprove).toBe(false);
    expect(pending.approvalSelfBlocked).toBe(true);
    expect(pending.latestApproval?.requestedBy?.name).toBe('管理员');

    const selfApprove = await req(adminCookie, '/api/quotes/' + quoteId + '/approve', { method: 'POST', body: {} });
    expect(selfApprove.status).toBe(403);
    expect((await json<{ error: string }>(selfApprove)).error).toBe('SELF_APPROVAL_FORBIDDEN');
    const selfReject = await req(adminCookie, '/api/quotes/' + quoteId + '/reject', { method: 'POST', body: { reason: '自审测试' } });
    expect(selfReject.status).toBe(403);
    expect((await json<{ error: string }>(selfReject)).error).toBe('SELF_APPROVAL_FORBIDDEN');

    // 其他审批人可正常处理；之后提交人可生成正式版本
    const otherApprove = await req(approverCookie, '/api/quotes/' + quoteId + '/approve', { method: 'POST', body: { note: '由其他审批人通过' } });
    expect(otherApprove.status).toBe(200);
    const approved = (await json<{ quote: QuoteDetailLike }>(otherApprove)).quote;
    expect(approved.status).toBe('approved');
    expect(approved.latestApproval?.decidedBy?.name).toBe('审批人');
    const issue = await req(adminCookie, '/api/quotes/' + quoteId + '/issue-version', { method: 'POST', body: {} });
    expect(issue.status).toBe(201);

    // 恢复默认配置，避免影响同库后续用例
    const restore = await req(adminCookie, '/api/quote-approval-settings', {
      method: 'PUT',
      body: { minGrossMarginPct: 10, blockSelfApproval: false },
    });
    expect(restore.status).toBe(200);
    expect((await json<{ settings: { minGrossMarginPct: number; blockSelfApproval: boolean } }>(restore)).settings).toEqual({ minGrossMarginPct: 10, blockSelfApproval: false });
  });
});

