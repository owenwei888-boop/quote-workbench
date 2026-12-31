import { useEffect, useState, type FormEvent } from 'react';
import { Copy, KeyRound, Plus, RotateCcw, ShieldAlert } from 'lucide-react';
import { Badge, Button, Field, Input, LoadingBlock, Modal, Select, Spinner, cn } from './ui';
import { useToast } from './Toast';
import { api, errorMessage, type ApiKeyProfile, type ApiKeySummary } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime } from '../lib/format';

interface OwnerOption { id: number; name: string; email: string }

const PROFILE_META: Record<ApiKeyProfile, { label: string; hint: string }> = {
  product_import_v1: { label: '产品导入 product_import_v1', hint: '查询云盘目录、参考数据、上传产品图、批量导入产品与查询任务' },
  product_export_v1: { label: '产品导出 product_export_v1', hint: '只读游标分页导出全部产品主数据（含变体 / 图库 / 成本脱敏）' },
};

export function ApiKeysSettings() {
  const { user } = useAuth();
  const toast = useToast();
  const [keys, setKeys] = useState<ApiKeySummary[]>([]);
  const [owners, setOwners] = useState<OwnerOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState('');
  const [profile, setProfile] = useState<ApiKeyProfile>('product_import_v1');
  const [ownerId, setOwnerId] = useState('');
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [secretModal, setSecretModal] = useState<{ title: string; keyName: string; secret: string } | null>(null);

  const load = async () => {
    try {
      const res = await api<{ keys: ApiKeySummary[]; owners: OwnerOption[] }>('/api/api-keys');
      setKeys(res.keys);
      setOwners(res.owners);
      setOwnerId((prev) => prev || String(user?.id ?? res.owners[0]?.id ?? ''));
    } catch (err) { toast.error(errorMessage(err)); } finally { setLoading(false); }
  };

  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const createKey = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!name.trim()) { toast.error('请填写密钥名称'); return; }
    setCreating(true);
    try {
      const res = await api<{ apiKey: ApiKeySummary; plaintext: string }>('/api/api-keys', {
        method: 'POST',
        body: { name: name.trim(), profile, ...(ownerId ? { ownerId: Number(ownerId) } : {}) },
      });
      setName('');
      setSecretModal({ title: 'API Key 已创建', keyName: res.apiKey.name, secret: res.plaintext });
      await load();
    } catch (err) { toast.error(errorMessage(err)); } finally { setCreating(false); }
  };

  const rotateKey = async (key: ApiKeySummary) => {
    if (!window.confirm('轮换后旧密钥立即失效，所有使用旧密钥的程序都需要更新。确定轮换「' + key.name + '」吗？')) return;
    setBusyId(key.id);
    try {
      const res = await api<{ apiKey: ApiKeySummary; plaintext: string }>('/api/api-keys/' + key.id + '/rotate', { method: 'POST' });
      setSecretModal({ title: 'API Key 已轮换', keyName: res.apiKey.name, secret: res.plaintext });
      await load();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyId(null); }
  };

  const revokeKey = async (key: ApiKeySummary) => {
    if (!window.confirm('吊销后该 API Key 立即失效且无法恢复。确定吊销「' + key.name + '」吗？')) return;
    setBusyId(key.id);
    try {
      await api('/api/api-keys/' + key.id + '/revoke', { method: 'POST' });
      toast.success('API Key 已吊销');
      await load();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyId(null); }
  };

  const copySecret = async () => {
    if (!secretModal) return;
    try { await navigator.clipboard.writeText(secretModal.secret); toast.success('已复制 API Key'); }
    catch { window.prompt('复制下面的 API Key：', secretModal.secret); }
  };

  if (loading) return <LoadingBlock label="加载 API Key…" />;

  return (
    <div className="space-y-5">
      <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900"><KeyRound size={18} className="text-blue-600" />开放接口 API Key</h2>
            <p className="mt-1 max-w-3xl text-xs leading-5 text-slate-500">
              面向 ERP / PLM / 商品中台的产品同步密钥。API Key 绑定单一集成 Profile，并实时继承归属员工的角色权限：员工停用后其全部密钥立即失效；无采购底价权限的归属员工导出时成本字段为 null。开放接口只接受 <code className="rounded bg-slate-100 px-1">Authorization: Bearer &lt;key&gt;</code>，拒绝浏览器 Cookie 会话。
            </p>
          </div>
          <Badge tone={keys.some((k) => k.active) ? 'green' : 'gray'}>{keys.filter((k) => k.active).length} 个有效密钥</Badge>
        </div>

        <form onSubmit={(e) => void createKey(e)} className="mt-5 grid gap-3 rounded-xl border border-slate-200 bg-slate-50/60 p-4 lg:grid-cols-[minmax(180px,1fr)_minmax(240px,1.4fr)_minmax(180px,1fr)_auto] lg:items-end">
          <Field label="密钥名称" required><Input className="bg-white" placeholder="如：ERP 产品同步" value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="集成 Profile" required><Select className="bg-white" value={profile} onChange={(e) => setProfile(e.target.value as ApiKeyProfile)}>{(Object.keys(PROFILE_META) as ApiKeyProfile[]).map((p) => <option key={p} value={p}>{PROFILE_META[p].label}</option>)}</Select></Field>
          <Field label="归属员工" hint="继承该员工的权限"><Select className="bg-white" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>{owners.map((o) => <option key={o.id} value={o.id}>{o.name}（{o.email}）</option>)}</Select></Field>
          <Button type="submit" disabled={creating}>{creating ? <Spinner /> : <Plus size={15} />}{creating ? '生成中…' : '创建 API Key'}</Button>
        </form>
        <p className="mt-2 text-[11px] leading-5 text-slate-400">{PROFILE_META[profile].hint}</p>

        <div className="mt-5 overflow-hidden rounded-xl border border-slate-200">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[920px] text-left text-xs">
              <thead className="bg-slate-50 text-[11px] text-slate-400"><tr><th className="px-4 py-2.5">名称 / Profile</th><th className="px-4 py-2.5">Key 前缀</th><th className="px-4 py-2.5">归属员工</th><th className="px-4 py-2.5">状态与最近使用</th><th className="px-4 py-2.5">创建时间</th><th className="px-4 py-2.5 text-right">操作</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {keys.length === 0 ? <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-400">还没有 API Key。</td></tr> : keys.map((key) => (
                  <tr key={key.id} className={cn(!key.active && 'bg-slate-50/70 text-slate-400')}>
                    <td className="px-4 py-3"><div className="font-medium text-slate-800">{key.name}</div><div className="mt-0.5 text-[11px] text-slate-400">{PROFILE_META[key.profile].label}</div></td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-500">{key.keyPrefix}…</td>
                    <td className="px-4 py-3 text-slate-600">{key.ownerName}</td>
                    <td className="px-4 py-3"><Badge tone={key.active ? 'green' : 'gray'}>{key.active ? '有效' : '已吊销'}</Badge><div className="mt-1 text-[11px] text-slate-400">{key.lastUsedAt ? '最近使用 ' + formatDateTime(key.lastUsedAt) : '尚未使用'}</div></td>
                    <td className="px-4 py-3 whitespace-nowrap text-slate-500">{formatDateTime(key.createdAt)}</td>
                    <td className="px-4 py-3"><div className="flex justify-end gap-1.5">{key.active ? <><Button variant="outline" size="sm" disabled={busyId === key.id} onClick={() => void rotateKey(key)}><RotateCcw size={13} />轮换</Button><Button variant="danger" size="sm" disabled={busyId === key.id} onClick={() => void revokeKey(key)}><ShieldAlert size={13} />吊销</Button></> : null}</div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <p className="mt-2 text-[11px] leading-5 text-slate-400"><RotateCcw size={11} className="mr-1 inline" />轮换会立即替换密钥；明文只在创建或轮换成功时展示一次，数据库只保存哈希，关闭弹窗后无法找回。</p>
      </section>

      <section className="rounded-2xl border border-white/70 bg-white/80 p-5 text-[11px] leading-6 text-slate-500 shadow-sm backdrop-blur-xl sm:p-6">
        <h3 className="text-xs font-semibold text-slate-700">开放接口一览（Base URL：{window.location.origin}/api/v1）</h3>
        <div className="mt-2 grid gap-x-6 gap-y-1 md:grid-cols-2">
          <div><code className="text-blue-700">GET /drive-entries:upload-targets</code> — 查询公共云盘上传目录（60 req/min）</div>
          <div><code className="text-blue-700">GET /products:import-references</code> — 品类、动态字段与供应商参考（60 req/min）</div>
          <div><code className="text-blue-700">POST /products:upload-image</code> — 上传受控产品图 ≤10MiB（120 req/min）</div>
          <div><code className="text-blue-700">POST /products:batch-import</code> — 预检 / 批量导入 ≤100 条（10 req/min）</div>
          <div><code className="text-blue-700">GET /operations/:id</code> — 查询导入任务汇总（60 req/min）</div>
          <div><code className="text-blue-700">GET /operations/:id/items</code> — 分页拉取逐行明细（60 req/min）</div>
          <div className="md:col-span-2"><code className="text-blue-700">GET /products:export?limit=100&amp;page_token=…</code> — 只读游标全量导出（30 req/min）</div>
        </div>
        <p className="mt-2 text-slate-400">写接口要求请求头 <code className="rounded bg-slate-100 px-1">Idempotency-Key</code>（1–128 字节可见 ASCII）；相同 Key + 相同载荷会安全重放结果，相同 Key + 不同载荷返回 409。所有响应带 <code className="rounded bg-slate-100 px-1">X-Request-Id</code> 与 <code className="rounded bg-slate-100 px-1">X-RateLimit-*</code> 头。限流为单实例内存计数，重启后归零。</p>
      </section>

      <Modal open={secretModal !== null} onClose={() => setSecretModal(null)} title={secretModal?.title ?? ''} subtitle="完整明文只展示这一次，请立即复制并保存到安全位置。" size="lg"
        footer={<><Button variant="outline" onClick={() => void copySecret()}><Copy size={14} />复制 API Key</Button><Button onClick={() => setSecretModal(null)}>我已保存，关闭</Button></>}>
        {secretModal ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-800">请勿把 API Key 写入前端代码、公开仓库或聊天记录。关闭本弹窗后服务端只保留哈希，无法再次查看明文。</div>
            <div><div className="mb-1.5 text-xs font-medium text-slate-700">密钥名称：{secretModal.keyName}</div><Input readOnly value={secretModal.secret} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} /></div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}

