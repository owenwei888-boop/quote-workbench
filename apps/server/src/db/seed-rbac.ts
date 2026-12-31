import { count, eq, isNull, or } from 'drizzle-orm';
import { BUILTIN_ROLES } from '../services/rbac.js';
import type { AppDb } from './index.js';
import * as schema from './schema.js';
import { nowIso } from '../lib/http.js';

/**
 * 幂等初始化 RBAC 基础数据：内置角色、默认部门树，并把尚未绑定角色的旧账号回填到
 * super_admin / sales 与对应部门（admin → 总公司；其他 → 外贸一部）。
 */
export function seedRbac(db: AppDb): void {
  const now = nowIso();
  db.transaction((tx) => {
    // 内置角色
    for (const role of BUILTIN_ROLES) {
      const existing = tx.select().from(schema.roles).where(eq(schema.roles.code, role.code)).get();
      if (!existing) {
        tx.insert(schema.roles)
          .values({
            code: role.code,
            name: role.name,
            description: role.description,
            dataScope: role.dataScope,
            permissionsJson: JSON.stringify(role.permissions),
            isSystem: role.isSystem,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }
    }

    // 默认部门树（仅在没有任何部门时创建）
    const deptCount = tx.select({ n: count() }).from(schema.departments).get()?.n ?? 0;
    if (deptCount === 0) {
      const hq = tx
        .insert(schema.departments)
        .values({ name: '总公司', parentId: null, sortOrder: 1, createdAt: now, updatedAt: now })
        .returning()
        .get();
      for (const [name, order] of [['外贸一部', 1], ['外贸二部', 2], ['产品与供应链部', 3]] as const) {
        tx.insert(schema.departments)
          .values({ name, parentId: hq.id, sortOrder: order, createdAt: now, updatedAt: now })
          .run();
      }
    }

    const allRoles = tx.select().from(schema.roles).all();
    const roleByCode = new Map(allRoles.map((r) => [r.code, r]));
    const allDepts = tx.select().from(schema.departments).orderBy(schema.departments.id).all();
    const hqDept = allDepts.find((d) => d.parentId === null) ?? allDepts[0];
    const firstSubDept = allDepts.find((d) => d.parentId === hqDept?.id) ?? hqDept;
    const superAdminRole = roleByCode.get('super_admin');
    const salesRole = roleByCode.get('sales');

    // 回填尚未绑定角色 / 部门的旧账号
    const legacyUsers = tx
      .select()
      .from(schema.users)
      .where(or(isNull(schema.users.roleId), isNull(schema.users.departmentId)))
      .all();
    for (const u of legacyUsers) {
      const isAdmin = u.role === 'admin';
      tx.update(schema.users)
        .set({
          roleId: u.roleId ?? (isAdmin ? superAdminRole?.id : salesRole?.id) ?? null,
          departmentId: u.departmentId ?? (isAdmin ? hqDept?.id : firstSubDept?.id) ?? null,
        })
        .where(eq(schema.users.id, u.id))
        .run();
    }

    // 回填 user_roles：旧账号至少拥有其主角色；已有组合的角色保持不变
    const links = tx.select({ userId: schema.userRoles.userId, roleId: schema.userRoles.roleId }).from(schema.userRoles).all();
    const linkKeys = new Set(links.map((l) => `${l.userId}:${l.roleId}`));
    const allUsers = tx.select({ id: schema.users.id, roleId: schema.users.roleId }).from(schema.users).all();
    for (const u of allUsers) {
      if (u.roleId === null || linkKeys.has(`${u.id}:${u.roleId}`)) continue;
      tx.insert(schema.userRoles).values({ userId: u.id, roleId: u.roleId, createdAt: now }).onConflictDoNothing().run();
    }
  });
}
