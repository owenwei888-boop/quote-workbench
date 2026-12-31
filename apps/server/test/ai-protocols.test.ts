import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MockAiServer } from './utils/mock-ai-server.js';
import { AiProtocolError, chatNonStream, chatStream, transcribe, type TextProtocol } from '../src/services/ai/protocols.js';

let mock: MockAiServer;
beforeAll(async () => { mock = await new MockAiServer().start(); });
afterAll(async () => { await mock.close(); });
beforeEach(() => { mock.reset(); });

const protocols: TextProtocol[] = ['openai_compat', 'deepseek', 'anthropic', 'gemini'];
const sampleMessages = [{ role: 'system' as const, content: 'system rule' }, { role: 'user' as const, content: 'hello' }];

describe('T-03 原生多协议适配与本地 Mock', () => {
  it('4 类文本协议流式聚合、协议请求格式与 thinking 关闭断言', async () => {
    for (const protocol of protocols) {
      mock.reset();
      mock.enqueue({ chunks: ['Hel', 'lo ', 'AI'], finishReason: 'stop' });
      let text = '';
      let finishReason: string | undefined;
      for await (const chunk of chatStream({ protocol, baseUrl: mock.url, apiKey: 'secret-' + protocol, model: 'mock-model-a', messages: sampleMessages })) {
        text += chunk.delta;
        if (chunk.finishReason) finishReason = chunk.finishReason;
      }
      expect(text).toBe('Hello AI');
      expect(finishReason).toBe('stop');
      const captured = mock.requests.at(-1)!;
      expect(captured.url).not.toContain('secret');
      if (protocol === 'openai_compat' || protocol === 'deepseek') {
        expect(captured.url).toBe('/v1/chat/completions');
        expect(captured.headers.authorization).toBe('Bearer secret-' + protocol);
        expect(captured.body.stream).toBe(true);
        expect(captured.body).not.toHaveProperty('reasoning_effort');
      } else if (protocol === 'anthropic') {
        expect(captured.url).toBe('/v1/messages');
        expect(captured.headers['x-api-key']).toBe('secret-anthropic');
        expect(captured.headers['anthropic-version']).toBe('2023-06-01');
        expect(captured.body.stream).toBe(true);
        expect(captured.body).not.toHaveProperty('thinking');
        expect(captured.body.system).toBe('system rule');
      } else {
        expect(captured.url).toBe('/v1beta/models/mock-model-a:streamGenerateContent?alt=sse');
        expect(captured.headers['x-goog-api-key']).toBe('secret-gemini');
        expect(captured.body.generationConfig.thinkingConfig.thinkingBudget).toBe(0);
        expect(captured.body).not.toHaveProperty('reasoning_effort');
      }
    }
  });

  it('4 类文本协议非流式返回与 2 类语音协议格式', async () => {
    for (const protocol of protocols) {
      mock.reset();
      mock.enqueue({ text: 'nonstream-' + protocol });
      const result = await chatNonStream({ protocol, baseUrl: mock.url, apiKey: 'secret', model: 'mock-model-a', messages: sampleMessages });
      expect(result.text).toBe('nonstream-' + protocol);
      const captured = mock.requests.at(-1)!;
      if (protocol === 'openai_compat' || protocol === 'deepseek') expect(captured.body.stream).toBe(false);
      if (protocol === 'anthropic') expect(captured.body).not.toHaveProperty('thinking');
      if (protocol === 'gemini') expect(captured.body.generationConfig.thinkingConfig.thinkingBudget).toBe(0);
    }
    mock.reset();
    mock.enqueue({ text: 'whisper transcript' });
    const whisper = await transcribe({ protocol: 'whisper_compat', baseUrl: mock.url, apiKey: 'whisper-key', model: 'whisper-large-v3-turbo', file: { bytes: Buffer.from('RIFF0000WAVEfmt '), filename: 'note.wav', mimeType: 'audio/wav' } });
    expect(whisper.text).toBe('whisper transcript');
    const wr = mock.requests.at(-1)!;
    expect(wr.url).toBe('/v1/audio/transcriptions');
    expect(wr.headers.authorization).toBe('Bearer whisper-key');
    expect(wr.rawBody).toContain('name="model"');
    expect(wr.rawBody).toContain('whisper-large-v3-turbo');
    expect(wr.rawBody).toContain('filename="note.wav"');

    mock.reset();
    mock.enqueue({ text: 'gemini transcript' });
    const ga = await transcribe({ protocol: 'gemini_audio', baseUrl: mock.url, apiKey: 'gemini-key', model: 'gemini-2.5-flash', file: { bytes: Buffer.from('RIFF-test-audio'), filename: 'note.wav', mimeType: 'audio/wav' } });
    expect(ga.text).toBe('gemini transcript');
    const gr = mock.requests.at(-1)!;
    expect(gr.url).toBe('/v1beta/models/gemini-2.5-flash:generateContent');
    expect(gr.body.contents[0].parts[1].inline_data.mime_type).toBe('audio/wav');
    expect(gr.body.contents[0].parts[1].inline_data.data).toBe(Buffer.from('RIFF-test-audio').toString('base64'));
  });

  it('超时与外部 abort 立即中断上游请求', async () => {
    mock.enqueue({ delayMs: 500, text: 'late' });
    await expect(chatNonStream({ protocol: 'openai_compat', baseUrl: mock.url, apiKey: 'k', model: 'm', messages: sampleMessages, timeoutMs: 40 })).rejects.toMatchObject({ code: 'AI_TIMEOUT' });

    mock.reset();
    mock.enqueue({ delayMs: 500, text: 'late abort' });
    const controller = new AbortController();
    const pending = chatNonStream({ protocol: 'openai_compat', baseUrl: mock.url, apiKey: 'k', model: 'm', messages: sampleMessages, signal: controller.signal, timeoutMs: 5000 });
    setTimeout(() => controller.abort(), 30);
    const started = Date.now();
    await expect(pending).rejects.toBeTruthy();
    expect(Date.now() - started).toBeLessThan(300);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(mock.abortedRequests).toBeGreaterThanOrEqual(1);
    expect(new AiProtocolError('X', 'x').code).toBe('X');
  });
});
