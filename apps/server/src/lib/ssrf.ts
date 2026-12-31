import { lookup } from 'node:dns/promises';
import net from 'node:net';

export class OutboundSecurityError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'OutboundSecurityError';
    this.code = code;
  }
}

export interface OutboundUrlOptions {
  /** 显式允许私网地址（单元测试 / 本地 Mock）；未传时读取 QW_ALLOW_PRIVATE_OUTBOUND 或 Vitest 环境。 */
  allowPrivate?: boolean;
}

function allowPrivateByDefault(options: OutboundUrlOptions): boolean {
  if (options.allowPrivate !== undefined) return options.allowPrivate;
  if (process.env.QW_ALLOW_PRIVATE_OUTBOUND === '1') return true;
  return process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : -1));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

function isBlockedIpv4(parts: number[]): boolean {
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function expandIpv6(raw: string): number[] | null {
  let ip = raw.toLowerCase();
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (!net.isIPv6(ip)) return null;

  // 把末尾内嵌 IPv4 改写为两个 hextet，统一按 8 组解析
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    ip = ip.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const out = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1));
  return out.every((n) => n >= 0 && n <= 0xffff) ? out : null;
}

function embeddedIpv4(hi: number, lo: number): number[] {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isBlockedIpv6(groups: number[]): boolean {
  const g = groups as [number, number, number, number, number, number, number, number];
  if (g.every((n) => n === 0)) return true; // ::
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) return true; // ::1
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isBlockedIpv4(embeddedIpv4(g[6], g[7])); // IPv4-compatible
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isBlockedIpv4(embeddedIpv4(g[6], g[7])); // IPv4-mapped ::ffff:127.0.0.1
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x0064 && g[1] === 0xff9b) return isBlockedIpv4(embeddedIpv4(g[6], g[7])); // NAT64
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2001 && g[1] === 0x0000) return true; // Teredo
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true; // ORCHID
  if (g[0] === 0x2002) return true; // 6to4
  return (g[0] & 0xe000) !== 0x2000; // 仅允许全球单播 2000::/3
}

export function isPrivateOrReservedIp(ip: string): boolean {
  let value = ip.trim();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const family = net.isIP(value);
  if (family === 4) {
    const v4 = parseIpv4(value);
    return v4 ? isBlockedIpv4(v4) : true;
  }
  if (family === 6) {
    const v6 = expandIpv6(value);
    return v6 ? isBlockedIpv6(v6) : true;
  }
  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'metadata.azure.internal',
]);

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  return false;
}

/** 同步校验：协议、URL 格式、主机名/字面 IP 黑名单（不触发 DNS）。 */
export function validateOutboundUrl(input: string | URL, options: OutboundUrlOptions = {}): URL {
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input.toString()) : new URL(input);
  } catch {
    throw new OutboundSecurityError('OUTBOUND_INVALID_URL', '出站地址不是合法 URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OutboundSecurityError('OUTBOUND_PROTOCOL_BLOCKED', '仅允许访问 http:// 或 https:// 地址');
  }
  if (url.username || url.password) {
    throw new OutboundSecurityError('OUTBOUND_CREDENTIALS_BLOCKED', '出站地址不能包含用户名或密码');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new OutboundSecurityError('OUTBOUND_INVALID_HOST', '出站地址缺少主机名');
  if (allowPrivateByDefault(options)) return url;
  if (isBlockedHostname(host)) {
    throw new OutboundSecurityError('OUTBOUND_PRIVATE_ADDRESS', '目标地址属于本机或内网域名，已拒绝访问');
  }
  if (net.isIP(host) && isPrivateOrReservedIp(host)) {
    throw new OutboundSecurityError('OUTBOUND_PRIVATE_ADDRESS', '目标地址属于内网、回环或保留 IP，已拒绝访问');
  }
  return url;
}

/** 异步校验：在同步校验基础上解析 DNS 并确认所有 A/AAAA 记录都不是内网/保留地址。 */
export async function assertSafeOutboundUrl(input: string | URL, options: OutboundUrlOptions = {}): Promise<URL> {
  const url = validateOutboundUrl(input, options);
  if (allowPrivateByDefault(options)) return url;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(host)) return url;
  let records: { address: string; family: number }[];
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new OutboundSecurityError('OUTBOUND_DNS_FAILED', '无法解析目标主机名：' + host);
  }
  if (records.length === 0) throw new OutboundSecurityError('OUTBOUND_DNS_FAILED', '目标主机名没有可用地址：' + host);
  if (records.some((record) => isPrivateOrReservedIp(record.address))) {
    throw new OutboundSecurityError('OUTBOUND_PRIVATE_ADDRESS', '目标主机名解析到内网或保留 IP，已拒绝访问');
  }
  return url;
}

/** SMTP / 非 URL 主机名校验（例如 smtp.example.com 或 127.0.0.1）。 */
export async function assertSafeOutboundHost(host: string, options: OutboundUrlOptions = {}): Promise<string> {
  const normalized = host.trim().replace(/^\[|\]$/g, '');
  if (!normalized) throw new OutboundSecurityError('OUTBOUND_INVALID_HOST', '目标主机名不能为空');
  if (allowPrivateByDefault(options)) return normalized;
  if (isBlockedHostname(normalized)) throw new OutboundSecurityError('OUTBOUND_PRIVATE_ADDRESS', '目标主机属于本机或内网域名，已拒绝访问');
  if (net.isIP(normalized)) {
    if (isPrivateOrReservedIp(normalized)) throw new OutboundSecurityError('OUTBOUND_PRIVATE_ADDRESS', '目标主机属于内网、回环或保留 IP，已拒绝访问');
    return normalized;
  }
  return assertSafeOutboundUrl('https://' + normalized, options).then((url) => url.hostname);
}

/** 禁止盲跟跳转的 fetch：每一跳都重新校验 URL 与 DNS，最多 maxRedirects 次。 */
export async function safeFetch(
  input: string | URL,
  init: RequestInit = {},
  options: OutboundUrlOptions = {},
  maxRedirects = 3,
): Promise<Response> {
  let current = new URL(input instanceof URL ? input.toString() : input);
  let method = init.method ?? 'GET';
  let body = init.body;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await assertSafeOutboundUrl(current, options);
    const response = await fetch(current, { ...init, method, body, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) return response;
      if (hop === maxRedirects) throw new OutboundSecurityError('OUTBOUND_TOO_MANY_REDIRECTS', '目标地址重定向次数过多');
      current = new URL(location, current);
      if (response.status === 303) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }
    return response;
  }
  throw new OutboundSecurityError('OUTBOUND_TOO_MANY_REDIRECTS', '目标地址重定向次数过多');
}
