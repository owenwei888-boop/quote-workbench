import { useEffect, useRef, useState } from 'react';
import { Check, FileAudio, Mic, Pencil, RefreshCw, X } from 'lucide-react';
import { Badge, Button, Spinner, Textarea } from '../ui';
import { useToast } from '../Toast';
import { api, errorMessage } from '../../lib/api';

export interface InboxAudioAttachment {
  id: number;
  conversationId: number;
  kind?: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number | null;
  transcriptStatus: 'none' | 'pending' | 'done' | 'failed';
  transcriptText: string | null;
  transcriptLang: string | null;
  transcriptLocked: boolean;
  transcriptOpId: number;
  transcriptedAt: string | null;
  audioUrl: string;
  fileUrl?: string;
}

const AUDIO_EXT = ['.ogg', '.mp3', '.m4a', '.wav', '.webm'];

export function AudioUploadButton({ conversationId, onUploaded }: { conversationId: number; onUploaded: () => void }) {
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);

  const upload = async (file: File) => {
    const ext = '.' + (file.name.split('.').pop() ?? '').toLowerCase();
    if (!AUDIO_EXT.includes(ext)) { toast.error('仅支持 OGG / MP3 / M4A / WAV / WEBM 音频'); return; }
    if (file.size > 25 * 1024 * 1024) { toast.error('音频文件不能超过 25MB'); return; }
    setUploading(true);
    try {
      const form = new FormData();
      form.set('file', file, file.name);
      await api('/api/inbox/conversations/' + conversationId + '/attachments', { method: 'POST', body: form });
      toast.success('音频已上传到私有附件');
      onUploaded();
    } catch (err) { toast.error(errorMessage(err)); } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  return (
    <>
      <input ref={inputRef} type="file" className="hidden" accept=".ogg,.mp3,.m4a,.wav,.webm,audio/*" onChange={(e) => { const file = e.target.files?.[0]; if (file) void upload(file); }} />
      <Button variant="outline" size="sm" disabled={uploading} onClick={() => inputRef.current?.click()}>
        {uploading ? <Spinner /> : <Mic size={13} />}{uploading ? '上传中…' : '挂载音频'}
      </Button>
    </>
  );
}

export function AudioAttachmentBubble({ attachment, onReload }: { attachment: InboxAudioAttachment; onReload: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(attachment.transcriptText ?? '');
  const reloadRef = useRef(onReload);
  reloadRef.current = onReload;
  useEffect(() => { setDraft(attachment.transcriptText ?? ''); setEditing(false); }, [attachment.id, attachment.transcriptText]);
  useEffect(() => {
    if (attachment.transcriptStatus !== 'pending') return;
    const timer = window.setInterval(() => reloadRef.current(), 1200);
    return () => window.clearInterval(timer);
  }, [attachment.transcriptStatus, attachment.transcriptOpId]);

  const transcribe = async () => {
    setBusy(true);
    try {
      const res = await api<{ status: string; text?: string; operationId: number }>('/api/inbox/attachments/' + attachment.id + '/transcribe', { method: 'POST', body: {} });
      if (res.status === 'pending') toast.info('音频较长，正在后台转写…');
      else toast.success('转写完成');
      onReload();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusy(false); }
  };

  const save = async () => {
    if (!draft.trim()) { toast.error('转写文本不能为空'); return; }
    setBusy(true);
    try {
      await api('/api/inbox/attachments/' + attachment.id + '/transcript', { method: 'PUT', body: { text: draft.trim() } });
      setEditing(false);
      toast.success('转写文本已保存并锁定，后续重转写不会覆盖');
      onReload();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusy(false); }
  };

  return (
    <div className="flex justify-start">
      <div className="w-full max-w-[80%] rounded-2xl border border-violet-200 bg-violet-50/70 px-4 py-2.5 shadow-sm">
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[10px] text-violet-700"><FileAudio size={12} /><span>语音附件 #{attachment.id}</span>{attachment.durationSec ? <span>· {Math.round(attachment.durationSec)}s</span> : null}<Badge tone="violet">私有音频</Badge>{attachment.transcriptLocked ? <Badge tone="green">已人工修正</Badge> : null}</div>
        <audio controls preload="metadata" src={attachment.audioUrl} className="h-8 w-full max-w-[360px]" />
        {editing ? (
          <div className="mt-2 space-y-1.5">
            <Textarea rows={3} autoFocus maxLength={10000} className="bg-white text-xs" value={draft} onChange={(e) => setDraft(e.target.value)} />
            <div className="flex justify-end gap-1.5">
              <button type="button" disabled={busy} onClick={() => { setEditing(false); setDraft(attachment.transcriptText ?? ''); }} className="rounded p-1.5 text-slate-400 hover:bg-slate-100" aria-label="取消编辑转写"><X size={14} /></button>
              <button type="button" disabled={busy} onClick={() => void save()} className="rounded p-1.5 text-emerald-600 hover:bg-emerald-50" aria-label="保存转写">{busy ? <Spinner /> : <Check size={14} />}</button>
            </div>
          </div>
        ) : attachment.transcriptText ? (
          <div className="mt-2">
            <div className="mb-1 flex items-center gap-2 text-[10px] text-slate-500"><span>转写文本{attachment.transcriptLang ? ' · ' + attachment.transcriptLang : ''}</span></div>
            <div className="whitespace-pre-wrap break-words rounded-lg bg-white/80 px-2.5 py-2 text-xs leading-5 text-slate-700">{attachment.transcriptText}</div>
          </div>
        ) : null}
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {attachment.transcriptStatus === 'pending' ? <Badge tone="amber"><Spinner className="mr-1 inline" />转写中…</Badge> : null}
          {attachment.transcriptStatus === 'failed' ? <Badge tone="red">转写失败</Badge> : null}
          <Button variant="ghost" size="sm" disabled={busy || attachment.transcriptStatus === 'pending'} onClick={() => void transcribe()}>
            {busy ? <Spinner /> : <RefreshCw size={12} />}{attachment.transcriptText ? '重新转写' : '转写'}
          </Button>
          {attachment.transcriptText && !editing ? <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setDraft(attachment.transcriptText ?? ''); setEditing(true); }}><Pencil size={12} />编辑并锁定</Button> : null}
        </div>
      </div>
    </div>
  );
}
