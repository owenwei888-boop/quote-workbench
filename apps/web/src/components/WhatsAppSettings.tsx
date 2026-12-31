import { useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, Copy, RefreshCw, Save, Wifi } from 'lucide-react';
import { Badge, Button, Field, Input, LoadingBlock, Select, Spinner } from './ui';
import { useToast } from './Toast';
import { api, errorMessage, type WhatsappConfigPublic } from '../lib/api';
import { formatDateTime } from '../lib/format';

interface WaFormState {
  enabled: boolean;
  mode: 'direct_webhook' | 'relay_pull';
  phoneNumberId: string;
  wabaId: string;
  graphApiVersion: string;
  accessToken: string;
  appSecret: string;
  verifyToken: string;
  relayEndpointUrl: string;
  relaySecret: string;
  relayPullIntervalSec: string;
  outboundProxyUrl: string;
}

function makeForm(config: WhatsappConfigPublic): WaFormState {
  return {
    enabled: config.enabled,
    mode: config.mode,
    phoneNumberId: config.phoneNumberId,
    wabaId: config.wabaId,
    graphApiVersion: config.graphApiVersion || 'v21.0',
    accessToken: '', appSecret: '', verifyToken: '', relaySecret: '', outboundProxyUrl: '',
    relayEndpointUrl: config.relayEndpointUrl,
    relayPullIntervalSec: String(config.relayPullIntervalSec ?? 5),
  };
}

export function WhatsAppSettings() {
  const toast = useToast();
  const [config, setConfig] = useState<WhatsappConfigPublic | null>(null);
  const [form, setForm] = useState<WaFormState | null>(null);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; latencyMs: number; verifiedName?: string; displayPhoneNumber?: string; error?: string } | null>(null);
  const [clearFlags, setClearFlags] = useState({ accessToken: false, appSecret: false, verifyToken: false, relaySecret: false, outboundProxyUrl: false });

  const load = async () => {
    setLoadError('');
    try {
      const [cfgRes, urlRes] = await Promise.all([
        api<{ config: WhatsappConfigPublic }>('/api/whatsapp/config'),
        api<{ url: string; webhookUrl?: string }>('/api/whatsapp/webhook-url'),
      ]);
      setConfig(cfgRes.config);
      setForm(makeForm(cfgRes.config));
      setWebhookUrl(urlRes.url || urlRes.webhookUrl || '');
      setClearFlags({ accessToken: false, appSecret: false, verifyToken: false, relaySecret: false, outboundProxyUrl: false });
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const setField = <K extends keyof WaFormState>(key: K, value: WaFormState[K]) => setForm((prev) => (prev ? { ...prev, [key]: value } : prev));

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!form) return;
    if (form.graphApiVersion && !/^v\d+\.\d+$/.test(form.graphApiVersion.trim())) { toast.error('Graph API 版本格式应为 v数字.数字（默认 v21.0）'); return; }
    const interval = Number(form.relayPullIntervalSec);
    if (!Number.isInteger(interval) || interval < 3 || interval > 60) { toast.error('中继拉取间隔须为 3–60 秒的整数'); return; }
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        enabled: form.enabled, mode: form.mode, phoneNumberId: form.phoneNumberId.trim(), wabaId: form.wabaId.trim(),
        graphApiVersion: form.graphApiVersion.trim() || 'v21.0', relayEndpointUrl: form.relayEndpointUrl.trim(), relayPullIntervalSec: interval,
      };
      for (const key of ['accessToken', 'appSecret', 'verifyToken', 'relaySecret', 'outboundProxyUrl'] as const) {
        const value = form[key];
        if (value.trim() !== '') body[key] = value;
        if (clearFlags[key]) body['clear' + key[0]!.toUpperCase() + key.slice(1)] = true;
      }
      const res = await api<{ config: WhatsappConfigPublic }>('/api/whatsapp/config', { method: 'PUT', body });
      setConfig(res.config);
      setForm(makeForm(res.config));
      setClearFlags({ accessToken: false, appSecret: false, verifyToken: false, relaySecret: false, outboundProxyUrl: false });
      toast.success('WhatsApp 配置已保存，凭证仅以掩码回显');
    } catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };

  const runTest = async () => {
    if (testing) return;
    setTesting(true); setTestResult(null);
    try {
      const res = await api<{ ok: boolean; latencyMs: number; verifiedName?: string; displayPhoneNumber?: string; error?: string; inProgress?: boolean }>('/api/whatsapp/test', { method: 'POST' });
      setTestResult(res);
      if (res.ok) toast.success('WhatsApp 连通正常（' + res.latencyMs + ' ms）');
      else toast.error(res.error || 'WhatsApp 连通测试失败');
    } catch (err) { toast.error(errorMessage(err)); } finally { setTesting(false); }
  };

  const syncTemplates = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const res = await api<{ synced: number; total: number }>('/api/whatsapp/sync-templates', { method: 'POST' });
      toast.success('已同步 ' + res.synced + ' 个 APPROVED 模板');
    } catch (err) { toast.error(errorMessage(err)); } finally { setSyncing(false); }
  };

  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); toast.success('已复制 Webhook 地址'); } catch { window.prompt('复制下面的地址：', text); }
  };

  if (loading) return <LoadingBlock label="加载 WhatsApp 通道配置…" />;
  if (loadError || !config || !form) {
    return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{loadError || '加载失败'} <button type="button" className="ml-2 underline" onClick={() => void load()}>重试</button></div>;
  }

  const secretInput = (key: 'accessToken' | 'appSecret' | 'verifyToken' | 'relaySecret' | 'outboundProxyUrl', has: boolean, mask: string, label: string, placeholder: string) => (
    <Field label={label} hint={has ? '已配置：' + mask + '；留空保留原值，输入新值替换。' : placeholder}>
      <div className="flex flex-wrap items-center gap-2">
        <Input className="min-w-[220px] flex-1" type="password" autoComplete="new-password" value={form[key]} disabled={!!clearFlags[key]}
          placeholder={has ? '留空保留原值' : placeholder}
          onChange={(e) => setField(key, e.target.value)} />
        {has ? <Badge tone="blue">{mask}</Badge> : <Badge tone="gray">未配置</Badge>}
        {has ? <Button type="button" variant={clearFlags[key] ? 'danger' : 'ghost'} size="sm" onClick={() => setClearFlags((p) => ({ ...p, [key]: !p[key] }))}>{clearFlags[key] ? '将清空（点击撤销）' : '清空'}</Button> : null}
      </div>
    </Field>
  );

  return (
    <form className="space-y-4" onSubmit={save}>
      {!config.enabled && !config.hasAccessToken && !config.hasAppSecret ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-800">
          未启用：配置并在 Meta 后台订阅后即可在消息中心收发 WhatsApp。当前所有发送/模板同步接口将返回 409 WHATSAPP_NOT_CONFIGURED，Webhook 拒绝请求；可先保存配置（无需立即启用）。
        </div>
      ) : null}

      <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">WhatsApp Business Cloud API 配置</h3>
            <p className="mt-1 text-xs leading-5 text-slate-500">仅 settings.manage 可见；凭证字段使用 AES-256-GCM 加密存库，GET 仅展示掩码；所有发送/同步调用均不依赖真实 Meta 账号即可对 Mock 验证。</p>
          </div>
          <Badge tone={config.enabled ? 'green' : 'gray'}>{config.enabled ? '已启用' : '未启用'} · {config.mode === 'relay_pull' ? '中继拉取' : '直连 Webhook'}</Badge>
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3 text-xs text-slate-700">
            <input type="checkbox" className="h-4 w-4 accent-blue-600" checked={form.enabled} onChange={(e) => setField('enabled', e.target.checked)} />启用 WhatsApp 官方通道
          </label>
          <Field label="接入模式">
            <Select value={form.mode} onChange={(e) => setField('mode', e.target.value as WaFormState['mode'])}>
              <option value="direct_webhook">direct_webhook · 直连回调（默认）</option>
              <option value="relay_pull">relay_pull · 中继拉取</option>
            </Select>
          </Field>
          <Field label="Graph API 版本" hint="格式 v数字.数字，默认 v21.0">
            <Input value={form.graphApiVersion} onChange={(e) => setField('graphApiVersion', e.target.value)} placeholder="v21.0" />
          </Field>
          <Field label="Phone Number ID"><Input value={form.phoneNumberId} onChange={(e) => setField('phoneNumberId', e.target.value)} placeholder="Meta 应用中的号码 ID" /></Field>
          <Field label="WABA ID" hint="用于同步审核模板"><Input value={form.wabaId} onChange={(e) => setField('wabaId', e.target.value)} placeholder="WhatsApp Business Account ID" /></Field>
          <Field label="最近更新"><Input readOnly value={config.updatedAt ? formatDateTime(config.updatedAt) : '尚未保存'} /></Field>
        </div>
        {form.mode === 'relay_pull' ? (
          <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-[11px] leading-5 text-amber-800">已选择中继拉取：本地 Webhook 将拒绝直连回调（GET/POST 均 403），改为按间隔携带 Bearer 中继密钥拉取事件；请在安全网络环境使用。</div>
        ) : null}
      </section>

      <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
        <h3 className="text-sm font-semibold text-slate-900">Meta 凭证</h3>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          {secretInput('accessToken', config.hasAccessToken, config.accessTokenMask, 'Access Token', 'Meta 长期访问令牌')}
          {secretInput('appSecret', config.hasAppSecret, config.appSecretMask, 'App Secret', '用于 X-Hub-Signature-256 验签')}
          {secretInput('verifyToken', config.hasVerifyToken, config.verifyTokenMask, 'Webhook Verify Token', '自定义随机字符串，与 Meta 后台一致')}
        </div>
      </section>

      <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
        <h3 className="text-sm font-semibold text-slate-900">中继与出站代理（可选）</h3>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="中继拉取地址" className="lg:col-span-2"><Input value={form.relayEndpointUrl} onChange={(e) => setField('relayEndpointUrl', e.target.value)} placeholder="https://relay.example.com/pull" /></Field>
          <Field label="拉取间隔（秒）" hint="3–60 秒，默认 5"><Input type="number" min={3} max={60} value={form.relayPullIntervalSec} onChange={(e) => setField('relayPullIntervalSec', e.target.value)} /></Field>
          <div className="sm:col-span-2 lg:col-span-3">{secretInput('relaySecret', config.hasRelaySecret, config.relaySecretMask, 'Relay Secret', '中继 Bearer 密钥')}</div>
          <div className="sm:col-span-2 lg:col-span-3">{secretInput('outboundProxyUrl', config.hasOutboundProxyUrl, config.outboundProxyUrlMask, 'Outbound Proxy URL', '预留：含认证的代理 URL（整串加密保存）')}</div>
        </div>
      </section>

      <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
        <h3 className="text-sm font-semibold text-slate-900">Webhook 回调地址与操作</h3>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Input readOnly value={webhookUrl} className="min-w-[260px] flex-1 font-mono text-xs" />
          <Button type="button" variant="outline" size="sm" onClick={() => void copy(webhookUrl)}><Copy size={13} />复制</Button>
        </div>
        <p className="mt-2 text-[11px] leading-5 text-slate-400">在 Meta 开发者后台填写 Callback URL 与上面配置的 Verify Token，订阅 messages 字段（含 message_template_status_update 可选）；直连模式才接受本地 Webhook。</p>
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-4">
          <Button type="button" variant="outline" disabled={testing || !config.enabled} onClick={() => void runTest()}>{testing ? <Spinner /> : <Wifi size={13} />}连通性测试</Button>
          <Button type="button" variant="outline" disabled={syncing || !config.enabled} onClick={() => void syncTemplates()}>{syncing ? <Spinner /> : <RefreshCw size={13} />}同步 Meta 模板</Button>
          <span className="ml-auto text-[11px] text-slate-400">{config.configured ? '凭证已就绪' : '请先保存启用状态与必要凭证'}</span>
        </div>
        {testResult ? (
          <div className={testResult.ok ? 'mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-800' : 'mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700'}>
            {testResult.ok ? (
              <div className="flex flex-wrap items-center gap-2"><CheckCircle2 size={14} />连通正常 · {testResult.verifiedName || '—'} · {testResult.displayPhoneNumber || '—'} · {testResult.latencyMs} ms</div>
            ) : <div>连通失败：{testResult.error || '未知错误'}</div>}
          </div>
        ) : null}
      </section>

      <div className="flex items-center justify-end gap-2">
        <span className="mr-auto text-[11px] text-slate-400">留空不会覆盖已有密钥；只有点击对应「清空」并保存才会移除。</span>
        <Button type="submit" disabled={saving}>{saving ? <Spinner /> : <Save size={15} />}{saving ? '保存中…' : '保存 WhatsApp 配置'}</Button>
      </div>
    </form>
  );
}
