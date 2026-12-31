import { useEffect, useState } from 'react';
import { BellRing, Save, Send } from 'lucide-react';
import { Badge, Button, Input, LoadingBlock, Spinner, cn } from './ui';
import { useToast } from './Toast';
import { api, errorMessage, type FeishuConfig, type FeishuEvent } from '../lib/api';

const EVENT_KEYS: FeishuEvent[] = ['quote_version', 'approval_submit', 'approval_decide', 'shortlink_first', 'shortlink_hot', 'followup_due', 'inquiry_new'];

const EVENT_META: Record<FeishuEvent, { label: string; hint: string }> = {
  quote_version: { label: '报价发出 / 新版本生成', hint: '生成正式报价版本时推送单号、客户、金额' },
  approval_submit: { label: '报价提交审批', hint: '提交后通知审批群，附触发原因与提交说明' },
  approval_decide: { label: '报价审批通过 / 驳回', hint: '审批完成后通知结果与审批意见' },
  shortlink_first: { label: '买家首次打开短链', hint: '过滤内部员工与爬虫后的首次访问' },
  shortlink_hot: { label: '短链达到热意向', hint: '浏览 / 独立访客 / 下载达到热意向阈值时提醒' },
  followup_due: { label: '客户跟进到期提醒', hint: '服务每 10 分钟检查到期跟进，每天每条只提醒一次' },
  inquiry_new: { label: '独立站新询盘', hint: '网站表单提交新询盘进入公海池时提醒' },
};

export function FeishuSettings() {
  const toast = useToast();
  const [config, setConfig] = useState<FeishuConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [webhookDraft, setWebhookDraft] = useState('');
  const [clearWebhook, setClearWebhook] = useState(false);
  const [secretDraft, setSecretDraft] = useState('');
  const [clearSecret, setClearSecret] = useState(false);

  useEffect(() => {
    let alive = true;
    api<{ config: FeishuConfig }>('/api/integrations/feishu')
      .then((res) => { if (alive) { setConfig(res.config); setLoading(false); } })
      .catch((err) => { if (alive) { toast.error(errorMessage(err)); setLoading(false); } });
    return () => { alive = false; };
  }, [toast]);

  if (loading) return <LoadingBlock label="加载飞书联动配置…" />;
  if (!config) return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">飞书配置加载失败，请刷新重试。</div>;

  const update = (patch: Partial<FeishuConfig>) => setConfig((prev) => (prev ? { ...prev, ...patch } : prev));
  const toggleEvent = (key: FeishuEvent) => update({ events: { ...config.events, [key]: !config.events[key] } });

  const save = async () => {
    setSaving(true);
    try {
      const res = await api<{ config: FeishuConfig }>('/api/integrations/feishu', {
        method: 'PUT',
        body: {
          enabled: config.enabled,
          webhookUrl: clearWebhook ? '' : webhookDraft.trim(),
          clearWebhookUrl: clearWebhook,
          secret: clearSecret ? '' : secretDraft.trim(),
          clearSecret,
          publicBaseUrl: config.publicBaseUrl.trim(),
          events: config.events,
        },
      });
      setConfig(res.config);
      setWebhookDraft('');
      setClearWebhook(false);
      setSecretDraft('');
      setClearSecret(false);
      toast.success('飞书联动配置已保存');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const sendTest = async () => {
    setTesting(true);
    try {
      await api('/api/integrations/feishu/test', { method: 'POST' });
      toast.success('测试消息已发送，请到飞书群查看');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setTesting(false);
    }
  };

  const enabledCount = EVENT_KEYS.filter((k) => config.events[k]).length;

  return (
    <div className="space-y-5">
      <section className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900"><BellRing size={18} className="text-blue-600" />飞书群机器人通知</h2>
            <p className="mt-1 max-w-2xl text-xs leading-5 text-slate-500">
              使用飞书群「自定义机器人」Webhook 推送业务提醒，无需创建企业自建应用。报价单号、客户名称、金额与访问统计会发到你指定的飞书群；不包含采购成本、加点或利润。
            </p>
          </div>
          <Badge tone={config.enabled && config.hasWebhookUrl ? 'green' : 'gray'}>{config.enabled && config.hasWebhookUrl ? '已启用' : '未启用'}</Badge>
        </div>

        <div className="mt-5 grid gap-4 lg:grid-cols-2">
          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-blue-600" checked={config.enabled} onChange={(e) => update({ enabled: e.target.checked })} />
            <span>
              <span className="block text-sm font-medium text-slate-800">启用飞书通知</span>
              <span className="mt-0.5 block text-[11px] leading-5 text-slate-500">关闭后保留配置但不再发送任何消息</span>
            </span>
          </label>
          <div>
            <div className="mb-1.5 text-xs font-medium text-slate-700">工作台访问地址（选填）</div>
            <Input placeholder="例如 https://quote.yourdomain.com" value={config.publicBaseUrl} onChange={(e) => update({ publicBaseUrl: e.target.value })} />
            <p className="mt-1 text-[11px] leading-5 text-slate-400">用于飞书卡片里的链接；留空时使用当前请求来源。正式部署建议填写对外 HTTPS 域名。</p>
          </div>
        </div>

        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <div>
            <div className="mb-1.5 text-xs font-medium text-slate-700">机器人 Webhook 地址</div>
            <Input
              placeholder={config.hasWebhookUrl ? '已配置（' + config.webhookUrlMask + '）；留空保持不变，输入新地址可覆盖' : 'https://open.feishu.cn/open-apis/bot/v2/hook/...'}
              disabled={clearWebhook}
              value={webhookDraft}
              onChange={(e) => { setWebhookDraft(e.target.value); if (e.target.value) setClearWebhook(false); }}
            />
            <p className="mt-1 text-[11px] leading-5 text-slate-400">飞书群 → 设置 → 群机器人 → 添加自定义机器人，复制 Webhook 地址。</p>
            {config.hasWebhookUrl ? (
              <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-[11px] text-slate-500">
                <input type="checkbox" className="h-3.5 w-3.5 accent-rose-600" checked={clearWebhook} onChange={(e) => { setClearWebhook(e.target.checked); if (e.target.checked) setWebhookDraft(''); }} />
                清除已保存的 Webhook 地址（保存后生效）
              </label>
            ) : null}
          </div>
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2 text-xs font-medium text-slate-700">
              <span>签名校验密钥（选填）</span>
              {config.hasSecret ? <Badge tone="green">已安全保存</Badge> : null}
            </div>
            <Input
              type="password"
              autoComplete="new-password"
              disabled={clearSecret}
              placeholder={config.hasSecret ? '已配置；留空保持不变，输入新密钥可覆盖' : '机器人安全设置里的签名密钥，未开启可留空'}
              value={secretDraft}
              onChange={(e) => {
                setSecretDraft(e.target.value);
                if (e.target.value) setClearSecret(false);
              }}
            />
            <p className="mt-1 text-[11px] leading-5 text-slate-400">
              {config.hasSecret ? '密钥仅保存在服务端且不会回显；留空保存保持原密钥不变。' : '如果自定义机器人开启了「签名校验」，请把密钥填在这里。'}
            </p>
            {config.hasSecret ? (
              <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-[11px] text-slate-500">
                <input type="checkbox" className="h-3.5 w-3.5 accent-rose-600" checked={clearSecret} onChange={(e) => { setClearSecret(e.target.checked); if (e.target.checked) setSecretDraft(''); }} />
                清除已保存的签名密钥（保存后生效）
              </label>
            ) : null}
          </div>
        </div>

        <div className="mt-6">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">通知事件</h3>
            <span className="text-[11px] text-slate-400">已开启 {enabledCount} / {EVENT_KEYS.length}</span>
          </div>
          <div className="grid gap-2.5 md:grid-cols-2">
            {EVENT_KEYS.map((key) => {
              const item = EVENT_META[key];
              const on = config.events[key];
              return (
                <label key={key} className={cn('flex cursor-pointer items-start gap-2.5 rounded-xl border px-3.5 py-3 transition', on ? 'border-blue-200 bg-blue-50/50' : 'border-slate-200 bg-white hover:bg-slate-50')}>
                  <input type="checkbox" className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-blue-600" checked={on} onChange={() => toggleEvent(key)} />
                  <span className="min-w-0">
                    <span className="block text-[13px] font-medium text-slate-800">{item.label}</span>
                    <span className="mt-0.5 block text-[11px] leading-5 text-slate-500">{item.hint}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-4">
          <Button onClick={() => void save()} disabled={saving}>{saving ? <Spinner /> : <Save size={15} />}{saving ? '保存中…' : '保存配置'}</Button>
          <Button variant="outline" onClick={() => void sendTest()} disabled={testing || !config.hasWebhookUrl}>{testing ? <Spinner /> : <Send size={14} />}{testing ? '发送中…' : '发送测试消息'}</Button>
          <span className="text-[11px] text-slate-400">测试消息使用已保存的配置，修改后请先保存再测试。</span>
        </div>
      </section>

      <section className="rounded-2xl border border-white/70 bg-white/80 px-5 py-4 text-[11px] leading-6 text-slate-500 shadow-sm backdrop-blur-xl">
        <div className="font-medium text-slate-700">发送规则与排查</div>
        <div>· 所有通知异步发送，失败只记录服务端日志，不影响报价、审批或短链本身的保存与访问。</div>
        <div>· 短链浏览量、独立访客、下载量均过滤登录员工与常见爬虫；首次打开和首次达到热意向时各提醒一次。</div>
        <div>· 客户跟进到期提醒在服务启动后及每 10 分钟检查一次；发送成功后标记该条跟进，不会重复提醒。</div>
        <div>· 若测试失败，请核对 Webhook 是否完整、签名密钥是否正确、服务器能否访问 open.feishu.cn。</div>
      </section>
    </div>
  );
}

