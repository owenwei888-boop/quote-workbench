import { useEffect, useRef, useState } from 'react';
import { Download, FileText, Pencil, Trash2, Upload } from 'lucide-react';
import { Button, Field, Input, LoadingBlock, Modal, Spinner, Textarea } from './ui';
import { useToast } from './Toast';
import { api, errorMessage } from '../lib/api';
import { formatDateTime } from '../lib/format';

interface PrivateDoc {
  id: number;
  name: string;
  note: string;
  mimeType: string;
  sizeBytes: number;
  uploadedBy: number | null;
  uploadedByName: string;
  createdAt: string;
}

const MAX_BYTES = 50 * 1024 * 1024;

export function CustomerPrivateDocs({ customerId, canEdit }: { customerId: number; canEdit: boolean }) {
  const toast = useToast();
  const [docs, setDocs] = useState<PrivateDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [note, setNote] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [editing, setEditing] = useState<PrivateDoc | null>(null);
  const [editForm, setEditForm] = useState({ name: '', note: '' });
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = async (silent = false) => {
    if (!silent) { setLoading(true); setError(''); }
    try {
      const res = await api<{ documents: PrivateDoc[] }>('/api/customers/' + customerId + '/private-docs');
      setDocs(res.documents);
    } catch (err) {
      if (!silent) setError(errorMessage(err));
    } finally { setLoading(false); }
  };

  useEffect(() => { void load(); }, [customerId]); // eslint-disable-line react-hooks/exhaustive-deps

  const upload = async (file: File | undefined) => {
    if (!file) return;
    if (file.size <= 0) { toast.error('不能上传空文件'); return; }
    if (file.size > MAX_BYTES) { toast.error('客户私密文档不能超过 50MB'); if (inputRef.current) inputRef.current.value = ''; return; }
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      if (note.trim()) form.append('note', note.trim());
      await api('/api/customers/' + customerId + '/private-docs', { method: 'POST', body: form });
      setNote('');
      if (inputRef.current) inputRef.current.value = '';
      toast.success('私密文档已上传');
      await load(true);
    } catch (err) { toast.error(errorMessage(err)); if (inputRef.current) inputRef.current.value = ''; } finally { setUploading(false); }
  };

  const openEdit = (doc: PrivateDoc) => { setEditing(doc); setEditForm({ name: doc.name, note: doc.note }); };
  const saveEdit = async () => {
    if (!editing) return;
    if (!editForm.name.trim()) { toast.error('文档名称必填'); return; }
    setSaving(true);
    try {
      await api('/api/customers/' + customerId + '/private-docs/' + editing.id, { method: 'PUT', body: { name: editForm.name.trim(), note: editForm.note.trim() } });
      toast.success('文档信息已更新');
      setEditing(null);
      await load(true);
    } catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };

  const remove = async (doc: PrivateDoc) => {
    if (!window.confirm('确定删除私密文档「' + doc.name + '」吗？删除后不可从本页面访问。')) return;
    setBusyId(doc.id);
    try { await api('/api/customers/' + customerId + '/private-docs/' + doc.id, { method: 'DELETE' }); toast.success('私密文档已删除'); await load(true); }
    catch (err) { toast.error(errorMessage(err)); } finally { setBusyId(null); }
  };

  const download = async (doc: PrivateDoc) => {
    try {
      const res = await fetch('/api/customers/' + customerId + '/private-docs/' + doc.id + '/download', { credentials: 'include' });
      if (!res.ok) throw new Error('下载失败（' + res.status + '）');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url; anchor.download = doc.name; document.body.appendChild(anchor); anchor.click(); anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) { toast.error(errorMessage(err)); }
  };

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">客户专属文档（私密）</h3>
          <p className="mt-0.5 text-xs text-slate-400">按客户数据范围鉴权，复用企业云盘私有存储区；不会生成公开短链，未登录/越权返回 401/403。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit ? <Input className="h-8 w-[220px] text-xs" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="备注（选填，随上传保存）" /> : null}
          <input ref={inputRef} type="file" className="hidden" onChange={(e) => void upload(e.target.files?.[0])} />
          {canEdit ? <Button size="sm" variant="outline" disabled={uploading} onClick={() => inputRef.current?.click()}>{uploading ? <Spinner /> : <Upload size={13} />}上传文档</Button> : null}
        </div>
      </div>
      {error ? <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">{error} <button type="button" className="underline" onClick={() => void load()}>重试</button></div> : null}
      {loading ? <div className="mt-4"><LoadingBlock label="加载客户私密文档…" /></div> : docs.length === 0 ? (
        <p className="mt-4 rounded-xl bg-slate-50 px-4 py-3 text-xs text-slate-400">还没有客户专属私密文档。支持 PDF / 图片 / Office / ZIP / 文本，单文件不超过 50MB。</p>
      ) : (
        <ul className="mt-4 divide-y divide-slate-100">
          {docs.map((doc) => (
            <li key={doc.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-violet-50 text-violet-600"><FileText size={15} /></span>
                <div className="min-w-0">
                  <div className="max-w-[360px] truncate text-[13px] font-medium text-slate-800" title={doc.name}>{doc.name}</div>
                  <div className="mt-0.5 text-[11px] text-slate-400">{doc.uploadedByName || '—'} · {formatDateTime(doc.createdAt)} · {(doc.sizeBytes / 1024).toFixed(1)} KB</div>
                  {doc.note ? <div className="mt-0.5 max-w-[420px] truncate text-[11px] text-slate-500" title={doc.note}>备注：{doc.note}</div> : null}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <Button variant="outline" size="sm" onClick={() => void download(doc)}><Download size={13} />下载</Button>
                {canEdit ? <Button variant="outline" size="sm" onClick={() => openEdit(doc)}><Pencil size={13} />编辑</Button> : null}
                {canEdit ? <Button variant="danger" size="sm" disabled={busyId === doc.id} onClick={() => void remove(doc)}>{busyId === doc.id ? <Spinner /> : <Trash2 size={13} />}删除</Button> : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      <Modal open={!!editing} onClose={() => setEditing(null)} title="编辑客户私密文档" subtitle="重命名仅修改展示名称，不改动原文件内容；备注最多 500 字。" size="md" footer={<><Button variant="outline" onClick={() => setEditing(null)}>取消</Button><Button disabled={saving} onClick={() => void saveEdit()}>{saving ? <Spinner /> : null}保存</Button></>}>
        <div className="space-y-4">
          <Field label="文档名称" required><Input maxLength={200} value={editForm.name} onChange={(e) => setEditForm((p) => ({ ...p, name: e.target.value }))} /></Field>
          <Field label="备注"><Textarea rows={3} maxLength={500} value={editForm.note} onChange={(e) => setEditForm((p) => ({ ...p, note: e.target.value }))} /></Field>
        </div>
      </Modal>
    </div>
  );
}
