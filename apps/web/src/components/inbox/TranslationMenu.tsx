import { useEffect, useState } from 'react';
import { Check, Languages, Pencil, RotateCw, Settings2, X } from 'lucide-react';
import { Badge, Button, Select, Spinner, Textarea, cn } from '../ui';
import { useToast } from '../Toast';
import { api, errorMessage } from '../../lib/api';

const LANGS = ['zh-CN', 'zh-TW', 'en', 'es', 'fr', 'de', 'ar', 'ru', 'ja', 'pt'];

export function TranslationActions({
  message,
  targetLang,
  onUpdated,
}: {
  message: { id: number; translationText: string | null; translationLang: string | null; translationLocked: boolean };
  targetLang?: string;
  onUpdated: (patch: { translationText: string | null; translationLang: string | null; translationLocked: boolean }) => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.translationText ?? '');

  const translate = async () => {
    setBusy(true);
    try {
      const res = await api<{ translation: string; lang: string; skipped?: boolean }>('/api/inbox/messages/' + message.id + '/translate', {
        method: 'POST', body: targetLang ? { targetLang } : {},
      });
      if (res.skipped) {
        toast.info('同语种或纯数字/型号内容，无需翻译');
        onUpdated({ translationText: null, translationLang: null, translationLocked: message.translationLocked });
      } else {
        onUpdated({ translationText: res.translation, translationLang: res.lang, translationLocked: message.translationLocked });
      }
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusy(false); }
  };

  const save = async () => {
    const text = draft.trim();
    if (!text) { toast.error('译文不能为空'); return; }
    setBusy(true);
    try {
      const res = await api<{ message: { translationText: string; translationLang: string; translationLocked: boolean } }>('/api/inbox/messages/' + message.id + '/translation', {
        method: 'PUT', body: { text, ...(message.translationLang ? { lang: message.translationLang } : {}) },
      });
      onUpdated(res.message);
      setEditing(false);
      toast.success('译文已保存并锁定，后续重译不会覆盖');
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusy(false); }
  };

  return (
    <div className="mt-2 border-t border-black/5 pt-2">
      {editing ? (
        <div className="flex items-start gap-1.5">
          <Textarea rows={2} autoFocus maxLength={5000} value={draft} onChange={(e) => setDraft(e.target.value)} className="min-h-[52px] flex-1 bg-white text-xs text-slate-700" />
          <button type="button" disabled={busy} onClick={() => void save()} className="rounded p-1.5 text-emerald-600 hover:bg-emerald-50 disabled:opacity-40" aria-label="保存译文">{busy ? <Spinner /> : <Check size={14} />}</button>
          <button type="button" disabled={busy} onClick={() => { setEditing(false); setDraft(message.translationText ?? ''); }} className="rounded p-1.5 text-slate-400 hover:bg-slate-100" aria-label="取消编辑译文"><X size={14} /></button>
        </div>
      ) : message.translationText ? (
        <div>
          <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500">
            <Languages size={11} /><span>译文 {message.translationLang || ''}</span>
            {message.translationLocked ? <Badge tone="green">已人工修正</Badge> : null}
          </div>
          <div className="whitespace-pre-wrap break-words rounded-lg bg-slate-50 px-2.5 py-2 text-xs leading-5 text-slate-700">{message.translationText}</div>
        </div>
      ) : null}
      {!editing ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          <button type="button" disabled={busy} onClick={() => void translate()} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-blue-600 hover:bg-blue-50 disabled:opacity-40">
            {busy ? <Spinner /> : message.translationText ? <RotateCw size={11} /> : <Languages size={11} />}
            {message.translationText ? '重新翻译' : '翻译'}
          </button>
          {message.translationText ? (
            <button type="button" disabled={busy} onClick={() => { setDraft(message.translationText ?? ''); setEditing(true); }} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-slate-500 hover:bg-slate-100 disabled:opacity-40">
              <Pencil size={10} />编辑译文
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function DraftTranslateControls({
  conversationId,
  reply,
  setReply,
  replyLang,
  replyLangLocked,
  onConversationUpdated,
}: {
  conversationId: number;
  reply: string;
  setReply: (updater: string | ((prev: string) => string)) => void;
  replyLang: string | null;
  replyLangLocked: boolean;
  onConversationUpdated: (patch: { replyLang: string | null; replyLangLocked: boolean }) => void;
}) {
  const toast = useToast();
  const [personal, setPersonal] = useState(false);
  const [globalOpen, setGlobalOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [translating, setTranslating] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [previewLang, setPreviewLang] = useState('');
  const [changingLang, setChangingLang] = useState(false);
  const [toggling, setToggling] = useState(false);

  const load = async () => {
    try {
      const res = await api<{ settings: { draftTranslate: boolean; globalDraftTranslate: boolean } }>('/api/me/ai-settings');
      setPersonal(res.settings.draftTranslate);
      setGlobalOpen(res.settings.globalDraftTranslate);
    } catch {
      setPersonal(false); setGlobalOpen(false);
    } finally { setLoading(false); }
  };
  useEffect(() => { setPreview(null); void load(); }, [conversationId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!reply.trim()) setPreview(null); }, [reply]);

  const togglePersonal = async () => {
    if (!globalOpen) { toast.info('管理员未开启全局草稿翻译开关'); return; }
    setToggling(true);
    try {
      const res = await api<{ settings: { draftTranslate: boolean; globalDraftTranslate: boolean } }>('/api/me/ai-settings', { method: 'PUT', body: { draftTranslate: !personal } });
      setPersonal(res.settings.draftTranslate);
      setGlobalOpen(res.settings.globalDraftTranslate);
      if (!res.settings.draftTranslate) setPreview(null);
      toast.success(res.settings.draftTranslate ? '已开启个人草稿翻译' : '已关闭个人草稿翻译');
    } catch (err) { toast.error(errorMessage(err)); } finally { setToggling(false); }
  };

  const changeLang = async (value: string) => {
    setChangingLang(true);
    try {
      const lang = value || null;
      const res = await api<{ conversationId: number; replyLang: string | null; replyLangLocked: boolean }>('/api/inbox/conversations/' + conversationId + '/reply-lang', { method: 'PUT', body: { lang } });
      if (res.conversationId !== conversationId) return;
      onConversationUpdated({ replyLang: res.replyLang, replyLangLocked: res.replyLangLocked });
      setPreview(null);
    } catch (err) { toast.error(errorMessage(err)); } finally { setChangingLang(false); }
  };

  const translateDraft = async () => {
    if (!reply.trim()) { toast.info('请先输入回复草稿'); return; }
    setTranslating(true);
    try {
      const res = await api<{ translation: string; targetLang: string; skipped?: boolean }>('/api/inbox/conversations/' + conversationId + '/ai/translate-draft', {
        method: 'POST', body: { text: reply.trim(), ...(replyLang ? { targetLang: replyLang } : {}) },
      });
      if (res.skipped) {
        toast.info('草稿已是目标语种或无需翻译，未调用 AI');
        setPreview(null);
      } else {
        setPreview(res.translation);
        setPreviewLang(res.targetLang);
      }
    } catch (err) { toast.error(errorMessage(err)); } finally { setTranslating(false); }
  };

  const canTranslate = globalOpen && personal && !loading;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Select className="h-8 w-[132px] bg-white text-xs" value={replyLang ?? ''} disabled={changingLang} onChange={(e) => void changeLang(e.target.value)} aria-label="会话目标语种">
          <option value="">自动检测语种</option>
          {LANGS.map((lang) => <option key={lang} value={lang}>{lang}{replyLangLocked && replyLang === lang ? ' · 已锁定' : ''}</option>)}
        </Select>
        {canTranslate ? (
          <Button variant="outline" size="sm" disabled={translating || !reply.trim()} onClick={() => void translateDraft()}>
            {translating ? <Spinner /> : <Languages size={13} />}{translating ? '翻译中…' : '译为「' + (replyLang || '客户语种') + '」并预览'}
          </Button>
        ) : null}
        <button
          type="button"
          disabled={!globalOpen || toggling}
          onClick={() => void togglePersonal()}
          title={!globalOpen ? '管理员未开启全局草稿翻译开关' : (personal ? '关闭个人草稿翻译' : '开启个人草稿翻译')}
          aria-label="个人草稿翻译开关"
          className={cn('inline-flex h-8 items-center gap-1 rounded-lg border px-2 text-[11px] transition disabled:cursor-not-allowed disabled:opacity-45', personal ? 'border-blue-200 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50')}
        >
          {toggling ? <Spinner /> : <Settings2 size={13} />}草稿翻译{globalOpen && personal ? '已开' : '已关'}{!globalOpen ? '（管理员未开启）' : ''}
        </button>
        {(replyLang || replyLangLocked) ? <Badge tone="blue">目标语种：{replyLang || '自动'}</Badge> : null}
      </div>
      {preview !== null ? (
        <div className="rounded-xl border border-blue-200 bg-blue-50/70 px-3 py-2.5">
          <div className="mb-1 flex items-center justify-between text-[10px] font-medium text-blue-700"><span>草稿译文预览 · {previewLang}</span></div>
          <div className="whitespace-pre-wrap text-xs leading-5 text-slate-700">{preview}</div>
          <div className="mt-2 flex flex-wrap justify-end gap-1.5">
            <Button variant="outline" size="sm" onClick={() => { setReply((prev) => (prev.trim() ? prev.trimEnd() + '\n' + preview : preview)); setPreview(null); }}>追加填入</Button>
            <Button size="sm" onClick={() => { setReply(preview); setPreview(null); }}>替换草稿</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
