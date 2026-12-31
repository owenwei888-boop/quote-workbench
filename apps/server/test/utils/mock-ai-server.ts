import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockAiScript {
  status?: number;
  text?: string;
  chunks?: string[];
  finishReason?: string;
  delayMs?: number;
  chunkDelayMs?: number;
  errorMessage?: string;
}

export interface CapturedAiRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
  rawBody: string;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ms <= 0) { resolve(); return; }
    const timer = setTimeout(resolve, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 本地零外网 Mock AI Server：真实协议格式 + 全量请求捕获 + 可脚本化错误/延迟。 */
export class MockAiServer {
  private server: http.Server;
  private scripts: MockAiScript[] = [];
  requests: CapturedAiRequest[] = [];
  abortedRequests = 0;
  models = ['mock-model-a', 'mock-model-b', 'whisper-large-v3-turbo'];
  url = '';

  constructor() {
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
  }

  enqueue(script: MockAiScript): void {
    this.scripts.push(script);
  }

  reset(): void {
    this.scripts = [];
    this.requests = [];
    this.abortedRequests = 0;
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address() as AddressInfo;
    this.url = 'http://127.0.0.1:' + address.port;
    return this;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body: any = rawBody;
    if ((req.headers['content-type'] ?? '').includes('application/json') && rawBody) {
      try { body = JSON.parse(rawBody); } catch { body = rawBody; }
    }
    this.requests.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body, rawBody });
    let aborted = false;
    res.on('close', () => { if (!res.writableEnded) { aborted = true; this.abortedRequests += 1; } });

    const script = this.scripts.shift() ?? {};
    const url = req.url ?? '/';
    try {
      await sleep(script.delayMs ?? 0, aborted ? AbortSignal.abort() : undefined);
      if (res.destroyed) return;

      if (url.split('?')[0] === '/v1/models' || url.split('?')[0] === '/v1beta/models') {
        if (url.startsWith('/v1beta/models')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ models: this.models.map((name) => ({ name: 'models/' + name })) }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: this.models.map((id) => ({ id })) }));
        }
        return;
      }

      if ((script.status ?? 200) !== 200) {
        res.writeHead(script.status ?? 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: script.errorMessage ?? 'mock error ' + script.status } }));
        return;
      }

      const text = script.text ?? 'Mock AI response.';
      const chunks = script.chunks ?? [text];
      const stream = Boolean(body?.stream) || url.includes('streamGenerateContent');
      const finish = script.finishReason ?? 'stop';

      if (url.includes('/audio/transcriptions')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text, language: 'en' }));
        return;
      }
      if (url.includes('/v1/messages')) {
        if (!stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'msg_mock', type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: finish === 'length' ? 'max_tokens' : 'end_turn' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        for (const piece of chunks) {
          if (script.chunkDelayMs) await sleep(script.chunkDelayMs);
          if (res.destroyed) return;
          res.write('event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: piece } }) + '\n\n');
        }
        res.write('event: message_delta\ndata: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: finish === 'length' ? 'max_tokens' : 'end_turn' } }) + '\n\n');
        res.write('event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n');
        res.end();
        return;
      }
      if (url.includes(':streamGenerateContent')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        for (const piece of chunks) {
          if (script.chunkDelayMs) await sleep(script.chunkDelayMs);
          if (res.destroyed) return;
          res.write('data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: piece }] } }] }) + '\n\n');
        }
        res.write('data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: '' }] }, finishReason: finish === 'length' ? 'MAX_TOKENS' : 'STOP' }] }) + '\n\n');
        res.end();
        return;
      }
      if (url.includes(':generateContent')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: finish === 'length' ? 'MAX_TOKENS' : 'STOP' }] }));
        return;
      }
      if (url.includes('/v1/chat/completions')) {
        if (!stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'chatcmpl_mock', model: body?.model ?? 'mock-model', choices: [{ message: { role: 'assistant', content: text }, finish_reason: finish }] }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        for (const piece of chunks) {
          if (script.chunkDelayMs) await sleep(script.chunkDelayMs);
          if (res.destroyed) return;
          res.write('data: ' + JSON.stringify({ id: 'chatcmpl_mock', model: body?.model ?? 'mock-model', choices: [{ delta: { content: piece }, finish_reason: null }] }) + '\n\n');
        }
        res.write('data: ' + JSON.stringify({ id: 'chatcmpl_mock', model: body?.model ?? 'mock-model', choices: [{ delta: {}, finish_reason: finish }] }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock endpoint not found: ' + url } }));
    } catch (error) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(499, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
      }
    }
  }
}
