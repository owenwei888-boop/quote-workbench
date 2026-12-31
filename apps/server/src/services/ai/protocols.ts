import { assertSafeOutboundUrl, OutboundSecurityError } from '../../lib/ssrf.js';

export type TextProtocol = 'deepseek' | 'gemini' | 'anthropic' | 'openai_compat';
export type AudioProtocol = 'whisper_compat' | 'gemini_audio';
export type AiProtocol = TextProtocol | AudioProtocol;

export interface AiMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiChatChunk {
  delta: string;
  finishReason?: string;
}

export interface ChatOptions {
  protocol: AiProtocol;
  baseUrl?: string;
  apiKey: string;
  model: string;
  messages: AiMessage[];
  stream?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
}

export interface TranscribeOptions {
  protocol: AiProtocol;
  baseUrl?: string;
  apiKey: string;
  model: string;
  file: { bytes: Buffer; filename: string; mimeType: string };
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class AiProtocolError extends Error {
  code: string;
  status?: number;
  retryable: boolean;
  constructor(code: string, message: string, status?: number, retryable = false) {
    super(message);
    this.name = 'AiProtocolError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

export const DEFAULT_BASE_URLS: Record<AiProtocol, string> = {
  deepseek: 'https://api.deepseek.com',
  gemini: 'https://generativelanguage.googleapis.com',
  anthropic: 'https://api.anthropic.com',
  openai_compat: 'https://api.openai.com',
  whisper_compat: 'https://api.openai.com',
  gemini_audio: 'https://generativelanguage.googleapis.com',
};

export const DEFAULT_MODELS: Record<AiProtocol, string> = {
  deepseek: 'deepseek-chat',
  gemini: 'gemini-2.5-flash',
  anthropic: 'claude-sonnet-4-20250514',
  openai_compat: 'gpt-4o-mini',
  whisper_compat: 'whisper-large-v3-turbo',
  gemini_audio: 'gemini-2.5-flash',
};

function trimBase(baseUrl: string | undefined, protocol: AiProtocol): string {
  return (baseUrl?.trim() || DEFAULT_BASE_URLS[protocol]).replace(/\/+$/, '');
}
function v1(base: string): string {
  return base.endsWith('/v1') ? base : base + '/v1';
}
function v1beta(base: string): string {
  return base.endsWith('/v1beta') ? base : base + '/v1beta';
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function makeController(external: AbortSignal | undefined, timeoutMs: number, timeoutCode = 'AI_TIMEOUT') {
  const controller = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
  };
  const onAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener('abort', onAbort, { once: true });
  }
  arm();
  return {
    signal: controller.signal,
    arm,
    timedOut: () => timedOut,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      if (external) external.removeEventListener('abort', onAbort);
    },
  };
}

async function readError(response: Response): Promise<string> {
  // 不向前端原样回显上游响应体，避免借助错误消息形成内网盲读通道。
  return '上游 AI 服务返回错误（HTTP ' + response.status + '）';
}

async function requestJson<T>(url: string, init: RequestInit, externalSignal: AbortSignal | undefined, timeoutMs: number): Promise<T> {
  const timeout = makeController(externalSignal, timeoutMs);
  try {
    await assertSafeOutboundUrl(url);
    const response = await fetch(url, { ...init, signal: timeout.signal, redirect: 'error' });
    if (!response.ok) {
      const message = await readError(response);
      throw new AiProtocolError('AI_HTTP_' + response.status, message, response.status, response.status === 429 || response.status >= 500);
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof AiProtocolError) throw error;
    if (error instanceof OutboundSecurityError) throw new AiProtocolError('AI_URL_BLOCKED', error.message, undefined, false);
    if (externalSignal?.aborted) throw error;
    if (timeout.timedOut()) throw new AiProtocolError('AI_TIMEOUT', 'AI 请求超时', undefined, true);
    if (isAbortLike(error)) throw new AiProtocolError('AI_TIMEOUT', 'AI 请求超时', undefined, true);
    throw new AiProtocolError('AI_NETWORK', error instanceof Error ? error.message : '网络请求失败', undefined, true);
  } finally {
    timeout.cleanup();
  }
}

async function* sseData(response: Response, timeout: ReturnType<typeof makeController>, externalSignal?: AbortSignal): AsyncGenerator<string> {
  if (!response.body) throw new AiProtocolError('AI_BAD_RESPONSE', '上游未返回流式响应体');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (externalSignal?.aborted) throw error;
        if (timeout.timedOut()) throw new AiProtocolError('AI_TIMEOUT', 'AI 流式响应首包超时', undefined, true);
        throw new AiProtocolError('AI_NETWORK', error instanceof Error ? error.message : '流式读取失败', undefined, true);
      }
      if (chunk.done) break;
      timeout.arm();
      buffer += decoder.decode(chunk.value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n')
          .trim();
        if (data) yield data;
        boundary = buffer.indexOf('\n\n');
      }
    }
    const tail = buffer.trim();
    if (tail) {
      const data = tail
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
        .trim();
      if (data) yield data;
    }
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
}

function finishReasonOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  if (value === 'max_tokens' || value === 'MAX_TOKENS' || value === 'length') return 'length';
  if (value === 'stop' || value === 'end_turn' || value === 'STOP') return 'stop';
  return value.toLowerCase();
}

function buildTextRequest(options: ChatOptions, stream: boolean): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const protocol = options.protocol;
  const model = options.model.trim() || DEFAULT_MODELS[protocol] || '';
  const messages = options.messages;
  if (protocol === 'deepseek' || protocol === 'openai_compat') {
    const base = trimBase(options.baseUrl, protocol);
    return {
      url: v1(base) + '/chat/completions',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + options.apiKey },
      body: {
        model,
        messages: messages.map((m) => ({ role: m.role, content: m.content })),
        stream,
        ...(stream ? { stream_options: { include_usage: false } } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        max_tokens: options.maxTokens ?? 2048,
      },
    };
  }
  if (protocol === 'anthropic') {
    const base = trimBase(options.baseUrl, protocol);
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    return {
      url: v1(base) + '/messages',
      headers: { 'Content-Type': 'application/json', 'x-api-key': options.apiKey, 'anthropic-version': '2023-06-01' },
      body: {
        model,
        max_tokens: options.maxTokens ?? 2048,
        messages: messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
        ...(system ? { system } : {}),
        stream,
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        // 混合思考默认关闭：不传 thinking 字段。
      },
    };
  }
  if (protocol === 'gemini') {
    const base = trimBase(options.baseUrl, protocol);
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const cleanModel = model.replace(/^models\//, '');
    return {
      url: v1beta(base) + '/models/' + encodeURIComponent(cleanModel) + ':' + action,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': options.apiKey },
      body: {
        contents: messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        generationConfig: {
          maxOutputTokens: options.maxTokens ?? 2048,
          thinkingConfig: { thinkingBudget: 0 },
          ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        },
      },
    };
  }
  throw new AiProtocolError('UNSUPPORTED_PROTOCOL', '不支持的文本 AI 协议：' + String(protocol));
}

export async function chatNonStream(options: ChatOptions): Promise<{ text: string; finishReason?: string; model: string }> {
  const request = buildTextRequest(options, false);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const data = await requestJson<any>(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(request.body) }, options.signal, timeoutMs);
  if (options.protocol === 'anthropic') {
    const text = Array.isArray(data.content) ? data.content.filter((p: any) => p.type === 'text').map((p: any) => p.text ?? '').join('') : '';
    return { text, finishReason: finishReasonOf(data.stop_reason), model: options.model };
  }
  if (options.protocol === 'gemini') {
    const candidate = data.candidates?.[0];
    const text = (candidate?.content?.parts ?? []).map((p: any) => p.text ?? '').join('');
    return { text, finishReason: finishReasonOf(candidate?.finishReason), model: options.model };
  }
  const choice = data.choices?.[0];
  return { text: choice?.message?.content ?? '', finishReason: finishReasonOf(choice?.finish_reason), model: data.model ?? options.model };
}

export async function* chatStream(options: ChatOptions): AsyncGenerator<AiChatChunk> {
  const request = buildTextRequest(options, true);
  const timeout = makeController(options.signal, options.timeoutMs ?? 30_000);
  let response: Response;
  try {
    await assertSafeOutboundUrl(request.url);
    response = await fetch(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(request.body), signal: timeout.signal, redirect: 'error' });
    if (!response.ok) {
      const message = await readError(response);
      throw new AiProtocolError('AI_HTTP_' + response.status, message, response.status, response.status === 429 || response.status >= 500);
    }
  } catch (error) {
    timeout.cleanup();
    if (error instanceof AiProtocolError) throw error;
    if (error instanceof OutboundSecurityError) throw new AiProtocolError('AI_URL_BLOCKED', error.message, undefined, false);
    if (options.signal?.aborted) throw error;
    if (timeout.timedOut()) throw new AiProtocolError('AI_TIMEOUT', 'AI 流式响应首包超时', undefined, true);
    throw new AiProtocolError('AI_NETWORK', error instanceof Error ? error.message : '网络请求失败', undefined, true);
  }
  let finishReason: string | undefined;
  try {
    for await (const raw of sseData(response, timeout, options.signal)) {
      if (raw === '[DONE]') continue;
      let data: any;
      try { data = JSON.parse(raw); } catch { continue; }
      if (options.protocol === 'anthropic') {
        if (data.type === 'content_block_delta') {
          const delta = data.delta?.text ?? '';
          if (delta) yield { delta, finishReason };
        } else if (data.type === 'message_delta' && data.delta?.stop_reason) {
          finishReason = finishReasonOf(data.delta.stop_reason);
          yield { delta: '', finishReason };
        } else if (data.type === 'message_stop' && !finishReason) {
          finishReason = 'stop';
          yield { delta: '', finishReason };
        }
        continue;
      }
      if (options.protocol === 'gemini') {
        const candidate = data.candidates?.[0];
        const delta = (candidate?.content?.parts ?? []).map((p: any) => p.text ?? '').join('');
        if (candidate?.finishReason) finishReason = finishReasonOf(candidate.finishReason);
        if (delta || candidate?.finishReason) yield { delta, ...(finishReason ? { finishReason } : {}) };
        continue;
      }
      const choice = data.choices?.[0];
      const delta = choice?.delta?.content ?? '';
      if (choice?.finish_reason) finishReason = finishReasonOf(choice.finish_reason);
      if (delta || choice?.finish_reason) yield { delta, ...(finishReason ? { finishReason } : {}) };
    }
  } finally {
    timeout.cleanup();
  }
}

export function chat(options: ChatOptions & { stream: true }): AsyncIterable<AiChatChunk>;
export function chat(options: ChatOptions & { stream?: false }): Promise<{ text: string; finishReason?: string; model: string }>;
export function chat(options: ChatOptions): AsyncIterable<AiChatChunk> | Promise<{ text: string; finishReason?: string; model: string }> {
  return options.stream ? chatStream(options) : chatNonStream(options);
}

export async function transcribe(options: TranscribeOptions): Promise<{ text: string; lang?: string }> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const base = trimBase(options.baseUrl, options.protocol);
  if (options.protocol === 'whisper_compat') {
    const form = new FormData();
    form.append('model', options.model.trim() || DEFAULT_MODELS.whisper_compat);
    form.append('file', new Blob([new Uint8Array(options.file.bytes)], { type: options.file.mimeType }), options.file.filename);
    form.append('response_format', 'json');
    const data = await requestJson<{ text?: string; language?: string }>(
      v1(base) + '/audio/transcriptions',
      { method: 'POST', headers: { Authorization: 'Bearer ' + options.apiKey }, body: form },
      options.signal,
      timeoutMs,
    );
    return { text: String(data.text ?? '').trim(), ...(data.language ? { lang: data.language } : {}) };
  }
  if (options.protocol === 'gemini_audio') {
    const model = (options.model.trim() || DEFAULT_MODELS.gemini_audio).replace(/^models\//, '');
    const body = {
      contents: [{ parts: [{ text: 'Transcribe this audio accurately. Return only the transcript text.' }, { inline_data: { mime_type: options.file.mimeType, data: options.file.bytes.toString('base64') } }] }],
      generationConfig: { temperature: 0 },
    };
    const data = await requestJson<any>(
      v1beta(base) + '/models/' + encodeURIComponent(model) + ':generateContent',
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': options.apiKey }, body: JSON.stringify(body) },
      options.signal,
      timeoutMs,
    );
    const text = (data.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('').trim();
    return { text };
  }
  throw new AiProtocolError('UNSUPPORTED_PROTOCOL', '不支持的语音转写协议：' + String(options.protocol));
}

export async function listModels(options: { protocol: AiProtocol; baseUrl?: string; apiKey: string; signal?: AbortSignal }): Promise<string[]> {
  const protocol = options.protocol;
  const base = trimBase(options.baseUrl, protocol);
  if (protocol === 'anthropic') {
    const data = await requestJson<{ data?: { id?: string }[] }>(v1(base) + '/models', { headers: { 'x-api-key': options.apiKey, 'anthropic-version': '2023-06-01' } }, options.signal, 30_000);
    return (data.data ?? []).map((item) => item.id ?? '').filter(Boolean);
  }
  if (protocol === 'gemini' || protocol === 'gemini_audio') {
    const data = await requestJson<{ models?: { name?: string }[] }>(v1beta(base) + '/models', { headers: { 'x-goog-api-key': options.apiKey } }, options.signal, 30_000);
    return (data.models ?? []).map((item) => String(item.name ?? '').replace(/^models\//, '')).filter(Boolean);
  }
  const data = await requestJson<{ data?: { id?: string }[] }>(v1(base) + '/models', { headers: { Authorization: 'Bearer ' + options.apiKey } }, options.signal, 30_000);
  return (data.data ?? []).map((item) => item.id ?? '').filter(Boolean);
}

export function isProtocolError(error: unknown): error is AiProtocolError {
  return error instanceof AiProtocolError;
}

export function isAbortError(error: unknown): boolean {
  return isAbortLike(error);
}
