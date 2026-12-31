import { asc, desc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { hashPassword } from '../auth/password.js';
import type { AppDb } from '../db/index.js';
import { auditLogs, departments, roles, userRoles, users } from '../db/schema.js';
import { fail, nowIso, parseBody, parseId, parseJsonArray, parseJsonObject, requirePermission, type AppEnv, type AuthUser, type DataScope } from '../lib/http.js';
import { writeAudit } from '../services/audit.js';
import { canManageUserAccount, dataScopeRank, permissionsCover } from '../services/rbac.js';
import { revokeAllForUser } from '../services/sessions.js';

const USERNAME_RE = /^[a-zA-Z0-9._-]{2,40}$/;

const usernameSchema = z
  .string()
  .trim()
  .transform((value) => value.toLowerCase())
  .refine((value) => value === '' || USERNAME_RE.test(value), '用户名仅支持 2-40 位字母、数字、点、下划线或短横线')
  .transform((value) => (value === '' ? null : value))
  .nullable()
  .optional();

const createUserSchema = z.object({
  name: z.string().trim().min(1, '姓名必填').max(60),
  email: z.string().trim().toLowerCase().email('邮箱格式不正确').max(200),
  username: usernameSchema,
  password: z.string().min(6, '密码至少 6 位').max(100),
  /** 兼容旧接口：admin / sales；新接口优先使用 roleIds / roleId + departmentId */
  role: z.enum(['admin', 'sales']).optional(),
  roleId: z.number().int().positive().nullable().optional(),
  roleIds: z.array(z.number().int().positive()).min(1, '至少选择一个角色').max(20).optional(),
  departmentId: z.number().int().positive().nullable().optional(),
});

const updateUserSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  username: usernameSchema,
  role: z.enum(['admin', 'sales']).optional(),
  roleId: z.number().int().positive().nullable().optional(),
  roleIds: z.array(z.number().int().positive()).min(1, '至少选择一个角色').max(20).optional(),
  departmentId: z.number().int().positive().nullable().optional(),
  active: z.boolean().optional(),
  password: z.string().min(6, '密码至少 6 位').max(100).optional(),
});

type RoleLite = {
  id: number;
  code: string;
  name: string;
  dataScope: DataScope;
  permissionsJson: string;
  isSystem: boolean;
};

function roleLite(row: typeof roles.$inferSelect): RoleLite {
  return { id: row.id, code: row.code, name: row.name, dataScope: row.dataScope, permissionsJson: row.permissionsJson, isSystem: row.isSystem };
}

function highestScope(scopes: DataScope[]): DataScope {
  if (scopes.includes('all')) return 'all';
  if (scopes.includes('department')) return 'department';
  return 'self';
}

function roleIdsForUser(db: AppDb, userId: number, fallbackRoleId: number | null): number[] {
  const ids = db.select({ roleId: userRoles.roleId }).from(userRoles).where(eq(userRoles.userId, userId)).orderBy(asc(userRoles.id)).all().map((r) => r.roleId);
  if (ids.length === 0 && fallbackRoleId !== null) return [fallbackRoleId];
  return ids;
}

function usernameExists(db: AppDb, username: string, exceptId?: number): boolean {
  const hit = db.select({ id: users.id }).from(users).where(eq(users.username, username)).get();
  return Boolean(hit && hit.id !== exceptId);
}

function isUsernameUniqueError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /users\.username|uq_users_username/i.test(message);
}

function roleRowsByIds(db: AppDb, ids: number[]): RoleLite[] {
  if (ids.length === 0) return [];
  const rows = db.select().from(roles).where(inArray(roles.id, ids)).all();
  const map = new Map(rows.map((r) => [r.id, roleLite(r)]));
  return ids.map((id) => map.get(id)).filter((r): r is RoleLite => Boolean(r));
}

function serializeUser(db: AppDb, target: typeof users.$inferSelect) {
  const dept = target.departmentId !== null ? db.select({ name: departments.name }).from(departments).where(eq(departments.id, target.departmentId)).get() : undefined;
  const assigned = roleRowsByIds(db, roleIdsForUser(db, target.id, target.roleId));
  const roleNames = assigned.map((r) => r.name);
  const fallbackName = target.role === 'admin' ? '超级管理员' : '销售';
  return {
    id: target.id,
    name: target.name,
    email: target.email,
    username: target.username,
    role: target.role,
    active: target.active,
    roleId: assigned[0]?.id ?? target.roleId,
    roleIds: assigned.map((r) => r.id),
    roleName: roleNames.length > 0 ? roleNames.join(' / ') : fallbackName,
    roleNames,
    roles: assigned.map((r) => ({ id: r.id, code: r.code, name: r.name, dataScope: r.dataScope })),
    roleCode: assigned[0]?.code ?? null,
    dataScope: assigned.length > 0 ? highestScope(assigned.map((r) => r.dataScope)) : 'all',
    departmentId: target.departmentId,
    departmentName: dept?.name ?? null,
    createdAt: target.createdAt,
  };
}

/** 分配角色时避免越权：只有 super_admin（*）可授予任意角色；其他账号必须同时满足功能权限子集与数据范围不越级。 */
function canAssignRole(actor: AuthUser, role: RoleLite): boolean {
  if (actor.permissions.includes('*')) return true;
  const targetPermissions = parseJsonArray<string>(role.permissionsJson, []);
  return permissionsCover(actor.permissions, targetPermissions) && dataScopeRank(role.dataScope) <= dataScopeRank(actor.dataScope);
}

function sameIds(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort((x, y) => x - y);
  const sb = [...b].sort((x, y) => x - y);
  return sa.every((v, i) => v === sb[i]);
}

function uniqIds(ids: number[]): number[] {
  return [...new Set(ids)];
}

function activeSuperAdminIds(db: AppDb): Set<number> {
  const adminRole = db.select({ id: roles.id }).from(roles).where(eq(roles.code, 'super_admin')).get();
  const ids = new Set<number>();
  if (adminRole) {
    const rows = db
      .select({ userId: userRoles.userId })
      .from(userRoles)
      .innerJoin(users, eq(userRoles.userId, users.id))
      .where(eq(userRoles.roleId, adminRole.id))
      .all();
    const active = new Map(db.select({ id: users.id, active: users.active }).from(users).all().map((u) => [u.id, u.active]));
    for (const row of rows) if (active.get(row.userId)) ids.add(row.userId);
  }
  // 兼容尚未写入 user_roles 的旧账号
  if (adminRole) {
    for (const u of db.select({ id: users.id, active: users.active, roleId: users.roleId }).from(users).all()) {
      if (u.active && u.roleId === adminRole.id) ids.add(u.id);
    }
  }
  return ids;
}

export function registerUserRoutes(app: Hono<AppEnv>, db: AppDb): void {
  app.get('/api/users', (c) => {
    const forbidden = requirePermission(c, 'users.manage');
    if (forbidden) return forbidden;
    const rows = db.select().from(users).orderBy(asc(users.id)).all();
    return c.json({ users: rows.map((u) => serializeUser(db, u)) });
  });

  app.post('/api/users', async (c) => {
    const forbidden = requirePermission(c, 'users.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, createUserSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const exists = db.select({ id: users.id }).from(users).where(eq(users.email, data.email)).get();
    if (exists) return fail(c, 409, 'EMAIL_EXISTS', '该邮箱已存在账号');
    if (data.username && usernameExists(db, data.username)) {
      return fail(c, 409, 'USERNAME_EXISTS', '该用户名已被占用');
    }

    let nextRoleIds: number[];
    if (data.roleIds !== undefined) {
      nextRoleIds = uniqIds(data.roleIds);
    } else if (data.roleId !== undefined && data.roleId !== null) {
      nextRoleIds = [data.roleId];
    } else {
      const code = data.role === 'admin' ? 'super_admin' : 'sales';
      const roleRow = db.select({ id: roles.id }).from(roles).where(eq(roles.code, code)).get();
      if (!roleRow) return fail(c, 500, 'ROLE_MISSING', '内置角色缺失，请重启服务执行初始化');
      nextRoleIds = [roleRow.id];
    }
    const nextRoles = roleRowsByIds(db, nextRoleIds);
    if (nextRoles.length !== nextRoleIds.length) return fail(c, 404, 'ROLE_NOT_FOUND', '角色不存在');
    for (const role of nextRoles) {
      if (!canAssignRole(c.get('user'), role)) return fail(c, 403, 'ROLE_ESCALATION', '不能分配高于当前账号权限的角色');
    }

    let departmentId: number | null = data.departmentId ?? null;
    if (departmentId !== null) {
      const dept = db.select({ id: departments.id }).from(departments).where(eq(departments.id, departmentId)).get();
      if (!dept) return fail(c, 404, 'DEPARTMENT_NOT_FOUND', '部门不存在');
    }
    const primary = nextRoles[0]!;
    const now = nowIso();
    let inserted: typeof users.$inferSelect;
    try {
      inserted = db.transaction((tx) => {
        const user = tx
          .insert(users)
          .values({
            name: data.name,
            email: data.email,
            username: data.username ?? null,
            passwordHash: hashPassword(data.password),
            role: primary.code === 'super_admin' ? 'admin' : 'sales',
            roleId: primary.id,
            departmentId,
            active: true,
            createdAt: now,
          })
          .returning()
          .get();
        nextRoleIds.forEach((roleId) => {
          tx.insert(userRoles).values({ userId: user.id, roleId, createdAt: now }).run();
        });
        return user;
      });
    } catch (error) {
      if (isUsernameUniqueError(error)) return fail(c, 409, 'USERNAME_EXISTS', '该用户名已被占用');
      throw error;
    }
    writeAudit(db, c.get('user').id, 'USER_CREATE', 'user', inserted.id, {
      email: inserted.email,
      username: inserted.username,
      roleIds: nextRoleIds,
      roleNames: nextRoles.map((r) => r.name),
      departmentId,
    });
    return c.json({ user: serializeUser(db, inserted) }, 201);
  });

  app.put('/api/users/:id', async (c) => {
    const forbidden = requirePermission(c, 'users.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '用户 ID 不合法');
    const target = db.select().from(users).where(eq(users.id, id)).get();
    if (!target) return fail(c, 404, 'NOT_FOUND', '用户不存在');
    const parsed = await parseBody(c, updateUserSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const actor = c.get('user');
    if (!canManageUserAccount(db, actor, id)) {
      return fail(c, 403, 'ROLE_ESCALATION', '不能修改、停用或重置高于当前账号权限或数据范围的账号');
    }
    if (data.username && usernameExists(db, data.username, id)) {
      return fail(c, 409, 'USERNAME_EXISTS', '该用户名已被占用');
    }

    const currentRoleIds = roleIdsForUser(db, id, target.roleId);
    const currentRoles = roleRowsByIds(db, currentRoleIds);
    let nextRoleIds: number[] = currentRoleIds;
    if (data.roleIds !== undefined) {
      nextRoleIds = uniqIds(data.roleIds);
    } else if (data.roleId !== undefined) {
      nextRoleIds = data.roleId === null ? [] : [data.roleId];
    } else if (data.role !== undefined) {
      const code = data.role === 'admin' ? 'super_admin' : 'sales';
      const roleRow = db.select({ id: roles.id }).from(roles).where(eq(roles.code, code)).get();
      if (!roleRow) return fail(c, 500, 'ROLE_MISSING', '内置角色缺失');
      nextRoleIds = [roleRow.id];
    }
    if (nextRoleIds.length === 0) return fail(c, 400, 'ROLE_REQUIRED', '用户至少需要保留一个角色');
    const nextRoles = roleRowsByIds(db, nextRoleIds);
    if (nextRoles.length !== nextRoleIds.length) return fail(c, 404, 'ROLE_NOT_FOUND', '角色不存在');
    const addedRoleIds = nextRoleIds.filter((rid) => !currentRoleIds.includes(rid));
    for (const role of nextRoles) {
      if (addedRoleIds.includes(role.id) && !canAssignRole(actor, role)) {
        return fail(c, 403, 'ROLE_ESCALATION', '不能分配高于当前账号权限的角色');
      }
    }

    const roleChanged = !sameIds(currentRoleIds, nextRoleIds);
    const superAdmin = db.select().from(roles).where(eq(roles.code, 'super_admin')).get();
    const nextIsSuperAdmin = superAdmin !== undefined && nextRoleIds.includes(superAdmin.id);
    const wasSuperAdmin = superAdmin !== undefined && currentRoleIds.includes(superAdmin.id);
    const nextActive = data.active ?? target.active;

    // 自我保护：不能停用或改变当前登录账号的角色集合
    if (id === actor.id && (roleChanged || nextActive !== true)) {
      return fail(c, 409, 'SELF_PROTECT', '不能停用或变更当前登录账号的角色');
    }
    // 至少保留一名启用中的超级管理员
    if (target.active && wasSuperAdmin && (!nextActive || !nextIsSuperAdmin)) {
      const admins = activeSuperAdminIds(db);
      if (admins.size <= 1) return fail(c, 409, 'LAST_ADMIN', '系统至少需要保留一名启用中的超级管理员');
    }

    let nextDepartmentId = target.departmentId;
    if (data.departmentId !== undefined) {
      if (data.departmentId !== null) {
        const dept = db.select({ id: departments.id }).from(departments).where(eq(departments.id, data.departmentId)).get();
        if (!dept) return fail(c, 404, 'DEPARTMENT_NOT_FOUND', '部门不存在');
      }
      nextDepartmentId = data.departmentId;
    }

    const updates: Partial<typeof users.$inferInsert> = {};
    if (data.name !== undefined) updates.name = data.name;
    if (data.username !== undefined) updates.username = data.username;
    if (data.active !== undefined) updates.active = data.active;
    if (data.password !== undefined) updates.passwordHash = hashPassword(data.password);
    updates.roleId = nextRoles[0]?.id ?? null;
    updates.departmentId = nextDepartmentId;
    updates.role = nextIsSuperAdmin ? 'admin' : 'sales';
    const now = nowIso();
    let updated: typeof users.$inferSelect;
    try {
      updated = db.transaction((tx) => {
        const row = tx.update(users).set(updates).where(eq(users.id, id)).returning().get();
        if (roleChanged) {
          tx.delete(userRoles).where(eq(userRoles.userId, id)).run();
          nextRoleIds.forEach((roleId) => tx.insert(userRoles).values({ userId: id, roleId, createdAt: now }).run());
        }
        return row;
      });
    } catch (error) {
      if (isUsernameUniqueError(error)) return fail(c, 409, 'USERNAME_EXISTS', '该用户名已被占用');
      throw error;
    }
    writeAudit(db, actor.id, 'USER_UPDATE', 'user', id, {
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.username !== undefined ? { username: data.username, usernameChanged: data.username !== target.username } : {}),
      ...(roleChanged ? { beforeRoleIds: currentRoleIds, afterRoleIds: nextRoleIds, roleNames: nextRoles.map((r) => r.name), beforeRoleNames: currentRoles.map((r) => r.name) } : {}),
      ...(data.departmentId !== undefined ? { departmentId: nextDepartmentId } : {}),
      ...(data.active !== undefined ? { active: data.active } : {}),
      passwordReset: data.password !== undefined,
    });
    if (data.password !== undefined) {
      revokeAllForUser(db, id, 'ADMIN_PASSWORD_RESET');
      writeAudit(db, actor.id, 'SESSION_KICK', 'user', id, { reason: 'ADMIN_PASSWORD_RESET' });
    }
    return c.json({ user: serializeUser(db, updated) });
  });

  app.get('/api/audit-logs', (c) => {
    const forbidden = requirePermission(c, 'audit.view');
    if (forbidden) return forbidden;
    const limitRaw = Number(c.req.query('limit') ?? 100);
    const limit = Number.isFinite(limitRaw) ? Math.min(300, Math.max(1, Math.floor(limitRaw))) : 100;
    const entity = c.req.query('entity')?.trim();
    const all = db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt), desc(auditLogs.id)).all();
    const filtered = (entity ? all.filter((row) => row.entity === entity) : all).slice(0, limit);
    const userRows = db.select({ id: users.id, name: users.name }).from(users).all();
    const nameMap = new Map(userRows.map((u) => [u.id, u.name]));
    return c.json({
      logs: filtered.map((row) => ({
        id: row.id,
        actorId: row.actorId,
        actorName: row.actorId !== null ? (nameMap.get(row.actorId) ?? '未知用户') : '系统',
        action: row.action,
        entity: row.entity,
        entityId: row.entityId,
        detail: parseJsonObject<Record<string, unknown>>(row.detailJson, {}),
        createdAt: row.createdAt,
      })),
    });
  });
}

