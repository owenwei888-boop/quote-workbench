import { ApiError } from './api';

export interface SseEvent {
  event: string;
  data: any;
}

/** POST + fetch ReadableStream 手工解析 SSE（不使用 EventSource）。 */
export async function streamSse(
  url: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal; onEvent: (event: SseEvent) => void },
): Promise<void> {
  const response = await fetch(url, {
    method: options.method ?? 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
  if (!response.ok) {
    let payload: { error?: string; message?: string } | null = null;
    try { payload = (await response.json()) as { error?: string; message?: string }; } catch { payload = null; }
    throw new ApiError(response.status, payload?.error ?? 'HTTP_ERROR', payload?.message ?? 'AI 请求失败（' + response.status + '）');
  }
  if (!response.body) throw new Error('浏览器不支持流式响应');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const emitBlock = (block: string) => {
    if (!block.trim()) return;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    const raw = dataLines.join('\n');
    if (!raw) return;
    let data: any = raw;
    try { data = JSON.parse(raw); } catch { /* keep raw */ }
    options.onEvent({ event, data });
  };
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        emitBlock(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
      }
    }
    const tail = buffer.trim();
    if (tail) emitBlock(tail);
  } finally {
    try { reader.cancel(); } catch { /* ignore */ }
  }
}

/** GET 模式 SSE（全局事件流 /api/v1/events/stream）；Promise 在流断开时 resolve，由调用方做退避重连。 */
export async function streamSseGet(url: string, options: { signal?: AbortSignal; onEvent: (event: SseEvent) => void }): Promise<void> {
  const response = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'text/event-stream' },
    signal: options.signal,
  });
  if (!response.ok) {
    let payload: { error?: string; message?: string } | null = null;
    try { payload = (await response.json()) as { error?: string; message?: string }; } catch { payload = null; }
    throw new ApiError(response.status, payload?.error ?? 'HTTP_ERROR', payload?.message ?? '实时连接失败（' + response.status + '）');
  }
  if (!response.body) throw new Error('浏览器不支持流式响应');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const emitBlock = (block: string) => {
    if (!block.trim()) return;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    const raw = dataLines.join('\n');
    if (!raw) return;
    let data: any = raw;
    try { data = JSON.parse(raw); } catch { /* keep raw */ }
    options.onEvent({ event, data });
  };
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        emitBlock(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
      }
    }
    const tail = buffer.trim();
    if (tail) emitBlock(tail);
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
}
