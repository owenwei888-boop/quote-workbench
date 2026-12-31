import { useEffect, useMemo, useState } from 'react';
import { Send, X } from 'lucide-react';
import { Button, EmptyState, Input, LoadingBlock, Select, Spinner } from '../ui';
import { useToast } from '../Toast';
import { api, errorMessage } from '../../lib/api';

interface WaTemplate {
  id: number;
  name: string;
  language: string;
  category: string;
  bodyText: string;
  bodyVariableCount: number;
  headerType: string;
  headerText: string;
  headerVariableCount: number;
  footerText: string;
}

export function WaTemplatePanel({ conversationId, onSent, onClose }: { conversationId: number; onSent: () => void | Promise<void>; onClose?: () => void }) {
  const toast = useToast();
  const [templates, setTemplates] = useState<WaTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedKey, setSelectedKey] = useState('');
  const [bodyVars, setBodyVars] = useState<string[]>([]);
  const [headerVars, setHeaderVars] = useState<string[]>([]);
  const [sending, setSending] = useState(false);

  const load = async () => {
    setLoading(true); setError('');
    try {
      const res = await api<{ templates: WaTemplate[] }>('/api/inbox/whatsapp-templates');
      setTemplates(res.templates);
      const first = res.templates[0];
      if (first) chooseTemplate(String(first.id), res.templates);
    } catch (err) { setError(errorMessage(err)); }
    finally { setLoading(false); }
  };

  useEffect(() => { void load(); }, [conversationId]); // eslint-disable-line react-hooks/exhaustive-deps

  const selected = templates.find((t) => String(t.id) === selectedKey) ?? null;
  const chooseTemplate = (key: string, list = templates) => {
    setSelectedKey(key);
    const tpl = list.find((t) => String(t.id) === key);
    setBodyVars(Array.from({ length: tpl?.bodyVariableCount ?? 0 }, () => ''));
    setHeaderVars(Array.from({ length: tpl?.headerVariableCount ?? 0 }, () => ''));
  };

  const preview = useMemo(() => {
    if (!selected) return '';
    let text = selected.bodyText;
    bodyVars.forEach((value, index) => { text = text.split('{{' + (index + 1) + '}}').join(value || '{{' + (index + 1) + '}}'); });
    return text;
  }, [selected, bodyVars]);

  const send = async () => {
    if (!selected) { toast.error('请先选择模板'); return; }
    if ([...bodyVars, ...headerVars].some((v) => !v.trim())) { toast.error('请填写全部模板变量'); return; }
    setSending(true);
    try {
      await api('/api/inbox/conversations/' + conversationId + '/messages', {
        method: 'POST',
        body: { waTemplate: { name: selected.name, language: selected.language, variables: bodyVars, headerVariables: headerVars } },
      });
      toast.success('审核模板消息已发送');
      await onSent();
      onClose?.();
    } catch (err) { toast.error(errorMessage(err)); } finally { setSending(false); }
  };

  if (loading) return <LoadingBlock label="加载 WhatsApp 模板…" />;
  if (error) return <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-700">{error} <button type="button" className="underline" onClick={() => void load()}>重试</button></div>;
  if (templates.length === 0) return <EmptyState title="暂无已同步模板" description="请管理员到设置 → WhatsApp 通道同步 Meta 审核模板后重试。" />;

  return (
    <div className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/60 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div><div className="text-xs font-semibold text-slate-800">发送 Meta 审核模板消息</div><div className="mt-0.5 text-[11px] text-slate-500">模板消息不受 24 小时窗口限制，可用于超窗重触达；变量数由服务端强校验。</div></div>
        {onClose ? <button type="button" className="rounded p-1 text-slate-400 hover:bg-white" onClick={onClose} aria-label="关闭模板面板"><X size={14} /></button> : null}
      </div>
      <Select className="h-8 text-xs" value={selectedKey} onChange={(e) => chooseTemplate(e.target.value)}>
        {templates.map((tpl) => <option key={tpl.id} value={tpl.id}>{tpl.name} · {tpl.language}{tpl.category ? ' · ' + tpl.category : ''}</option>)}
      </Select>
      {selected ? (
        <>
          {selected.headerVariableCount > 0 ? (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-600">HEADER 动态变量（{selected.headerType}）</div>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {headerVars.map((value, index) => <Input key={'h' + index} className="h-8 text-xs" value={value} placeholder={'{{' + (index + 1) + '}}'} onChange={(e) => setHeaderVars((prev) => prev.map((v, i) => i === index ? e.target.value : v))} />)}
              </div>
            </div>
          ) : null}
          {selected.bodyVariableCount > 0 ? (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-600">BODY 动态变量（{selected.bodyVariableCount} 个）</div>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {bodyVars.map((value, index) => <Input key={'b' + index} className="h-8 text-xs" value={value} placeholder={'{{' + (index + 1) + '}}'} onChange={(e) => setBodyVars((prev) => prev.map((v, i) => i === index ? e.target.value : v))} />)}
              </div>
            </div>
          ) : null}
          <div className="rounded-lg border border-slate-200 bg-white px-3 py-2.5">
            <div className="text-[10px] font-medium text-slate-400">实时预览</div>
            <div className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-slate-700">{preview || '（模板正文为空）'}</div>
            {selected.footerText ? <div className="mt-1.5 text-[10px] text-slate-400">{selected.footerText}</div> : null}
          </div>
          <div className="flex justify-end"><Button size="sm" disabled={sending} onClick={() => void send()}>{sending ? <Spinner /> : <Send size={13} />}{sending ? '发送中…' : '发送模板消息'}</Button></div>
        </>
      ) : null}
    </div>
  );
}
