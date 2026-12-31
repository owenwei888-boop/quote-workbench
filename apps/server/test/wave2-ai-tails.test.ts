import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { aiEngines } from '../src/db/schema.js';
import { chatStream } from '../src/services/ai/protocols.js';
import { resetGatewayState } from '../src/services/ai/gateway.js';
import { setupAiTest, addConversation, parseSse, type AiTestContext } from './utils/ai-test-context.js';

let ctx: AiTestContext;
let convId = 0;

beforeAll(async () => {
  ctx = await setupAiTest();
  await ctx.createEngine({ name: '尾项引擎', baseUrl: ctx.mock.url, model: 'tail-model', isPrimary: true, extra: { temperature: 0.2 } });
  convId = addConversation(ctx.db, ctx.adminId, { email: 'tail@buyer.test', subject: 'Tails' });
});
afterAll(async () => { await ctx.close(); });

describe('T-11 D3 Wave 1 尾项 + 版本', () => {
  it('PUT /api/ai/engines/:id 仅传 name 不改其它字段；health 返回 0.24.0', async () => {
    const createdRes = await ctx.req(ctx.adminCookie, '/api/ai/engines');
    const engines = ((await createdRes.json()) as { engines: any[] }).engines;
    const engine = engines[0]!;
    const updated = await ctx.req(ctx.adminCookie, '/api/ai/engines/' + engine.id, { method: 'PUT', body: { name: '只改名' } });
    expect(updated.status).toBe(200);
    const after = ((await updated.json()) as { engine: any }).engine;
    expect(after).toMatchObject({ name: '只改名', baseUrl: ctx.mock.url, model: 'tail-model', enabled: true, isPrimary: true, extra: { temperature: 0.2 } });
    const row = ctx.db.select().from(aiEngines).where(eq(aiEngines.id, engine.id)).get()!;
    expect(row).toMatchObject({ name: '只改名', baseUrl: ctx.mock.url, model: 'tail-model', enabled: true, isPrimary: true });
    const health = await ctx.app.request('/api/health');
    expect((await health.json()) as { version: string }).toMatchObject({ version: '0.25.1' });
  });

  it('/ai/chat 网关失败清理孤立 user 行；正常完成保留两行；中止且有部分输出时保留两行并标 aborted:true', async () => {
    const clear = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/history', { method: 'DELETE' });
    expect(clear.status).toBe(200);
    ctx.mock.reset();
    ctx.mock.enqueue({ status: 429, errorMessage: 'rate limited' });
    const failed = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/chat', { method: 'POST', body: { question: 'will fail', includeDraft: false } });
    expect(failed.status).toBe(200);
    expect(await failed.text()).toContain('event: error');
    await new Promise((r) => setTimeout(r, 30));
    let history = ((await (await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/history')).json()) as { history: any[] }).history;
    expect(history).toHaveLength(0);

    resetGatewayState();
    ctx.mock.enqueue({ text: 'normal answer' });
    const okRes = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/chat', { method: 'POST', body: { question: 'normal', includeDraft: false } });
    const okEvents = parseSse(await okRes.text());
    expect(okEvents.find((e) => e.event === 'done')).toBeTruthy();
    history = ((await (await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/history')).json()) as { history: any[] }).history;
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ role: 'user', content: 'normal' });
    expect(history[1]).toMatchObject({ role: 'assistant', content: 'normal answer' });

    // 中止：已有部分 delta 时保留 user + assistant，并在 assistant.meta 标 aborted:true
    ctx.mock.reset();
    ctx.mock.enqueue({ chunks: ['partial-1 ', 'partial-2 ', 'partial-3 ', 'partial-4'], chunkDelayMs: 80 });
    const res = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/chat', { method: 'POST', body: { question: 'slow', includeDraft: false } });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    let requestId = '';
    while (!raw.includes('event: delta')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      raw += decoder.decode(chunk.value, { stream: true });
      const meta = parseSse(raw).find((e) => e.event === 'meta');
      if (meta?.data?.requestId) requestId = meta.data.requestId;
    }
    expect(requestId).toBeTruthy();
    const stop = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/stop', { method: 'POST', body: { requestId } });
    expect(await stop.json()).toMatchObject({ ok: true, stopped: true });
    while (true) { const chunk = await reader.read(); if (chunk.done) break; raw += decoder.decode(chunk.value, { stream: true }); }
    expect(raw).toContain('已停止生成');
    await new Promise((r) => setTimeout(r, 60));
    history = ((await (await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/history')).json()) as { history: any[] }).history;
    expect(history).toHaveLength(4);
    expect(history[2]).toMatchObject({ role: 'user', content: 'slow' });
    expect(history[3]).toMatchObject({ role: 'assistant' });
    expect(history[3]!.meta).toMatchObject({ aborted: true });
    expect(history[3]!.content).toContain('partial-1');
  });

  it('Anthropic 流解析仅取 delta.text，不混入 thinking 分片', async () => {
    const sse = [
      'event: content_block_delta',
      'data: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'SECRET_THINKING' } }),
      '',
      'event: content_block_delta',
      'data: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Visible Answer' } }),
      '',
      'event: message_delta',
      'data: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
      '',
      'event: message_stop',
      'data: ' + JSON.stringify({ type: 'message_stop' }),
      '',
    ].join('\n');
    const fetchMock = vi.fn(async () => new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      let text = '';
      for await (const chunk of chatStream({ protocol: 'anthropic', baseUrl: 'http://mock.local', apiKey: 'key', model: 'claude', messages: [{ role: 'user', content: 'hi' }] })) text += chunk.delta;
      expect(text).toBe('Visible Answer');
      expect(text).not.toContain('SECRET_THINKING');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
