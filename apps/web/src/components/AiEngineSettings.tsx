import { useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, FlaskConical, Pencil, Plus, RefreshCw, Save, Star, Trash2, XCircle } from 'lucide-react';
import { Badge, Button, Field, Input, LoadingBlock, Select, Spinner, cn } from './ui';
import { useToast } from './Toast';
import { api, errorMessage, type AiEngine, type AiEngineKind, type AiEngineProtocol, type AiGlobalSettings } from '../lib/api';

const PROTOCOLS: Record<AiEngineKind, { value: AiEngineProtocol; label: string; baseUrl: string; model: string }[]> = {
  text: [
    { value: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
    { value: 'gemini', label: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-flash' },
    { value: 'anthropic', label: 'Anthropic Claude', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-20250514' },
    { value: 'openai_compat', label: 'OpenAI 兼容（OpenAI / OpenRouter / 硅基流动 / 自建）', baseUrl: 'https://api.openai.com', model: 'gpt-4o-mini' },
  ],
  audio: [
    { value: 'whisper_compat', label: 'Whisper 兼容（Groq / OpenAI）', baseUrl: 'https://api.openai.com', model: 'whisper-large-v3-turbo' },
    { value: 'gemini_audio', label: 'Gemini Audio', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-flash' },
  ],
};

const KIND_LABEL: Record<AiEngineKind, string> = { text: '文本 AI（Text AI）', audio: '语音转写 AI（Audio Transcription AI）' };
const LANG_OPTIONS = ['zh-CN', 'zh-TW', 'en', 'es', 'fr', 'de', 'ar', 'ru', 'ja', 'pt'];

interface EngineFormState {
  id: number | null;
  protocol: AiEngineProtocol;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  clearApiKey: boolean;
  enabled: boolean;
  isPrimary: boolean;
  hasSavedKey: boolean;
}

function defaultForm(kind: AiEngineKind): EngineFormState {
  const first = PROTOCOLS[kind][0]!;
  return { id: null, protocol: first.value, name: '', baseUrl: first.baseUrl, model: first.model, apiKey: '', clearApiKey: false, enabled: true, isPrimary: false, hasSavedKey: false };
}

function protocolLabel(kind: AiEngineKind, protocol: AiEngineProtocol): string {
  return PROTOCOLS[kind].find((item) => item.value === protocol)?.label ?? protocol;
}

export function AiEngineSettings() {
  const toast = useToast();
  const [kind, setKind] = useState<AiEngineKind>('text');
  const [engines, setEngines] = useState<AiEngine[]>([]);
  const [aiSettings, setAiSettings] = useState<AiGlobalSettings>({ inboundAutoTranslate: false, draftTranslate: false, workingLanguage: 'zh-CN' });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<EngineFormState>(() => defaultForm('text'));
  const [testingId, setTestingId] = useState<number | null>(null);
  const [testResults, setTestResults] = useState<Record<number, { ok: boolean; latencyMs: number; error?: string; inProgress?: boolean }>>({});
  const [pullingId, setPullingId] = useState<number | null>(null);
  const [modelsByEngine, setModelsByEngine] = useState<Record<number, string[]>>({});
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const [engineRes, settingsRes] = await Promise.all([
        api<{ engines: AiEngine[] }>('/api/ai/engines'),
        api<{ settings: AiGlobalSettings }>('/api/ai/settings'),
      ]);
      setEngines(engineRes.engines);
      setAiSettings(settingsRes.settings);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const switchKind = (next: AiEngineKind) => {
    setKind(next);
    setFormOpen(false);
    setForm(defaultForm(next));
  };

  const openCreate = () => {
    setForm(defaultForm(kind));
    setFormOpen(true);
  };

  const openEdit = (engine: AiEngine) => {
    setKind(engine.kind);
    setForm({
      id: engine.id, protocol: engine.protocol, name: engine.name, baseUrl: engine.baseUrl, model: engine.model,
      apiKey: '', clearApiKey: false, enabled: engine.enabled, isPrimary: engine.isPrimary, hasSavedKey: engine.hasApiKey,
    });
    setFormOpen(true);
  };

  const changeProtocol = (protocol: AiEngineProtocol) => {
    const preset = PROTOCOLS[kind].find((item) => item.value === protocol);
    setForm((prev) => ({ ...prev, protocol, baseUrl: preset?.baseUrl ?? prev.baseUrl, model: preset?.model ?? prev.model }));
  };

  const saveEngine = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!form.name.trim()) { toast.error('请填写引擎名称'); return; }
    if (!form.model.trim()) { toast.error('请填写模型 ID'); return; }
    if (!form.id && !form.apiKey.trim()) { toast.error('首次新增引擎请填写 API Key'); return; }
    setSaving(true);
    try {
      if (form.id) {
        const body: Record<string, unknown> = {
          protocol: form.protocol, name: form.name.trim(), baseUrl: form.baseUrl.trim(), model: form.model.trim(),
          enabled: form.enabled, isPrimary: form.isPrimary,
        };
        if (form.apiKey.trim()) body.apiKey = form.apiKey.trim();
        if (form.clearApiKey) body.clearApiKey = true;
        await api('/api/ai/engines/' + form.id, { method: 'PUT', body });
        toast.success('AI 引擎已更新');
      } else {
        await api('/api/ai/engines', {
          method: 'POST',
          body: {
            kind, protocol: form.protocol, name: form.name.trim(), baseUrl: form.baseUrl.trim(), model: form.model.trim(),
            apiKey: form.apiKey.trim(), enabled: form.enabled, isPrimary: form.isPrimary,
          },
        });
        toast.success('AI 引擎已新增');
      }
      setFormOpen(false);
      setForm(defaultForm(kind));
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const setPrimary = async (engine: AiEngine) => {
    setBusyId(engine.id);
    try {
      await api('/api/ai/engines/' + engine.id, { method: 'PUT', body: { isPrimary: true, enabled: true } });
      toast.success('已设为主引擎');
      await load();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyId(null); }
  };

  const removeEngine = async (engine: AiEngine) => {
    if (!window.confirm('删除 AI 引擎「' + engine.name + '」？')) return;
    setBusyId(engine.id);
    try {
      await api('/api/ai/engines/' + engine.id, { method: 'DELETE' });
      toast.success('AI 引擎已删除');
      if (form.id === engine.id) { setFormOpen(false); setForm(defaultForm(kind)); }
      await load();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyId(null); }
  };

  const testEngine = async (engine: AiEngine) => {
    if (testingId === engine.id) return;
    setTestingId(engine.id);
    try {
      const result = await api<{ ok: boolean; latencyMs: number; error?: string; inProgress?: boolean }>('/api/ai/engines/' + engine.id + '/test', { method: 'POST' });
      setTestResults((prev) => ({ ...prev, [engine.id]: result }));
    } catch (err) {
      setTestResults((prev) => ({ ...prev, [engine.id]: { ok: false, latencyMs: 0, error: errorMessage(err) } }));
    } finally {
      setTestingId(null);
    }
  };

  const pullModels = async (engine: AiEngine) => {
    setPullingId(engine.id);
    try {
      const result = await api<{ models: string[]; hint?: string }>('/api/ai/engines/' + engine.id + '/models', { method: 'POST' });
      setModelsByEngine((prev) => ({ ...prev, [engine.id]: result.models }));
      if (result.models.length > 0) toast.success('已拉取 ' + result.models.length + ' 个模型');
      else toast.info(result.hint || '该协议未返回可用模型');
    } catch (err) { toast.error(errorMessage(err)); } finally { setPullingId(null); }
  };

  const saveTranslationSettings = async () => {
    setSavingSettings(true);
    try {
      const res = await api<{ settings: AiGlobalSettings }>('/api/ai/settings', { method: 'PUT', body: aiSettings });
      setAiSettings(res.settings);
      toast.success('翻译设置已保存');
    } catch (err) { toast.error(errorMessage(err)); } finally { setSavingSettings(false); }
  };

  if (loading) return <LoadingBlock label="加载 AI 引擎配置…" />;
  if (error) return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error} <button type="button" className="ml-2 font-medium underline" onClick={() => void load()}>重试</button></div>;

  const visibleEngines = engines.filter((engine) => engine.kind === kind);
  const models = form.id ? (modelsByEngine[form.id] ?? []) : [];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
          {(['text', 'audio'] as const).map((item) => (
            <button key={item} type="button" onClick={() => switchKind(item)} className={cn('rounded-lg px-4 py-2 text-xs font-medium transition', kind === item ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-50')}>
              {KIND_LABEL[item]}
            </button>
          ))}
        </div>
        <Button size="sm" onClick={openCreate}><Plus size={14} />新增引擎</Button>
      </div>

      {formOpen ? (
        <form onSubmit={(e) => void saveEngine(e)} className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-700">
            {form.id ? '编辑引擎 · ' : '新增引擎 · '}{KIND_LABEL[kind]}
            <button type="button" className="text-slate-400 hover:text-slate-700" onClick={() => { setFormOpen(false); setForm(defaultForm(kind)); }}>取消</button>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="协议" required>
              <Select className="bg-white" value={form.protocol} onChange={(e) => changeProtocol(e.target.value as AiEngineProtocol)}>
                {PROTOCOLS[kind].map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </Select>
            </Field>
            <Field label="名称" required><Input className="bg-white" maxLength={100} value={form.name} onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))} placeholder="如：DeepSeek 主引擎" /></Field>
            <Field label="Base URL"><Input className="bg-white font-mono text-xs" value={form.baseUrl} onChange={(e) => setForm((prev) => ({ ...prev, baseUrl: e.target.value }))} placeholder="https://api.example.com" /></Field>
            <Field label="模型 ID" required hint={models.length > 0 ? '已拉取模型列表，可直接下拉选择' : '也可先保存后点击“拉取模型列表”'}>
              <Input className="bg-white font-mono text-xs" value={form.model} onChange={(e) => setForm((prev) => ({ ...prev, model: e.target.value }))} placeholder="模型 ID" />
              {models.length > 0 ? (
                <Select className="mt-1.5 h-8 bg-white text-xs" value={models.includes(form.model) ? form.model : ''} onChange={(e) => { if (e.target.value) setForm((prev) => ({ ...prev, model: e.target.value })); }}>
                  <option value="">从已拉取列表选择…</option>
                  {models.map((model) => <option key={model} value={model}>{model}</option>)}
                </Select>
              ) : null}
            </Field>
            <Field label="API Key" required={!form.id} hint="密钥加密存储；任何页面与接口都不会回显明文">
              <Input type="password" autoComplete="new-password" className="bg-white font-mono text-xs" value={form.apiKey} onChange={(e) => setForm((prev) => ({ ...prev, apiKey: e.target.value, clearApiKey: false }))} placeholder={form.id ? (form.hasSavedKey ? '留空保留原 Key' : '未保存 Key，请输入') : '请输入 API Key'} />
              {form.id && form.hasSavedKey ? <label className="mt-1.5 flex items-center gap-1.5 text-[11px] text-slate-500"><input type="checkbox" className="h-3.5 w-3.5 accent-rose-600" checked={form.clearApiKey} onChange={(e) => setForm((prev) => ({ ...prev, clearApiKey: e.target.checked, apiKey: '' }))} />显式清空已保存的 API Key</label> : null}
            </Field>
          </div>
          <div className="flex flex-wrap gap-5 text-sm text-slate-700">
            <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-blue-600" checked={form.enabled} onChange={(e) => setForm((prev) => ({ ...prev, enabled: e.target.checked }))} />启用</label>
            <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-blue-600" checked={form.isPrimary} onChange={(e) => setForm((prev) => ({ ...prev, isPrimary: e.target.checked }))} />设为主引擎</label>
          </div>
          <div className="flex justify-end"><Button type="submit" size="sm" disabled={saving}>{saving ? <Spinner /> : <Save size={14} />}{saving ? '保存中…' : '保存引擎'}</Button></div>
        </form>
      ) : null}

      {visibleEngines.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white/70 px-4 py-10 text-center text-xs text-slate-400">
          尚未配置{KIND_LABEL[kind]}。配置后即可在消息中心使用 AI 能力。
        </div>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {visibleEngines.map((engine) => {
            const result = testResults[engine.id];
            const testing = testingId === engine.id;
            return (
              <article key={engine.id} className={cn('rounded-xl border bg-white p-4 shadow-sm', engine.enabled ? 'border-slate-200' : 'border-slate-200 bg-slate-50/60 text-slate-400')}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="truncate text-sm font-semibold text-slate-800">{engine.name}</h3>
                      {engine.isPrimary ? <Badge tone="blue"><Star size={10} className="mr-0.5 inline" />主引擎</Badge> : null}
                      <Badge tone={engine.enabled ? 'green' : 'gray'}>{engine.enabled ? '启用' : '停用'}</Badge>
                    </div>
                    <div className="mt-1 text-xs text-slate-500">{protocolLabel(engine.kind, engine.protocol)}</div>
                  </div>
                  <Badge tone={engine.hasApiKey ? 'green' : 'amber'}>{engine.hasApiKey ? (engine.apiKeyMask || '已有 Key') : '未配置 Key'}</Badge>
                </div>
                <dl className="mt-3 grid gap-1.5 text-[11px]">
                  <div className="flex gap-2"><dt className="w-16 shrink-0 text-slate-400">Base URL</dt><dd className="min-w-0 break-all font-mono text-slate-600">{engine.baseUrl || '—'}</dd></div>
                  <div className="flex gap-2"><dt className="w-16 shrink-0 text-slate-400">模型</dt><dd className="min-w-0 break-all font-mono text-slate-600">{engine.model || '—'}</dd></div>
                </dl>
                {result ? (
                  <div className={cn('mt-3 flex items-start gap-1.5 rounded-lg px-2.5 py-2 text-[11px] leading-5', result.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700')}>
                    {result.ok ? <CheckCircle2 size={13} className="mt-0.5 shrink-0" /> : <XCircle size={13} className="mt-0.5 shrink-0" />}
                    <span className="min-w-0 break-words">{result.ok ? '连通正常 · ' + result.latencyMs + ' ms' : (result.inProgress ? result.error : '连通失败 · ' + result.latencyMs + ' ms · ' + (result.error || '未知错误'))}</span>
                  </div>
                ) : null}
                <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-3">
                  <Button variant="outline" size="sm" disabled={testing || !engine.enabled} onClick={() => void testEngine(engine)}>{testing ? <Spinner /> : <FlaskConical size={13} />}{testing ? '测试中…' : '连通测试'}</Button>
                  <Button variant="outline" size="sm" disabled={pullingId === engine.id} onClick={() => void pullModels(engine)}>{pullingId === engine.id ? <Spinner /> : <RefreshCw size={13} />}拉取模型</Button>
                  {!engine.isPrimary && engine.enabled ? <Button variant="ghost" size="sm" disabled={busyId === engine.id} onClick={() => void setPrimary(engine)}><Star size={13} />设为主引擎</Button> : null}
                  <span className="ml-auto flex gap-1">
                    <Button variant="ghost" size="sm" onClick={() => openEdit(engine)}><Pencil size={13} />编辑</Button>
                    <Button variant="danger" size="sm" disabled={busyId === engine.id} onClick={() => void removeEngine(engine)} aria-label={'删除引擎 ' + engine.name}><Trash2 size={13} /></Button>
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="mb-3 flex items-center justify-between">
          <div><h3 className="text-sm font-semibold text-slate-800">翻译设置</h3><p className="mt-0.5 text-[11px] text-slate-400">全局开关与工作语言统一在这里维护；个人草稿开关在消息中心由员工自行控制。</p></div>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2.5 text-xs text-slate-700">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-blue-600" checked={aiSettings.inboundAutoTranslate} onChange={(e) => setAiSettings((prev) => ({ ...prev, inboundAutoTranslate: e.target.checked }))} />
            <span><b className="block">入站自动翻译</b><span className="mt-0.5 block text-[10px] text-slate-400">新外语询盘自动译为工作语言</span></span>
          </label>
          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2.5 text-xs text-slate-700">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-blue-600" checked={aiSettings.draftTranslate} onChange={(e) => setAiSettings((prev) => ({ ...prev, draftTranslate: e.target.checked }))} />
            <span><b className="block">草稿翻译全局开关</b><span className="mt-0.5 block text-[10px] text-slate-400">关闭后员工个人无法开启</span></span>
          </label>
          <Field label="工作语言"><Select className="bg-white" value={aiSettings.workingLanguage} onChange={(e) => setAiSettings((prev) => ({ ...prev, workingLanguage: e.target.value }))}>{LANG_OPTIONS.map((lang) => <option key={lang} value={lang}>{lang}</option>)}</Select></Field>
        </div>
        <div className="mt-3 flex justify-end"><Button size="sm" disabled={savingSettings} onClick={() => void saveTranslationSettings()}>{savingSettings ? <Spinner /> : <Save size={14} />}{savingSettings ? '保存中…' : '保存翻译设置'}</Button></div>
      </section>
    </div>
  );
}
