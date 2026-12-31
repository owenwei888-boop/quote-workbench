import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Factory, Pencil, Plus, Ship, Trash2 } from 'lucide-react';
import { Badge, Button, EmptyState, Field, Input, LoadingBlock, Modal, PageHeader, Select, Spinner, Textarea, cn } from '../components/ui';
import { useToast } from '../components/Toast';
import { api, errorMessage, type Supplier } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime } from '../lib/format';

interface SupplierForm {
  name: string;
  supplierType: 'factory' | 'forwarder';
  country: string;
  specialty: string;
  contact: string;
  note: string;
  active: boolean;
}

const blank: SupplierForm = { name: '', supplierType: 'factory', country: '', specialty: '', contact: '', note: '', active: true };

export default function Suppliers() {
  const { can } = useAuth();
  const canViewSuppliers = can('suppliers.view');
  const canManageSuppliers = can('suppliers.manage');
  const toast = useToast();
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'factory' | 'forwarder'>('factory');
  const [keyword, setKeyword] = useState('');
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Supplier | null>(null);
  const [form, setForm] = useState<SupplierForm>(blank);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api<{ suppliers: Supplier[] }>('/api/suppliers');
      setSuppliers(res.suppliers);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canViewSuppliers) void load();
    else setLoading(false);
  }, [canViewSuppliers, load]);

  const counts = useMemo(
    () => ({ factory: suppliers.filter((s) => s.supplierType === 'factory').length, forwarder: suppliers.filter((s) => s.supplierType === 'forwarder').length }),
    [suppliers],
  );

  const filtered = suppliers.filter((s) => {
    if (s.supplierType !== tab) return false;
    const k = keyword.trim().toLowerCase();
    if (!k) return true;
    return [s.name, s.country, s.specialty, s.contact, s.note].join(' ').toLowerCase().includes(k);
  });

  const setField = <K extends keyof SupplierForm>(key: K, value: SupplierForm[K]) => setForm((prev) => ({ ...prev, [key]: value }));

  const openCreate = () => {
    setEditing(null);
    setForm({ ...blank, supplierType: tab });
    setOpen(true);
  };

  const openEdit = (s: Supplier) => {
    setEditing(s);
    setForm({ name: s.name, supplierType: s.supplierType, country: s.country, specialty: s.specialty, contact: s.contact, note: s.note, active: s.active });
    setOpen(true);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    try {
      const payload = { ...form, name: form.name.trim(), country: form.country.trim(), specialty: form.specialty.trim(), contact: form.contact.trim(), note: form.note.trim() };
      if (editing) {
        await api('/api/suppliers/' + editing.id, { method: 'PUT', body: payload });
        toast.success('供应商资料已更新');
      } else {
        await api('/api/suppliers', { method: 'POST', body: payload });
        toast.success(form.supplierType === 'factory' ? '供货工厂已添加' : '物流货代已添加');
      }
      setOpen(false);
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (s: Supplier) => {
    if (!window.confirm('确定删除「' + s.name + '」吗？如已被底价引用将改为停用。')) return;
    try {
      const res = await api<{ deactivated?: boolean }>('/api/suppliers/' + s.id, { method: 'DELETE' });
      toast.success(res.deactivated ? '该供应商已被底价引用，已改为停用' : '供应商已删除');
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  if (!canViewSuppliers) {
    return (
      <div className="space-y-6">
        <PageHeader eyebrow="供应链" title="供货工厂与物流货代" description="统一维护上游供货工厂与物流货代档案，方便核价与询运费。" />
        <div className="rounded-2xl border border-amber-200 bg-amber-50/80 px-5 py-4 text-sm leading-6 text-amber-800">
          当前角色没有查看供应商档案的权限。
        </div>
      </div>
    );
  }

  if (loading) return <LoadingBlock label="加载供应商档案…" />;
  if (error) return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error}</div>;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="供应链"
        title="供货工厂与物流货代"
        description="双视图管理合作工厂与货代：工厂记录供货品类与结算说明，货代记录优势航线与对接窗口，方便核价与询运费（仅管理员可见）。"
        actions={canManageSuppliers ? <Button onClick={openCreate}><Plus size={16} />新增{tab === 'factory' ? '供货工厂' : '物流货代'}</Button> : <Badge tone="amber">只读视图</Badge>}
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 rounded-xl border border-white/70 bg-white/80 p-1 shadow-sm backdrop-blur-xl">
          {([
            { key: 'factory' as const, label: '供货工厂', icon: Factory, count: counts.factory },
            { key: 'forwarder' as const, label: '物流货代', icon: Ship, count: counts.forwarder },
          ]).map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => setTab(t.key)}
                className={cn(
                  'inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition',
                  tab === t.key ? 'bg-white text-blue-700 shadow-sm ring-1 ring-slate-200/80' : 'text-slate-500 hover:text-slate-800',
                )}
              >
                <Icon size={15} />
                {t.label}
                <span className={cn('rounded-full px-1.5 py-0.5 text-[10px] tabular-nums', tab === t.key ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-500')}>{t.count}</span>
              </button>
            );
          })}
        </div>
        <Input className="w-[280px] bg-white/85" placeholder="搜索名称 / 国家 / 品类 / 航线 / 联系人" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          title={keyword ? '没有匹配的供应商' : tab === 'factory' ? '还没有供货工厂' : '还没有物流货代'}
          description={keyword ? '换个关键词试试。' : '点击右上角新增，记录联系方式、供货品类或优势航线。'}
          action={!keyword && canManageSuppliers ? <Button size="sm" onClick={openCreate}><Plus size={14} />新增</Button> : undefined}
        />
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {filtered.map((s) => (
            <article key={s.id} className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-3">
                  <span className={cn('flex h-10 w-10 shrink-0 items-center justify-center rounded-xl', s.supplierType === 'factory' ? 'bg-blue-50 text-blue-600' : 'bg-emerald-50 text-emerald-600')}>
                    {s.supplierType === 'factory' ? <Factory size={18} /> : <Ship size={18} />}
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">{s.name}</h3>
                      <Badge tone={s.supplierType === 'factory' ? 'blue' : 'green'}>{s.supplierType === 'factory' ? '供货工厂' : '物流货代'}</Badge>
                      {!s.active ? <Badge tone="gray">已停用</Badge> : null}
                    </div>
                    <div className="mt-1 text-xs text-slate-500">{[s.country, s.specialty].filter(Boolean).join(' · ') || '—'}</div>
                  </div>
                </div>
                {canManageSuppliers ? (
                  <div className="flex shrink-0 gap-1.5">
                    <Button variant="outline" size="sm" onClick={() => openEdit(s)}><Pencil size={13} />编辑</Button>
                    <Button variant="danger" size="sm" onClick={() => void remove(s)} aria-label="删除供应商"><Trash2 size={13} /></Button>
                  </div>
                ) : null}
              </div>
              <dl className="mt-4 grid gap-x-6 gap-y-2 border-t border-slate-100 pt-3.5 text-xs sm:grid-cols-2">
                <div><dt className="text-slate-400">{s.supplierType === 'factory' ? '供货品类' : '优势航线'}</dt><dd className="mt-0.5 leading-5 text-slate-700">{s.specialty || '—'}</dd></div>
                <div><dt className="text-slate-400">联系方式</dt><dd className="mt-0.5 leading-5 text-slate-700">{s.contact || '—'}</dd></div>
                {s.note ? <div className="sm:col-span-2"><dt className="text-slate-400">备注</dt><dd className="mt-0.5 leading-5 text-slate-600">{s.note}</dd></div> : null}
                <div className="sm:col-span-2 text-[10px] text-slate-400">更新于 {formatDateTime(s.updatedAt || s.createdAt)}</div>
              </dl>
            </article>
          ))}
        </div>
      )}

      <Modal
        open={open}
        onClose={() => { if (!saving) setOpen(false); }}
        title={editing ? '编辑供应商 · ' + editing.name : form.supplierType === 'factory' ? '新增供货工厂' : '新增物流货代'}
        subtitle={form.supplierType === 'factory' ? '维护工厂档案、供货品类与对接人，方便核价。' : '维护货代公司、优势航线与对接窗口，方便询运费。'}
        size="lg"
        footer={
          <>
            <Button variant="outline" disabled={saving} onClick={() => setOpen(false)}>取消</Button>
            <Button type="submit" form="supplier-form" disabled={saving}>{saving ? <Spinner /> : null}{saving ? '保存中…' : '保存供应商'}</Button>
          </>
        }
      >
        <form id="supplier-form" className="space-y-4" onSubmit={submit}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="供应商类型" required>
              <Select value={form.supplierType} onChange={(e) => setField('supplierType', e.target.value as 'factory' | 'forwarder')}>
                <option value="factory">供货工厂</option>
                <option value="forwarder">物流货代</option>
              </Select>
            </Field>
            <Field label="名称" required><Input value={form.name} onChange={(e) => setField('name', e.target.value)} placeholder={form.supplierType === 'factory' ? '台州恒力机电有限公司' : '宁波远洋国际物流有限公司'} /></Field>
            <Field label="国家 / 地区"><Input value={form.country} onChange={(e) => setField('country', e.target.value)} placeholder="中国 · 浙江台州" /></Field>
            <Field label={form.supplierType === 'factory' ? '供货品类' : '优势航线'}><Input value={form.specialty} onChange={(e) => setField('specialty', e.target.value)} placeholder={form.supplierType === 'factory' ? '太阳能水泵、MPPT 控制器' : '美西 / 东非 / 欧洲整柜与拼箱'} /></Field>
            <Field label="联系人 / 联系方式" className="sm:col-span-2"><Input value={form.contact} onChange={(e) => setField('contact', e.target.value)} placeholder="王经理 · 138-0000-0000" /></Field>
            <Field label={form.supplierType === 'factory' ? '结算与交期说明 / 备注' : '备注'} className="sm:col-span-2"><Textarea rows={3} value={form.note} onChange={(e) => setField('note', e.target.value)} placeholder="交期、起订量、结算方式、常用港口等" /></Field>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-700 sm:col-span-2">
              <input type="checkbox" className="h-4 w-4 accent-blue-600" checked={form.active} onChange={(e) => setField('active', e.target.checked)} />
              启用（停用后不再出现在选择列表，但保留历史记录）
            </label>
          </div>
        </form>
      </Modal>
    </div>
  );
}
