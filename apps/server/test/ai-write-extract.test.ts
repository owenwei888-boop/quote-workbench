import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import * as schema from '../src/db/schema.js';
import { setupAiTest, addConversation, addMessage, type AiTestContext } from './utils/ai-test-context.js';

let ctx: AiTestContext;
let convId = 0;
let messageCountBefore = 0;

beforeAll(async () => {
  ctx = await setupAiTest();
  await ctx.createEngine({ name: '写作提取引擎', isPrimary: true });
  convId = addConversation(ctx.db, ctx.adminId, { email: 'writing-secret@example.com', phone: '+1 555 9911', internalNote: 'OLD_INTERNAL_NOTE_SECRET' });
  addMessage(ctx.db, convId, 'inbound', 'Need 200 solar pumps, head 60m, FOB Ningbo, delivery within 30 days.');
  addMessage(ctx.db, convId, 'outbound', 'We will review your request.');
  const now = new Date().toISOString();
  ctx.db.insert(schema.inboxAttachments).values({ conversationId: convId, kind: 'audio', storedName: 'voice-1.wav', mimeType: 'audio/wav', sizeBytes: 1024, transcriptStatus: 'done', transcriptText: 'TRANSCRIPT_NEED_300_UNITS_PORT_MOMBASA', transcriptLang: 'en', transcriptLocked: true, transcriptOpId: 1, uploadedBy: ctx.adminId, createdAt: now, transcriptedAt: now }).run();
  messageCountBefore = ctx.db.select().from(schema.messages).all().length;
});
afterAll(async () => { await ctx.close(); });

describe('T-07 AI 写作、需求提取与内部备注', () => {
  it('润色/精简/正式化/拟回复只返回数据；拟回复上下文含转写且零价格/备注/联系方式泄露', async () => {
    for (const mode of ['polish', 'concise', 'formal'] as const) {
      ctx.mock.reset();
      ctx.mock.enqueue({ text: mode + ' result' });
      const res = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/write', { method: 'POST', body: { mode, text: '原始草稿 200 pcs FOB' } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ conversationId: convId, text: mode + ' result' });
      const requestText = JSON.stringify(ctx.mock.requests.at(-1)!.body);
      expect(requestText).toContain('原始草稿 200 pcs FOB');
      expect(requestText).not.toContain('OLD_INTERNAL_NOTE_SECRET');
    }
    ctx.mock.reset();
    ctx.mock.enqueue({ text: 'Dear buyer, we will follow up shortly.' });
    const reply = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/write', { method: 'POST', body: { mode: 'draft_reply' } });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ conversationId: convId, text: 'Dear buyer, we will follow up shortly.' });
    const requestText = JSON.stringify(ctx.mock.requests.at(-1)!.body);
    expect(requestText).toContain('TRANSCRIPT_NEED_300_UNITS_PORT_MOMBASA');
    for (const forbidden of ['OLD_INTERNAL_NOTE_SECRET', 'writing-secret@example.com', '+1 555 9911', 'unitCost', 'costTiers', 'defaultPrice', 'supplier']) {
      expect(requestText, forbidden).not.toContain(forbidden);
    }
    expect(ctx.db.select().from(schema.messages).all()).toHaveLength(messageCountBefore);
    expect(ctx.db.select().from(schema.conversations).all().find((row) => row.id === convId)!.internalNote).toBe('OLD_INTERNAL_NOTE_SECRET');
  });

  it('需求提取含省略未提及约束、含语音转写、截断 2000 且绝不直接写备注', async () => {
    ctx.mock.reset();
    ctx.mock.enqueue({ text: '产品：太阳能水泵\n数量：300\n'.padEnd(2400, 'x') });
    const beforeNote = ctx.db.select().from(schema.conversations).all().find((row) => row.id === convId)!.internalNote;
    const res = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/extract', { method: 'POST', body: {} });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { conversationId: number; content: string };
    expect(data.conversationId).toBe(convId);
    expect(data.content.length).toBe(2000);
    const requestText = JSON.stringify(ctx.mock.requests.at(-1)!.body);
    expect(requestText).toContain('未提及');
    expect(requestText).toContain('TRANSCRIPT_NEED_300_UNITS_PORT_MOMBASA');
    expect(requestText).not.toContain('OLD_INTERNAL_NOTE_SECRET');
    expect(ctx.db.select().from(schema.conversations).all().find((row) => row.id === convId)!.internalNote).toBe(beforeNote);
  });

  it('内部备注保存/读取/语种持久化与 2000 上限', async () => {
    const saved = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/notes', { method: 'PUT', body: { content: '新备注：优先跟进 300 台订单', replyLang: 'en', replyLangLocked: true } });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toMatchObject({ conversationId: convId, internalNote: '新备注：优先跟进 300 台订单', replyLang: 'en', replyLangLocked: true });
    const detail = await (await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId)).json() as { conversation: Record<string, any> };
    expect(detail.conversation).toMatchObject({ internalNote: '新备注：优先跟进 300 台订单', replyLang: 'en', replyLangLocked: true });
    const tooLong = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/notes', { method: 'PUT', body: { content: 'x'.repeat(2001) } });
    expect(tooLong.status).toBe(400);
  });

  it('越权会话 403 且零上游调用；零配置返回 409 AI_NOT_CONFIGURED', async () => {
    const role = ctx.db.insert(schema.roles).values({ code: 'write_self_scope', name: 'Write Self', description: '', dataScope: 'self', permissionsJson: JSON.stringify(['customers.view', 'customers.edit']), isSystem: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).returning().get();
    const user = ctx.db.insert(schema.users).values({ name: 'Self Writer', email: 'write-self@test.local', username: 'writeself', passwordHash: hashPassword('self12345'), role: 'sales', roleId: role.id, active: true }).returning().get();
    ctx.db.insert(schema.userRoles).values({ userId: user.id, roleId: role.id }).run();
    const cookie = await ctx.login('write-self@test.local', 'self12345');
    ctx.mock.reset();
    expect((await ctx.req(cookie, '/api/inbox/conversations/' + convId + '/ai/write', { method: 'POST', body: { mode: 'polish', text: 'x' } })).status).toBe(403);
    expect((await ctx.req(cookie, '/api/inbox/conversations/' + convId + '/ai/extract', { method: 'POST', body: {} })).status).toBe(403);
    expect(ctx.mock.requests).toHaveLength(0);

    const engines = await (await ctx.req(ctx.adminCookie, '/api/ai/engines')).json() as { engines: any[] };
    for (const engine of engines.engines) await ctx.req(ctx.adminCookie, '/api/ai/engines/' + engine.id, { method: 'DELETE' });
    const noCfg = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/extract', { method: 'POST', body: {} });
    expect(noCfg.status).toBe(409);
    expect(((await noCfg.json()) as { error: string }).error).toBe('AI_NOT_CONFIGURED');
  });
});
