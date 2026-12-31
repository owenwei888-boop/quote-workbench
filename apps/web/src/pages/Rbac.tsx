import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Building2, Copy, KeyRound, Pencil, Plus, RefreshCw, ShieldCheck, Trash2, Users } from 'lucide-react';
import { Badge, Button, Field, Input, LoadingBlock, Modal, PageHeader, Select, Spinner, Textarea, cn } from '../components/ui';
import { useToast } from '../components/Toast';
import { api, errorMessage, type Department, type PermissionItem, type RbacRole } from '../lib/api';
import { useAuth } from '../lib/auth';

const SCOPE_LABEL: Record<string, string> = {
  all: '全公司数据',
  department: '本部门及下级部门',
  self: '仅本人负责',
};

const SCOPE_HINT: Record<string, string> = {
  all: '可访问数据范围内的全部客户、报价、PI 与短链',
  department: '可访问本部门及所有下级部门成员负责的数据',
  self: '仅可访问自己负责的客户、报价、PI 与短链',
};

interface DeptForm {
  name: string;
  parentId: string;
  leaderId: string;
  sortOrder: string;
}

interface MemberOption { id: number; name: string; departmentId: number | null }

interface RoleForm {
  name: string;
  description: string;
  dataScope: RbacRole['dataScope'];
  permissions: string[];
}

function buildDeptRows(departments: Department[]): { dept: Department; depth: number }[] {
  const children = new Map<number | null, Department[]>();
  for (const d of departments) {
    const list = children.get(d.parentId) ?? [];
    list.push(d);
    children.set(d.parentId, list);
  }
  for (const list of children.values()) list.sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
  const rows: { dept: Department; depth: number }[] = [];
  const walk = (parentId: number | null, depth: number) => {
    for (const dept of children.get(parentId) ?? []) {
      rows.push({ dept, depth });
      walk(dept.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}

export default function Rbac() {
  const { can } = useAuth();
  const canManage = can('rbac.manage');
  const toast = useToast();
  const [departments, setDepartments] = useState<Department[]>([]);
  const [roles, setRoles] = useState<RbacRole[]>([]);
  const [catalog, setCatalog] = useState<PermissionItem[]>([]);
  const [memberOptions, setMemberOptions] = useState<MemberOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [deptOpen, setDeptOpen] = useState(false);
  const [editingDept, setEditingDept] = useState<Department | null>(null);
  const [deptForm, setDeptForm] = useState<DeptForm>({ name: '', parentId: '', leaderId: '', sortOrder: '0' });
  const [savingDept, setSavingDept] = useState(false);

  const [roleOpen, setRoleOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<RbacRole | null>(null);
  const [roleForm, setRoleForm] = useState<RoleForm>({ name: '', description: '', dataScope: 'self', permissions: [] });
  const [savingRole, setSavingRole] = useState(false);

  const load = useCallback(async () => {
    try {
      const [d, r, m] = await Promise.all([
        api<{ departments: Department[] }>('/api/rbac/departments'),
        api<{ roles: RbacRole[]; permissionCatalog: PermissionItem[] }>('/api/rbac/roles'),
        api<{ users: MemberOption[] }>('/api/rbac/member-options'),
      ]);
      setDepartments(d.departments);
      setRoles(r.roles);
      setCatalog(r.permissionCatalog);
      setMemberOptions(m.users);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canManage) void load();
    else setLoading(false);
  }, [canManage, load, reloadKey]);

  const deptRows = useMemo(() => buildDeptRows(departments), [departments]);
  const permissionLabel = useMemo(() => new Map(catalog.map((p) => [p.key, p.label])), [catalog]);
  const permissionGroups = useMemo(() => {
    const groups = new Map<string, PermissionItem[]>();
    for (const item of catalog) {
      const list = groups.get(item.group) ?? [];
      list.push(item);
      groups.set(item.group, list);
    }
    return Array.from(groups.entries());
  }, [catalog]);

  const openDeptCreate = (parentId?: number) => {
    setEditingDept(null);
    setDeptForm({ name: '', parentId: parentId ? String(parentId) : '', leaderId: '', sortOrder: '0' });
    setDeptOpen(true);
  };

  const openDeptEdit = (dept: Department) => {
    setEditingDept(dept);
    setDeptForm({ name: dept.name, parentId: dept.parentId ? String(dept.parentId) : '', leaderId: dept.leaderId ? String(dept.leaderId) : '', sortOrder: String(dept.sortOrder) });
    setDeptOpen(true);
  };

  const saveDept = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingDept(true);
    try {
      const payload = {
        name: deptForm.name.trim(),
        parentId: deptForm.parentId ? Number(deptForm.parentId) : null,
        leaderId: deptForm.leaderId ? Number(deptForm.leaderId) : null,
        sortOrder: Number(deptForm.sortOrder) || 0,
      };
      if (editingDept) {
        await api('/api/rbac/departments/' + editingDept.id, { method: 'PUT', body: payload });
        toast.success('部门已更新');
      } else {
        await api('/api/rbac/departments', { method: 'POST', body: payload });
        toast.success('部门已创建');
      }
      setDeptOpen(false);
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingDept(false);
    }
  };

  const removeDept = async (dept: Department) => {
    if (!window.confirm('确定删除部门「' + dept.name + '」吗？')) return;
    try {
      await api('/api/rbac/departments/' + dept.id, { method: 'DELETE' });
      toast.success('部门已删除');
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const openRoleCreate = () => {
    setEditingRole(null);
    setRoleForm({ name: '', description: '', dataScope: 'self', permissions: [] });
    setRoleOpen(true);
  };

  const openRoleEdit = (role: RbacRole) => {
    setEditingRole(role);
    setRoleForm({ name: role.name, description: role.description, dataScope: role.dataScope, permissions: [...role.permissions] });
    setRoleOpen(true);
  };

  const togglePermission = (key: string) => {
    setRoleForm((prev) => ({
      ...prev,
      permissions: prev.permissions.includes(key) ? prev.permissions.filter((p) => p !== key) : [...prev.permissions, key],
    }));
  };

  const saveRole = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingRole(true);
    try {
      const payload = {
        name: roleForm.name.trim(),
        description: roleForm.description.trim(),
        dataScope: roleForm.dataScope,
        permissions: roleForm.permissions,
      };
      if (editingRole) {
        await api('/api/rbac/roles/' + editingRole.id, { method: 'PUT', body: payload });
        toast.success('角色已更新');
      } else {
        await api('/api/rbac/roles', { method: 'POST', body: payload });
        toast.success('角色已创建');
      }
      setRoleOpen(false);
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingRole(false);
    }
  };

  const removeRole = async (role: RbacRole) => {
    if (!window.confirm('确定删除角色「' + role.name + '」吗？')) return;
    try {
      await api('/api/rbac/roles/' + role.id, { method: 'DELETE' });
      toast.success('角色已删除');
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const duplicateRole = async (role: RbacRole) => {
    try {
      const res = await api<{ role: RbacRole }>('/api/rbac/roles/' + role.id + '/duplicate', { method: 'POST' });
      toast.success('已复制为「' + res.role.name + '」');
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  if (!canManage) {
    return (
      <div className="space-y-6">
        <PageHeader eyebrow="系统管理" title="部门与角色" description="维护组织部门树、自定义角色与功能权限，并按角色设置数据范围。" />
        <div className="rounded-2xl border border-amber-200 bg-amber-50/80 px-5 py-4 text-sm leading-6 text-amber-800">
          当前角色没有组织与权限管理权限（rbac.manage）。
        </div>
      </div>
    );
  }
  if (loading) return <LoadingBlock label="加载部门与角色…" />;
  if (error) return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error}</div>;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="系统管理"
        title="部门与角色"
        description="用部门树表达汇报关系，用自定义角色组合功能权限，再用数据范围控制客户、报价、PI 与分享短链的可见边界。账号所属部门与角色在「账号与团队」中分配，权限变更即时生效。"
        actions={<Button variant="outline" onClick={() => setReloadKey((k) => k + 1)}><RefreshCw size={14} />刷新</Button>}
      />

      <div className="rounded-xl border border-blue-100 bg-blue-50/70 px-4 py-3 text-xs leading-5 text-blue-800">
        数据范围按记录负责人生效：客户、报价单、形式发票和分享短链会按「全公司 / 本部门及下级部门 / 仅本人」过滤；产品、供应商、公司抬头与公共资料为全局配置，不按部门隔离。
      </div>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
        <section className="rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
            <div>
              <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900"><Building2 size={16} className="text-blue-600" />组织部门</h2>
              <p className="mt-0.5 text-xs text-slate-400">{departments.length} 个部门 · 上下级可多级嵌套</p>
            </div>
            <Button size="sm" onClick={() => openDeptCreate()}><Plus size={14} />新增部门</Button>
          </div>
          <div className="divide-y divide-slate-100">
            {deptRows.length === 0 ? (
              <div className="px-5 py-10 text-center text-xs text-slate-400">还没有部门，点击右上角新增。</div>
            ) : (
              deptRows.map(({ dept, depth }) => (
                <div key={dept.id} data-dept-id={dept.id} className="flex items-center gap-3 px-5 py-3 transition hover:bg-slate-50/70" style={{ paddingLeft: 20 + depth * 22 }}>
                  <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-lg', depth === 0 ? 'bg-blue-50 text-blue-600' : 'bg-slate-100 text-slate-500')}>
                    <Building2 size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-slate-800">{dept.name}</div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-400">
                      <span className="inline-flex items-center gap-1"><Users size={11} />{dept.userCount ?? 0} 位成员</span>
                      <span>负责人：{dept.leaderName ?? '未指定'}</span>
                      {depth > 0 ? <span>下级部门</span> : <span>顶级部门</span>}
                    </div>
                  </div>
                  <Button variant="ghost" size="sm" onClick={() => openDeptCreate(dept.id)} title="新增下级部门">下级</Button>
                  <button type="button" onClick={() => openDeptEdit(dept)} aria-label="编辑部门" className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white hover:text-blue-600"><Pencil size={14} /></button>
                  <button type="button" onClick={() => void removeDept(dept)} aria-label="删除部门" className="rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"><Trash2 size={14} /></button>
                </div>
              ))
            )}
          </div>
        </section>

        <section className="rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
            <div>
              <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900"><KeyRound size={16} className="text-blue-600" />角色与权限</h2>
              <p className="mt-0.5 text-xs text-slate-400">{roles.length} 个角色 · 内置角色不可改删，可新建自定义角色</p>
            </div>
            <Button size="sm" onClick={openRoleCreate}><Plus size={14} />新增角色</Button>
          </div>
          <div className="space-y-3 p-4">
            {roles.map((role) => {
              const all = role.permissions.includes('*');
              return (
                <article key={role.id} data-role-id={role.id} className="rounded-xl border border-slate-200/80 bg-white p-4 transition hover:border-blue-200 hover:shadow-sm">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">{role.name}</h3>
                        {role.isSystem ? <Badge tone="blue">内置</Badge> : <Badge tone="violet">自定义</Badge>}
                        <Badge tone={role.dataScope === 'all' ? 'green' : role.dataScope === 'department' ? 'blue' : 'amber'}>{SCOPE_LABEL[role.dataScope]}</Badge>
                        <span className="text-[11px] text-slate-400">{role.userCount ?? 0} 位成员</span>
                      </div>
                      <div className="mt-1 font-mono text-[10px] text-slate-400">{role.code}</div>
                      {role.description ? <p className="mt-1.5 text-xs leading-5 text-slate-500">{role.description}</p> : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {!role.permissions.includes('*') ? (
                        <Button variant="outline" size="sm" onClick={() => void duplicateRole(role)} title="复制为新自定义角色"><Copy size={12} />复制</Button>
                      ) : null}
                      {!role.isSystem ? (
                        <>
                        <Button variant="outline" size="sm" onClick={() => openRoleEdit(role)}><Pencil size={12} />编辑</Button>
                        <Button variant="danger" size="sm" onClick={() => void removeRole(role)}><Trash2 size={12} />删除</Button>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-1.5 border-t border-slate-100 pt-3">
                    {all ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 ring-1 ring-inset ring-emerald-600/20"><ShieldCheck size={11} />全部权限</span>
                    ) : role.permissions.length === 0 ? (
                      <span className="text-[11px] text-slate-400">未分配功能权限</span>
                    ) : (
                      role.permissions.map((key) => (
                        <span key={key} className="rounded-full bg-slate-50 px-2 py-0.5 text-[11px] text-slate-600 ring-1 ring-inset ring-slate-200" title={permissionLabel.get(key) ?? key}>
                          {permissionLabel.get(key) ?? key}
                        </span>
                      ))
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      </div>

      <Modal
        open={deptOpen}
        onClose={() => { if (!savingDept) setDeptOpen(false); }}
        title={editingDept ? '编辑部门 · ' + editingDept.name : '新增部门'}
        subtitle="上级部门决定组织层级；移动部门后，成员的数据范围随新组织树即时重算。"
        size="md"
        footer={
          <>
            <Button variant="outline" disabled={savingDept} onClick={() => setDeptOpen(false)}>取消</Button>
            <Button type="submit" form="dept-form" disabled={savingDept}>{savingDept ? <Spinner /> : <Plus size={15} />}{savingDept ? '保存中…' : '保存部门'}</Button>
          </>
        }
      >
        <form id="dept-form" className="space-y-4" onSubmit={saveDept}>
          <Field label="部门名称" required><Input value={deptForm.name} onChange={(e) => setDeptForm((p) => ({ ...p, name: e.target.value }))} placeholder="如：外贸三部" /></Field>
          <Field label="上级部门">
            <Select value={deptForm.parentId} onChange={(e) => setDeptForm((p) => ({ ...p, parentId: e.target.value }))}>
              <option value="">无（顶级部门）</option>
              {departments.filter((d) => !editingDept || d.id !== editingDept.id).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </Select>
          </Field>
          <Field label="部门负责人" hint="仅作组织归属展示，不自动扩大数据范围；数据范围仍由角色决定">
            <Select value={deptForm.leaderId} onChange={(e) => setDeptForm((p) => ({ ...p, leaderId: e.target.value }))}>
              <option value="">未指定</option>
              {memberOptions.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </Select>
          </Field>
          <Field label="排序值" hint="同级部门按数值从小到大显示">
            <Input type="number" min={0} max={9999} value={deptForm.sortOrder} onChange={(e) => setDeptForm((p) => ({ ...p, sortOrder: e.target.value }))} />
          </Field>
        </form>
      </Modal>

      <Modal
        open={roleOpen}
        onClose={() => { if (!savingRole) setRoleOpen(false); }}
        title={editingRole ? '编辑角色 · ' + editingRole.name : '新增自定义角色'}
        subtitle="功能权限决定能做什么，数据范围决定能看到谁负责的数据；两者独立组合。"
        size="xl"
        footer={
          <>
            <Button variant="outline" disabled={savingRole} onClick={() => setRoleOpen(false)}>取消</Button>
            <Button type="submit" form="role-form" disabled={savingRole}>{savingRole ? <Spinner /> : <Plus size={15} />}{savingRole ? '保存中…' : '保存角色'}</Button>
          </>
        }
      >
        <form id="role-form" className="space-y-5" onSubmit={saveRole}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="角色名称" required><Input value={roleForm.name} onChange={(e) => setRoleForm((p) => ({ ...p, name: e.target.value }))} placeholder="如：跟单专员" /></Field>
            <Field label="数据范围" required hint={SCOPE_HINT[roleForm.dataScope]}>
                <Select value={roleForm.dataScope} onChange={(e) => setRoleForm((p) => ({ ...p, dataScope: e.target.value as RbacRole['dataScope'] }))}>
                <option value="self">仅本人负责</option>
                <option value="department">本部门及下级部门</option>
                <option value="all">全公司数据</option>
              </Select>
            </Field>
          </div>
          <Field label="角色说明"><Textarea rows={2} value={roleForm.description} onChange={(e) => setRoleForm((p) => ({ ...p, description: e.target.value }))} placeholder="说明该角色的适用岗位与职责边界" /></Field>
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-slate-600">功能权限 <span className="text-slate-400">（已选 {roleForm.permissions.length} / {catalog.length} · 保存时自动补齐依赖的查看权限）</span></span>
              <div className="flex gap-3 text-[11px]">
                <button type="button" className="font-medium text-blue-600 hover:text-blue-700" onClick={() => setRoleForm((p) => ({ ...p, permissions: catalog.map((x) => x.key) }))}>全选</button>
                <button type="button" className="text-slate-500 hover:text-slate-700" onClick={() => setRoleForm((p) => ({ ...p, permissions: [] }))}>清空</button>
              </div>
            </div>
            <div className="space-y-3">
              {permissionGroups.map(([group, items]) => (
                <div key={group} className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
                  <div className="mb-2 text-[11px] font-semibold tracking-wider text-slate-400">{group}</div>
                  <div className="grid gap-2 md:grid-cols-2">
                    {items.map((item) => (
                      <label key={item.key} className={cn('flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-5 transition', roleForm.permissions.includes(item.key) ? 'border-blue-200 bg-white text-slate-800 shadow-sm' : 'border-transparent bg-white/60 text-slate-600 hover:border-slate-200')}>
                        <input type="checkbox" className="mt-1 h-3.5 w-3.5 shrink-0 accent-blue-600" checked={roleForm.permissions.includes(item.key)} onChange={() => togglePermission(item.key)} />
                        <span>{item.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </form>
      </Modal>
    </div>
  );
}

