import { useEffect, useState } from 'react';
import { Copy, Save, Sparkles } from 'lucide-react';
import { Badge, Button, Modal, Select, Spinner, Textarea } from '../ui';
import { useToast } from '../Toast';
import { api, errorMessage } from '../../lib/api';
import { ExtractDialog } from './ExtractDialog';

const LANGS = ['', 'zh-CN', 'zh-TW', 'en', 'es', 'fr', 'de', 'ar', 'ru', 'ja', 'pt'];

export function NotesPanel({
  conversationId,
  internalNote,
  replyLang,
  replyLangLocked,
  canEdit,
  pendingSync,
  onConsumedSync,
  onSaved,
}: {
  conversationId: number;
  internalNote: string;
  replyLang: string | null;
  replyLangLocked: boolean;
  canEdit: boolean;
  pendingSync: { id: number; text: string } | null;
  onConsumedSync: () => void;
  onSaved: (patch: { internalNote: string; replyLang: string | null; replyLangLocked: boolean }) => void;
}) {
  const toast = useToast();
  const [noteDraft, setNoteDraft] = useState(internalNote);
  const [saving, setSaving] = useState(false);
  const [extractOpen, setExtractOpen] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [extracted, setExtracted] = useState('');
  const [savingLang, setSavingLang] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncText, setSyncText] = useState('');

  useEffect(() => { setNoteDraft(internalNote); }, [conversationId, internalNote]);
  useEffect(() => {
    if (pendingSync) {
      setSyncText(pendingSync.text);
      setSyncOpen(true);
      onConsumedSync();
    }
  }, [pendingSync]); // eslint-disable-line react-hooks/exhaustive-deps

  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); toast.success('已复制备注'); }
    catch { window.prompt('复制下面的内容：', text); }
  };

  const runExtract = async () => {
    setExtractOpen(true);
    setExtracting(true);
    setExtracted('');
    try {
      const res = await api<{ conversationId: number; content: string }>('/api/inbox/conversations/' + conversationId + '/ai/extract', { method: 'POST', body: {} });
      if (res.conversationId !== conversationId) return;
      setExtracted(res.content);
    } catch (err) {
      toast.error(errorMessage(err));
      setExtractOpen(false);
    } finally {
      setExtracting(false);
    }
  };

  const saveNote = async () => {
    if (!canEdit) return;
    if (noteDraft.length > 2000) { toast.error('内部备注不能超过 2000 字'); return; }
    setSaving(true);
    try {
      const res = await api<{ conversationId: number; internalNote: string; replyLang: string | null; replyLangLocked: boolean }>('/api/inbox/conversations/' + conversationId + '/notes', {
        method: 'PUT', body: { content: noteDraft.trim() },
      });
      if (res.conversationId !== conversationId) return;
      setNoteDraft(res.internalNote);
      onSaved({ internalNote: res.internalNote, replyLang: res.replyLang, replyLangLocked: res.replyLangLocked });
      toast.success('内部备注已保存');
    } catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };

  const changeReplyLang = async (value: string) => {
    setSavingLang(true);
    try {
      const lang = value || null;
      const res = await api<{ conversationId: number; replyLang: string | null; replyLangLocked: boolean }>('/api/inbox/conversations/' + conversationId + '/reply-lang', { method: 'PUT', body: { lang } });
      if (res.conversationId !== conversationId) return;
      onSaved({ internalNote: noteDraft, replyLang: res.replyLang, replyLangLocked: res.replyLangLocked });
      toast.success(lang ? '已锁定回复语种：' + lang : '已恢复自动检测语种');
    } catch (err) { toast.error(errorMessage(err)); } finally { setSavingLang(false); }
  };

  const applySync = (mode: 'append' | 'replace') => {
    const next = mode === 'replace' ? syncText.trim() : (noteDraft.trim() ? noteDraft.trimEnd() + '\n' + syncText.trim() : syncText.trim());
    setNoteDraft(next.slice(0, 2000));
    setSyncOpen(false);
    toast.info('已填入备注草稿，请点击「保存备注」生效');
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-b border-slate-100 px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div><h3 className="text-xs font-semibold text-slate-800">内部备注</h3><p className="mt-0.5 text-[10px] text-slate-400">仅内部可见，不会发送给客户或外部 AI 上下文</p></div>
          {canEdit ? <Button variant="outline" size="sm" onClick={() => void runExtract()}><Sparkles size={12} />AI 提取需求</Button> : null}
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3.5">
        <div>
          <div className="mb-1.5 text-[11px] font-medium text-slate-600">当前会话回复语种</div>
          <Select className="h-8 text-xs" value={replyLang ?? ''} disabled={!canEdit || savingLang} onChange={(e) => void changeReplyLang(e.target.value)}>
            <option value="">自动检测</option>
            {LANGS.filter(Boolean).map((lang) => <option key={lang} value={lang}>{lang}{replyLangLocked && replyLang === lang ? '（已锁定）' : ''}</option>)}
          </Select>
        </div>
        <div className="flex min-h-[180px] flex-1 flex-col">
          <div className="mb-1.5 flex items-center justify-between"><span className="text-[11px] font-medium text-slate-600">备注内容</span><Badge tone={noteDraft.length > 2000 ? 'red' : 'gray'}>{noteDraft.length} / 2000</Badge></div>
          <Textarea className="min-h-[150px] flex-1 text-xs leading-5" maxLength={2000} disabled={!canEdit} placeholder="记录客户背景、跟进计划、付款/交期约定…" value={noteDraft} onChange={(e) => setNoteDraft(e.target.value.slice(0, 2000))} />
          <div className="mt-2 flex items-center justify-between gap-2">
            <Button variant="ghost" size="sm" disabled={!noteDraft} onClick={() => void copy(noteDraft)}><Copy size={12} />一键复制备注</Button>
            {canEdit ? <Button size="sm" disabled={saving} onClick={() => void saveNote()}>{saving ? <Spinner /> : <Save size={12} />}{saving ? '保存中…' : '保存备注'}</Button> : null}
          </div>
        </div>
      </div>

      <ExtractDialog
        open={extractOpen}
        original={noteDraft}
        extracted={extracted}
        extracting={extracting}
        onClose={() => setExtractOpen(false)}
        onCopy={(text) => void copy(text)}
        onApply={(text) => {
          setNoteDraft(text.slice(0, 2000));
          setExtractOpen(false);
          toast.info('已应用到备注草稿，请点击「保存备注」生效');
        }}
      />

      <Modal
        open={syncOpen}
        onClose={() => setSyncOpen(false)}
        title="同步 AI 草稿到内部备注"
        subtitle="先预览追加/替换结果；确认后只更新备注编辑框，仍需手动点击「保存备注」生效。"
        size="lg"
        footer={<>
          <Button variant="outline" onClick={() => setSyncOpen(false)}>取消</Button>
          <Button variant="outline" onClick={() => applySync('append')}>追加到备注草稿</Button>
          <Button onClick={() => applySync('replace')}>替换备注草稿</Button>
        </>}
      >
        <div className="space-y-3">
          <div className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-3 text-xs leading-6 text-slate-600"><div className="mb-1 text-[10px] font-medium text-slate-400">待同步草稿</div><div className="max-h-[180px] overflow-y-auto whitespace-pre-wrap">{syncText}</div></div>
          <div className="rounded-xl border border-slate-200 bg-white px-3.5 py-3 text-xs leading-6 text-slate-700"><div className="mb-1 text-[10px] font-medium text-slate-400">追加后预览（摘要）</div><div className="max-h-[160px] overflow-y-auto whitespace-pre-wrap">{(noteDraft.trim() ? noteDraft.trimEnd() + '\n' : '') + syncText}</div></div>
          <p className="text-[11px] text-slate-400">最多保留 2000 字；超出部分会被截断，可在确认前先修改备注草稿。</p>
        </div>
      </Modal>
    </div>
  );
}
