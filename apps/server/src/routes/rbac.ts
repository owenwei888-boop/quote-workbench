import { asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { departments, roles, userRoles, users } from '../db/schema.js';
import { fail, hasPermission, nowIso, parseBody, parseId, parseJsonArray, requirePermission, type AppEnv } from '../lib/http.js';
import { writeAudit } from '../services/audit.js';
import { PERMISSION_KEYS, PERMISSIONS, normalizePermissions } from '../services/rbac.js';

const departmentSchema = z.object({
  name: z.string().trim().min(1, '部门名称必填').max(80),
  parentId: z.number().int().positive().nullable().optional(),
  leaderId: z.number().int().positive().nullable().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional().default(0),
});

const roleSchema = z.object({
  name: z.string().trim().min(1, '角色名称必填').max(60),
  description: z.string().trim().max(300).optional().default(''),
  dataScope: z.enum(['all', 'department', 'self']),
  permissions: z.array(z.string()).max(50),
});

function roleToJson(row: typeof roles.$inferSelect, userCount: number) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    dataScope: row.dataScope,
    permissions: parseJsonArray<string>(row.permissionsJson, []),
    isSystem: row.isSystem,
    userCount,
    createdAt: row.createdAt,
  };
}

function roleUserCounts(db: AppDb): Map<number, number> {
  const sets = new Map<number, Set<number>>();
  for (const link of db.select({ roleId: userRoles.roleId, userId: userRoles.userId }).from(userRoles).all()) {
    const set = sets.get(link.roleId) ?? new Set<number>();
    set.add(link.userId);
    sets.set(link.roleId, set);
  }
  for (const u of db.select({ id: users.id, roleId: users.roleId }).from(users).all()) {
    if (u.roleId === null) continue;
    const set = sets.get(u.roleId) ?? new Set<number>();
    set.add(u.id);
    sets.set(u.roleId, set);
  }
  return new Map([...sets.entries()].map(([id, set]) => [id, set.size]));
}

export function registerRbacRoutes(app: Hono<AppEnv>, db: AppDb): void {
  // ---------------- 部门 ----------------
  app.get('/api/rbac/departments', (c) => {
    const rows = db.select().from(departments).orderBy(asc(departments.sortOrder), asc(departments.id)).all();
    const memberOptions = db.select({ id: users.id, name: users.name }).from(users).all();
    const names = new Map(memberOptions.map((u) => [u.id, u.name]));
    const userRows = db.select({ departmentId: users.departmentId }).from(users).all();
    const counts = new Map<number, number>();
    for (const u of userRows) {
      if (u.departmentId !== null) counts.set(u.departmentId, (counts.get(u.departmentId) ?? 0) + 1);
    }
    return c.json({
      departments: rows.map((d) => ({
        id: d.id,
        name: d.name,
        parentId: d.parentId,
        leaderId: d.leaderId,
        leaderName: d.leaderId !== null ? (names.get(d.leaderId) ?? null) : null,
        sortOrder: d.sortOrder,
        userCount: counts.get(d.id) ?? 0,
      })),
    });
  });

  app.get('/api/rbac/member-options', (c) => {
    const user = c.get('user');
    if (!hasPermission(user, 'rbac.manage') && !hasPermission(user, 'users.manage')) {
      return fail(c, 403, 'FORBIDDEN', '没有查看成员选项的权限');
    }
    const rows = db.select({ id: users.id, name: users.name, departmentId: users.departmentId }).from(users).where(eq(users.active, true)).orderBy(asc(users.id)).all();
    return c.json({ users: rows });
  });

  app.post('/api/rbac/departments', async (c) => {
    const forbidden = requirePermission(c, 'rbac.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, departmentSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const parentId = data.parentId ?? null;
    if (parentId !== null) {
      const parent = db.select({ id: departments.id }).from(departments).where(eq(departments.id, parentId)).get();
      if (!parent) return fail(c, 404, 'PARENT_NOT_FOUND', '上级部门不存在');
    }
    const leaderId = data.leaderId ?? null;
    if (leaderId !== null) {
      const leader = db.select({ id: users.id }).from(users).where(eq(users.id, leaderId)).get();
      if (!leader) return fail(c, 404, 'LEADER_NOT_FOUND', '部门负责人不存在');
    }
    const now = nowIso();
    const inserted = db
      .insert(departments)
      .values({ name: data.name, parentId, leaderId, sortOrder: data.sortOrder, createdAt: now, updatedAt: now })
      .returning()
      .get();
    writeAudit(db, c.get('user').id, 'DEPT_CREATE', 'department', inserted.id, { name: inserted.name, parentId, leaderId });
    return c.json({ department: { ...inserted, userCount: 0 } }, 201);
  });

  app.put('/api/rbac/departments/:id', async (c) => {
    const forbidden = requirePermission(c, 'rbac.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '部门 ID 不合法');
    const existing = db.select().from(departments).where(eq(departments.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '部门不存在');
    const parsed = await parseBody(c, departmentSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const parentId = data.parentId ?? null;
    if (parentId !== null) {
      if (parentId === id) return fail(c, 409, 'DEPT_CYCLE', '不能把部门设为自己的下级');
      // 防止把父级设成自己的后代：从新 parent 往上走，遇到自己则成环
      const allDepts = db.select({ id: departments.id, parentId: departments.parentId }).from(departments).all();
      const parentMap = new Map(allDepts.map((d) => [d.id, d.parentId]));
      if (!parentMap.has(parentId)) return fail(c, 404, 'PARENT_NOT_FOUND', '上级部门不存在');
      let cursor: number | null | undefined = parentId;
      let guard = 0;
      while (cursor !== null && cursor !== undefined && guard < 100) {
        if (cursor === id) return fail(c, 409, 'DEPT_CYCLE', '不能把部门移动到自己的下级部门下');
        cursor = parentMap.get(cursor) ?? null;
        guard += 1;
      }
    }
    const leaderId = data.leaderId ?? null;
    if (leaderId !== null) {
      const leader = db.select({ id: users.id }).from(users).where(eq(users.id, leaderId)).get();
      if (!leader) return fail(c, 404, 'LEADER_NOT_FOUND', '部门负责人不存在');
    }
    const updated = db
      .update(departments)
      .set({ name: data.name, parentId, leaderId, sortOrder: data.sortOrder, updatedAt: nowIso() })
      .where(eq(departments.id, id))
      .returning()
      .get();
    writeAudit(db, c.get('user').id, 'DEPT_UPDATE', 'department', id, { name: updated.name, parentId, leaderId });
    return c.json({ department: updated });
  });

  app.delete('/api/rbac/departments/:id', (c) => {
    const forbidden = requirePermission(c, 'rbac.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '部门 ID 不合法');
    const existing = db.select().from(departments).where(eq(departments.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '部门不存在');
    const child = db.select({ id: departments.id }).from(departments).where(eq(departments.parentId, id)).limit(1).get();
    if (child) return fail(c, 409, 'DEPT_HAS_CHILDREN', '该部门下还有子部门，请先移动或删除子部门');
    const member = db.select({ id: users.id }).from(users).where(eq(users.departmentId, id)).limit(1).get();
    if (member) return fail(c, 409, 'DEPT_IN_USE', '该部门下还有成员，请先调整成员所属部门');
    db.delete(departments).where(eq(departments.id, id)).run();
    writeAudit(db, c.get('user').id, 'DEPT_DELETE', 'department', id, { name: existing.name });
    return c.json({ ok: true });
  });

  // ---------------- 角色 ----------------
  app.get('/api/rbac/roles', (c) => {
    const rows = db.select().from(roles).orderBy(asc(roles.id)).all();
    const counts = roleUserCounts(db);
    return c.json({
      roles: rows.map((r) => roleToJson(r, counts.get(r.id) ?? 0)),
      permissionCatalog: PERMISSIONS,
    });
  });

  app.post('/api/rbac/roles', async (c) => {
    const forbidden = requirePermission(c, 'rbac.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, roleSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const invalid = data.permissions.filter((p) => !PERMISSION_KEYS.includes(p));
    if (invalid.length > 0) return fail(c, 400, 'INVALID_PERMISSION', '包含未知权限：' + invalid.join(', '));
    const permissions = normalizePermissions(data.permissions);
    const code = 'role_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const now = nowIso();
    const inserted = db
      .insert(roles)
      .values({
        code,
        name: data.name,
        description: data.description,
        dataScope: data.dataScope,
        permissionsJson: JSON.stringify(permissions),
        isSystem: false,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    writeAudit(db, c.get('user').id, 'ROLE_CREATE', 'role', inserted.id, { name: inserted.name, dataScope: inserted.dataScope, permissions });
    return c.json({ role: roleToJson(inserted, 0) }, 201);
  });

  app.put('/api/rbac/roles/:id', async (c) => {
    const forbidden = requirePermission(c, 'rbac.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '角色 ID 不合法');
    const existing = db.select().from(roles).where(eq(roles.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '角色不存在');
    if (existing.isSystem) return fail(c, 409, 'SYSTEM_ROLE', '内置角色不可修改；请新建自定义角色');
    const parsed = await parseBody(c, roleSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const invalid = data.permissions.filter((p) => !PERMISSION_KEYS.includes(p));
    if (invalid.length > 0) return fail(c, 400, 'INVALID_PERMISSION', '包含未知权限：' + invalid.join(', '));
    const permissions = normalizePermissions(data.permissions);
    const updated = db
      .update(roles)
      .set({
        name: data.name,
        description: data.description,
        dataScope: data.dataScope,
        permissionsJson: JSON.stringify(permissions),
        updatedAt: nowIso(),
      })
      .where(eq(roles.id, id))
      .returning()
      .get();
    const userCount = roleUserCounts(db).get(id) ?? 0;
    writeAudit(db, c.get('user').id, 'ROLE_UPDATE', 'role', id, { name: updated.name, dataScope: updated.dataScope, permissions });
    return c.json({ role: roleToJson(updated, userCount) });
  });

  // 复制任意非超级管理员角色为新的自定义角色（权限与数据范围保持一致）
  app.post('/api/rbac/roles/:id/duplicate', (c) => {
    const forbidden = requirePermission(c, 'rbac.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '角色 ID 不合法');
    const original = db.select().from(roles).where(eq(roles.id, id)).get();
    if (!original) return fail(c, 404, 'NOT_FOUND', '角色不存在');
    const permissions = parseJsonArray<string>(original.permissionsJson, []);
    if (permissions.includes('*')) return fail(c, 409, 'SYSTEM_ROLE', '超级管理员为通配全部权限，不能直接复制；请新建角色后按需勾选权限');
    const name = (original.name + '（副本）').slice(0, 60);
    const code = 'role_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const now = nowIso();
    const inserted = db
      .insert(roles)
      .values({
        code,
        name,
        description: original.description,
        dataScope: original.dataScope,
        permissionsJson: JSON.stringify(permissions),
        isSystem: false,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    writeAudit(db, c.get('user').id, 'ROLE_CREATE', 'role', inserted.id, { name: inserted.name, duplicatedFrom: original.code, dataScope: inserted.dataScope, permissions });
    return c.json({ role: roleToJson(inserted, 0) }, 201);
  });

  app.delete('/api/rbac/roles/:id', (c) => {
    const forbidden = requirePermission(c, 'rbac.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '角色 ID 不合法');
    const existing = db.select().from(roles).where(eq(roles.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '角色不存在');
    if (existing.isSystem) return fail(c, 409, 'SYSTEM_ROLE', '内置角色不可删除');
    const assigned = roleUserCounts(db).get(id) ?? 0;
    if (assigned > 0) return fail(c, 409, 'ROLE_IN_USE', '仍有 ' + assigned + ' 位成员使用该角色，请先调整成员角色');
    db.delete(roles).where(eq(roles.id, id)).run();
    writeAudit(db, c.get('user').id, 'ROLE_DELETE', 'role', id, { name: existing.name });
    return c.json({ ok: true });
  });
}
