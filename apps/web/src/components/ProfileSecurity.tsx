import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Laptop, Save, Shield, Trash2 } from 'lucide-react';
import { Badge, Button, EmptyState, Field, Input, LoadingBlock, Spinner } from './ui';
import { useToast } from './Toast';
import { api, errorMessage } from '../lib/api';
import { formatDateTime } from '../lib/format';

interface ProfileData {
  name: string;
  email: string;
  jobTitle: string;
  mobile: string;
  whatsapp: string;
  wechat: string;
}

interface SessionDevice {
  sid: string;
  userAgent: string;
  ip: string;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

export function ProfileSecurity() {
  const toast = useToast();
  const [profile, setProfile] = useState<ProfileData | null>(null);
  const [form, setForm] = useState({ jobTitle: '', mobile: '', whatsapp: '', wechat: '' });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [sessions, setSessions] = useState<SessionDevice[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionError, setSessionError] = useState('');
  const [kicking, setKicking] = useState<string | null>(null);

  const loadSessions = useCallback(async (silent = false) => {
    if (!silent) setSessionsLoading(true);
    setSessionError('');
    try {
      const res = await api<{ sessions: SessionDevice[] }>('/api/me/sessions');
      setSessions(res.sessions);
    } catch (err) {
      if (!silent) setSessionError(errorMessage(err));
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    api<{ profile: ProfileData }>('/api/me/profile')
      .then((res) => { if (!alive) return; setProfile(res.profile); setForm({ jobTitle: res.profile.jobTitle, mobile: res.profile.mobile, whatsapp: res.profile.whatsapp, wechat: res.profile.wechat }); })
      .catch((err) => toast.error(errorMessage(err)))
      .finally(() => { if (alive) setLoading(false); });
    void loadSessions();
    const timer = window.setInterval(() => void loadSessions(true), 30_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [loadSessions, toast]);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    try {
      const res = await api<{ profile: ProfileData }>('/api/me/profile', { method: 'PUT', body: form });
      setProfile(res.profile);
      setForm({ jobTitle: res.profile.jobTitle, mobile: res.profile.mobile, whatsapp: res.profile.whatsapp, wechat: res.profile.wechat });
      toast.success('商务名片已保存，新建报价将自动带入');
    } catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };

  const kick = async (device: SessionDevice) => {
    if (device.current) return;
    if (!window.confirm('确定下线该设备吗？该设备需要重新输入密码登录。')) return;
    setKicking(device.sid);
    try {
      await api('/api/me/sessions/' + device.sid, { method: 'DELETE' });
      toast.success('该设备已下线');
      await loadSessions();
    } catch (err) { toast.error(errorMessage(err)); } finally { setKicking(null); }
  };

  if (loading) return <LoadingBlock label="加载个人资料…" />;

  return (
    <div className="space-y-4">
      <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">个人商务名片</h3>
            <p className="mt-1 text-xs text-slate-500">新建报价单时按创建者快照经办人名片；正式报价与 PI 官方模板签名区展示，中性/历史快照保持兼容。</p>
          </div>
          {profile ? <div className="text-right text-[11px] text-slate-400"><div>{profile.name}</div><div>{profile.email}</div></div> : null}
        </div>
        <form className="mt-4 grid gap-4 sm:grid-cols-2" onSubmit={save}>
          <Field label="职位"><Input maxLength={100} value={form.jobTitle} onChange={(e) => setForm((p) => ({ ...p, jobTitle: e.target.value }))} placeholder="如：外贸销售经理" /></Field>
          <Field label="手机"><Input maxLength={100} value={form.mobile} onChange={(e) => setForm((p) => ({ ...p, mobile: e.target.value }))} placeholder="+86 ..." /></Field>
          <Field label="WhatsApp"><Input maxLength={100} value={form.whatsapp} onChange={(e) => setForm((p) => ({ ...p, whatsapp: e.target.value }))} placeholder="+86 ..." /></Field>
          <Field label="微信"><Input maxLength={100} value={form.wechat} onChange={(e) => setForm((p) => ({ ...p, wechat: e.target.value }))} placeholder="WeChat ID" /></Field>
          <div className="sm:col-span-2 flex justify-end"><Button type="submit" size="sm" disabled={saving}>{saving ? <Spinner /> : <Save size={13} />}保存名片</Button></div>
        </form>
      </section>

      <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900"><Shield size={15} />活跃设备 / 会话</h3>
            <p className="mt-1 text-xs text-slate-500">单账号最多保留 3 台活跃会话，第 4 台登录自动挤出最早设备；改密自动下线其他设备，管理员重置密码全踢。列表每 30 秒自动刷新。</p>
          </div>
          <span className="text-[11px] text-slate-400">共 {sessions.length} 台活跃</span>
        </div>
        {sessionError ? <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">{sessionError} <button type="button" className="underline" onClick={() => void loadSessions()}>重试</button></div> : null}
        {sessionsLoading && sessions.length === 0 ? <LoadingBlock label="加载设备列表…" /> : sessions.length === 0 ? (
          <div className="mt-4"><EmptyState title="暂无服务端会话" description="当前登录态可能是升级前的无 sid Cookie，将在自然过期前保持兼容。" /></div>
        ) : (
          <div className="mt-4 divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200">
            {sessions.map((device) => (
              <div key={device.sid} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Laptop size={14} className="text-slate-400" />
                    <span className="max-w-[420px] truncate text-xs font-semibold text-slate-800" title={device.userAgent}>{device.userAgent || '未知设备'}</span>
                    {device.current ? <Badge tone="green">本机</Badge> : null}
                    <span className="font-mono text-[10px] text-slate-400">{device.sid}</span>
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400">IP：{device.ip || '—'} · 登录：{formatDateTime(device.createdAt)} · 最近活动：{formatDateTime(device.lastSeenAt)}</div>
                </div>
                {!device.current ? (
                  <Button variant="danger" size="sm" disabled={kicking === device.sid} onClick={() => void kick(device)}>{kicking === device.sid ? <Spinner /> : <Trash2 size={12} />}下线</Button>
                ) : <span className="text-[11px] text-slate-400">当前设备不可下线</span>}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
