import { createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockMetaScript {
  status?: number;
  body?: unknown;
  errorMessage?: string;
  delayMs?: number;
  hang?: boolean;
  dropConnection?: boolean;
  messageId?: string;
  mediaId?: string;
  templates?: unknown[];
}

export interface CapturedMetaRequest {
  method: string;
  path: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
  rawBody: string;
  rawBytes: Buffer;
}

export interface CapturedMediaUpload {
  filename: string;
  mimeType: string;
  bytes: Buffer;
}

export function sign(rawBody: Buffer | string, appSecret: string): string {
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  return 'sha256=' + createHmac('sha256', appSecret).update(body).digest('hex');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ms <= 0) { resolve(); return; }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
  });
}

function parseMultipart(raw: Buffer, contentType: string): { fields: Record<string, string>; files: { field: string; filename: string; mimeType: string; bytes: Buffer }[] } {
  const result = { fields: {} as Record<string, string>, files: [] as { field: string; filename: string; mimeType: string; bytes: Buffer }[] };
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) return result;
  const delimiter = Buffer.from('--' + boundary);
  let offset = raw.indexOf(delimiter);
  if (offset < 0) return result;
  offset += delimiter.length;
  while (offset < raw.length) {
    if (raw.subarray(offset, offset + 2).toString('latin1') === '--') break;
    if (raw.subarray(offset, offset + 2).toString('latin1') === '\r\n') offset += 2;
    const headerEnd = raw.indexOf(Buffer.from('\r\n\r\n'), offset);
    if (headerEnd < 0) break;
    const headerText = raw.subarray(offset, headerEnd).toString('utf8');
    const next = raw.indexOf(delimiter, headerEnd + 4);
    if (next < 0) break;
    let contentEnd = next;
    if (raw.subarray(contentEnd - 2, contentEnd).toString('latin1') === '\r\n') contentEnd -= 2;
    const bytes = raw.subarray(headerEnd + 4, contentEnd);
    const nameMatch = /name="([^"]*)"/i.exec(headerText);
    const filenameMatch = /filename="([^"]*)"/i.exec(headerText);
    const mimeMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);
    const field = nameMatch?.[1] ?? '';
    if (filenameMatch) result.files.push({ field, filename: filenameMatch[1] ?? 'file', mimeType: (mimeMatch?.[1] ?? 'application/octet-stream').trim(), bytes: Buffer.from(bytes) });
    else result.fields[field] = bytes.toString('utf8');
    offset = next + delimiter.length;
  }
  return result;
}

/** 本地零外网 Mock Meta Graph API Server：协议回放 + 全量请求捕获 + 可脚本化错误/超时。 */
export class MockMetaServer {
  private server: http.Server;
  private scripts: MockMetaScript[] = [];
  private templatePages: unknown[][] = [];
  private media = new Map<string, { bytes: Buffer; mimeType: string }>();
  private messageCounter = 0;
  private mediaCounter = 0;
  url = '';
  requests: CapturedMetaRequest[] = [];
  requestCounts: Record<string, number> = {};
  abortedRequests = 0;
  mediaUploads: CapturedMediaUpload[] = [];
  templates: unknown[] = [];
  verifiedName = 'Mock Verified Business';
  displayPhoneNumber = '+1 555 0100';

  constructor() {
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
  }

  enqueue(script: MockMetaScript): void { this.scripts.push(script); }
  reset(): void {
    this.scripts = [];
    this.requests = [];
    this.requestCounts = {};
    this.abortedRequests = 0;
    this.mediaUploads = [];
    this.messageCounter = 0;
    this.mediaCounter = 0;
  }
  setMedia(id: string, bytes: Buffer, mimeType: string): void { this.media.set(id, { bytes, mimeType }); }
  addMedia(id: string, bytes: Buffer, mimeType: string): void { this.setMedia(id, bytes, mimeType); }
  setTemplatePages(pages: unknown[][]): void { this.templatePages = pages; }
  sign(rawBody: Buffer | string, appSecret: string): string { return sign(rawBody, appSecret); }
  countPath(substring: string): number { return this.requests.filter((r) => r.path.includes(substring)).length; }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = 'http://127.0.0.1:' + (this.server.address() as AddressInfo).port;
    return this;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBytes = Buffer.concat(chunks);
    const url = req.url ?? '/';
    const pathname = url.split('?')[0] ?? '/';
    const rawBody = rawBytes.toString('utf8');
    let body: any = rawBody;
    const contentType = String(req.headers['content-type'] ?? '');
    if (contentType.includes('application/json') && rawBody) {
      try { body = JSON.parse(rawBody); } catch { body = rawBody; }
    } else if (contentType.includes('multipart/form-data')) {
      body = parseMultipart(rawBytes, contentType);
    }
    this.requests.push({ method: req.method ?? 'GET', path: pathname, url, headers: req.headers, body, rawBody, rawBytes });
    this.requestCounts[pathname] = (this.requestCounts[pathname] ?? 0) + 1;
    const segs = pathname.split('/').filter(Boolean);
    const lastSegment = segs.at(-1) ?? 'root';
    this.requestCounts[lastSegment] = (this.requestCounts[lastSegment] ?? 0) + 1;
    let aborted = false;
    res.on('close', () => { if (!res.writableEnded) { aborted = true; this.abortedRequests += 1; } });
    const script = this.scripts.shift() ?? {};
    try {
      await sleep(script.delayMs ?? 0, aborted ? AbortSignal.abort() : undefined);
      if (res.destroyed) return;
      if (script.dropConnection || script.hang) {
        if (script.dropConnection) { req.socket.destroy(); return; }
        // 挂起直到客户端主动断开（测试 Graph 15s 超时或 abort）
        await new Promise<void>((resolve) => { res.on('close', resolve); req.on('close', resolve); const timer = setTimeout(resolve, 65_000); timer.unref?.(); });
        if (!res.writableEnded && !res.destroyed) res.end();
        return;
      }
      if ((script.status ?? 200) !== 200) {
        res.writeHead(script.status ?? 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: script.errorMessage ?? 'Mock Meta Graph error ' + script.status, type: 'OAuthException', code: script.status ?? 500 } }));
        return;
      }
      if (pathname.startsWith('/media-bytes/')) {
        const id = decodeURIComponent(segs[1] ?? '');
        const item = this.media.get(id) ?? this.media.values().next().value as { bytes: Buffer; mimeType: string } | undefined;
        if (!item) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'media not found' } })); return; }
        res.writeHead(200, { 'Content-Type': item.mimeType, 'Content-Length': String(item.bytes.length) });
        res.end(item.bytes);
        return;
      }
      const versionMatch = /^\/(v\d+\.\d+)\/(.+)$/.exec(pathname);
      if (!versionMatch) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'mock endpoint not found: ' + pathname } })); return; }
      const rest = versionMatch[2]!.split('/').filter(Boolean);
      const method = req.method ?? 'GET';
      if (script.body !== undefined) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(script.body));
        return;
      }
      if (method === 'POST' && rest.length === 2 && rest[1] === 'media') {
        const parsed = body && typeof body === 'object' && Array.isArray(body.files) ? body as { fields: Record<string, string>; files: { filename: string; mimeType: string; bytes: Buffer }[] } : null;
        const file = parsed?.files[0];
        if (file) this.mediaUploads.push({ filename: file.filename, mimeType: parsed?.fields?.mime_type || parsed?.fields?.type || file.mimeType, bytes: file.bytes });
        const id = script.mediaId ?? 'media-' + (++this.mediaCounter);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id }));
        return;
      }
      if (method === 'POST' && rest.length === 2 && rest[1] === 'messages') {
        const messageId = script.messageId ?? 'wamid.mock.' + (++this.messageCounter) + '.' + randomBytes(4).toString('hex');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ messaging_product: 'whatsapp', contacts: [{ input: body?.to, wa_id: body?.to }], messages: [{ id: messageId }] }));
        return;
      }
      if (method === 'GET' && rest.length === 2 && rest[1] === 'message_templates') {
        if (this.templatePages.length > 0) {
          const query = new URLSearchParams(url.split('?')[1] ?? '');
          const after = query.get('after');
          const pageIndex = after?.startsWith('page-') ? Number(after.slice(5)) : 0;
          const data = this.templatePages[pageIndex] ?? [];
          const nextIndex = pageIndex + 1;
          const hasNext = nextIndex < this.templatePages.length;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data, paging: { cursors: { before: 'page-' + pageIndex, after: hasNext ? 'page-' + nextIndex : undefined }, ...(hasNext ? { next: this.url + pathname + '?limit=200&after=page-' + nextIndex } : {}) } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: script.templates ?? this.templates, paging: {} }));
        return;
      }
      if (method === 'GET' && rest.length === 1) {
        const idOrPhone = rest[0]!;
        const query = new URLSearchParams(url.split('?')[1] ?? '');
        if (query.has('fields') || !this.media.has(idOrPhone)) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: idOrPhone, verified_name: this.verifiedName, display_phone_number: this.displayPhoneNumber }));
          return;
        }
        const item = this.media.get(idOrPhone)!;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: idOrPhone, url: this.url + '/media-bytes/' + encodeURIComponent(idOrPhone), mime_type: item.mimeType, file_size: item.bytes.length, sha256: '' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock endpoint not found: ' + pathname } }));
    } catch (error) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(499, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
      }
    }
  }
}
