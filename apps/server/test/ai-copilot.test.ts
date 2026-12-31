import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import * as schema from '../src/db/schema.js';
import { setupAiTest, addConversation, addMessage, parseSse, type AiTestContext } from './utils/ai-test-context.js';

let ctx: AiTestContext;
let productIds: number[] = [];
let conversationId = 0;
let firstMessageId = 0;

beforeAll(async () => {
  ctx = await setupAiTest();
  const productsRes = await ctx.req(ctx.adminCookie, '/api/products?withVariants=1');
  const products = ((await productsRes.json()) as { products: any[] }).products;
  productIds = products.slice(0, 2).map((p) => p.id);
  const variantRes = await ctx.req(ctx.adminCookie, '/api/products/' + productIds[0] + '/variants', {
    method: 'POST',
    body: { sku: 'AI-COPILOT-V1', nameZh: '秘密成本变体', nameEn: 'Copilot Variant', specs: { voltage: '220V' }, unit: 'PCS', moq: 5, unitCost: 987.65, defaultPrice: 432.1, defaultCurrency: 'USD', active: true },
  });
  expect(variantRes.status).toBe(201);
  await ctx.createEngine({ name: '主文本', isPrimary: true });
  conversationId = addConversation(ctx.db, ctx.adminId, { email: 'private-buyer@example.com', phone: '+49 555 0100', internalNote: 'SECRET_INTERNAL_NOTE_DO_NOT_SEND', subject: 'Solar pump RFQ' });
  firstMessageId = addMessage(ctx.db, conversationId, 'inbound', 'First inquiry: need solar pumps for a farm in Kenya.', { createdAt: '2026-12-28T01:00:00.000Z' });
  for (let i = 1; i <= 30; i += 1) {
    addMessage(ctx.db, conversationId, i % 2 === 0 ? 'outbound' : 'inbound', 'Message #' + i + ' about pump model ' + i, { createdAt: '2026-12-28T01:' + String(i).padStart(2, '0') + ':00.000Z' });
  }
});
afterAll(async () => { await ctx.close(); });

describe('T-05 AI Copilot 后端', () => {
  it('SSE meta/delta/draft/done、scope 保留首条、云端历史与外部请求体价格零泄露', async () => {
    ctx.mock.reset();
    ctx.mock.enqueue({ text: 'Analysis body\n---DRAFT---\nDear buyer, thank you for your inquiry.\n---DRAFT_ZH---\n尊敬的买家，感谢询盘。', chunks: ['Analysis ', 'body\n---DRAFT---\nDear buyer, thank you for your inquiry.', '\n---DRAFT_ZH---\n尊敬的买家，感谢询盘。'] });
    const res = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + conversationId + '/ai/chat', {
      method: 'POST',
      body: { question: '请分析客户需求并起草回复', scope: 20, productIds, includeDraft: true },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    const events = parseSse(await res.text());
    const meta = events.find((event) => event.event === 'meta')!.data;
    expect(meta).toMatchObject({ model: 'mock-model-a', readCount: 21 });
    expect(typeof meta.requestId).toBe('string');
    const deltas = events.filter((event) => event.event === 'delta').map((event) => event.data.text);
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    const draft = events.find((event) => event.event === 'draft')!.data;
    expect(draft.text).toContain('Dear buyer');
    expect(draft.textZh).toContain('尊敬的买家');
    expect(events.find((event) => event.event === 'done')!.data).toEqual({ truncated: false });

    const captured = ctx.mock.requests.at(-1)!;
    const requestText = JSON.stringify(captured.body);
    expect(requestText).toContain('First inquiry: need solar pumps');
    for (const forbidden of ['unitCost', 'costTiers', 'defaultPrice', 'defaultCurrency', '987.65', '432.1', 'SECRET_INTERNAL_NOTE_DO_NOT_SEND', 'private-buyer@example.com', '+49 555 0100', 'supplier', 'supplierPrices']) {
      expect(requestText, forbidden).not.toContain(forbidden);
    }

    const historyRes = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + conversationId + '/ai/history');
    const history = ((await historyRes.json()) as { history: any[] }).history;
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ role: 'user', content: '请分析客户需求并起草回复' });
    expect(history[1]).toMatchObject({ role: 'assistant' });
    expect(history[1].meta).toMatchObject({ scope: 20, readCount: 21, productIds, truncated: false, model: 'mock-model-a' });
  });

  it('scope=all 读取全部并透传 truncated；超过 5 个产品返回 400；历史可清空', async () => {
    ctx.mock.enqueue({ text: 'All scope answer', finishReason: 'length' });
    const res = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + conversationId + '/ai/chat', {
      method: 'POST', body: { question: '全部范围总结', scope: 'all', productIds: [], includeDraft: false },
    });
    const events = parseSse(await res.text());
    expect(events.find((event) => event.event === 'meta')!.data.readCount).toBe(31);
    expect(events.find((event) => event.event === 'done')!.data).toEqual({ truncated: true });
    expect(events.some((event) => event.event === 'draft')).toBe(false);

    const beforeBad = ctx.mock.requests.length;
    const bad = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + conversationId + '/ai/chat', { method: 'POST', body: { question: 'too many', productIds: [1, 2, 3, 4, 5, 6] } });
    expect(bad.status).toBe(400);
    expect(ctx.mock.requests.length).toBe(beforeBad);

    const del = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + conversationId + '/ai/history', { method: 'DELETE' });
    expect(del.status).toBe(200);
    const history = await (await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + conversationId + '/ai/history')).json() as { history: any[] };
    expect(history.history).toHaveLength(0);
  });

  it('stop 端点与客户端断连均中止上游 Mock 请求', async () => {
    ctx.mock.reset();
    ctx.mock.enqueue({ chunks: ['one ', 'two ', 'three ', 'four ', 'five'], chunkDelayMs: 120 });
    const res = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + conversationId + '/ai/chat', { method: 'POST', body: { question: 'slow stop', scope: 20, productIds: [] } });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let requestId = '';
    while (!requestId) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
      const parsed = parseSse(text);
      const meta = parsed.find((event) => event.event === 'meta');
      if (meta) requestId = meta.data.requestId;
    }
    expect(requestId).toBeTruthy();
    const stop = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + conversationId + '/ai/stop', { method: 'POST', body: { requestId } });
    expect(await stop.json()).toMatchObject({ ok: true, stopped: true });
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    expect(text).toContain('已停止生成');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ctx.mock.abortedRequests).toBeGreaterThanOrEqual(1);

    ctx.mock.reset();
    ctx.mock.enqueue({ chunks: ['a ', 'b ', 'c ', 'd '], chunkDelayMs: 100 });
    const controller = new AbortController();
    const response = await ctx.app.request('/api/inbox/conversations/' + conversationId + '/ai/chat', {
      method: 'POST', signal: controller.signal,
      headers: { Cookie: ctx.adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'disconnect abort', scope: 20, productIds: [] }),
    });
    const abortReader = response.body!.getReader();
    await abortReader.read();
    controller.abort();
    try {
      while (!(await abortReader.read()).done) { /* drain */ }
    } catch { /* aborted stream may reject */ }
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(ctx.mock.abortedRequests).toBeGreaterThanOrEqual(1);
  });

  it('零配置返回 409 AI_NOT_CONFIGURED；self 数据范围用户访问他人会话 403 且零上游请求', async () => {
    const role = ctx.db.insert(schema.roles).values({ code: 'ai_self_scope', name: 'AI Self Scope', description: '', dataScope: 'self', permissionsJson: JSON.stringify(['customers.view', 'customers.edit', 'products.view']), isSystem: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).returning().get();
    const user = ctx.db.insert(schema.users).values({ name: 'Self User', email: 'ai-self@test.local', username: 'aiself', passwordHash: hashPassword('self12345'), role: 'sales', roleId: role.id, active: true }).returning().get();
    ctx.db.insert(schema.userRoles).values({ userId: user.id, roleId: role.id }).run();
    const selfCookie = await ctx.login('ai-self@test.local', 'self12345');
    const before = ctx.mock.requests.length;
    const denied = await ctx.req(selfCookie, '/api/inbox/conversations/' + conversationId + '/ai/chat', { method: 'POST', body: { question: 'steal', scope: 20, productIds: [] } });
    expect(denied.status).toBe(403);
    const histDenied = await ctx.req(selfCookie, '/api/inbox/conversations/' + conversationId + '/ai/history');
    expect(histDenied.status).toBe(403);
    expect(ctx.mock.requests.length).toBe(before);

    const engines = await (await ctx.req(ctx.adminCookie, '/api/ai/engines')).json() as { engines: any[] };
    for (const engine of engines.engines) await ctx.req(ctx.adminCookie, '/api/ai/engines/' + engine.id, { method: 'DELETE' });
    const noCfg = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + conversationId + '/ai/chat', { method: 'POST', body: { question: 'hi', scope: 20, productIds: [] } });
    expect(noCfg.status).toBe(409);
    expect(((await noCfg.json()) as { error: string }).error).toBe('AI_NOT_CONFIGURED');
  });
});
