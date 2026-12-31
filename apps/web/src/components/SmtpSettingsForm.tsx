import { useEffect, useState } from 'react';
import { Mail, Send, Trash2 } from 'lucide-react';
import { Badge, Button, Field, Input, LoadingBlock, Select, Spinner } from './ui';
import { useToast } from './Toast';
import { api, errorMessage, type SmtpPreset, type SmtpPublicConfig } from '../lib/api';

export function SmtpSettingsForm({ endpoint, personal }: { endpoint: string; personal: boolean }) {
  const toast = useToast();
  const [config, setConfig] = useState<SmtpPublicConfig | null>(null);
  const [presets, setPresets] = useState<SmtpPreset[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [preset, setPreset] = useState('custom');
  const [form, setForm] = useState({ host: '', port: '465', secure: true, username: '', password: '', fromName: '', fromEmail: '', backupTo: 'backup@example.com' });

  useEffect(() => {
    let alive = true;
    api<{ config: SmtpPublicConfig; presets: SmtpPreset[] }>(endpoint)
      .then((res) => {
        if (!alive) return;
        setPresets(res.presets);
        setConfig(res.config);
        if (res.config.configured) {
          setForm({
            host: res.config.host ?? '', port: String(res.config.port ?? 465), secure: res.config.secure ?? true,
            username: res.config.username ?? '', password: '', fromName: res.config.fromName ?? '', fromEmail: res.config.fromEmail ?? '',
            backupTo: res.config.backupTo || 'backup@example.com',
          });
          const matched = res.presets.find((p) => p.host === res.config.host && p.port === res.config.port);
          setPreset(matched?.id ?? 'custom');
        }
        setLoading(false);
      })
      .catch((err) => { if (alive) { toast.error(errorMessage(err)); setLoading(false); } });
    return () => { alive = false; };
  }, [endpoint, toast]);

  if (loading) return <LoadingBlock label="加载邮箱配置…" />;

  const applyPreset = (id: string) => {
    setPreset(id);
    const p = presets.find((x) => x.id === id);
    if (p && p.id !== 'custom') setForm((prev) => ({ ...prev, host: p.host, port: String(p.port), secure: p.secure }));
  };

  const save = async () => {
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        host: form.host.trim(), port: Number(form.port), secure: form.secure, username: form.username.trim(),
        password: form.password, fromName: form.fromName.trim(), fromEmail: form.fromEmail.trim(),
      };
      if (!personal) body.backupTo = form.backupTo.trim();
      const res = await api<{ config: SmtpPublicConfig }>(endpoint, { method: 'PUT', body });
      setConfig(res.config);
      setForm((prev) => ({ ...prev, password: '' }));
      toast.success(personal ? '个人邮箱已保存' : '系统发件邮箱已保存');
    } catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };

  const test = async () => {
    setTesting(true);
    try {
      const res = await api<{ ok: boolean; to: string }>(endpoint + '/test', { method: 'POST', body: {} });
      toast.success('测试邮件已发送到 ' + res.to + '，请查收');
    } catch (err) { toast.error(errorMessage(err)); } finally { setTesting(false); }
  };

  const remove = async () => {
    if (!window.confirm(personal ? '确定解绑个人邮箱吗？解绑后将无法从系统发送客户邮件。' : '确定删除系统发件邮箱配置吗？每周备份邮件将停止发送。')) return;
    try {
      await api(endpoint, { method: 'DELETE' });
      setConfig({ configured: false });
      setForm({ host: '', port: '465', secure: true, username: '', password: '', fromName: '', fromEmail: '', backupTo: personal ? '' : 'backup@example.com' });
      setPreset('custom');
      toast.success('邮箱配置已删除');
    } catch (err) { toast.error(errorMessage(err)); }
  };

  return (
    <div className="space-y-5">
      <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900"><Mail size={18} className="text-blue-600" />{personal ? '个人发件邮箱绑定' : '系统发件邮箱'}</h2>
            <p className="mt-1 max-w-3xl text-xs leading-5 text-slate-500">
              {personal
                ? '绑定你自己的 SMTP 邮箱后，在消息中心回复客户时会通过你的邮箱实际发出，客户看到的是你的发件地址。支持腾讯企业邮 / QQ 邮箱 / 阿里企业邮 / Zoho / 163 / Gmail / Outlook 等任意标准 SMTP 服务。授权码加密存储，不会回显。'
                : '系统发件邮箱用于每周备份邮件与系统通知，不占用某个业务员的个人邮箱。收件人默认为老板指定邮箱；填好并保存后，在下方点「发送测试邮件」验证收信。'}
            </p>
          </div>
          <Badge tone={config?.configured ? 'green' : 'gray'}>{config?.configured ? '已配置' : '未配置'}</Badge>
        </div>

        <div className="mt-5 grid gap-4 lg:grid-cols-2">
          <Field label="服务商预设" hint="选择后自动填入常用 SMTP 地址和端口，也可选自定义">
            <Select value={preset} onChange={(e) => applyPreset(e.target.value)}>
              {presets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </Field>
          <Field label="发件人显示名（选填）"><Input placeholder={personal ? '如：销售小林' : '如：报价工作台系统通知'} value={form.fromName} onChange={(e) => setForm((p) => ({ ...p, fromName: e.target.value }))} /></Field>
          <Field label="SMTP 服务器" required><Input placeholder="smtp.exmail.qq.com" value={form.host} onChange={(e) => setForm((p) => ({ ...p, host: e.target.value }))} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="端口" required><Input type="number" value={form.port} onChange={(e) => setForm((p) => ({ ...p, port: e.target.value }))} /></Field>
            <Field label="加密方式"><Select value={form.secure ? 'ssl' : 'starttls'} onChange={(e) => setForm((p) => ({ ...p, secure: e.target.value === 'ssl' }))}><option value="ssl">SSL / TLS（常用 465）</option><option value="starttls">STARTTLS（常用 587）</option></Select></Field>
          </div>
          <Field label="邮箱账号 / SMTP 用户名" required><Input autoComplete="off" placeholder="sales@example.com" value={form.username} onChange={(e) => setForm((p) => ({ ...p, username: e.target.value }))} /></Field>
          <Field label="发件邮箱地址" required hint="一般与邮箱账号一致；企业别名可单独填写"><Input placeholder="sales1@yourdomain.com" value={form.fromEmail} onChange={(e) => setForm((p) => ({ ...p, fromEmail: e.target.value }))} /></Field>
          <Field label={config?.configured ? 'SMTP 授权码 / 应用专用密码（留空保持不变）' : 'SMTP 授权码 / 应用专用密码'} required={!config?.configured} hint="不是邮箱登录密码；QQ/腾讯企业邮/阿里/163/Zoho 等需在邮箱设置里开启 SMTP 并生成授权码"><Input type="password" autoComplete="new-password" placeholder={config?.configured ? '已保存，留空则不变' : '填写授权码 / 应用专用密码'} value={form.password} onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))} /></Field>
          {!personal ? <Field label="每周备份收件邮箱" required hint="每周备份邮件发送到该地址"><Input placeholder="backup@example.com" value={form.backupTo} onChange={(e) => setForm((p) => ({ ...p, backupTo: e.target.value }))} /></Field> : <div className="flex items-end text-[11px] leading-5 text-slate-400">腾讯企业邮 / QQ 邮箱需使用「授权码」；阿里企业邮、Zoho 邮箱需使用应用专用密码；个人 QQ / 163 邮箱的发件地址建议与企业邮箱保持一致。</div>}
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-4">
          <Button onClick={() => void save()} disabled={saving}>{saving ? <Spinner /> : null}{saving ? '保存中…' : '保存配置'}</Button>
          <Button variant="outline" onClick={() => void test()} disabled={testing || !config?.configured}>{testing ? <Spinner /> : <Send size={14} />}{testing ? '发送中…' : '发送测试邮件'}</Button>
          {config?.configured ? <Button variant="ghost" onClick={() => void remove()}><Trash2 size={14} />删除配置</Button> : null}
          <span className="text-[11px] text-slate-400">测试邮件使用已保存配置，修改后请先保存再测试。</span>
        </div>
      </section>
    </div>
  );
}

