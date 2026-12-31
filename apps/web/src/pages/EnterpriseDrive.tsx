import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { AlertCircle, CheckCircle2, ChevronRight, Download, Eye, FileArchive, FileText, FolderOpen, FolderPlus, Home, LayoutGrid, List as ListIcon, Lock, MoveRight, Pencil, Play, RotateCcw, Trash2, Upload, X } from 'lucide-react';
import { Badge, Button, EmptyState, Input, LoadingBlock, Modal, PageHeader, Select, Spinner, cn } from '../components/ui';
import { useToast } from '../components/Toast';
import { api, errorMessage, type DriveFile, type DriveFolder } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime } from '../lib/format';

function formatSize(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(2) + ' MB';
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

interface TrailItem { id: number; name: string }

interface UploadItem {
  id: string;
  file: File;
  space: 'public' | 'private';
  folderId: number | null;
  progress: number;
  status: 'uploading' | 'done' | 'error';
  error?: string;
}

function uploadViaXhr(item: UploadItem, onProgress: (pct: number) => void): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/drive/files');
    xhr.withCredentials = true;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
    };
    xhr.onerror = () => resolve({ ok: false, error: '网络异常，请检查连接后重试' });
    xhr.onabort = () => resolve({ ok: false, error: '上传已取消' });
    xhr.onload = () => {
      let data: { message?: string } | null = null;
      try { data = JSON.parse(xhr.responseText) as { message?: string }; } catch { data = null; }
      if (xhr.status >= 200 && xhr.status < 300) resolve({ ok: true });
      else resolve({ ok: false, error: data?.message || '上传失败（HTTP ' + xhr.status + '）' });
    };
    const form = new FormData();
    form.set('space', item.space);
    if (item.folderId !== null) form.set('folderId', String(item.folderId));
    form.set('file', item.file);
    xhr.send(form);
  });
}

export default function EnterpriseDrive() {
  const { can } = useAuth();
  const canViewPublic = can('drive.public');
  const canViewPrivate = can('drive.private');
  const canManageDrive = can('drive.manage');
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [space, setSpace] = useState<'public' | 'private'>('public');
  const [trash, setTrash] = useState(false);
  const [trail, setTrail] = useState<TrailItem[]>([]);
  const [folders, setFolders] = useState<DriveFolder[]>([]);
  const [files, setFiles] = useState<DriveFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [keyword, setKeyword] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [maxUploadMB, setMaxUploadMB] = useState(200);
  const [selected, setSelected] = useState<number[]>([]);
  const [preview, setPreview] = useState<DriveFile | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [moveTarget, setMoveTarget] = useState<{ kind: 'file' | 'folder'; id: number; name: string; current: number | null } | null>(null);
  const [allFolders, setAllFolders] = useState<DriveFolder[]>([]);
  const [moveTo, setMoveTo] = useState<string>('root');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>(() => (window.localStorage.getItem('qw_drive_view') === 'grid' ? 'grid' : 'list'));
  const [queue, setQueue] = useState<UploadItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const folderId = trail.length > 0 ? trail[trail.length - 1].id : null;
  const searching = keyword.trim() !== '';

  useEffect(() => {
    if (space === 'private' && !canViewPrivate) setSpace('public');
  }, [canViewPrivate, space]);

  useEffect(() => {
    let alive = true;
    api<{ maxUploadMB: number }>('/api/drive/config')
      .then((res) => { if (alive) setMaxUploadMB(res.maxUploadMB); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    setTrail([]);
    setKeyword('');
    setSelected([]);
  }, [space]);

  useEffect(() => {
    if (space === 'public' && !canViewPublic) { setLoading(false); return; }
    if (space === 'private' && !canViewPrivate) { setLoading(false); return; }
    const ctrl = new AbortController();
    setLoading(true);
    setSelected([]);
    const params = new URLSearchParams({ space });
    if (keyword.trim()) params.set('search', keyword.trim());
    if (trash) {
      params.set('trash', '1');
      const folderParams = new URLSearchParams({ space, trash: '1' });
      Promise.all([
        api<{ files: DriveFile[] }>('/api/drive/files?' + params.toString(), { signal: ctrl.signal }),
        api<{ folders: DriveFolder[] }>('/api/drive/folders?' + folderParams.toString(), { signal: ctrl.signal }),
      ])
        .then(([f, d]) => { setFiles(f.files); setFolders(d.folders); setError(null); setLoading(false); })
        .catch((err: unknown) => { if ((err as Error).name !== 'AbortError') { setError(errorMessage(err)); setLoading(false); } });
      return () => ctrl.abort();
    }
    if (!searching) params.set('folderId', folderId === null ? 'root' : String(folderId));
    const folderParams = new URLSearchParams({ space });
    if (!searching) folderParams.set('parentId', folderId === null ? 'root' : String(folderId));
    Promise.all([
      api<{ files: DriveFile[] }>('/api/drive/files?' + params.toString(), { signal: ctrl.signal }),
      searching ? Promise.resolve({ folders: [] as DriveFolder[] }) : api<{ folders: DriveFolder[] }>('/api/drive/folders?' + folderParams.toString(), { signal: ctrl.signal }),
    ])
      .then(([f, d]) => { setFiles(f.files); setFolders(d.folders); setError(null); setLoading(false); })
      .catch((err: unknown) => { if ((err as Error).name !== 'AbortError') { setError(errorMessage(err)); setLoading(false); } });
    return () => ctrl.abort();
  }, [space, trash, folderId, keyword, searching, reloadKey, canViewPublic, canViewPrivate]);

  const previewable = (file: DriveFile) => /^(image\/(png|jpeg|webp|gif)|video\/(mp4|webm)|application\/pdf|text\/plain)$/i.test(file.mimeType);

  useEffect(() => {
    setPreviewText(null);
    if (!preview || !/^text\/plain$/i.test(preview.mimeType)) return;
    let alive = true;
    fetch('/api/drive/files/' + preview.id + '/preview', { credentials: 'include' })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error('预览加载失败'))))
      .then((t) => { if (alive) setPreviewText(t.length > 200000 ? t.slice(0, 200000) + '\n…' : t); })
      .catch(() => { if (alive) setPreviewText('预览加载失败'); });
    return () => { alive = false; };
  }, [preview]);

  const allSelected = useMemo(() => files.length > 0 && files.every((f) => selected.includes(f.id)), [files, selected]);

  if (!canViewPublic && !canViewPrivate) {
    return (
      <div className="space-y-6">
        <PageHeader eyebrow="资料库" title="企业云盘" description="公共空间与私有空间按功能权限分别授权。" />
        <div className="rounded-2xl border border-amber-200 bg-amber-50/80 px-5 py-4 text-sm leading-6 text-amber-800">当前角色没有企业云盘查看权限。</div>
      </div>
    );
  }

  const refresh = () => setReloadKey((k) => k + 1);
  const switchView = (mode: 'list' | 'grid') => {
    setViewMode(mode);
    window.localStorage.setItem('qw_drive_view', mode);
  };

  const uploadOne = async (item: UploadItem): Promise<boolean> => {
    setQueue((prev) => prev.map((q) => (q.id === item.id ? { ...q, status: 'uploading', progress: 0, error: undefined } : q)));
    const result = await uploadViaXhr(item, (pct) => {
      setQueue((prev) => prev.map((q) => (q.id === item.id ? { ...q, progress: pct } : q)));
    });
    if (result.ok) {
      setQueue((prev) => prev.map((q) => (q.id === item.id ? { ...q, status: 'done', progress: 100, error: undefined } : q)));
      return true;
    }
    setQueue((prev) => prev.map((q) => (q.id === item.id ? { ...q, status: 'error', error: result.error || '上传失败' } : q)));
    return false;
  };

  const enqueueFiles = async (incoming: File[]) => {
    if (!canManageDrive || trash || searching || !incoming.length) return;
    const limit = maxUploadMB * 1024 * 1024;
    const valid: UploadItem[] = [];
    for (const file of incoming) {
      if (file.size <= 0) { toast.error('不能上传空文件：' + file.name); continue; }
      if (file.size > limit) { toast.error('「' + file.name + '」超过单个文件上限 ' + maxUploadMB + 'MB'); continue; }
      valid.push({
        id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
        file, space, folderId, progress: 0, status: 'uploading',
      });
    }
    if (valid.length === 0) return;
    setQueue((prev) => [...prev, ...valid]);
    setUploading(true);
    let okCount = 0;
    for (const item of valid) {
      if (await uploadOne(item)) okCount += 1;
    }
    setUploading(false);
    if (okCount > 0) {
      toast.success('已上传 ' + okCount + ' 个文件到' + (space === 'public' ? '公共空间' : '私有空间'));
      refresh();
    }
  };

  const retryUpload = async (item: UploadItem) => {
    setUploading(true);
    const ok = await uploadOne(item);
    setUploading(false);
    if (ok) refresh();
  };

  const clearFinished = () => setQueue((prev) => prev.filter((q) => q.status === 'uploading' || q.status === 'error'));
  const dismissUpload = (id: string) => setQueue((prev) => prev.filter((q) => q.id !== id));

  const onPickFile = () => inputRef.current?.click();

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (list.length > 0) void enqueueFiles(list);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canManageDrive || trash || searching) return;
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!dragOver) setDragOver(true);
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    if (!canManageDrive || trash || searching) return;
    const dropped = Array.from(event.dataTransfer.files ?? []);
    if (dropped.length > 0) void enqueueFiles(dropped);
  };

  const createFolder = async () => {
    const name = window.prompt('新建文件夹名称：');
    if (!name || !name.trim()) return;
    try {
      await api('/api/drive/folders', { method: 'POST', body: { space, parentId: folderId, name: name.trim() } });
      toast.success('文件夹已创建');
      refresh();
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const renameFolder = async (folder: DriveFolder) => {
    const name = window.prompt('重命名文件夹：', folder.name);
    if (!name || !name.trim() || name.trim() === folder.name) return;
    try {
      await api('/api/drive/folders/' + folder.id, { method: 'PUT', body: { name: name.trim() } });
      toast.success('文件夹已重命名');
      setTrail((prev) => prev.map((t) => (t.id === folder.id ? { ...t, name: name.trim() } : t)));
      refresh();
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const removeFolder = async (folder: DriveFolder) => {
    if (!window.confirm('确定将文件夹「' + folder.name + '」及其中的内容移入回收站吗？之后可在回收站恢复。')) return;
    setBusyKey('folder-' + folder.id);
    try {
      await api('/api/drive/folders/' + folder.id, { method: 'DELETE' });
      toast.success('文件夹已移入回收站');
      refresh();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyKey(null); }
  };

  const restoreFolder = async (folder: DriveFolder) => {
    setBusyKey('folder-' + folder.id);
    try {
      await api('/api/drive/folders/' + folder.id + '/restore', { method: 'POST' });
      toast.success('文件夹已恢复');
      refresh();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyKey(null); }
  };

  const purgeFolder = async (folder: DriveFolder) => {
    if (!window.confirm('彻底删除文件夹「' + folder.name + '」及其中的所有文件和子文件夹？此操作不可恢复。')) return;
    setBusyKey('folder-' + folder.id);
    try {
      await api('/api/drive/folders/' + folder.id + '/purge', { method: 'DELETE' });
      toast.success('文件夹已彻底删除');
      refresh();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyKey(null); }
  };

  const renameFile = async (file: DriveFile) => {
    const name = window.prompt('重命名文件：', file.name);
    if (!name || !name.trim() || name.trim() === file.name) return;
    try {
      await api('/api/drive/files/' + file.id, { method: 'PATCH', body: { name: name.trim() } });
      toast.success('文件已重命名');
      refresh();
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const removeFile = async (file: DriveFile) => {
    if (!window.confirm('确定将「' + file.name + '」移入回收站吗？')) return;
    setBusyKey('file-' + file.id);
    try {
      await api('/api/drive/files/' + file.id, { method: 'DELETE' });
      toast.success('已移入回收站');
      refresh();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyKey(null); }
  };

  const restoreFile = async (file: DriveFile) => {
    setBusyKey('file-' + file.id);
    try {
      await api('/api/drive/files/' + file.id + '/restore', { method: 'POST' });
      toast.success('已恢复');
      refresh();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyKey(null); }
  };

  const purgeFile = async (file: DriveFile) => {
    if (!window.confirm('彻底删除「' + file.name + '」？此操作不可恢复。')) return;
    setBusyKey('file-' + file.id);
    try {
      await api('/api/drive/files/' + file.id + '/purge', { method: 'DELETE' });
      toast.success('文件已彻底删除');
      refresh();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyKey(null); }
  };

  const openMove = async (target: { kind: 'file' | 'folder'; id: number; name: string; current: number | null }) => {
    try {
      const res = await api<{ folders: DriveFolder[] }>('/api/drive/folders?space=' + space + '&all=1');
      setAllFolders(res.folders);
      setMoveTo(target.current === null ? 'root' : String(target.current));
      setMoveTarget(target);
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const confirmMove = async () => {
    if (!moveTarget) return;
    const next = moveTo === 'root' ? null : Number(moveTo);
    try {
      if (moveTarget.kind === 'file') {
        await api('/api/drive/files/' + moveTarget.id, { method: 'PATCH', body: { folderId: next } });
      } else {
        await api('/api/drive/folders/' + moveTarget.id, { method: 'PUT', body: { parentId: next } });
      }
      toast.success('已移动');
      setMoveTarget(null);
      refresh();
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const downloadZip = () => {
    const params = new URLSearchParams({ space });
    if (selected.length > 0) {
      params.set('ids', selected.join(','));
    } else if (searching) {
      toast.error('请先勾选要打包的文件');
      return;
    } else {
      params.set('folderId', folderId === null ? 'root' : String(folderId));
    }
    window.location.href = '/api/drive/download-zip?' + params.toString();
  };

  const toggleSelect = (id: number) => setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const spaceLabel = space === 'public' ? '公共空间' : '私有空间';
  const moveCandidates = allFolders.filter((f) => !(moveTarget?.kind === 'folder' && f.id === moveTarget.id));
  const canDrop = canManageDrive && !trash && !searching;
  const isEmpty = folders.length === 0 && files.length === 0;

  const fileThumb = (file: DriveFile) => {
    if (!trash && /^image\/(png|jpeg|webp|gif)$/i.test(file.mimeType)) {
      return <img src={'/api/drive/files/' + file.id + '/preview'} alt={file.name} loading="lazy" className="h-full w-full object-contain" />;
    }
    if (!trash && /^video\/(mp4|webm)$/i.test(file.mimeType)) {
      return <span className="flex h-full w-full flex-col items-center justify-center gap-1 bg-slate-900/90 text-slate-200"><Play size={26} /><span className="text-[10px]">视频</span></span>;
    }
    return <FileText size={30} className="text-blue-500" />;
  };

  return (
    <div
      className="relative space-y-6"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragOver ? (
        <div className="pointer-events-none fixed inset-3 z-40 flex items-center justify-center rounded-3xl border-2 border-dashed border-blue-500 bg-blue-50/90 backdrop-blur-sm">
          <div className="rounded-2xl bg-white px-8 py-6 text-center shadow-2xl shadow-blue-900/15">
            <Upload size={30} className="mx-auto text-blue-600" />
            <div className="mt-2 text-base font-semibold text-slate-900">松开鼠标上传到{spaceLabel}{folderId !== null ? ' · ' + trail[trail.length - 1]!.name : ''}</div>
            <div className="mt-1 text-xs text-slate-500">支持一次拖入多个文件，单个文件上限 {maxUploadMB}MB</div>
          </div>
        </div>
      ) : null}

      <PageHeader
        eyebrow="资料库"
        title="企业云盘"
        description="公共空间（产品画册、认证证书、宣传资料）面向内部已授权员工共享；私有空间（成本底价表、合同范本等机密）需私有空间权限。支持拖拽上传、在线灯箱预览、文件夹回收站与 ZIP 打包。"
        actions={
          trash ? (
            <Button variant="outline" onClick={() => { setTrash(false); setKeyword(''); }}><RotateCcw size={15} />返回文件</Button>
          ) : canManageDrive ? (
            <>
              <input ref={inputRef} type="file" multiple className="hidden" onChange={onFileChange} />
              <Button variant="outline" onClick={() => void createFolder()} disabled={searching}><FolderPlus size={15} />新建文件夹</Button>
              <Button onClick={onPickFile} disabled={uploading}>
                {uploading ? <Spinner /> : <Upload size={15} />}
                {uploading ? '上传中…' : '上传到' + spaceLabel}
              </Button>
            </>
          ) : (
            <Badge tone="amber">只读视图</Badge>
          )
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 rounded-xl border border-white/70 bg-white/80 p-1 shadow-sm backdrop-blur-xl">
          <button type="button" onClick={() => { setSpace('public'); setTrash(false); }} className={cn('inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition', space === 'public' ? 'bg-white text-blue-700 shadow-sm ring-1 ring-slate-200/80' : 'text-slate-500 hover:text-slate-800')}>
            <FolderOpen size={15} />公共空间
          </button>
          {canViewPrivate ? (
            <button type="button" onClick={() => { setSpace('private'); setTrash(false); }} className={cn('inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition', space === 'private' ? 'bg-white text-violet-700 shadow-sm ring-1 ring-slate-200/80' : 'text-slate-500 hover:text-slate-800')}>
              <Lock size={14} />私有空间
            </button>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input className="w-[220px] bg-white/85" placeholder={trash ? '搜索回收站文件' : '搜索文件名'} value={keyword} onChange={(e) => setKeyword(e.target.value)} />
          {!trash ? (
            <Button variant="outline" size="sm" onClick={downloadZip}><FileArchive size={14} />{selected.length > 0 ? '打包所选 (' + selected.length + ')' : '打包当前目录'}</Button>
          ) : null}
          <div className="flex items-center gap-0.5 rounded-lg border border-white/70 bg-white/80 p-0.5 shadow-sm">
            <button type="button" title="列表视图" aria-label="列表视图" onClick={() => switchView('list')} className={cn('rounded-md p-1.5 transition', viewMode === 'list' ? 'bg-slate-900 text-white' : 'text-slate-400 hover:text-slate-700')}><ListIcon size={15} /></button>
            <button type="button" title="网格视图" aria-label="网格视图" onClick={() => switchView('grid')} className={cn('rounded-md p-1.5 transition', viewMode === 'grid' ? 'bg-slate-900 text-white' : 'text-slate-400 hover:text-slate-700')}><LayoutGrid size={15} /></button>
          </div>
          {canManageDrive ? (
            <Button variant={trash ? 'primary' : 'ghost'} size="sm" onClick={() => { setTrash((v) => !v); setKeyword(''); }}>
              {trash ? <FolderOpen size={14} /> : <Trash2 size={14} />}
              {trash ? '文件列表' : '回收站'}
            </Button>
          ) : null}
        </div>
      </div>

      {!trash ? (
        <div className="flex flex-wrap items-center gap-1 text-xs text-slate-500">
          <button type="button" onClick={() => setTrail([])} className="inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-slate-100 hover:text-slate-800"><Home size={13} />{spaceLabel}</button>
          {trail.map((t, i) => (
            <span key={t.id} className="inline-flex items-center gap-1">
              <ChevronRight size={13} className="text-slate-300" />
              <button type="button" onClick={() => setTrail((prev) => prev.slice(0, i + 1))} className={cn('rounded-md px-2 py-1 hover:bg-slate-100 hover:text-slate-800', i === trail.length - 1 && 'font-medium text-slate-800')}>{t.name}</button>
            </span>
          ))}
          {searching ? <span className="ml-2 rounded-md bg-amber-50 px-2 py-1 text-amber-700">搜索整个{spaceLabel}：{keyword.trim()}</span> : null}
        </div>
      ) : (
        <div className="rounded-2xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs leading-5 text-amber-800">回收站中的文件与文件夹不会出现在正常列表中，也不会被公共短链访问。文件夹恢复后会还原原来的目录结构；彻底删除会永久清理文件夹内的所有文件与子文件夹。</div>
      )}

      <div className="rounded-2xl border border-white/70 bg-white/80 px-4 py-3 text-[11px] leading-5 text-slate-500 shadow-sm backdrop-blur-xl">
        {space === 'public'
          ? '公共空间：所有已登录员工可查看与下载；可在「安全短链」中把公共文件生成受控分享链接，不要把公共空间当作公开图床。'
          : '私有空间：仅拥有私有空间权限的成员可见，永远不要对外分享其中的成本表与内部合同。'}
        {' '}单个文件上限 {maxUploadMB}MB；可将多个文件直接拖入本页上传，上传失败可在队列中一键重试。网页、脚本、SVG 与可执行文件会被拒绝。
      </div>

      {queue.length > 0 ? (
        <div className="rounded-2xl border border-blue-100 bg-white/95 p-4 shadow-sm backdrop-blur-xl">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900"><Upload size={15} className="text-blue-600" />上传队列<span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-normal text-slate-500">{queue.length} 项</span></div>
            <button type="button" onClick={clearFinished} className="text-[11px] text-slate-500 hover:text-slate-800">清除已完成 / 已失败</button>
          </div>
          <div className="space-y-2">
            {queue.map((item) => (
              <div key={item.id} className="flex items-center gap-3 rounded-xl border border-slate-100 bg-slate-50/70 px-3 py-2.5">
                <span className={cn('shrink-0', item.status === 'done' ? 'text-emerald-600' : item.status === 'error' ? 'text-rose-500' : 'text-blue-600')}>
                  {item.status === 'done' ? <CheckCircle2 size={17} /> : item.status === 'error' ? <AlertCircle size={17} /> : <Spinner />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-3">
                    <span className="truncate text-xs font-medium text-slate-800" title={item.file.name}>{item.file.name}</span>
                    <span className="shrink-0 text-[11px] tabular-nums text-slate-400">{formatSize(item.file.size)} · {item.status === 'done' ? '已完成' : item.status === 'error' ? '上传失败' : item.progress + '%'}</span>
                  </div>
                  <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-200">
                    <div className={cn('h-full rounded-full transition-all duration-200', item.status === 'done' ? 'bg-emerald-500' : item.status === 'error' ? 'bg-rose-400' : 'bg-blue-500')} style={{ width: (item.status === 'done' ? 100 : item.progress) + '%' }} />
                  </div>
                  {item.error ? <div className="mt-1 text-[11px] text-rose-600">{item.error}</div> : null}
                </div>
                {item.status === 'error' ? (
                  <Button variant="outline" size="sm" disabled={uploading} onClick={() => void retryUpload(item)}><RotateCcw size={13} />重试</Button>
                ) : null}
                {item.status !== 'uploading' ? (
                  <button type="button" aria-label="移除上传记录" onClick={() => dismissUpload(item.id)} className="rounded-md p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"><X size={14} /></button>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {loading ? (
        <LoadingBlock label="加载云盘文件…" />
      ) : error ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error}</div>
      ) : isEmpty ? (
        <EmptyState
          title={searching ? '没有匹配的文件' : trash ? '回收站是空的' : space === 'public' ? '公共空间还没有文件' : '私有空间还没有文件'}
          description={
            trash ? '删除的文件或文件夹会先进入回收站，可随时恢复或彻底删除。'
              : canManageDrive
                ? (space === 'public' ? '点击右上角上传，或直接把文件拖到本页；也可以先新建文件夹整理产品画册、认证证书或操作手册。' : '点击右上角上传，或直接把文件拖到本页，存放成本底价表、合同范本等内部机密资料。')
                : '当前目录暂无文件，管理员上传后会显示在这里。'
          }
          action={canDrop ? <Button size="sm" onClick={onPickFile} disabled={uploading}><Upload size={14} />上传文件</Button> : undefined}
        />
      ) : viewMode === 'list' ? (
        <div className="overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-left text-sm">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/70 text-[11px] font-medium text-slate-400">
                  {!trash ? (
                    <th className="w-10 px-4 py-3">
                      <input type="checkbox" aria-label="全选" className="h-3.5 w-3.5 accent-blue-600" checked={allSelected} disabled={files.length === 0} onChange={(e) => setSelected(e.target.checked ? files.map((f) => f.id) : [])} />
                    </th>
                  ) : null}
                  <th className="px-4 py-3">名称</th>
                  <th className="px-4 py-3">大小</th>
                  <th className="px-4 py-3">上传人</th>
                  <th className="px-4 py-3">上传时间</th>
                  <th className="px-5 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {folders.map((folder) => (
                  <tr key={'d' + folder.id} className="transition-colors hover:bg-slate-50/60">
                    {!trash ? <td className="px-4 py-3" /> : null}
                    <td className="px-4 py-3.5">
                      {trash ? (
                        <div className="flex items-center gap-2.5">
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-50 text-amber-600"><FolderOpen size={16} /></span>
                          <span className="max-w-[340px] truncate font-medium text-slate-800" title={folder.name}>{folder.name}</span>
                        </div>
                      ) : (
                        <button type="button" onClick={() => setTrail((prev) => [...prev, { id: folder.id, name: folder.name }])} className="flex items-center gap-2.5 text-left">
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-50 text-amber-600"><FolderOpen size={16} /></span>
                          <span className="max-w-[340px] truncate font-medium text-slate-800" title={folder.name}>{folder.name}</span>
                        </button>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-xs text-slate-400">文件夹</td>
                    <td className="px-4 py-3.5 text-xs text-slate-400">—</td>
                    <td className="px-4 py-3.5 text-xs whitespace-nowrap text-slate-400">{formatDateTime(folder.deletedAt || folder.createdAt)}</td>
                    <td className="px-5 py-3.5">
                      <div className="flex flex-nowrap items-center justify-end gap-1.5">
                        {trash ? (
                          <>
                            <Button variant="outline" size="sm" disabled={busyKey === 'folder-' + folder.id} onClick={() => void restoreFolder(folder)}><RotateCcw size={13} />恢复</Button>
                            <Button variant="danger" size="sm" disabled={busyKey === 'folder-' + folder.id} onClick={() => void purgeFolder(folder)}><Trash2 size={13} />彻底删除</Button>
                          </>
                        ) : (
                          <>
                            <Button variant="outline" size="sm" onClick={() => setTrail((prev) => [...prev, { id: folder.id, name: folder.name }])}>进入</Button>
                            {canManageDrive ? (
                              <>
                                <Button variant="ghost" size="sm" onClick={() => void renameFolder(folder)}><Pencil size={13} />重命名</Button>
                                <Button variant="ghost" size="sm" onClick={() => void openMove({ kind: 'folder', id: folder.id, name: folder.name, current: folder.parentId })}><MoveRight size={13} />移动</Button>
                                <Button variant="danger" size="sm" disabled={busyKey === 'folder-' + folder.id} onClick={() => void removeFolder(folder)}><Trash2 size={13} />删除</Button>
                              </>
                            ) : null}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {files.map((file) => (
                  <tr key={file.id} className={cn('transition-colors hover:bg-slate-50/60', selected.includes(file.id) && 'bg-blue-50/40')}>
                    {!trash ? (
                      <td className="px-4 py-3">
                        <input type="checkbox" aria-label={'选择 ' + file.name} className="h-3.5 w-3.5 accent-blue-600" checked={selected.includes(file.id)} onChange={() => toggleSelect(file.id)} />
                      </td>
                    ) : null}
                    <td className="px-4 py-3.5">
                      <div className="flex items-center gap-2.5">
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-blue-50 text-blue-600">{fileThumb(file)}</span>
                        <span className="max-w-[340px] truncate font-medium text-slate-800" title={file.name}>{file.name}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3.5 text-xs whitespace-nowrap tabular-nums text-slate-500">{formatSize(file.sizeBytes)}</td>
                    <td className="px-4 py-3.5 text-xs whitespace-nowrap text-slate-500">{file.uploadedByName}</td>
                    <td className="px-4 py-3.5 text-xs whitespace-nowrap text-slate-400">{formatDateTime(file.deletedAt || file.createdAt)}</td>
                    <td className="px-5 py-3.5">
                      <div className="flex flex-nowrap items-center justify-end gap-1.5">
                        {trash ? (
                          <>
                            <Button variant="outline" size="sm" disabled={busyKey === 'file-' + file.id} onClick={() => void restoreFile(file)}><RotateCcw size={13} />恢复</Button>
                            <Button variant="danger" size="sm" disabled={busyKey === 'file-' + file.id} onClick={() => void purgeFile(file)}><Trash2 size={13} />彻底删除</Button>
                          </>
                        ) : (
                          <>
                            {previewable(file) ? <Button variant="ghost" size="sm" onClick={() => setPreview(file)}><Eye size={13} />预览</Button> : null}
                            <a href={'/api/drive/files/' + file.id + '/download'} className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50"><Download size={13} />下载</a>
                            {canManageDrive ? (
                              <>
                                <Button variant="ghost" size="sm" onClick={() => void renameFile(file)}><Pencil size={13} />重命名</Button>
                                <Button variant="ghost" size="sm" onClick={() => void openMove({ kind: 'file', id: file.id, name: file.name, current: file.folderId })}><MoveRight size={13} />移动</Button>
                                <Button variant="danger" size="sm" disabled={busyKey === 'file-' + file.id} onClick={() => void removeFile(file)}>{busyKey === 'file-' + file.id ? <Spinner /> : <Trash2 size={13} />}删除</Button>
                              </>
                            ) : null}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {folders.map((folder) => (
            <div key={'gd' + folder.id} className="group overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl transition hover:-translate-y-0.5 hover:shadow-md">
              <button type="button" disabled={trash} onClick={() => setTrail((prev) => [...prev, { id: folder.id, name: folder.name }])} className="flex h-32 w-full items-center justify-center bg-gradient-to-br from-amber-50 to-orange-50 text-amber-500 disabled:cursor-default">
                <FolderOpen size={38} />
              </button>
              <div className="p-3.5">
                <div className="truncate text-[13px] font-semibold text-slate-800" title={folder.name}>{folder.name}</div>
                <div className="mt-0.5 text-[11px] text-slate-400">文件夹 · {formatDateTime(folder.deletedAt || folder.createdAt)}</div>
                <div className="mt-2.5 flex flex-wrap items-center gap-1">
                  {trash ? (
                    <>
                      <Button variant="outline" size="sm" disabled={busyKey === 'folder-' + folder.id} onClick={() => void restoreFolder(folder)}><RotateCcw size={13} />恢复</Button>
                      <Button variant="danger" size="sm" disabled={busyKey === 'folder-' + folder.id} onClick={() => void purgeFolder(folder)}><Trash2 size={13} />彻底删除</Button>
                    </>
                  ) : (
                    <>
                      <Button variant="outline" size="sm" onClick={() => setTrail((prev) => [...prev, { id: folder.id, name: folder.name }])}>进入</Button>
                      {canManageDrive ? (
                        <>
                          <Button variant="ghost" size="sm" aria-label="重命名" title="重命名" onClick={() => void renameFolder(folder)}><Pencil size={13} /></Button>
                          <Button variant="ghost" size="sm" aria-label="移动" title="移动" onClick={() => void openMove({ kind: 'folder', id: folder.id, name: folder.name, current: folder.parentId })}><MoveRight size={13} /></Button>
                          <Button variant="danger" size="sm" aria-label="删除" title="删除" disabled={busyKey === 'folder-' + folder.id} onClick={() => void removeFolder(folder)}><Trash2 size={13} /></Button>
                        </>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            </div>
          ))}
          {files.map((file) => (
            <div key={'gf' + file.id} className={cn('group overflow-hidden rounded-2xl border bg-white/90 shadow-sm backdrop-blur-xl transition hover:-translate-y-0.5 hover:shadow-md', selected.includes(file.id) ? 'border-blue-300 ring-2 ring-blue-100' : 'border-white/70')}>
              <div className="relative flex h-32 items-center justify-center overflow-hidden bg-slate-50">
                {!trash ? (
                  <label className="absolute left-2 top-2 z-10 flex h-6 w-6 cursor-pointer items-center justify-center rounded-md bg-white/90 shadow-sm ring-1 ring-slate-200">
                    <input type="checkbox" aria-label={'选择 ' + file.name} className="h-3.5 w-3.5 accent-blue-600" checked={selected.includes(file.id)} onChange={() => toggleSelect(file.id)} />
                  </label>
                ) : null}
                {previewable(file) ? (
                  <button type="button" onClick={() => setPreview(file)} className="flex h-full w-full items-center justify-center" title="点击预览">
                    {fileThumb(file)}
                  </button>
                ) : (
                  <div className="flex h-full w-full items-center justify-center">{fileThumb(file)}</div>
                )}
              </div>
              <div className="p-3.5">
                <div className="truncate text-[13px] font-semibold text-slate-800" title={file.name}>{file.name}</div>
                <div className="mt-0.5 truncate text-[11px] text-slate-400">{formatSize(file.sizeBytes)} · {file.uploadedByName} · {formatDateTime(file.deletedAt || file.createdAt)}</div>
                <div className="mt-2.5 flex flex-wrap items-center gap-1">
                  {trash ? (
                    <>
                      <Button variant="outline" size="sm" disabled={busyKey === 'file-' + file.id} onClick={() => void restoreFile(file)}><RotateCcw size={13} />恢复</Button>
                      <Button variant="danger" size="sm" disabled={busyKey === 'file-' + file.id} onClick={() => void purgeFile(file)}><Trash2 size={13} />彻底删除</Button>
                    </>
                  ) : (
                    <>
                      {previewable(file) ? <Button variant="ghost" size="sm" onClick={() => setPreview(file)}><Eye size={13} />预览</Button> : null}
                      <a href={'/api/drive/files/' + file.id + '/download'} className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-slate-600 hover:bg-slate-100"><Download size={13} />下载</a>
                      {canManageDrive ? (
                        <>
                          <Button variant="ghost" size="sm" aria-label="重命名" title="重命名" onClick={() => void renameFile(file)}><Pencil size={13} /></Button>
                          <Button variant="ghost" size="sm" aria-label="移动" title="移动" onClick={() => void openMove({ kind: 'file', id: file.id, name: file.name, current: file.folderId })}><MoveRight size={13} /></Button>
                          <Button variant="danger" size="sm" aria-label="删除" title="删除" disabled={busyKey === 'file-' + file.id} onClick={() => void removeFile(file)}><Trash2 size={13} /></Button>
                        </>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <Modal open={preview !== null} onClose={() => setPreview(null)} title={preview ? '预览：' + preview.name : ''} size="3xl"
        footer={<>
          {preview ? <a href={'/api/drive/files/' + preview.id + '/download'} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 hover:bg-slate-50"><Download size={15} />下载原文件</a> : null}
          <Button onClick={() => setPreview(null)}><X size={15} />关闭</Button>
        </>}>
        {preview ? (
          /^image\//i.test(preview.mimeType) ? (
            <div className="flex max-h-[72vh] items-center justify-center overflow-auto rounded-xl bg-slate-100 p-4"><img src={'/api/drive/files/' + preview.id + '/preview'} alt={preview.name} className="max-h-[68vh] max-w-full object-contain" /></div>
          ) : /^video\//i.test(preview.mimeType) ? (
            <div className="flex max-h-[72vh] items-center justify-center overflow-hidden rounded-xl bg-black"><video src={'/api/drive/files/' + preview.id + '/preview'} controls playsInline className="max-h-[72vh] w-full" /></div>
          ) : preview.mimeType === 'application/pdf' ? (
            <iframe title={preview.name} src={'/api/drive/files/' + preview.id + '/preview'} className="h-[72vh] w-full rounded-xl border border-slate-200 bg-white" />
          ) : (
            <pre className="max-h-[72vh] overflow-auto whitespace-pre-wrap break-words rounded-xl bg-slate-50 p-4 text-xs leading-6 text-slate-700">{previewText === null ? '加载中…' : previewText}</pre>
          )
        ) : null}
      </Modal>

      <Modal open={moveTarget !== null} onClose={() => setMoveTarget(null)} title={moveTarget ? '移动「' + moveTarget.name + '」' : ''} size="md"
        footer={<>
          <Button variant="outline" onClick={() => setMoveTarget(null)}>取消</Button>
          <Button onClick={() => void confirmMove()}>确认移动</Button>
        </>}>
        <div className="space-y-3">
          <div className="text-xs text-slate-500">选择目标文件夹（仅限当前{spaceLabel}）</div>
          <Select value={moveTo} onChange={(e) => setMoveTo(e.target.value)}>
            <option value="root">{spaceLabel} / 根目录</option>
            {moveCandidates.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </Select>
          <p className="text-[11px] leading-5 text-slate-400">不能把文件夹移动到自身或其子文件夹下。</p>
        </div>
      </Modal>
    </div>
  );
}

