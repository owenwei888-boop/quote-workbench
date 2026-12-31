import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { hashPassword } from '../src/auth/password.js';
import * as schema from '../src/db/schema.js';
import { loadConversationContext } from '../src/services/ai/context.js';
import { setupAiTest, addConversation, type AiTestContext } from './utils/ai-test-context.js';

let ctx: AiTestContext;
let tmpDir = '';
let convId = 0;

function wavBytes(extra = 'audio-sample'): Buffer {
  const header = Buffer.from('UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=', 'base64');
  return Buffer.concat([header, Buffer.from(extra)]);
}

async function uploadAudio(name: string, bytes: Buffer, mime = 'audio/wav'): Promise<Response> {
  const form = new FormData();
  form.set('file', new File([new Uint8Array(bytes)], name, { type: mime }));
  return ctx.req(ctx.adminCookie, '/api/inbox/conversations/' + convId + '/attachments', { method: 'POST', body: form });
}

async function waitFor<T>(fn: () => T | undefined | null, timeout = 2000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('waitFor timeout');
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-ai-audio-'));
  ctx = await setupAiTest({ uploadDir: tmpDir });
  await ctx.createEngine({ kind: 'audio', protocol: 'whisper_compat', name: '语音转写', model: 'whisper-large-v3-turbo' });
  convId = addConversation(ctx.db, ctx.adminId);
});
afterAll(async () => {
  await ctx.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('T-08 AI 语音附件与转写', () => {
  it('真实魔数/扩展名校验、25MB 限制、私有目录存储与鉴权读取', async () => {
    const fake = await uploadAudio('fake.mp3', Buffer.from('not really audio'), 'audio/mpeg');
    expect(fake.status).toBe(400);
    expect(((await fake.json()) as { error: string }).error).toBe('INVALID_AUDIO');
    const mismatch = await uploadAudio('fake.wav', Buffer.from('ID3-not-wave'), 'audio/wav');
    expect(mismatch.status).toBe(400);
    const huge = Buffer.alloc(25 * 1024 * 1024 + 1);
    huge.write('ID3', 0);
    const tooBig = await uploadAudio('huge.mp3', huge, 'audio/mpeg');
    expect(tooBig.status).toBe(400);
    expect(((await tooBig.json()) as { error: string }).error).toBe('FILE_TOO_LARGE');

    const created = await uploadAudio('voice.wav', wavBytes());
    expect(created.status, await created.clone().text()).toBe(201);
    const attachment = ((await created.json()) as { attachment: Record<string, any> }).attachment;
    const row = ctx.db.select().from(schema.inboxAttachments).where(eq(schema.inboxAttachments.id, attachment.id)).get()!;
    expect(path.basename(row.storedName)).toBe(row.storedName);
    expect(fs.existsSync(path.join(tmpDir, 'inbox-audio', row.storedName))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'products', row.storedName))).toBe(false);

    const unauth = await ctx.req(null, '/api/inbox/attachments/' + row.id + '/audio');
    expect(unauth.status).toBe(401);
    const ok = await ctx.req(ctx.adminCookie, '/api/inbox/attachments/' + row.id + '/audio');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('audio/wav');
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await ok.arrayBuffer()).subarray(0, 4).toString()).toBe('RIFF');
    expect((await ctx.req(null, '/uploads/inbox-audio/' + row.storedName)).status).toBe(404);

    const role = ctx.db.insert(schema.roles).values({ code: 'audio_self_scope', name: 'Audio Self', description: '', dataScope: 'self', permissionsJson: JSON.stringify(['customers.view']), isSystem: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).returning().get();
    const user = ctx.db.insert(schema.users).values({ name: 'Self Audio', email: 'audio-self@test.local', username: 'audioself', passwordHash: hashPassword('self12345'), role: 'sales', roleId: role.id, active: true }).returning().get();
    ctx.db.insert(schema.userRoles).values({ userId: user.id, roleId: role.id }).run();
    const selfCookie = await ctx.login('audio-self@test.local', 'self12345');
    expect((await ctx.req(selfCookie, '/api/inbox/attachments/' + row.id + '/audio')).status).toBe(403);
  });

  it('短音频同步转写落库缓存、multipart 协议断言、人工修正锁定与重转 409', async () => {
    const created = await uploadAudio('short.wav', wavBytes('short'));
    const attachment = ((await created.json()) as { attachment: { id: number } }).attachment;
    ctx.mock.reset();
    ctx.mock.enqueue({ text: 'Need three hundred solar pumps model 3SP-65.' });
    const res = await ctx.req(ctx.adminCookie, '/api/inbox/attachments/' + attachment.id + '/transcribe', { method: 'POST', body: {} });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'done', text: 'Need three hundred solar pumps model 3SP-65.', operationId: 1 });
    const row = ctx.db.select().from(schema.inboxAttachments).where(eq(schema.inboxAttachments.id, attachment.id)).get()!;
    expect(row).toMatchObject({ transcriptStatus: 'done', transcriptText: 'Need three hundred solar pumps model 3SP-65.', transcriptOpId: 1, transcriptLocked: false });
    const request = ctx.mock.requests.at(-1)!;
    expect(request.url).toBe('/v1/audio/transcriptions');
    expect(request.rawBody).toContain('name="file"');
    expect(request.rawBody).toContain('filename="audio.wav"');
    expect(request.rawBody).toContain('whisper-large-v3-turbo');

    const fixed = await ctx.req(ctx.adminCookie, '/api/inbox/attachments/' + attachment.id + '/transcript', { method: 'PUT', body: { text: 'Need 300 solar pumps model 3SP-65-D24.' } });
    expect(fixed.status).toBe(200);
    const lockedRow = ctx.db.select().from(schema.inboxAttachments).where(eq(schema.inboxAttachments.id, attachment.id)).get()!;
    expect(lockedRow).toMatchObject({ transcriptText: 'Need 300 solar pumps model 3SP-65-D24.', transcriptLocked: true, transcriptStatus: 'done' });
    const before = ctx.mock.requests.length;
    const blocked = await ctx.req(ctx.adminCookie, '/api/inbox/attachments/' + attachment.id + '/transcribe', { method: 'POST', body: {} });
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as { error: string }).error).toBe('TRANSCRIPT_LOCKED');
    expect(ctx.mock.requests.length).toBe(before);
    expect(loadConversationContext(ctx.db, convId, 'all').audios.some((audio) => audio.transcriptText === 'Need 300 solar pumps model 3SP-65-D24.')).toBe(true);
  });

  it('长音频异步 pending + 递增 operationId，慢旧任务晚归不覆盖新结果', async () => {
    const created = await uploadAudio('long.wav', wavBytes('long'));
    const attachment = ((await created.json()) as { attachment: { id: number } }).attachment;
    ctx.db.update(schema.inboxAttachments).set({ durationSec: 180 }).where(eq(schema.inboxAttachments.id, attachment.id)).run();
    ctx.mock.reset();
    ctx.mock.enqueue({ delayMs: 180, text: 'OLD_SLOW_TRANSCRIPT' });
    ctx.mock.enqueue({ text: 'NEW_FAST_TRANSCRIPT' });
    const first = await ctx.req(ctx.adminCookie, '/api/inbox/attachments/' + attachment.id + '/transcribe', { method: 'POST', body: {} });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: 'pending', operationId: 1 });
    await waitFor(() => ctx.mock.requests.length >= 1 ? true : null);
    const second = await ctx.req(ctx.adminCookie, '/api/inbox/attachments/' + attachment.id + '/transcribe', { method: 'POST', body: {} });
    expect(await second.json()).toMatchObject({ status: 'pending', operationId: 2 });
    const row = await waitFor(() => {
      const current = ctx.db.select().from(schema.inboxAttachments).where(eq(schema.inboxAttachments.id, attachment.id)).get();
      return current?.transcriptStatus === 'done' ? current : null;
    });
    await new Promise((resolve) => setTimeout(resolve, 220));
    const final = ctx.db.select().from(schema.inboxAttachments).where(eq(schema.inboxAttachments.id, attachment.id)).get()!;
    expect(final).toMatchObject({ transcriptStatus: 'done', transcriptText: 'NEW_FAST_TRANSCRIPT', transcriptOpId: 2, transcriptLocked: false });
    expect(row.transcriptText).toBe('NEW_FAST_TRANSCRIPT');
  });
});
