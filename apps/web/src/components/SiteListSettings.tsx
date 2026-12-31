import { useEffect, useState, type FormEvent } from 'react';
import { Copy, Pencil, Plus, RefreshCw, RotateCw, Trash2, Wifi } from 'lucide-react';
import { Badge, Button, EmptyState, Field, Input, LoadingBlock, Modal, Spinner, Textarea, cn } from './ui';
import { useToast } from './Toast';
import { api, errorMessage } from '../lib/api';
import { formatDateTime } from '../lib/format';

export interface InquirySite {
  id: number;
  name: string;
  domains: string[];
  probeUrl: string;
  active: boolean;
  hasToken: boolean;
  tokenMask: string;
  probeStatus: 'gray' | 'green' | 'red';
  probedAt: string | null;
  probeMessage: string;
  createdAt: string;
  updatedAt: string;
}

function emptyForm() {
  return { name: '', domainsText: '', probeUrl: '', active: true, rotateToken: false };
}

function statusPresentation(status: InquirySite['probeStatus']): { dot: string; label: string; tone: 'green' | 'red' | 'gray' } {
  if (status === 'green') return { dot: 'bg-emerald-500', label: '正常', tone: 'green' };
  if (status === 'red') return { dot: 'bg-rose-500', label: '异常', tone: 'red' };
  return { dot: 'bg-slate-300', label: '未探测 / 已停用', tone: 'gray' };
}

export function SiteListSettings() {
  const toast = useToast();
  const [sites, setSites] = useState<InquirySite[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<InquirySite | null>(null);
  const [form, setForm] = useState(emptyForm());
  const [saving, setSaving] = useState(false);
  const [probingId, setProbingId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [issuedToken, setIssuedToken] = useState<{ name: string; token: string } | null>(null);

  const load = async () => {
    setLoadError('');
    try {
      const res = await api<{ sites: InquirySite[] }>('/api/inbox/sites');
      setSites(res.sites);
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm());
    setOpen(true);
  };

  const openEdit = (site: InquirySite) => {
    setEditing(site);
    setForm({ name: site.name, domainsText: site.domains.join('\n'), probeUrl: site.probeUrl, active: site.active, rotateToken: false });
    setOpen(true);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const domains = [...new Set(form.domainsText.split(/[\n,，\s]+/).map((d) => d.trim().toLowerCase()).filter(Boolean))];
    if (!form.name.trim()) { toast.error('站点名称必填'); return; }
    if (domains.length > 20) { toast.error('最多配置 20 个来源域名'); return; }
    setSaving(true);
    try {
      if (editing) {
        const res = await api<{ site: InquirySite; token?: string }>('/api/inbox/sites/' + editing.id, {
          method: 'PUT',
          body: { name: form.name.trim(), domains, probeUrl: form.probeUrl.trim(), active: form.active, ...(form.rotateToken ? { rotateToken: true } : {}) },
        });
        if (res.token) setIssuedToken({ name: res.site.name, token: res.token });
        toast.success(form.rotateToken ? '站点已更新，Token 已轮换' : '站点已更新');
      } else {
        const res = await api<{ site: InquirySite; token: string }>('/api/inbox/sites', {
          method: 'POST',
          body: { name: form.name.trim(), domains, probeUrl: form.probeUrl.trim(), active: form.active },
        });
        setIssuedToken({ name: res.site.name, token: res.token });
        toast.success('站点已新增');
      }
      setOpen(false);
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (site: InquirySite) => {
    setBusyId(site.id);
    try {
      await api('/api/inbox/sites/' + site.id, { method: 'PUT', body: { active: !site.active } });
      await load();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyId(null); }
  };

  const rotate = async (site: InquirySite) => {
    if (!window.confirm('确定轮换「' + site.name + '」的 Token 吗？旧 Token 会立即失效，需要同步修改独立站表单代码。')) return;
    setBusyId(site.id);
    try {
      const res = await api<{ site: InquirySite; token: string }>('/api/inbox/sites/' + site.id, { method: 'PUT', body: { rotateToken: true } });
      setIssuedToken({ name: res.site.name, token: res.token });
      toast.success('Token 已轮换，请复制并同步更新站点代码');
      await load();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyId(null); }
  };

  const probe = async (site: InquirySite) => {
    setProbingId(site.id);
    try {
      const res = await api<{ status: 'green' | 'red' | 'gray'; message: string }>('/api/inbox/sites/' + site.id + '/probe', { method: 'POST' });
      toast.success(res.status === 'green' ? '连通正常' : res.status === 'red' ? '连通异常：' + (res.message || '探测失败') : '站点已停用，状态灰');
      await load();
    } catch (err) { toast.error(errorMessage(err)); } finally { setProbingId(null); }
  };

  const remove = async (site: InquirySite) => {
    if (!window.confirm('确定删除站点「' + site.name + '」吗？删除后该站点 Token 将无法提交询盘。')) return;
    setBusyId(site.id);
    try { await api('/api/inbox/sites/' + site.id, { method: 'DELETE' }); toast.success('站点已删除'); await load(); }
    catch (err) { toast.error(errorMessage(err)); } finally { setBusyId(null); }
  };

  const copyToken = async (token: string) => {
    try { await navigator.clipboard.writeText(token); toast.success('已复制 Token'); }
    catch { window.prompt('复制下面的 Token：', token); }
  };

  if (loading) return <LoadingBlock label="加载独立站配置…" />;
  if (loadError) return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{loadError} <button type="button" className="ml-2 underline" onClick={() => void load()}>重试</button></div>;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs leading-5 text-slate-500">每个独立站独立 Token 与来源域名白名单；旧单站点 Token 已自动迁移为默认站点，零中断兼容。</div>
        <Button size="sm" onClick={openCreate}><Plus size={14} />新增站点</Button>
      </div>

      {issuedToken ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold">{issuedToken.name} 的新 Token（仅本次显示一次）</span>
            <div className="flex gap-1.5"><Button variant="outline" size="sm" onClick={() => void copyToken(issuedToken.token)}><Copy size={12} />复制</Button><Button variant="ghost" size="sm" onClick={() => setIssuedToken(null)}>收起</Button></div>
          </div>
          <div className="mt-2 break-all rounded-lg bg-white/70 px-3 py-2 font-mono text-[11px]">{issuedToken.token}</div>
          <div className="mt-1.5 text-[11px] text-amber-700">请复制后立即更新到对应独立站表单代码；离开后无法再次查看明文。</div>
        </div>
      ) : null}

      {sites.length === 0 ? (
        <div className="rounded-2xl border border-white/70 bg-white/90 p-6 shadow-sm"><EmptyState title="暂无独立站站点" description="新增站点后获取独立 Token 接入表单；空库公开提交会按无效 Token 拒绝。" /></div>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {sites.map((site) => {
            const status = statusPresentation(site.probeStatus);
            return (
              <article key={site.id} className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={cn('h-2.5 w-2.5 rounded-full', status.dot)} title={(site.probeMessage || status.label) + (site.probedAt ? ' · ' + formatDateTime(site.probedAt) : '')} />
                      <h3 className="truncate text-sm font-semibold text-slate-900">{site.name}</h3>
                      <Badge tone={status.tone}>{status.label}</Badge>
                      {!site.active ? <Badge tone="gray">已停用</Badge> : null}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      {site.domains.length === 0 ? <span className="text-[11px] text-slate-400">来源域名不限</span> : site.domains.map((domain) => <span key={domain} className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600">{domain}</span>)}
                    </div>
                  </div>
                  <label className="flex items-center gap-1.5 text-[11px] text-slate-500">
                    <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={site.active} disabled={busyId === site.id} onChange={() => void toggleActive(site)} />启用
                  </label>
                </div>
                <div className="mt-3 grid gap-2 rounded-xl bg-slate-50/80 px-3.5 py-3 text-[11px] text-slate-600">
                  <div className="flex flex-wrap items-center justify-between gap-2"><span>Token：<span className="font-mono text-slate-800">{site.tokenMask || '—'}</span></span><span>探测：{site.probedAt ? formatDateTime(site.probedAt) : '尚未探测'}</span></div>
                  {site.probeUrl ? <div className="truncate text-slate-400">探活地址：{site.probeUrl}</div> : <div className="text-slate-400">探活地址未配置（回退提交地址 HEAD）</div>}
                  {site.probeStatus === 'red' && site.probeMessage ? <div className="line-clamp-2 text-rose-600" title={site.probeMessage}>{site.probeMessage}</div> : null}
                </div>
                <div className="mt-3 flex flex-wrap gap-1.5 border-t border-slate-100 pt-3">
                  <Button variant="outline" size="sm" disabled={probingId === site.id || busyId === site.id} onClick={() => void probe(site)}>{probingId === site.id ? <Spinner /> : <Wifi size={12} />}连通探测</Button>
                  <Button variant="outline" size="sm" onClick={() => openEdit(site)}><Pencil size={12} />编辑</Button>
                  <Button variant="outline" size="sm" disabled={busyId === site.id} onClick={() => void rotate(site)}><RotateCw size={12} />轮换 Token</Button>
                  <Button variant="danger" size="sm" disabled={busyId === site.id} onClick={() => void remove(site)}><Trash2 size={12} />删除</Button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title={editing ? '编辑独立站站点' : '新增独立站站点'} subtitle="Token 仅创建/轮换时显示明文一次，其余时间掩码回显；留空编辑不会改动原 Token。" size="lg" footer={<><Button variant="outline" onClick={() => setOpen(false)}>取消</Button><Button type="submit" form="site-form" disabled={saving}>{saving ? <Spinner /> : null}{editing ? '保存修改' : '创建站点'}</Button></>}>
        <form id="site-form" className="space-y-4" onSubmit={submit}>
          <Field label="站点名称" required><Input value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} placeholder="如：主站 / 独立站 B" maxLength={100} /></Field>
          <Field label="来源域名白名单" hint="每行或逗号分隔一个 hostname（最多 20 个）；留空表示不限制 Origin，保持旧表单兼容。">
            <Textarea rows={3} value={form.domainsText} onChange={(e) => setForm((p) => ({ ...p, domainsText: e.target.value }))} placeholder="shop.example.com" />
          </Field>
          <Field label="可选拉取 / 探活地址" hint="填写后优先 GET 该地址；留空则回退 HEAD 提交地址。10 秒超时，修改后自动重置为灰色未探测。">
            <Input value={form.probeUrl} onChange={(e) => setForm((p) => ({ ...p, probeUrl: e.target.value }))} placeholder="https://shop.example.com/health" maxLength={500} />
          </Field>
          <div className="flex flex-wrap items-center gap-5 text-xs text-slate-600">
            <label className="flex items-center gap-2"><input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={form.active} onChange={(e) => setForm((p) => ({ ...p, active: e.target.checked }))} />启用该站点</label>
            {editing ? <label className="flex items-center gap-2"><input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={form.rotateToken} onChange={(e) => setForm((p) => ({ ...p, rotateToken: e.target.checked }))} /><RefreshCw size={12} />保存时轮换 Token（旧 Token 立即失效）</label> : null}
          </div>
        </form>
      </Modal>
    </div>
  );
}
