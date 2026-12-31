import { useEffect, useState } from 'react';
import { Play, Save, X } from 'lucide-react';
import { Badge, Button, EmptyState, LoadingBlock, Select, Spinner, cn } from './ui';
import { useToast } from './Toast';
import { api, errorMessage } from '../lib/api';
import { formatDateTime } from '../lib/format';

interface HeartbeatConfig {
  enabled: boolean;
  intervalMinutes: 15 | 30 | 60;
  emails: string[];
}

interface HeartbeatTarget {
  kind: 'ai_engine' | 'smtp' | 'site' | 'whatsapp';
  refId: number | string;
  name: string;
  status: 'ok' | 'fail';
  lastOkAt: string | null;
  lastFailAt: string | null;
  lastMessage: string;
  lastAlertAt: string | null;
}

interface HeartbeatStatus {
  lastRunAt: string | null;
  targets: HeartbeatTarget[];
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const KIND_LABEL: Record<HeartbeatTarget['kind'], string> = { ai_engine: 'AI 引擎', smtp: '系统 SMTP', site: '独立站', whatsapp: 'WhatsApp 通道' };

export function HeartbeatSettings() {
  const toast = useToast();
  const [config, setConfig] = useState<HeartbeatConfig>({ enabled: false, intervalMinutes: 15, emails: [] });
  const [status, setStatus] = useState<HeartbeatStatus>({ lastRunAt: null, targets: [] });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [emailInput, setEmailInput] = useState('');

  const apply = async () => {
    const [cfgRes, statusRes] = await Promise.all([
      api<{ config: HeartbeatConfig }>('/api/heartbeat/config'),
      api<{ status: HeartbeatStatus }>('/api/heartbeat/status'),
    ]);
    setConfig(cfgRes.config);
    setStatus(statusRes.status);
  };

  useEffect(() => {
    apply().catch((err) => toast.error(errorMessage(err))).finally(() => setLoading(false));
  }, [toast]);

  const addEmail = (raw: string) => {
    const value = raw.trim().toLowerCase();
    if (!value) return;
    if (!EMAIL_RE.test(value)) { toast.error('告警邮箱格式不正确'); return; }
    if (config.emails.includes(value)) { setEmailInput(''); return; }
    if (config.emails.length >= 5) { toast.error('最多配置 5 个告警邮箱'); return; }
    setConfig((prev) => ({ ...prev, emails: [...prev.emails, value] }));
    setEmailInput('');
  };

  const save = async () => {
    if (emailInput.trim()) {
      const value = emailInput.trim().toLowerCase();
      if (!EMAIL_RE.test(value)) { toast.error('告警邮箱格式不正确'); return; }
    }
    const emails = emailInput.trim() ? [...new Set([...config.emails, emailInput.trim().toLowerCase()])] : config.emails;
    if (emails.length > 5) { toast.error('最多配置 5 个告警邮箱'); return; }
    setSaving(true);
    try {
      const res = await api<{ config: HeartbeatConfig }>('/api/heartbeat/config', { method: 'PUT', body: { enabled: config.enabled, intervalMinutes: config.intervalMinutes, emails } });
      setConfig(res.config);
      setEmailInput('');
      toast.success('心跳巡检配置已保存');
    } catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };

  const runNow = async () => {
    setRunning(true);
    try {
      const res = await api<{ ok: boolean; status: HeartbeatStatus }>('/api/heartbeat/run-now', { method: 'POST' });
      setStatus(res.status);
      const failed = res.status.targets.filter((t) => t.status === 'fail').length;
      toast.success(failed > 0 ? '巡检完成：' + failed + ' 个目标异常' : '巡检完成：全部目标正常');
    } catch (err) { toast.error(errorMessage(err)); } finally { setRunning(false); }
  };

  if (loading) return <LoadingBlock label="加载心跳巡检配置…" />;

  return (
    <div className="space-y-4">
      <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">定时心跳巡检</h3>
            <p className="mt-1 text-xs leading-5 text-slate-500">默认关闭；启用后由单个 60 秒定时器检查到期任务，修改开关/间隔无需重启。AI 引擎仅调用轻量模型列表接口，零 Token 消耗。</p>
          </div>
          <Badge tone={config.enabled ? 'green' : 'gray'}>{config.enabled ? '已启用' : '已关闭'}</Badge>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3 text-xs text-slate-700">
            <input type="checkbox" className="h-4 w-4 accent-blue-600" checked={config.enabled} onChange={(e) => setConfig((p) => ({ ...p, enabled: e.target.checked }))} />启用后台巡检
          </label>
          <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs text-slate-700">
            <span className="shrink-0 text-slate-500">巡检间隔</span>
            <Select className="h-8" value={config.intervalMinutes} onChange={(e) => setConfig((p) => ({ ...p, intervalMinutes: Number(e.target.value) as 15 | 30 | 60 }))}>
              <option value={15}>15 分钟</option>
              <option value={30}>30 分钟</option>
              <option value={60}>60 分钟</option>
            </Select>
          </label>
          <Button variant="outline" disabled={running} onClick={() => void runNow()}>{running ? <Spinner /> : <Play size={13} />}立即巡检</Button>
        </div>

        <div className="mt-4">
          <div className="mb-1.5 text-xs font-medium text-slate-600">告警邮箱（最多 5 个）</div>
          <div className="flex flex-wrap gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-2">
            {config.emails.map((email) => (
              <span key={email} className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2.5 py-1 text-[11px] text-blue-700">{email}<button type="button" aria-label={'移除 ' + email} className="rounded-full p-0.5 hover:bg-blue-100" onClick={() => setConfig((p) => ({ ...p, emails: p.emails.filter((x) => x !== email) }))}><X size={11} /></button></span>
            ))}
            <input
              className="min-w-[180px] flex-1 bg-transparent px-1 text-xs outline-none placeholder:text-slate-400"
              placeholder={config.emails.length >= 5 ? '已达 5 个上限' : '输入邮箱后回车 / 逗号添加'}
              value={emailInput}
              disabled={config.emails.length >= 5 && !emailInput}
              onChange={(e) => {
                const value = e.target.value;
                if (/[,，\n]/.test(value)) {
                  const parts = value.split(/[,，\n]+/);
                  parts.slice(0, -1).forEach((p) => addEmail(p));
                  setEmailInput(parts.at(-1) ?? '');
                } else setEmailInput(value);
              }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addEmail(emailInput); } if (e.key === 'Backspace' && !emailInput && config.emails.length > 0) setConfig((p) => ({ ...p, emails: p.emails.slice(0, -1) })); }}
              onBlur={() => { if (emailInput.trim()) addEmail(emailInput); }}
            />
          </div>
        </div>
        <div className="mt-3 flex justify-end"><Button size="sm" disabled={saving} onClick={() => void save()}>{saving ? <Spinner /> : <Save size={13} />}保存配置</Button></div>
      </section>

      <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">最近巡检状态</h3>
            <p className="mt-1 text-xs text-slate-500">未配置系统 SMTP 时仅落状态与告警日志，不发送邮件；每目标异常告警冷却 60 分钟。</p>
          </div>
          <span className="text-[11px] text-slate-400">{status.lastRunAt ? '最近执行：' + formatDateTime(status.lastRunAt) : '尚未执行过巡检'}</span>
        </div>
        {status.targets.length === 0 ? (
          <div className="mt-4"><EmptyState title="暂无巡检目标" description="新增启用的 AI 引擎或独立站站点，或配置系统 SMTP 后，点击「立即巡检」查看状态。" /></div>
        ) : (
          <div className="mt-4 divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200">
            {status.targets.map((target) => (
              <div key={target.kind + ':' + target.refId} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={cn('h-2.5 w-2.5 rounded-full', target.status === 'ok' ? 'bg-emerald-500' : 'bg-rose-500')} />
                    <span className="text-xs font-semibold text-slate-800">{target.name}</span>
                    <Badge tone={target.status === 'ok' ? 'green' : 'red'}>{target.status === 'ok' ? '正常' : '异常'}</Badge>
                    <span className="text-[10px] text-slate-400">{KIND_LABEL[target.kind]}</span>
                  </div>
                  {target.status === 'fail' && target.lastMessage ? <div className="mt-1 line-clamp-2 text-[11px] text-rose-600" title={target.lastMessage}>{target.lastMessage}</div> : null}
                </div>
                <div className="text-right text-[10px] leading-4 text-slate-400">
                  <div>{target.lastFailAt ? '最近异常：' + formatDateTime(target.lastFailAt) : target.lastOkAt ? '最近正常：' + formatDateTime(target.lastOkAt) : '—'}</div>
                  {target.lastAlertAt ? <div>最近告警：{formatDateTime(target.lastAlertAt)}</div> : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
