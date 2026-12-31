import { detectAudio } from '../ai/transcribe.js';
import { strictUploadMime } from '../../lib/upload-magic.js';
import { assertSafeOutboundUrl, OutboundSecurityError } from '../../lib/ssrf.js';
import type { WhatsappConfig } from './config.js';

export const WHATSAPP_GRAPH_TIMEOUT_MS = 15_000;
export const WA_INBOUND_MEDIA_MAX_BYTES = 25 * 1024 * 1024;
export const WA_OUTBOUND_LIMITS: Record<WhatsappMediaKind, number> = {
  image: 5 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  document: 16 * 1024 * 1024,
};

export type WhatsappMediaKind = 'image' | 'audio' | 'video' | 'document';

export class WhatsappGraphError extends Error {
  code: string;
  status?: number;
  unknown: boolean;
  constructor(code: string, message: string, opts: { status?: number; unknown?: boolean } = {}) {
    super(message);
    this.name = 'WhatsappGraphError';
    this.code = code;
    this.status = opts.status;
    this.unknown = Boolean(opts.unknown);
  }
}

export function sanitizeWhatsappError(error: unknown, config?: Pick<WhatsappConfig, 'accessToken' | 'appSecret' | 'verifyToken' | 'relaySecret' | 'outboundProxyUrl'>): string {
  let message = error instanceof Error ? error.message : String(error);
  if (config) {
    for (const secret of [config.accessToken, config.appSecret, config.verifyToken, config.relaySecret, config.outboundProxyUrl]) {
      if (secret && secret.length > 0) message = message.split(secret).join('****');
    }
  }
  message = message
    .replace(/\b(sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+)\b/g, '****')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer ****')
    .replace(/(password|pass|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=****');
  return message.slice(0, 300);
}

function effectiveBaseUrl(config: Pick<WhatsappConfig, 'graphBaseUrl'>): string {
  return (config.graphBaseUrl?.trim() || 'https://graph.facebook.com').replace(/\/+$/, '');
}

export function whatsappGraphUrl(config: Pick<WhatsappConfig, 'graphBaseUrl' | 'graphApiVersion'>, pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  const version = config.graphApiVersion || 'v21.0';
  return effectiveBaseUrl(config) + '/' + version + (pathOrUrl.startsWith('/') ? pathOrUrl : '/' + pathOrUrl);
}

async function parseGraphError(response: Response): Promise<string> {
  try {
    const text = await response.text();
    let message = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      message = typeof parsed.error === 'string' ? parsed.error : (parsed.error?.message ?? parsed.message ?? message);
    } catch { /* plain text */ }
    return (message || 'Meta Graph API 返回错误').slice(0, 300);
  } catch {
    return 'Meta Graph API 返回错误';
  }
}

export async function graphFetchJson<T = any>(
  config: WhatsappConfig,
  pathOrUrl: string,
  init: RequestInit = {},
  timeoutMs = WHATSAPP_GRAPH_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  timer.unref?.();
  const headers = new Headers(init.headers);
  if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + config.accessToken);
  try {
    let response: Response;
    try {
      const url = whatsappGraphUrl(config, pathOrUrl);
      await assertSafeOutboundUrl(url);
      response = await fetch(url, { ...init, headers, signal: controller.signal, redirect: 'error' });
    } catch (error) {
      if (timedOut) throw new WhatsappGraphError('GRAPH_TIMEOUT', 'Meta Graph API 请求超时', { unknown: true });
      if (error instanceof OutboundSecurityError) throw new WhatsappGraphError('GRAPH_URL_BLOCKED', error.message, { unknown: false });
      throw new WhatsappGraphError('GRAPH_NETWORK', sanitizeWhatsappError(error, config), { unknown: true });
    }
    if (!response.ok) {
      const message = await parseGraphError(response);
      throw new WhatsappGraphError('GRAPH_HTTP_' + response.status, message, { status: response.status, unknown: false });
    }
    const text = await response.text();
    if (!text) return {} as T;
    try { return JSON.parse(text) as T; }
    catch { throw new WhatsappGraphError('GRAPH_BAD_RESPONSE', 'Meta Graph API 返回格式异常', { unknown: true }); }
  } finally {
    clearTimeout(timer);
  }
}

export async function testWhatsappConnection(
  config: WhatsappConfig,
  timeoutMs = WHATSAPP_GRAPH_TIMEOUT_MS,
): Promise<{ ok: boolean; latencyMs: number; verifiedName?: string; displayPhoneNumber?: string; error?: string }> {
  const started = Date.now();
  try {
    if (!config.phoneNumberId || !config.accessToken) throw new WhatsappGraphError('GRAPH_CONFIG_MISSING', '缺少 phoneNumberId 或 accessToken');
    const data = await graphFetchJson<{ verified_name?: string; display_phone_number?: string }>(
      config,
      '/' + encodeURIComponent(config.phoneNumberId) + '?fields=verified_name,display_phone_number',
      { method: 'GET' },
      timeoutMs,
    );
    return {
      ok: true,
      latencyMs: Date.now() - started,
      ...(data.verified_name ? { verifiedName: data.verified_name } : {}),
      ...(data.display_phone_number ? { displayPhoneNumber: data.display_phone_number } : {}),
    };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - started, error: sanitizeWhatsappError(error, config) };
  }
}

export interface UploadedMedia { id: string }

export async function uploadWhatsappMedia(config: WhatsappConfig, bytes: Buffer, mimeType: string, filename: string): Promise<UploadedMedia> {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('mime_type', mimeType);
  form.append('type', mimeType);
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), filename || 'media');
  const data = await graphFetchJson<{ id?: string }>(config, '/' + encodeURIComponent(config.phoneNumberId) + '/media', { method: 'POST', body: form });
  if (!data.id) throw new WhatsappGraphError('GRAPH_BAD_RESPONSE', 'Meta 媒体上传未返回 media id', { unknown: true });
  return { id: data.id };
}

export async function sendWhatsappText(config: WhatsappConfig, to: string, body: string): Promise<{ messageId: string }> {
  const data = await graphFetchJson<any>(config, '/' + encodeURIComponent(config.phoneNumberId) + '/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body } }),
  });
  return extractMessageId(data);
}

export async function sendWhatsappMediaMessage(
  config: WhatsappConfig,
  to: string,
  type: WhatsappMediaKind,
  mediaId: string,
  filename?: string,
  caption?: string,
): Promise<{ messageId: string }> {
  const mediaObj: Record<string, string> = { id: mediaId };
  if (type === 'document' && filename) mediaObj.filename = filename;
  if (caption && (type === 'image' || type === 'video' || type === 'document')) mediaObj.caption = caption;
  const data = await graphFetchJson<any>(config, '/' + encodeURIComponent(config.phoneNumberId) + '/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type, [type]: mediaObj }),
  });
  return extractMessageId(data);
}

export async function sendWhatsappTemplate(config: WhatsappConfig, to: string, template: { name: string; language: string; components: unknown[] }): Promise<{ messageId: string }> {
  const data = await graphFetchJson<any>(config, '/' + encodeURIComponent(config.phoneNumberId) + '/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'template', template }),
  });
  return extractMessageId(data);
}

function extractMessageId(data: any): { messageId: string } {
  const messageId = data?.messages?.[0]?.id ?? data?.message_id;
  if (typeof messageId !== 'string' || !messageId) throw new WhatsappGraphError('GRAPH_BAD_RESPONSE', 'Meta 发送接口未返回 message id', { unknown: true });
  return { messageId };
}

export async function downloadWhatsappMedia(config: WhatsappConfig, mediaId: string): Promise<{ bytes: Buffer; mimeType: string }> {
  const meta = await graphFetchJson<{ url?: string; mime_type?: string; file_size?: number }>(config, '/' + encodeURIComponent(mediaId), { method: 'GET' });
  if (!meta.url) throw new WhatsappGraphError('GRAPH_BAD_RESPONSE', '媒体元数据缺少下载地址', { unknown: false });
  if (typeof meta.file_size === 'number' && meta.file_size > WA_INBOUND_MEDIA_MAX_BYTES) {
    throw new WhatsappGraphError('FILE_TOO_LARGE', '媒体文件超过 25MB 上限', { unknown: false });
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, WHATSAPP_GRAPH_TIMEOUT_MS);
  timer.unref?.();
  try {
    let response: Response;
    try {
      await assertSafeOutboundUrl(meta.url);
      response = await fetch(meta.url, { headers: { Authorization: 'Bearer ' + config.accessToken }, signal: controller.signal, redirect: 'manual' });
    } catch (error) {
      if (timedOut) throw new WhatsappGraphError('GRAPH_TIMEOUT', '媒体下载超时', { unknown: true });
      if (error instanceof OutboundSecurityError) throw new WhatsappGraphError('GRAPH_URL_BLOCKED', error.message, { unknown: false });
      throw new WhatsappGraphError('GRAPH_NETWORK', sanitizeWhatsappError(error, config), { unknown: true });
    }
    if (response.status >= 300 && response.status < 400) {
      throw new WhatsappGraphError('GRAPH_REDIRECT_BLOCKED', '媒体下载禁止携带凭据重定向', { status: response.status, unknown: false });
    }
    if (!response.ok) throw new WhatsappGraphError('GRAPH_HTTP_' + response.status, await parseGraphError(response), { status: response.status });
    const len = Number(response.headers.get('content-length') ?? 0);
    if (len > WA_INBOUND_MEDIA_MAX_BYTES) throw new WhatsappGraphError('FILE_TOO_LARGE', '媒体文件超过 25MB 上限');
    if (!response.body) return { bytes: Buffer.from(await response.arrayBuffer()), mimeType: meta.mime_type ?? 'application/octet-stream' };
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        total += chunk.value.length;
        if (total > WA_INBOUND_MEDIA_MAX_BYTES) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new WhatsappGraphError('FILE_TOO_LARGE', '媒体文件超过 25MB 上限');
        }
        chunks.push(Buffer.from(chunk.value));
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    return { bytes: Buffer.concat(chunks), mimeType: meta.mime_type ?? 'application/octet-stream' };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchApprovedTemplates(config: WhatsappConfig): Promise<{ approved: any[]; total: number }> {
  if (!config.wabaId) throw new WhatsappGraphError('GRAPH_CONFIG_MISSING', '缺少 wabaId，无法同步模板');
  const approved: any[] = [];
  let total = 0;
  let next: string | undefined = '/' + encodeURIComponent(config.wabaId) + '/message_templates?limit=200';
  let pages = 0;
  while (next && pages < 50) {
    pages += 1;
    const page: { data?: any[]; paging?: { next?: string } } = await graphFetchJson<{ data?: any[]; paging?: { next?: string } }>(config, next, { method: 'GET' });
    const data = Array.isArray(page.data) ? page.data : [];
    total += data.length;
    for (const item of data) {
      if (item && item.status === 'APPROVED') approved.push(item);
    }
    next = page.paging?.next;
  }
  return { approved, total };
}

function placeholderNumbers(text: string): { numbers: number[]; contiguous: boolean } {
  const found = new Set<number>();
  for (const match of text.matchAll(/\{\{\s*(\d+)\s*\}\}/g)) {
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > 0) found.add(n);
  }
  const numbers = [...found].sort((a, b) => a - b);
  const contiguous = numbers.every((n, i) => n === i + 1);
  return { numbers, contiguous };
}

export interface TemplateInfo {
  components: any[];
  bodyText: string;
  bodyVariableNumbers: number[];
  bodyVariableCount: number;
  headerType: string;
  headerText: string;
  headerVariableNumbers: number[];
  headerVariableCount: number;
  footerText: string;
}

export function parseTemplateInfo(componentsJson: string): TemplateInfo {
  let components: any[] = [];
  try {
    const parsed = JSON.parse(componentsJson) as unknown;
    if (Array.isArray(parsed)) components = parsed;
  } catch { components = []; }
  const body = components.find((c) => c && String(c.type ?? '').toUpperCase() === 'BODY');
  const header = components.find((c) => c && String(c.type ?? '').toUpperCase() === 'HEADER');
  const footer = components.find((c) => c && String(c.type ?? '').toUpperCase() === 'FOOTER');
  const bodyText = typeof body?.text === 'string' ? body.text : '';
  const headerText = typeof header?.text === 'string' ? header.text : '';
  const bodyVars = placeholderNumbers(bodyText);
  const headerVars = placeholderNumbers(headerText);
  return {
    components,
    bodyText,
    bodyVariableNumbers: bodyVars.numbers,
    bodyVariableCount: bodyVars.numbers.length,
    headerType: String(header?.format ?? 'TEXT').toUpperCase(),
    headerText,
    headerVariableNumbers: headerVars.numbers,
    headerVariableCount: headerVars.numbers.length,
    footerText: typeof footer?.text === 'string' ? footer.text : '',
  };
}

export function buildWhatsappTemplateRequest(
  row: { name: string; language: string; componentsJson: string },
  variables: string[],
  headerVariables: string[] = [],
): { ok: true; template: { name: string; language: string; components: unknown[] }; previewText: string } | { ok: false; code: string; message: string } {
  const info = parseTemplateInfo(row.componentsJson);
  const bodyContiguous = info.bodyVariableNumbers.every((n, i) => n === i + 1);
  const headerContiguous = info.headerVariableNumbers.every((n, i) => n === i + 1);
  if (!bodyContiguous || !headerContiguous) return { ok: false, code: 'TEMPLATE_INVALID', message: '模板占位符不连续，无法安全构造参数' };
  if (variables.length !== info.bodyVariableCount) {
    return { ok: false, code: 'TEMPLATE_VARIABLE_COUNT', message: '模板正文需要 ' + info.bodyVariableCount + ' 个变量，实际收到 ' + variables.length + ' 个' };
  }
  if (variables.some((v) => v.trim() === '')) return { ok: false, code: 'TEMPLATE_VARIABLE_EMPTY', message: '模板变量不能为空' };
  if (info.headerVariableCount > 0) {
    if (headerVariables.length !== info.headerVariableCount) {
      return { ok: false, code: 'TEMPLATE_HEADER_VARIABLE_COUNT', message: '模板页眉需要 ' + info.headerVariableCount + ' 个变量，实际收到 ' + headerVariables.length + ' 个' };
    }
    if (headerVariables.some((v) => v.trim() === '')) return { ok: false, code: 'TEMPLATE_VARIABLE_EMPTY', message: '模板页眉变量不能为空' };
  } else if (headerVariables.length > 0) {
    return { ok: false, code: 'TEMPLATE_HEADER_VARIABLE_COUNT', message: '该模板页眉不需要变量，实际收到 ' + headerVariables.length + ' 个' };
  }
  const components: unknown[] = [];
  if (info.headerVariableCount > 0) {
    components.push({ type: 'header', parameters: headerVariables.map((value) => ({ type: 'text', text: value })) });
  }
  if (info.bodyVariableCount > 0) {
    components.push({ type: 'body', parameters: variables.map((value) => ({ type: 'text', text: value })) });
  }
  let previewText = info.bodyText;
  info.bodyVariableNumbers.forEach((n, index) => {
    previewText = previewText.split('{{' + n + '}}').join(variables[index] ?? '');
  });
  previewText = previewText.replace(/\{\{\s*\d+\s*\}\}/g, '').trim();
  return {
    ok: true,
    template: { name: row.name, language: row.language, components },
    previewText: previewText || '【模板】' + row.name,
  };
}

export function detectWhatsappMedia(
  bytes: Buffer,
  declaredMime: string,
  filename: string,
  expectedKind?: WhatsappMediaKind,
): { ok: true; kind: WhatsappMediaKind; mimeType: string; ext: string } | { ok: false; code: string; message: string } {
  if (bytes.length === 0) return { ok: false, code: 'EMPTY_FILE', message: '文件不能为空' };
  const declared = (declaredMime || '').split(';')[0]?.trim().toLowerCase() ?? '';
  const at = (offset: number, text: string) => bytes.length >= offset + text.length && bytes.subarray(offset, offset + text.length).toString('latin1') === text;
  let kind: WhatsappMediaKind | null = null;
  let mime = '';
  let ext = '';
  const preferVideo = expectedKind === 'video' || declared.startsWith('video/');
  const audio = preferVideo ? null : detectAudio(bytes);
  if (audio) { kind = 'audio'; mime = audio.mimeType; ext = audio.ext; }
  else if (expectedKind === 'video' || declared.startsWith('video/')) {
    if (bytes.length >= 12 && at(4, 'ftyp')) { kind = 'video'; mime = 'video/mp4'; ext = '.mp4'; }
    else if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) { kind = 'video'; mime = 'video/webm'; ext = '.webm'; }
  }
  if (kind) { /* detected above */ }
  else if (bytes.length >= 8 && bytes[0] === 0x89 && at(1, 'PNG\r\n\x1a\n')) { kind = 'image'; mime = 'image/png'; ext = '.png'; }
  else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) { kind = 'image'; mime = 'image/jpeg'; ext = '.jpg'; }
  else if (at(0, 'GIF87a') || at(0, 'GIF89a')) { kind = 'image'; mime = 'image/gif'; ext = '.gif'; }
  else if (at(0, 'RIFF') && at(8, 'WEBP')) { kind = 'image'; mime = 'image/webp'; ext = '.webp'; }
  else if (bytes.length >= 12 && at(4, 'ftyp')) { kind = 'video'; mime = 'video/mp4'; ext = '.mp4'; }
  else if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) { kind = 'video'; mime = 'video/webm'; ext = '.webm'; }
  else {
    const strict = strictUploadMime(bytes, declared, filename);
    if ('error' in strict) return { ok: false, code: strict.error, message: strict.message };
    if (strict.mime.startsWith('image/')) { kind = 'image'; mime = strict.mime; ext = strict.mime === 'image/png' ? '.png' : strict.mime === 'image/jpeg' ? '.jpg' : strict.mime === 'image/gif' ? '.gif' : '.webp'; }
    else { kind = 'document'; mime = strict.mime; ext = filename.includes('.') ? filename.slice(filename.lastIndexOf('.')).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 12) : '.bin'; }
  }
  if (!kind) return { ok: false, code: 'UNSUPPORTED_FILE', message: '不支持的媒体类型' };
  if (expectedKind && kind !== expectedKind) return { ok: false, code: 'FILE_TYPE_MISMATCH', message: '媒体内容与声明的类型不一致' };
  if (declared) {
    const declaredFamily = declared.split('/')[0];
    if (declaredFamily === 'image' && (kind !== 'image' || declared !== mime)) return { ok: false, code: 'FILE_TYPE_MISMATCH', message: '媒体内容与声明的类型不一致' };
    if ((declaredFamily === 'audio' || declaredFamily === 'video') && kind !== declaredFamily) return { ok: false, code: 'FILE_TYPE_MISMATCH', message: '媒体内容与声明的类型不一致' };
    if (declared === 'application/pdf' && mime !== 'application/pdf') return { ok: false, code: 'FILE_TYPE_MISMATCH', message: '媒体内容与声明的类型不一致' };
  }
  return { ok: true, kind, mimeType: mime, ext };
}
