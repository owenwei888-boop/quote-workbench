import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import * as schema from '../src/db/schema.js';
import { detectLang, shouldSkipTranslation } from '../src/services/ai/translate.js';
import { setupAiTest, addConversation, addMessage, type AiTestContext } from './utils/ai-test-context.js';

let ctx: AiTestContext;

beforeAll(async () => {
  ctx = await setupAiTest();
  await ctx.createEngine({ name: '翻译文本引擎', isPrimary: true });
});
afterAll(async () => { await ctx.close(); });

async function waitFor<T>(fn: () => T | undefined | null, timeout = 1500): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('waitFor timeout');
}

describe('T-06 双向翻译后端', () => {
  it('detectLang 区分简繁/同语种/纯数字型号并跳过', () => {
    expect(detectLang('Need 500 pcs solar pump')).toBe('en');
    expect(detectLang('Hola, necesito una cotización')).toBe('es');
    expect(detectLang('需要太阳能水泵报价')).toBe('zh-CN');
    expect(detectLang('需要太陽能水泵報價')).toBe('zh-TW');
    expect(detectLang('500 pcs')).toBeNull();
    expect(detectLang('3SP1.8-65-D24')).toBeNull();
    expect(detectLang('230V 50Hz 750W 25mm')).toBeNull();
    expect(shouldSkipTranslation('hello', 'en')).toMatchObject({ skip: true });
    expect(shouldSkipTranslation('需要水泵', 'zh-CN')).toMatchObject({ skip: true });
    expect(shouldSkipTranslation('需要水泵', 'en')).toMatchObject({ skip: false });
  });

  it('入站自动翻译异步落库且不阻塞主响应；开关关闭时零上游调用', async () => {
    await ctx.req(ctx.adminCookie, '/api/ai/settings', { method: 'PUT', body: { inboundAutoTranslate: true, draftTranslate: true, workingLanguage: 'zh-CN' } });
    ctx.mock.reset();
    ctx.mock.enqueue({ delayMs: 180, text: '您好，我需要太阳能水泵的报价。' });
    const started = Date.now();
    const submitted = await ctx.submitInquiry({ name: 'Lucia', company: 'Solar Trade SL', email: 'lucia@example.es', subject: 'Cotización', message: 'Hola, necesito una cotización de bombas solares.' }, '203.0.113.21');
    const elapsed = Date.now() - started;
    expect(submitted.status).toBe(201);
    expect(elapsed).toBeLessThan(160);
    const ticket = ((await submitted.json()) as { ticket: string }).ticket;
    const convId = Number(ticket.replace('INQ-', ''));
    const row = await waitFor(() => {
      const message = ctx.sqlite.prepare('select content, lang, translation_text, translation_lang from messages where conversation_id = ? order by id desc limit 1').get(convId) as Record<string, any> | undefined;
      return message?.translation_text ? message : null;
    });
    expect(row).toMatchObject({ content: 'Hola, necesito una cotización de bombas solares.', lang: 'es', translation_text: '您好，我需要太阳能水泵的报价。', translation_lang: 'zh-CN' });
    expect(ctx.mock.requests).toHaveLength(1);
    expect(JSON.stringify(ctx.mock.requests[0]!.body)).toContain('Hola, necesito una cotización');

    await ctx.req(ctx.adminCookie, '/api/ai/settings', { method: 'PUT', body: { inboundAutoTranslate: false } });
    const before = ctx.mock.requests.length;
    expect((await ctx.submitInquiry({ email: 'off@example.com', message: 'Bonjour, merci de me donner un devis.' }, '203.0.113.22')).status).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(ctx.mock.requests.length).toBe(before);
  });

  it('气泡翻译缓存、人工修正锁定与重译 409；同语种/型号零调用', async () => {
    const convId = addConversation(ctx.db, ctx.adminId);
    const msgId = addMessage(ctx.db, convId, 'inbound', 'Guten Tag, ich brauche ein Angebot für Solarpumpen.');
    ctx.mock.reset();
    ctx.mock.enqueue({ text: '您好，我需要太阳能水泵的报价。' });
    const translated = await ctx.req(ctx.adminCookie, '/api/inbox/messages/' + msgId + '/translate', { method: 'POST', body: {} });
    expect(translated.status, await translated.clone().text()).toBe(200);
    expect(await translated.json()).toMatchObject({ translation: '您好，我需要太阳能水泵的报价。', skipped: false, lang: 'zh-CN' });
    const cached = ctx.sqlite.prepare('select translation_text, translation_lang, translation_locked from messages where id = ?').get(msgId) as Record<string, any>;
    expect(cached).toEqual({ translation_text: '您好，我需要太阳能水泵的报价。', translation_lang: 'zh-CN', translation_locked: 0 });

    const edited = await ctx.req(ctx.adminCookie, '/api/inbox/messages/' + msgId + '/translation', { method: 'PUT', body: { text: '人工修正译文：需要太阳能水泵报价', lang: 'zh-CN' } });
    expect(edited.status).toBe(200);
    const beforeLocked = ctx.mock.requests.length;
    const locked = await ctx.req(ctx.adminCookie, '/api/inbox/messages/' + msgId + '/translate', { method: 'POST', body: {} });
    expect(locked.status).toBe(409);
    expect(((await locked.json()) as { error: string }).error).toBe('TRANSLATION_LOCKED');
    expect(ctx.mock.requests.length).toBe(beforeLocked);

    const sameLang = addMessage(ctx.db, convId, 'inbound', 'Please check pump details.');
    const sameRes = await ctx.req(ctx.adminCookie, '/api/inbox/messages/' + sameLang + '/translate', { method: 'POST', body: { targetLang: 'en' } });
    expect(await sameRes.json()).toMatchObject({ skipped: true, translation: 'Please check pump details.' });
    const numberMsg = addMessage(ctx.db, convId, 'inbound', '500 pcs 3SP1.8-65-D24');
    const numRes = await ctx.req(ctx.adminCookie, '/api/inbox/messages/' + numberMsg + '/translate', { method: 'POST', body: { targetLang: 'zh-CN' } });
    expect(await numRes.json()).toMatchObject({ skipped: true, translation: '500 pcs 3SP1.8-65-D24' });
    expect(ctx.mock.requests.length).toBe(beforeLocked);
  });

  it('草稿翻译全局×个人双门禁、会话语种锁定与服务端同语种跳过', async () => {
    const convId = addConversation(ctx.db, ctx.adminId);
    addMessage(ctx.db, convId, 'inbound', 'Bonjour, merci de me confirmer le prix et le délai.');
    await ctx.req(ctx.adminCookie, '/api/ai/settings', { method: 'PUT', body: { draftTranslate: false, inboundAutoTranslate: false } });
    await ctx.req(ctx.adminCookie, '/api/me/ai-settings', { method: 'PUT', body: { draftTranslate: false } });
    ctx.mock.reset();
    const denied = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/translate-draft', { method: 'POST', body: { text: '您好，价格是十美元。', targetLang: 'en' } });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: string }).error).toBe('AI_DRAFT_TRANSLATE_DISABLED');
    expect(ctx.mock.requests).toHaveLength(0);

    await ctx.req(ctx.adminCookie, '/api/ai/settings', { method: 'PUT', body: { draftTranslate: true } });
    const personalDenied = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/translate-draft', { method: 'POST', body: { text: '您好，价格是十美元。', targetLang: 'en' } });
    expect(personalDenied.status).toBe(403);
    expect(ctx.mock.requests).toHaveLength(0);

    expect((await ctx.req(ctx.adminCookie, '/api/me/ai-settings', { method: 'PUT', body: { draftTranslate: true } })).status).toBe(200);
    const lang = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/reply-lang', { method: 'PUT', body: { lang: 'fr' } });
    expect(lang.status).toBe(200);
    ctx.mock.enqueue({ text: 'Bonjour, le prix est de dix dollars.' });
    const ok = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/translate-draft', { method: 'POST', body: { text: '您好，价格是十美元。' } });
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(await ok.json()).toMatchObject({ translation: 'Bonjour, le prix est de dix dollars.', targetLang: 'fr', skipped: false });
    expect(ctx.mock.requests).toHaveLength(1);
    const skipped = await ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/ai/translate-draft', { method: 'POST', body: { text: 'Bonjour, merci.', targetLang: 'fr' } });
    expect(await skipped.json()).toMatchObject({ skipped: true, translation: 'Bonjour, merci.' });
    expect(ctx.mock.requests).toHaveLength(1);
  });

  it('无会话权限账号调用翻译/草稿接口返回 403 且无上游调用', async () => {
    const role = ctx.db.insert(schema.roles).values({ code: 'translate_self_scope', name: 'Translate Self', description: '', dataScope: 'self', permissionsJson: JSON.stringify(['customers.view', 'customers.edit']), isSystem: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).returning().get();
    const user = ctx.db.insert(schema.users).values({ name: 'Self Translator', email: 'translate-self@test.local', username: 'translateself', passwordHash: hashPassword('self12345'), role: 'sales', roleId: role.id, active: true }).returning().get();
    ctx.db.insert(schema.userRoles).values({ userId: user.id, roleId: role.id }).run();
    const cookie = await ctx.login('translate-self@test.local', 'self12345');
    const convId = addConversation(ctx.db, ctx.adminId);
    const msgId = addMessage(ctx.db, convId, 'inbound', 'Bonjour, besoin de pompes.');
    const before = ctx.mock.requests.length;
    expect((await ctx.req(cookie, '/api/inbox/messages/' + msgId + '/translate', { method: 'POST', body: {} })).status).toBe(403);
    expect((await ctx.req(cookie, '/api/inbox/conversations/' + convId + '/ai/translate-draft', { method: 'POST', body: { text: '您好', targetLang: 'fr' } })).status).toBe(403);
    expect(ctx.mock.requests.length).toBe(before);
  });
});
