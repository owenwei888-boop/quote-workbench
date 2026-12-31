import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { KeyRound, Plus, RefreshCw, ShieldCheck, UserCheck, UserX } from 'lucide-react';
import { Badge, Button, Field, Input, LoadingBlock, Modal, PageHeader, Select, Spinner, cn } from '../components/ui';
import { useToast } from '../components/Toast';
import { api, errorMessage, type AuditLogEntry, type Department, type RbacRole, type TeamUser } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime } from '../lib/format';

const ACTION_LABELS: Record<string, string> = {
  USER_CREATE: '新建成员',
  USER_UPDATE: '更新成员',
  USER_CHANGE_PASSWORD: '修改密码',
  DEPT_CREATE: '新建部门',
  DEPT_UPDATE: '编辑部门',
  DEPT_DELETE: '删除部门',
  ROLE_CREATE: '新建角色',
  ROLE_UPDATE: '编辑角色',
  ROLE_DELETE: '删除角色',
  SUPPLIER_CREATE: '新增供应商',
  SUPPLIER_UPDATE: '编辑供应商',
  SUPPLIER_DELETE: '删除供应商',
  SUPPLIER_DEACTIVATE: '停用供应商',
  DRIVE_UPLOAD: '上传云盘文件',
  DRIVE_DELETE: '删除云盘文件',
  CUSTOMER_CREATE: '新建客户',
  CUSTOMER_UPDATE: '编辑客户',
  CUSTOMER_DELETE: '删除客户',
  CUSTOMER_STAGE_CHANGE: '更新客户阶段',
  CUSTOMER_FOLLOWUP_ADD: '添加跟进记录',
  CUSTOMER_EXPORT: '导出客户 CSV',
  QUOTE_VERSION_ISSUE: '生成报价版本',
  QUOTE_REVISE: '派生报价版本',
  QUOTE_SUBMIT_APPROVAL: '提交报价审批',
  QUOTE_APPROVE: '通过报价审批',
  QUOTE_REJECT: '驳回报价审批',
  QUOTE_WITHDRAW_APPROVAL: '撤回报价审批',
  QUOTE_TRANSFER: '转交报价负责人',
  QUOTE_EXPIRED: '报价自动过期',
  APPROVAL_SETTINGS_UPDATE: '更新审批规则',
  PI_ISSUE: '签发 PI',
  PI_WON: 'PI 标记赢单',
  PI_CANCEL: '作废 PI',
  SHARE_CREATE: '生成分享短链',
  SHARE_REVOKE: '撤回分享短链',
  AI_GATEWAY_FAILOVER: 'AI 主备自动切换',
  AI_GATEWAY_ALL_FAILED: 'AI 引擎全部失败',
  AI_ENGINE_CREATE: '新增 AI 引擎',
  AI_ENGINE_UPDATE: '更新 AI 引擎',
  AI_ENGINE_DELETE: '删除 AI 引擎',
  AI_SETTINGS_UPDATE: '更新 AI 设置',
};

const ENTITY_LABELS: Record<string, string> = {
  user: '成员',
  department: '部门',
  role: '角色',
  settings: '系统设置',
  supplier: '供应商',
  drive_file: '云盘文件',
  customer: '客户',
  quote: '报价单',
  proforma_invoice: '形式发票',
  share_link: '分享短链',
  ai_gateway: 'AI 网关',
  ai_engine: 'AI 引擎',
};

const SCOPE_LABEL: Record<string, string> = {
  all: '全公司数据',
  department: '本部门及下级部门',
  self: '仅本人负责',
};

interface UserForm {
  name: string;
  email: string;
  username: string;
  password: string;
  roleIds: string[];
  departmentId: string;
}

export default function TeamAudit() {
  const { user, can } = useAuth();
  const canManageUsers = can('users.manage');
  const canViewAudit = can('audit.view');
  const toast = useToast();
  const [tab, setTab] = useState<'users' | 'audit'>(canManageUsers ? 'users' : 'audit');
  const [users, setUsers] = useState<TeamUser[]>([]);
  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const [roles, setRoles] = useState<RbacRole[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [userModalOpen, setUserModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<TeamUser | null>(null);
  const [form, setForm] = useState<UserForm>({ name: '', email: '', username: '', password: '', roleIds: [], departmentId: '' });
  const [saving, setSaving] = useState(false);
  const [entityFilter, setEntityFilter] = useState('all');

  useEffect(() => {
    if (!canManageUsers && canViewAudit) setTab('audit');
    else if (canManageUsers && !canViewAudit) setTab('users');
  }, [canManageUsers, canViewAudit]);

  const load = useCallback(async () => {
    if (!canManageUsers && !canViewAudit) {
      setLoading(false);
      return;
    }
    try {
      const [u, a, r, d] = await Promise.all([
        canManageUsers ? api<{ users: TeamUser[] }>('/api/users') : Promise.resolve({ users: [] as TeamUser[] }),
        canViewAudit ? api<{ logs: AuditLogEntry[] }>('/api/audit-logs?limit=200') : Promise.resolve({ logs: [] as AuditLogEntry[] }),
        canManageUsers ? api<{ roles: RbacRole[] }>('/api/rbac/roles') : Promise.resolve({ roles: [] as RbacRole[] }),
        canManageUsers ? api<{ departments: Department[] }>('/api/rbac/departments') : Promise.resolve({ departments: [] as Department[] }),
      ]);
      setUsers(u.users);
      setLogs(a.logs);
      setRoles(r.roles);
      setDepartments(d.departments);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [canManageUsers, canViewAudit]);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  const updateUser = async (id: number, body: Record<string, unknown>, okMessage: string) => {
    setBusyId(id);
    try {
      await api('/api/users/' + id, { method: 'PUT', body });
      toast.success(okMessage);
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const resetPassword = (u: TeamUser) => {
    const pwd = window.prompt('为「' + u.name + '」设置新密码（至少 6 位）：');
    if (pwd === null) return;
    if (pwd.length < 6) {
      toast.error('密码至少 6 位');
      return;
    }
    void updateUser(u.id, { password: pwd }, '已重置「' + u.name + '」的密码');
  };

  const canGrantAll = Boolean(user && (user.permissions.includes('*') || can('rbac.manage')));
  const isRoleAssignable = (role: RbacRole) =>
    canGrantAll || (!role.permissions.includes('*') && role.permissions.every((key) => Boolean(user?.permissions.includes(key))));
  const assignableRoles = roles.filter(isRoleAssignable);

  const openCreate = () => {
    const defaultRole = assignableRoles.find((r) => r.code === 'sales') ?? assignableRoles[0];
    setEditingUser(null);
    setForm({
      name: '',
      email: '',
      username: '',
      password: '',
      roleIds: defaultRole ? [String(defaultRole.id)] : [],
      departmentId: departments[0] ? String(departments[0].id) : '',
    });
    setUserModalOpen(true);
  };

  const openEdit = (u: TeamUser) => {
    setEditingUser(u);
    setForm({
      name: u.name,
      email: u.email,
      username: u.username ?? '',
      password: '',
      roleIds: u.roleIds.map(String),
      departmentId: u.departmentId ? String(u.departmentId) : '',
    });
    setUserModalOpen(true);
  };

  const toggleFormRole = (roleId: number) => {
    setForm((prev) => {
      const key = String(roleId);
      return { ...prev, roleIds: prev.roleIds.includes(key) ? prev.roleIds.filter((x) => x !== key) : [...prev.roleIds, key] };
    });
  };

  const saveUser = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (form.roleIds.length === 0) {
      toast.error('至少选择一个角色');
      return;
    }
    if (!editingUser && form.password.length < 6) {
      toast.error('初始密码至少 6 位');
      return;
    }
    if (editingUser && form.password.length > 0 && form.password.length < 6) {
      toast.error('新密码至少 6 位');
      return;
    }
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
          name: form.name.trim(),
          username: form.username.trim(),
          roleIds: form.roleIds.map(Number),
          departmentId: form.departmentId ? Number(form.departmentId) : null,
      };
      if (!editingUser) {
        payload.email = form.email.trim();
        payload.password = form.password;
        await api('/api/users', { method: 'POST', body: payload });
        toast.success('成员已创建：' + form.email.trim());
      } else {
        if (form.password) payload.password = form.password;
        await api('/api/users/' + editingUser.id, { method: 'PUT', body: payload });
        toast.success('成员已更新：' + editingUser.name);
      }
      setUserModalOpen(false);
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const entities = useMemo(() => ['all', ...Array.from(new Set(logs.map((l) => l.entity)))], [logs]);
  const filteredLogs = entityFilter === 'all' ? logs : logs.filter((l) => l.entity === entityFilter);
  const tabs = [
    ...(canManageUsers ? [{ key: 'users' as const, label: '成员管理', count: users.length }] : []),
    ...(canViewAudit ? [{ key: 'audit' as const, label: '审计日志', count: logs.length }] : []),
  ];

  if (!canManageUsers && !canViewAudit) {
    return (
      <div className="space-y-6">
        <PageHeader eyebrow="资料与设置" title="账号与团队管理" description="管理系统账号、所属部门与角色；查看关键业务操作审计日志。" />
        <div className="rounded-2xl border border-amber-200 bg-amber-50/80 px-5 py-4 text-sm leading-6 text-amber-800">
          当前角色没有成员管理或审计日志查看权限。
        </div>
      </div>
    );
  }
  if (loading) return <LoadingBlock label="加载账号与团队…" />;
  if (error) return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error}</div>;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="资料与设置"
        title="账号与团队管理"
        description="管理系统账号：新增系统账号、配置用户名、分配所属部门与角色、启用 / 停用（停用后旧会话立即失效）、重置密码。审计日志记录客户、报价、PI、短链、云盘、组织与账号等关键操作，不包含密码等敏感信息。"
        actions={
          <>
            <Button variant="outline" onClick={() => setReloadKey((k) => k + 1)}><RefreshCw size={14} />刷新</Button>
            {tab === 'users' && canManageUsers ? <Button onClick={openCreate}><Plus size={15} />新增系统账号</Button> : null}
          </>
        }
      />

      {tabs.length > 1 ? (
        <div className="flex items-center gap-1 rounded-xl border border-white/70 bg-white/80 p-1 shadow-sm backdrop-blur-xl sm:w-fit">
          {tabs.map((t) => (
            <button key={t.key} type="button" onClick={() => setTab(t.key)} className={cn('inline-flex flex-1 items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition sm:flex-none', tab === t.key ? 'bg-white text-blue-700 shadow-sm ring-1 ring-slate-200/80' : 'text-slate-500 hover:text-slate-800')}>
              {t.key === 'users' ? <ShieldCheck size={15} /> : null}
              {t.label}
              <span className={cn('rounded-full px-1.5 py-0.5 text-[10px] tabular-nums', tab === t.key ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-500')}>{t.count}</span>
            </button>
          ))}
        </div>
      ) : null}

      {tab === 'users' && canManageUsers ? (
        <div className="overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1040px] text-left text-sm">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/70 text-[11px] font-medium text-slate-400">
                  <th className="px-5 py-3">成员</th>
                  <th className="px-4 py-3">所属部门</th>
                  <th className="px-4 py-3">角色 / 数据范围</th>
                  <th className="px-4 py-3">状态</th>
                  <th className="px-4 py-3">创建时间</th>
                  <th className="px-5 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {users.map((u) => {
                  const isSelf = u.id === user?.id;
                  const busy = busyId === u.id;
                  return (
                    <tr key={u.id} className="transition-colors hover:bg-slate-50/60">
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-2.5">
                          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-gradient-to-br from-slate-700 to-slate-900 text-xs font-semibold text-white">{u.name.slice(0, 1)}</span>
                          <div>
                            <div className="font-medium text-slate-800">{u.name}{isSelf ? <span className="ml-1.5 text-[10px] font-normal text-blue-600">当前登录</span> : null}</div>
                            <div className="text-[11px] text-slate-400">用户名：{u.username ?? '未设置'}</div>
                            <div className="text-[11px] text-slate-400">登录邮箱：{u.email}</div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <Select className="h-8 w-[150px] text-xs" aria-label="所属部门" value={u.departmentId ?? ''} disabled={busy} onChange={(e) => void updateUser(u.id, { departmentId: e.target.value ? Number(e.target.value) : null }, '已更新「' + u.name + '」的所属部门')}>
                          <option value="">未分配部门</option>
                          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                        </Select>
                      </td>
                      <td className="px-4 py-3.5">
                        <button type="button" onClick={() => openEdit(u)} className="flex max-w-[230px] flex-wrap items-center gap-1 text-left" title="调整角色 / 部门 / 姓名 / 用户名">
                          {u.roles.length > 0 ? u.roles.map((r) => <Badge key={r.id} tone="blue">{r.name}</Badge>) : <Badge tone="gray">未绑定角色</Badge>}
                          <span className="text-[11px] text-blue-600">调整</span>
                        </button>
                        <div className="mt-1 pl-1 text-[10px] text-slate-400">{SCOPE_LABEL[u.dataScope] ?? u.dataScope}</div>
                      </td>
                      <td className="px-4 py-3.5"><Badge tone={u.active ? 'green' : 'gray'}>{u.active ? '启用中' : '已停用'}</Badge></td>
                      <td className="px-4 py-3.5 text-xs whitespace-nowrap text-slate-400">{formatDateTime(u.createdAt)}</td>
                      <td className="px-5 py-3.5">
                        <div className="flex flex-nowrap items-center justify-end gap-1.5">
                          <Button variant="outline" size="sm" disabled={busy} onClick={() => resetPassword(u)}><KeyRound size={13} />重置密码</Button>
                          <Button variant={u.active ? 'danger' : 'outline'} size="sm" disabled={busy || isSelf} onClick={() => void updateUser(u.id, { active: !u.active }, u.active ? '已停用「' + u.name + '」，其登录会话立即失效' : '已启用「' + u.name + '」')}>
                            {busy ? <Spinner /> : u.active ? <UserX size={13} /> : <UserCheck size={13} />}
                            {u.active ? '停用' : '启用'}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-1.5">
              {entities.map((ent) => (
                <button key={ent} type="button" onClick={() => setEntityFilter(ent)} className={cn('rounded-full px-3 py-1.5 text-xs font-medium transition', entityFilter === ent ? 'bg-blue-600 text-white shadow-sm' : 'bg-white/80 text-slate-600 ring-1 ring-slate-200 hover:bg-white')}>
                  {ent === 'all' ? '全部' : (ENTITY_LABELS[ent] ?? ent)}
                </button>
              ))}
            </div>
            <span className="text-xs text-slate-400">最近 {filteredLogs.length} 条 · 最新在前</span>
          </div>
          <div className="overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[900px] text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-100 bg-slate-50/70 text-[11px] font-medium text-slate-400">
                    <th className="px-5 py-3">时间</th>
                    <th className="px-4 py-3">操作人</th>
                    <th className="px-4 py-3">动作</th>
                    <th className="px-4 py-3">对象</th>
                    <th className="px-5 py-3">详情</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredLogs.map((log) => (
                    <tr key={log.id} className="align-top transition-colors hover:bg-slate-50/60">
                      <td className="px-5 py-3 text-xs whitespace-nowrap text-slate-400">{formatDateTime(log.createdAt)}</td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap text-slate-600">{log.actorName}</td>
                      <td className="px-4 py-3"><Badge tone="blue">{ACTION_LABELS[log.action] ?? log.action}</Badge></td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap text-slate-500">{ENTITY_LABELS[log.entity] ?? log.entity}{log.entityId ? ' #' + log.entityId : ''}</td>
                      <td className="max-w-[340px] px-5 py-3 font-mono text-[11px] leading-5 break-words text-slate-500">{JSON.stringify(log.detail)}</td>
                    </tr>
                  ))}
                  {filteredLogs.length === 0 ? <tr><td colSpan={5} className="px-5 py-10 text-center text-xs text-slate-400">暂无审计日志</td></tr> : null}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      <Modal
        open={userModalOpen}
        onClose={() => { if (!saving) setUserModalOpen(false); }}
        title={editingUser ? '编辑系统账号 · ' + editingUser.name : '新增系统账号'}
        subtitle="一个成员可同时拥有多个角色：功能权限取并集，数据范围取最高档（全公司 > 本部门 > 仅本人）；保存后即时生效。"
        size="lg"
        footer={
          <>
            <Button variant="outline" disabled={saving} onClick={() => setUserModalOpen(false)}>取消</Button>
            <Button type="submit" form="user-create-form" disabled={saving}>{saving ? <Spinner /> : <Plus size={15} />}{saving ? '保存中…' : editingUser ? '保存成员' : '创建成员'}</Button>
          </>
        }
      >
        <form id="user-create-form" className="space-y-4" onSubmit={saveUser}>
          <Field label="姓名" required><Input value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} placeholder="如：销售小林" /></Field>
          <Field label="登录邮箱" required><Input type="email" value={form.email} disabled={Boolean(editingUser)} onChange={(e) => setForm((p) => ({ ...p, email: e.target.value }))} placeholder="name@company.com" /></Field>
          <Field label="用户名（选填）" hint="仅支持 2-40 位字母、数字、点（.）、下划线（_）或短横线（-），可用于简短登录；留空表示不设置。"><Input type="text" autoComplete="off" value={form.username} onChange={(e) => setForm((p) => ({ ...p, username: e.target.value }))} placeholder="如：demo.user" /></Field>
          <Field label={editingUser ? '重置密码（选填）' : '初始密码'} required={!editingUser} hint={editingUser ? '留空表示不修改密码；填写则至少 6 位' : '至少 6 位，请通过安全渠道告知成员'}><Input type="text" value={form.password} onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))} placeholder={editingUser ? '留空则不修改' : '至少 6 位'} /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="所属部门">
              <Select value={form.departmentId} onChange={(e) => setForm((p) => ({ ...p, departmentId: e.target.value }))}>
                <option value="">未分配部门</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </Select>
            </Field>
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2.5 text-xs leading-5 text-slate-500">
              <div className="font-medium text-slate-700">多角色说明</div>
              可同时勾选多个角色，权限合并；若任一角色为全公司范围，则整体数据范围取全公司。
            </div>
          </div>
          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-slate-600">
              <span>角色 <span className="text-rose-500">*</span> <span className="font-normal text-slate-400">（已选 {form.roleIds.length} 个{editingUser?.id === user?.id ? ' · 当前登录账号不可改角色' : ''}）</span></span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {roles.map((r) => {
                const checked = form.roleIds.includes(String(r.id));
                const assignable = isRoleAssignable(r) || checked;
                const locked = editingUser?.id === user?.id;
                return (
                  <label key={r.id} className={`flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 text-xs leading-5 transition ${checked ? 'border-blue-200 bg-blue-50/60 text-slate-800' : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'} ${(!assignable || locked) ? 'cursor-not-allowed opacity-60' : ''}`}>
                    <input type="checkbox" className="mt-1 h-3.5 w-3.5 shrink-0 accent-blue-600" checked={checked} disabled={!assignable || locked} onChange={() => toggleFormRole(r.id)} />
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-1.5 font-medium">
                        {r.name}
                        {r.isSystem ? <Badge tone="blue">内置</Badge> : null}
                        <Badge tone={r.dataScope === 'all' ? 'green' : r.dataScope === 'department' ? 'blue' : 'amber'}>{SCOPE_LABEL[r.dataScope]}</Badge>
                      </span>
                      {r.description ? <span className="mt-0.5 block text-[11px] leading-4 text-slate-500">{r.description}</span> : null}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        </form>
      </Modal>
    </div>
  );
}

