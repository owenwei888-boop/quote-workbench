import type { Context } from 'hono';
import type { z } from 'zod';
import type { ApiKeyRow } from '../db/schema.js';

export type Role = 'admin' | 'sales';
export type DataScope = 'all' | 'department' | 'self';

export interface AuthUser {
  id: number;
  name: string;
  email: string;
  username: string | null;
  role: Role;
  roleId: number | null;
  roleIds: number[];
  roleName: string;
  departmentId: number | null;
  dataScope: DataScope;
  permissions: string[];
}

export type AppEnv = {
  Variables: {
    user: AuthUser;
    apiKey?: ApiKeyRow;
    requestId?: string;
  };
};

export type AppContext = Context<AppEnv>;

/** 代理后的 HTTPS 请求也视为 HTTPS；本地 HTTP 不附加 Secure Cookie。 */
export function isHttpsRequest(c: Context<AppEnv>): boolean {
  const forwardedProto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return forwardedProto === 'https' || c.req.url.toLowerCase().startsWith('https://');
}

export type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 502 | 503;

/** 仅当部署方显式开启 QW_TRUST_PROXY=1 时才采信反向代理转发的客户端 IP 头。 */
export function isTrustProxy(): boolean {
  return process.env.QW_TRUST_PROXY === '1';
}

export function clientIp(c: Context<AppEnv>): string {
  if (isTrustProxy()) {
    const real = c.req.header('x-real-ip')?.trim();
    if (real) return real.slice(0, 100);
    const forwarded = c.req.header('x-forwarded-for');
    if (forwarded) {
      // 取反代追加的最右侧值，防止客户端伪造左侧 XFF 绕过限流。
      const parts = forwarded.split(',').map((item) => item.trim()).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1]!.slice(0, 100);
    }
  }
  return 'direct';
}

export function fail(
  c: AppContext,
  status: ErrorStatus,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return c.json({ error: code, message, ...(extra ?? {}) }, status);
}

export async function parseBody<S extends z.ZodType>(
  c: AppContext,
  schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, response: c.json({ error: 'INVALID_JSON', message: '请求体不是合法 JSON' }, 400) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: c.json(
        {
          error: 'VALIDATION',
          message: '输入校验失败',
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        },
        400,
      ),
    };
  }
  return { ok: true, data: parsed.data as z.infer<S> };
}

/** 返回 Response 表示无权限；返回 null 表示通过。 */
export function requireAdmin(c: AppContext): Response | null {
  const user = c.get('user');
  if (!(user.permissions.includes('*') || user.permissions.includes('rbac.manage') || (user.roleId === null && user.role === 'admin'))) {
    return fail(c, 403, 'FORBIDDEN', '没有执行该操作的权限');
  }
  return null;
}

/** 判断权限：权限数组包含 * 或目标 key；兼容旧的 role=admin 且尚未绑定角色的数据。 */
export function hasPermission(user: AuthUser, permission: string): boolean {
  if (user.permissions.includes('*') || user.permissions.includes(permission)) return true;
  return user.roleId === null && user.role === 'admin';
}

/** 无权限时返回 403 响应；通过返回 null。 */
export function requirePermission(c: AppContext, permission: string): Response | null {
  if (!hasPermission(c.get('user'), permission)) {
    return fail(c, 403, 'FORBIDDEN', '没有执行该操作的权限（' + permission + '）');
  }
  return null;
}

export function parseId(value: string): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** 安全解析 JSON 文本为普通对象（用于 specs / contacts / bankInfo 等字段）。 */
export function parseJsonObject<T extends object>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return { ...fallback, ...(value as Partial<T>) };
  } catch {
    // 忽略坏数据，返回 fallback
  }
  return fallback;
}

export function parseJsonArray<T>(text: string | null | undefined, fallback: T[]): T[] {
  if (!text) return fallback;
  try {
    const value: unknown = JSON.parse(text);
    if (Array.isArray(value)) return value as T[];
  } catch {
    // 忽略坏数据，返回 fallback
  }
  return fallback;
}

export function nowIso(): string {
  return new Date().toISOString();
}
