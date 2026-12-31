import { eq } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import { departments, roles, userRoles, users } from '../db/schema.js';
import { parseJsonArray, type AuthUser, type DataScope } from '../lib/http.js';

export const PERMISSIONS: { key: string; label: string; group: string }[] = [
  { key: 'customers.view', label: '查看客户列表 / 详情 / 跟进看板', group: '客户' },
  { key: 'customers.create', label: '新建客户', group: '客户' },
  { key: 'customers.edit', label: '编辑客户资料、更新阶段、添加跟进', group: '客户' },
  { key: 'customers.delete', label: '删除没有报价的客户', group: '客户' },
  { key: 'customers.export', label: '导出客户 CSV', group: '客户' },
  { key: 'products.view', label: '查看产品目录', group: '产品与供应链' },
  { key: 'products.manage', label: '维护产品、包装与采购底价档位', group: '产品与供应链' },
  { key: 'suppliers.view', label: '查看供货工厂与物流货代', group: '产品与供应链' },
  { key: 'suppliers.manage', label: '维护供货工厂与物流货代', group: '产品与供应链' },
  { key: 'staging.use', label: '使用配单暂存栏并生成报价草稿', group: '报价与 PI' },
  { key: 'quotes.view', label: '查看报价单 / PI、预览与下载 PDF', group: '报价与 PI' },
  { key: 'quotes.create', label: '新建报价草稿、复制报价', group: '报价与 PI' },
  { key: 'quotes.edit', label: '编辑草稿表头、产品明细与数量', group: '报价与 PI' },
  { key: 'quotes.delete', label: '删除无有效 PI 的报价单', group: '报价与 PI' },
  { key: 'quotes.transfer', label: '转交报价负责人', group: '报价与 PI' },
  { key: 'quotes.cost.view', label: '查看采购底价与预估利润（敏感）', group: '报价与 PI' },
  { key: 'quotes.price.edit', label: '调整加点方式、加价与售价（敏感）', group: '报价与 PI' },
  { key: 'quotes.submit', label: '提交报价审批、撤回待审批申请', group: '报价与 PI' },
  { key: 'quotes.approve', label: '查看审批队列与金额毛利，通过或驳回报价', group: '报价与 PI' },
  { key: 'quotes.issue', label: '生成正式报价版本、派生新版本', group: '报价与 PI' },
  { key: 'pi.issue', label: '签发形式发票 PI', group: '报价与 PI' },
  { key: 'pi.win', label: 'PI 标记赢单 / 作废', group: '报价与 PI' },
  { key: 'share.manage', label: '创建与管理安全分享短链', group: '客户交付与资料' },
  { key: 'drive.public', label: '查看 / 下载企业云盘公共空间', group: '客户交付与资料' },
  { key: 'drive.private', label: '查看 / 下载私有空间与客户专属文档', group: '客户交付与资料' },
  { key: 'drive.manage', label: '上传 / 删除云盘文件与客户专属文档', group: '客户交付与资料' },
  { key: 'settings.manage', label: '维护公司抬头、条款模板、柜型与汇率', group: '系统管理' },
  { key: 'users.manage', label: '管理成员账号（新建 / 停用 / 重置密码 / 分配部门角色）', group: '系统管理' },
  { key: 'rbac.manage', label: '管理组织部门与角色权限', group: '系统管理' },
  { key: 'audit.view', label: '查看审计日志', group: '系统管理' },
];

export const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);

/** 数据范围等级：all > department / dept_and_sub > self。 */
export function dataScopeRank(scope: string): number {
  if (scope === 'all') return 3;
  if (scope === 'department' || scope === 'dept_and_sub') return 2;
  return 1;
}

/** 功能权限子集判定：只有 * 可以覆盖 *；非 * 角色必须逐项包含目标权限。 */
export function permissionsCover(actorPermissions: string[], targetPermissions: string[]): boolean {
  if (actorPermissions.includes('*')) return true;
  if (targetPermissions.includes('*')) return false;
  return targetPermissions.every((key) => actorPermissions.includes(key));
}

export interface UserCapabilities {
  permissions: string[];
  dataScope: DataScope;
}

/** 读取任意用户（含已停用）的有效权限与数据范围，用于账号管理 / API Key 归属防越级校验。 */
export function loadUserCapabilities(db: AppDb, userId: number): UserCapabilities | null {
  const row = db
    .select({ role: users.role, roleId: users.roleId })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  if (!row) return null;
  let assigned = db
    .select({ dataScope: roles.dataScope, permissionsJson: roles.permissionsJson })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .where(eq(userRoles.userId, userId))
    .all();
  if (assigned.length === 0 && row.roleId !== null) {
    const legacyRole = db
      .select({ dataScope: roles.dataScope, permissionsJson: roles.permissionsJson })
      .from(roles)
      .where(eq(roles.id, row.roleId))
      .get();
    if (legacyRole) assigned = [legacyRole];
  }
  if (assigned.length === 0) {
    return row.role === 'admin'
      ? { permissions: ['*'], dataScope: 'all' }
      : { permissions: ['customers.view', 'customers.create', 'customers.edit', 'customers.delete', 'products.view', 'quotes.view', 'drive.public'], dataScope: 'all' };
  }
  const permissionSet = new Set<string>();
  for (const role of assigned) {
    for (const key of parseJsonArray<string>(role.permissionsJson, [])) permissionSet.add(key);
  }
  const permissions = permissionSet.has('*') ? ['*'] : [...permissionSet];
  const scopes = assigned.map((role) => role.dataScope as DataScope);
  const dataScope = scopes.includes('all') ? 'all' : scopes.includes('department') ? 'department' : 'self';
  return { permissions, dataScope };
}

/** 非 super_admin 只能管理功能权限与数据范围均不高于自身的目标账号（禁止触碰 super_admin）。 */
export function canManageUserAccount(db: AppDb, actor: AuthUser, targetUserId: number): boolean {
  if (actor.permissions.includes('*')) return true;
  if (actor.id === targetUserId) return true;
  const target = loadUserCapabilities(db, targetUserId);
  if (!target) return false;
  if (!permissionsCover(actor.permissions, target.permissions)) return false;
  return dataScopeRank(target.dataScope) <= dataScopeRank(actor.dataScope);
}

/** 细粒度操作权限依赖的基础查看权限；保存角色时自动补齐，避免勾了操作却看不到页面。 */
export const PERMISSION_DEPENDENCIES: Record<string, string[]> = {
  'customers.create': ['customers.view'],
  'customers.edit': ['customers.view'],
  'customers.delete': ['customers.view'],
  'customers.export': ['customers.view'],
  'products.manage': ['products.view'],
  'suppliers.manage': ['suppliers.view'],
  'staging.use': ['quotes.view', 'products.view', 'customers.view'],
  'quotes.create': ['quotes.view'],
  'quotes.edit': ['quotes.view'],
  'quotes.delete': ['quotes.view'],
  'quotes.transfer': ['quotes.view'],
  'quotes.cost.view': ['quotes.view'],
  'quotes.price.edit': ['quotes.view'],
  'quotes.submit': ['quotes.view'],
  'quotes.approve': ['quotes.view'],
  'quotes.issue': ['quotes.view'],
  'pi.issue': ['quotes.view'],
  'pi.win': ['quotes.view'],
  'share.manage': ['quotes.view'],
};

export function normalizePermissions(input: string[]): string[] {
  const set = new Set(input);
  let changed = true;
  while (changed) {
    changed = false;
    for (const key of [...set]) {
      for (const dep of PERMISSION_DEPENDENCIES[key] ?? []) {
        if (!set.has(dep)) {
          set.add(dep);
          changed = true;
        }
      }
    }
  }
  return [...set];
}

export const BUILTIN_ROLES: {
  code: string;
  name: string;
  description: string;
  dataScope: DataScope;
  permissions: string[];
  isSystem: boolean;
}[] = [
  {
    code: 'super_admin',
    name: '超级管理员',
    description: '全部功能、全公司数据、可见采购底价与利润',
    dataScope: 'all',
    permissions: ['*'],
    isSystem: true,
  },
  {
    code: 'sales',
    name: '销售（只读报价）',
    description: '可查看全部客户与报价（不含底价/利润）、维护客户与跟进；报价只读，不能编辑或发出',
    dataScope: 'all',
    permissions: [
      'customers.view', 'customers.create', 'customers.edit', 'customers.delete',
      'products.view', 'quotes.view', 'drive.public',
    ],
    isSystem: true,
  },
  {
    code: 'sales_manager',
    name: '外贸主管（示例）',
    description: '自定义角色示例：本部门及所有下级部门数据范围；可维护客户、编辑并审批低毛利报价、查看成本利润、生成正式版本、签发 PI、导出客户',
    dataScope: 'department',
    permissions: [
      'customers.view', 'customers.create', 'customers.edit', 'customers.delete', 'customers.export',
      'products.view', 'suppliers.view',
      'quotes.view', 'quotes.create', 'quotes.edit', 'quotes.delete', 'quotes.transfer', 'quotes.cost.view', 'quotes.price.edit', 'quotes.submit', 'quotes.approve', 'quotes.issue',
      'pi.issue', 'pi.win', 'staging.use', 'share.manage',
      'drive.public', 'drive.private',
    ],
    isSystem: false,
  },
  {
    code: 'docs_assistant',
    name: '单证助理（示例）',
    description: '自定义角色示例：仅本人负责的数据；查看客户、报价与 PI（不含底价/利润）、使用云盘公共空间',
    dataScope: 'self',
    permissions: ['customers.view', 'quotes.view', 'drive.public'],
    isSystem: false,
  },
];

/** 读取用户并组装鉴权信息（角色缺失时回退到旧 admin/sales 语义）。 */
export function loadAuthUser(db: AppDb, userId: number): AuthUser | null {
  const row = db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      username: users.username,
      role: users.role,
      active: users.active,
      roleId: users.roleId,
      departmentId: users.departmentId,
    })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  if (!row || !row.active) return null;

  let assigned = db
    .select({
      id: roles.id,
      name: roles.name,
      dataScope: roles.dataScope,
      permissionsJson: roles.permissionsJson,
    })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .where(eq(userRoles.userId, userId))
    .all();
  // 兼容尚未写入 user_roles 的旧账号：回退到 users.role_id 指向的主角色
  if (assigned.length === 0 && row.roleId !== null) {
    const legacyRole = db
      .select({ id: roles.id, name: roles.name, dataScope: roles.dataScope, permissionsJson: roles.permissionsJson })
      .from(roles)
      .where(eq(roles.id, row.roleId))
      .get();
    if (legacyRole) assigned = [legacyRole];
  }

  let permissions: string[];
  let dataScope: DataScope;
  let roleName: string;
  let primaryRoleId: number | null = row.roleId;
  let roleIds: number[] = [];
  if (assigned.length > 0) {
    const allPermissions = new Set<string>();
    for (const role of assigned) {
      for (const key of parseJsonArray<string>(role.permissionsJson, [])) allPermissions.add(key);
    }
    permissions = allPermissions.has('*') ? ['*'] : [...allPermissions];
    const scopes = assigned.map((r) => r.dataScope as DataScope);
    dataScope = scopes.includes('all') ? 'all' : scopes.includes('department') ? 'department' : 'self';
    roleName = assigned.map((r) => r.name).join(' / ');
    roleIds = assigned.map((r) => r.id);
    primaryRoleId = roleIds[0] ?? row.roleId;
  } else {
    // 兼容旧数据：尚未绑定角色的账号按旧语义处理
    permissions = row.role === 'admin'
      ? ['*']
      : ['customers.view', 'customers.create', 'customers.edit', 'customers.delete', 'products.view', 'quotes.view', 'drive.public'];
    dataScope = 'all';
    roleName = row.role === 'admin' ? '超级管理员' : '销售';
  }
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    username: row.username,
    role: row.role,
    roleId: primaryRoleId,
    roleIds,
    roleName,
    departmentId: row.departmentId,
    dataScope,
    permissions,
  };
}

/**
 * 返回当前用户数据范围内的负责人用户 ID 列表；返回 null 表示不限（全公司）。
 * - self：仅本人
 * - department：本部门及所有下级部门的成员（包含自己）
 */
export function getScopedOwnerIds(db: AppDb, user: Pick<AuthUser, 'id' | 'dataScope' | 'departmentId'>): number[] | null {
  if (user.dataScope === 'all') return null;
  if (user.dataScope === 'self') return [user.id];
  const allDepts = db.select({ id: departments.id, parentId: departments.parentId }).from(departments).all();
  const childMap = new Map<number, number[]>();
  for (const d of allDepts) {
    if (d.parentId !== null) {
      const list = childMap.get(d.parentId) ?? [];
      list.push(d.id);
      childMap.set(d.parentId, list);
    }
  }
  const deptIds = new Set<number>();
  if (user.departmentId !== null) {
    const queue = [user.departmentId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (deptIds.has(cur)) continue;
      deptIds.add(cur);
      for (const ch of childMap.get(cur) ?? []) queue.push(ch);
    }
  }
  const rows = db.select({ id: users.id, departmentId: users.departmentId }).from(users).all();
  const ids = rows.filter((u) => u.departmentId !== null && deptIds.has(u.departmentId)).map((u) => u.id);
  if (!ids.includes(user.id)) ids.push(user.id);
  return ids;
}

/** 某负责人名下的数据（客户 / 报价 / PI）是否落在当前用户的数据范围内。 */
export function canAccessOwner(db: AppDb, user: Pick<AuthUser, 'id' | 'dataScope' | 'departmentId'>, ownerId: number | null): boolean {
  const ids = getScopedOwnerIds(db, user);
  if (ids === null) return true;
  return ownerId !== null && ids.includes(ownerId);
}
