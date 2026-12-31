import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Archive, Bot, Download, MessageSquare, Paperclip, Pin, Plus, RotateCcw, Send, Settings, Star, Trash2, Undo2, UserPlus, X } from 'lucide-react';
import { Badge, Button, EmptyState, Field, Input, LoadingBlock, Modal, PageHeader, Spinner, Textarea, cn } from '../components/ui';
import { useToast } from '../components/Toast';
import { ApiError, api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime } from '../lib/format';
import { AiCopilot, type CopilotMode } from '../components/inbox/AiCopilot';
import { AiWriteMenu } from '../components/inbox/AiWriteMenu';
import { AudioAttachmentBubble, AudioUploadButton, type InboxAudioAttachment } from '../components/inbox/AudioBubble';
import { NotesPanel } from '../components/inbox/NotesPanel';
import { DraftTranslateControls, TranslationActions } from '../components/inbox/TranslationMenu';
import { FxWidget } from '../components/inbox/FxWidget';
import { WaTemplatePanel } from '../components/inbox/WaTemplatePanel';
import { streamSseGet } from '../lib/sse';

interface Conversation {
  id: number; channel: string; externalId: string; subject: string; contactName: string; companyName: string; country: string;
  email: string; phone: string; lastMessagePreview: string; status: 'open' | 'archived'; ownerId: number | null; ownerName: string | null;
  customerId: number | null; customerName: string | null; unreadCount: number; lastMessageAt: string; createdAt: string;
  internalNote: string; replyLang: string | null; replyLangLocked: boolean;
  spamState: 'normal' | 'pending' | 'spam'; labels: string[]; pinned: boolean; starred: boolean;
  waWindow?: { state: 'open' | 'expiring' | 'expired'; expiresAt: string | null; remainingMs: number; remainingHours: number };
}
interface Message {
  id: number; direction: 'inbound' | 'outbound'; channel: string; senderName: string; content: string; createdAt: string;
  lang: string | null; translationText: string | null; translationLang: string | null; translationLocked: boolean;
  attachments?: { name: string; mimeType: string; sizeBytes: number; attachmentId?: number; kind?: string }[];
  deliveryStatus?: string; deliveryError?: string; externalMessageId?: string;
}
interface ReplyTemplate { id: number; name: string; content: string; ownerId: number | null; shared: boolean }
type Filter = 'unassigned' | 'mine' | 'all' | 'archived';
type ReviewFilter = 'normal' | 'pending' | 'spam';
interface DetailData {
  conversation: Conversation; messages: Message[]; attachments?: InboxAudioAttachment[];
  customer: { id: number; name: string; country: string; stage: string } | null;
  whatsappEnabled?: boolean;
}

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'unassigned', label: '未分配公海' }, { id: 'mine', label: '我的会话' }, { id: 'all', label: '全部' }, { id: 'archived', label: '已归档' },
];
const REVIEW_FILTERS: { id: ReviewFilter; label: string }[] = [
  { id: 'normal', label: '正常' }, { id: 'pending', label: '待审' }, { id: 'spam', label: '垃圾' },
];
const MAX_REPLY_FILE_BYTES = 12 * 1024 * 1024;

function waWindowText(win: NonNullable<Conversation['waWindow']>): string {
  if (win.state === 'expired') return '24h 窗口已过期';
  const ms = Math.max(0, win.remainingMs ?? 0);
  const totalMinutes = Math.ceil(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return win.state === 'expiring' ? '即将到期 · 剩余 ' + (hours > 0 ? hours + 'h ' : '') + minutes + 'm' : '窗口开放 · 剩余 ' + hours + 'h';
}

function waWindowTone(win: NonNullable<Conversation['waWindow']>): 'green' | 'amber' | 'red' {
  return win.state === 'open' ? 'green' : win.state === 'expiring' ? 'amber' : 'red';
}

export default function Inbox() {
  const { can, user } = useAuth();
  const canView = can('customers.view');
  const canEdit = can('customers.edit');
  const toast = useToast();
  const [filter, setFilter] = useState<Filter>('all');
  const [review, setReview] = useState<ReviewFilter>('normal');
  const [waWindowOnly, setWaWindowOnly] = useState(false);
  const [whatsappEnabled, setWhatsappEnabled] = useState(false);
  const [forceTemplateMode, setForceTemplateMode] = useState(false);
  const [showWaTemplates, setShowWaTemplates] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [counts, setCounts] = useState<Record<Filter, number>>({ unassigned: 0, mine: 0, all: 0, archived: 0 });
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<DetailData | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [reply, setReply] = useState('');
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [templates, setTemplates] = useState<ReplyTemplate[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [tplOpen, setTplOpen] = useState(false);
  const [tplForm, setTplForm] = useState({ name: '', content: '', shared: false });
  const [emailConfigured, setEmailConfigured] = useState<boolean | null>(null);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const [copilotMode, setCopilotMode] = useState<CopilotMode>(() => {
    try { return window.localStorage.getItem('qw.aiCopilotMode') === 'floating' ? 'floating' : 'dock'; } catch { return 'dock'; }
  });
  const [pendingNoteSync, setPendingNoteSync] = useState<{ id: number; text: string } | null>(null);
  const [labelsDraft, setLabelsDraft] = useState('');
  const [driveOpen, setDriveOpen] = useState(false);
  const [driveFiles, setDriveFiles] = useState<{ id: number; name: string; sizeBytes: number; mimeType: string }[]>([]);
  const [driveLoading, setDriveLoading] = useState(false);
  const [productOpen, setProductOpen] = useState(false);
  const [productChoices, setProductChoices] = useState<{ id: number; sku: string; nameZh: string; nameEn: string }[]>([]);
  const [productIds, setProductIds] = useState<number[]>([]);
  const [inserting, setInserting] = useState(false);

  const selectedIdRef = useRef<number | null>(selectedId);
  selectedIdRef.current = selectedId;
  const filtersRef = useRef({ filter, keyword, review, waWindowOnly });
  filtersRef.current = { filter, keyword, review, waWindowOnly };

  const loadList = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const current = filtersRef.current;
      const params = new URLSearchParams({ filter: current.filter, review: current.review });
      if (current.keyword.trim()) params.set('search', current.keyword.trim());
      if (current.waWindowOnly) params.set('waWindow', 'expiring');
      const res = await api<{ conversations: Conversation[]; counts: Record<Filter, number>; whatsappEnabled?: boolean }>('/api/inbox/conversations?' + params.toString());
      setConversations(res.conversations);
      setCounts(res.counts);
      setWhatsappEnabled(Boolean(res.whatsappEnabled));
      setSelectedId((prev) => (prev && res.conversations.some((c) => c.id === prev) ? prev : res.conversations[0]?.id ?? null));
    } catch (err) { toast.error(errorMessage(err)); } finally { setLoading(false); }
  };

  useEffect(() => { if (canView) void loadList(); }, [filter, keyword, review, waWindowOnly]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!selectedId) { setDetail(null); setPendingNoteSync(null); return; }
    let alive = true;
    setDetailLoading(true);
    setPendingNoteSync(null);
    setForceTemplateMode(false);
    setShowWaTemplates(false);
    api<DetailData>('/api/inbox/conversations/' + selectedId)
      .then((res) => { if (alive) { setDetail(res); if (typeof res.whatsappEnabled === 'boolean') setWhatsappEnabled(res.whatsappEnabled); setReply(''); setPendingFiles([]); setLabelsDraft((res.conversation.labels ?? []).join(', ')); setDetailLoading(false); setConversations((prev) => prev.map((c) => (c.id === selectedId ? { ...c, unreadCount: 0 } : c))); } })
      .catch((err) => { if (alive) { toast.error(errorMessage(err)); setDetailLoading(false); } });
    return () => { alive = false; };
  }, [selectedId, toast]);

  useEffect(() => {
    if (!canView) return;
    api<{ templates: ReplyTemplate[] }>('/api/inbox/templates').then((r) => setTemplates(r.templates)).catch(() => undefined);
    api<{ config: { configured: boolean } }>('/api/me/email').then((r) => setEmailConfigured(r.config.configured)).catch(() => setEmailConfigured(false));
  }, [canView]);

  const refreshDetail = async (): Promise<void> => {
    const targetId = selectedIdRef.current;
    if (!targetId) return;
    try {
      const res = await api<DetailData>('/api/inbox/conversations/' + targetId);
      setDetail(res);
      if (typeof res.whatsappEnabled === 'boolean') setWhatsappEnabled(res.whatsappEnabled);
    } catch { /* silent polling */ }
  };

  const refreshAll = async () => {
    await loadList(true);
    await refreshDetail();
  };

  // 全局 SSE 实时事件流：仅驱动静默刷新，不直接渲染事件载荷；会话切换不重连。
  useEffect(() => {
    if (!canView || !user?.id) return;
    let stopped = false;
    let controller: AbortController | null = null;
    let backoff = 1000;
    const run = async () => {
      while (!stopped) {
        controller = new AbortController();
        try {
          await streamSseGet('/api/v1/events/stream', {
            signal: controller.signal,
            onEvent: (event) => {
              backoff = 1000;
              if (event.event === 'inquiry_new' || event.event === 'message_new') {
                void loadList(true);
                if (selectedIdRef.current) void refreshDetail();
              } else if (event.event === 'transcript_done') {
                if (selectedIdRef.current) void refreshDetail();
              } else if (event.event === 'share_hot') {
                toast.info('短链热度提醒：' + String(event.data?.label ?? '有新的高意向访问'));
              }
            },
          });
        } catch {
          // 断线/未授权进入退避重连，不向控制台抛错
        }
        if (stopped) break;
        await new Promise((resolve) => window.setTimeout(resolve, backoff));
        backoff = Math.min(30_000, backoff * 2);
      }
    };
    void run();
    return () => { stopped = true; controller?.abort(); };
  }, [canView, user?.id, toast]); // eslint-disable-line react-hooks/exhaustive-deps

  const replaceConversation = (patch: Partial<Conversation>) => {
    setDetail((prev) => (prev ? { ...prev, conversation: { ...prev.conversation, ...patch } } : prev));
    setConversations((prev) => prev.map((c) => (c.id === selectedId ? { ...c, ...patch } : c)));
  };

  const patchMessage = (messageId: number, patch: Partial<Message>) => {
    setDetail((prev) => (prev ? { ...prev, messages: prev.messages.map((m) => (m.id === messageId ? { ...m, ...patch } : m)) } : prev));
  };

  const changeCopilotMode = (next: CopilotMode) => {
    setCopilotMode(next);
    try { window.localStorage.setItem('qw.aiCopilotMode', next); } catch { /* ignore */ }
  };

  const claim = async () => {
    if (!detail) return;
    setBusy('claim');
    try { await api('/api/inbox/conversations/' + detail.conversation.id + '/claim', { method: 'POST' }); toast.success('已认领会话'); await refreshAll(); }
    catch (err) { toast.error(errorMessage(err)); await loadList(true); } finally { setBusy(null); }
  };

  const sendReply = async () => {
    if (!detail || !reply.trim()) return;
    const isWhatsapp = detail.conversation.channel === 'whatsapp';
    if (isWhatsapp && detail.conversation.waWindow?.state === 'expired') {
      setForceTemplateMode(true); setShowWaTemplates(true);
      toast.error('WhatsApp 24 小时服务窗口已过期，请先发送审核模板消息');
      return;
    }
    const totalSize = pendingFiles.reduce((sum, file) => sum + file.size, 0);
    if (isWhatsapp) {
      if (pendingFiles.length > 1) { toast.error('WhatsApp 单条消息仅支持一个媒体附件'); return; }
      const file = pendingFiles[0];
      if (file) {
        const limit = file.type.startsWith('image/') ? 5 * 1024 * 1024 : 16 * 1024 * 1024;
        if (file.size > limit) { toast.error(file.type.startsWith('image/') ? 'WhatsApp 图片不能超过 5MB' : 'WhatsApp 音频 / 视频 / 文档不能超过 16MB'); return; }
      }
    } else {
      if (pendingFiles.some((file) => file.size > MAX_REPLY_FILE_BYTES)) { toast.error('单个附件不能超过 12MB'); return; }
      if (totalSize > MAX_REPLY_FILE_BYTES) { toast.error('附件总大小不能超过 12MB'); return; }
    }
    setSending(true);
    try {
      let body: unknown;
      if (pendingFiles.length > 0) {
        const form = new FormData();
        form.append('content', reply.trim());
        form.append('sendEmail', String(Boolean(detail.conversation.email)));
        for (const file of pendingFiles) form.append('files', file, file.name);
        body = form;
      } else {
        body = { content: reply.trim(), sendEmail: Boolean(detail.conversation.email) };
      }
      const res = await api<{ delivered: boolean; message?: { deliveryStatus?: string } }>('/api/inbox/conversations/' + detail.conversation.id + '/messages', { method: 'POST', body });
      setReply('');
      setPendingFiles([]);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (isWhatsapp) {
        if (res.delivered) toast.success('WhatsApp 消息已发送');
        else if (res.message?.deliveryStatus === 'unknown') toast.info('发送结果待确认，请勿盲目重发，稍候回执同步');
        else toast.error('WhatsApp 发送失败，可在消息上人工重试');
      } else {
        toast.success(res.delivered ? '邮件已通过你的邮箱发送，并记录到会话' : '回复已记录到会话');
      }
      await refreshAll();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'WHATSAPP_WINDOW_EXPIRED') {
        setForceTemplateMode(true); setShowWaTemplates(true);
        replaceConversation({ waWindow: { state: 'expired', expiresAt: null, remainingMs: 0, remainingHours: 0 } });
      }
      toast.error(errorMessage(err));
    } finally { setSending(false); }
  };

  const pickFiles = (incoming: FileList | null) => {
    if (!incoming || incoming.length === 0) return;
    const files = Array.from(incoming);
    if (detail?.conversation.channel === 'whatsapp') {
      if (files.length > 1) { toast.error('WhatsApp 单条消息仅支持一个媒体附件'); if (fileInputRef.current) fileInputRef.current.value = ''; return; }
      const file = files[0]!;
      const isImage = file.type.startsWith('image/');
      const limit = isImage ? 5 * 1024 * 1024 : 16 * 1024 * 1024;
      if (file.size > limit) { toast.error(isImage ? 'WhatsApp 图片不能超过 5MB' : 'WhatsApp 音频 / 视频 / 文档不能超过 16MB'); if (fileInputRef.current) fileInputRef.current.value = ''; return; }
      if (file.type && !isImage && !/^(audio|video)\//.test(file.type) && !/pdf|msword|officedocument|zip|plain|csv/.test(file.type)) { toast.error('仅支持图片、PDF、Office 文档、音频或视频'); if (fileInputRef.current) fileInputRef.current.value = ''; return; }
      setPendingFiles(files);
      return;
    }
    if (files.some((file) => file.size > MAX_REPLY_FILE_BYTES)) { toast.error('单个附件不能超过 12MB'); if (fileInputRef.current) fileInputRef.current.value = ''; return; }
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_REPLY_FILE_BYTES) { toast.error('附件总大小不能超过 12MB'); if (fileInputRef.current) fileInputRef.current.value = ''; return; }
    setPendingFiles(files);
  };

  const downloadAttachment = async (messageId: number, index: number, attachment: { name: string; attachmentId?: number }) => {
    try {
      const url = attachment.attachmentId ? '/api/inbox/attachments/' + attachment.attachmentId + '/file' : '/api/inbox/messages/' + messageId + '/attachments/' + index;
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) throw new Error('附件下载失败（' + res.status + '）');
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl; anchor.download = attachment.name || 'attachment'; document.body.appendChild(anchor); anchor.click(); anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const resendMessage = async (messageId: number) => {
    try {
      const res = await api<{ delivered?: boolean }>('/api/inbox/messages/' + messageId + '/resend', { method: 'POST' });
      toast.success(res.delivered === false ? '已重新提交，发送结果请查看状态' : '消息已重新发送');
      await refreshAll();
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const toggleFlag = async (key: 'pinned' | 'starred') => {
    if (!detail) return;
    const next = !detail.conversation[key];
    try {
      await api('/api/inbox/conversations/' + detail.conversation.id + '/flags', { method: 'PUT', body: { [key]: next } });
      replaceConversation({ [key]: next });
      await loadList(true);
      toast.success(key === 'pinned' ? (next ? '已置顶会话' : '已取消置顶') : (next ? '已加星标' : '已取消星标'));
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const saveMeta = async (patch: { labels?: string[]; spamState?: ReviewFilter }) => {
    if (!detail) return;
    setBusy('meta');
    try {
      const res = await api<{ labels: string[]; spamState: ReviewFilter }>('/api/inbox/conversations/' + detail.conversation.id + '/meta', { method: 'PUT', body: patch });
      replaceConversation({ labels: res.labels, spamState: res.spamState });
      setLabelsDraft(res.labels.join(', '));
      await loadList(true);
      toast.success('会话信息已更新');
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusy(null); }
  };

  const saveLabels = () => {
    const labels = [...new Set(labelsDraft.split(/[,，\n]+/).map((v) => v.trim()).filter(Boolean))];
    if (labels.length > 10) { toast.error('最多 10 个标签'); return; }
    if (labels.some((label) => label.length > 20)) { toast.error('单个标签不能超过 20 字'); return; }
    void saveMeta({ labels });
  };

  const releaseConversation = async () => {
    if (!detail) return;
    if (!window.confirm('确定将「' + (detail.conversation.companyName || detail.conversation.contactName || '该会话') + '」退回公海吗？归属人将被清空并记录审计。')) return;
    setBusy('release');
    try {
      await api('/api/inbox/conversations/' + detail.conversation.id + '/release', { method: 'POST' });
      toast.success('会话已退回公海');
      await refreshAll();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusy(null); }
  };

  const openDriveLinks = async () => {
    setDriveOpen(true); setDriveLoading(true);
    try { const res = await api<{ files: { id: number; name: string; sizeBytes: number; mimeType: string }[] }>('/api/inbox/drive-links'); setDriveFiles(res.files); }
    catch (err) { toast.error(errorMessage(err)); setDriveOpen(false); } finally { setDriveLoading(false); }
  };

  const insertDriveLink = async (file: { id: number; name: string }) => {
    setInserting(true);
    try {
      const res = await api<{ shareLink: { path: string; token: string } }>('/api/share-links', { method: 'POST', body: { docType: 'drive_asset', docId: file.id } });
      const url = window.location.origin + res.shareLink.path;
      setReply((prev) => (prev.trim() ? prev.trimEnd() + '\n' : '') + file.name + '：' + url);
      setDriveOpen(false);
      toast.success('已插入云盘文件受控短链');
    } catch (err) { toast.error(errorMessage(err)); } finally { setInserting(false); }
  };

  const openProductCards = async () => {
    setProductOpen(true); setProductIds([]);
    try {
      const res = await api<{ products: { id: number; sku: string; nameZh: string; nameEn: string }[] }>('/api/products');
      setProductChoices(res.products);
    } catch (err) { toast.error(errorMessage(err)); setProductOpen(false); }
  };

  const toggleProductChoice = (id: number) => {
    setProductIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= 5 ? (toast.error('最多选择 5 款产品'), prev) : [...prev, id]);
  };

  const insertProductCards = async () => {
    if (productIds.length === 0) { toast.error('请先选择产品'); return; }
    setInserting(true);
    try {
      const res = await api<{ markdown: string }>('/api/inbox/product-cards?ids=' + productIds.join(','));
      setReply((prev) => (prev.trim() ? prev.trimEnd() + '\n\n' : '') + res.markdown);
      setProductOpen(false);
      toast.success('已插入产品卡片（仅公开字段，零价格）');
    } catch (err) { toast.error(errorMessage(err)); } finally { setInserting(false); }
  };

  const setStatus = async (status: 'open' | 'archived') => {
    if (!detail) return;
    setBusy('status');
    try {
      await api('/api/inbox/conversations/' + detail.conversation.id + '/status', { method: 'POST', body: { status } });
      toast.success(status === 'archived' ? '会话已归档' : '会话已重新打开');
      await loadList(true);
      if (status === 'archived' && filter !== 'archived' && filter !== 'all') setSelectedId(null);
      else await refreshAll();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusy(null); }
  };

  const convert = async () => {
    if (!detail) return;
    setBusy('convert');
    try {
      const res = await api<{ created?: boolean; linked?: boolean; customer: { id: number; name: string } }>('/api/inbox/conversations/' + detail.conversation.id + '/convert', { method: 'POST', body: {} });
      toast.success(res.created ? '已转入 CRM 并新建客户' : '已关联已有客户');
      await refreshAll();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusy(null); }
  };

  const openTemplates = async () => {
    try { const r = await api<{ templates: ReplyTemplate[] }>('/api/inbox/templates'); setTemplates(r.templates); setTplOpen(true); }
    catch (err) { toast.error(errorMessage(err)); }
  };
  const createTemplate = async () => {
    if (!tplForm.name.trim() || !tplForm.content.trim()) { toast.error('请填写模板名称和内容'); return; }
    try {
      await api('/api/inbox/templates', { method: 'POST', body: { name: tplForm.name.trim(), content: tplForm.content.trim(), shared: tplForm.shared } });
      setTplForm({ name: '', content: '', shared: false });
      const r = await api<{ templates: ReplyTemplate[] }>('/api/inbox/templates'); setTemplates(r.templates);
      toast.success('快捷回复模板已保存');
    } catch (err) { toast.error(errorMessage(err)); }
  };
  const removeTemplate = async (t: ReplyTemplate) => {
    if (!window.confirm('删除回复模板「' + t.name + '」？')) return;
    try { await api('/api/inbox/templates/' + t.id, { method: 'DELETE' }); setTemplates((prev) => prev.filter((x) => x.id !== t.id)); toast.success('模板已删除'); }
    catch (err) { toast.error(errorMessage(err)); }
  };

  const applyTemplate = (id: string) => {
    setTemplateId(id);
    const t = templates.find((x) => String(x.id) === id);
    if (t) setReply((prev) => (prev ? prev + '\n' + t.content : t.content));
  };

  const activeConv = detail?.conversation ?? null;
  const canReply = canEdit && activeConv && activeConv.ownerId === user?.id && activeConv.status === 'open';
  const isWhatsappConv = activeConv?.channel === 'whatsapp';
  const waWindowExpired = isWhatsappConv && (activeConv?.waWindow?.state === 'expired' || forceTemplateMode);
  const showTemplatePanel = Boolean(canReply && isWhatsappConv && whatsappEnabled && (waWindowExpired || showWaTemplates));
  const showFreeComposer = Boolean(canReply && !showTemplatePanel);
  const sorted = useMemo(() => conversations, [conversations]);
  const dockOpen = copilotOpen && copilotMode === 'dock' && selectedId !== null;
  const floatingOpen = copilotOpen && copilotMode === 'floating' && selectedId !== null;

  if (!canView) {
    return <div className="space-y-6"><PageHeader eyebrow="客户沟通" title="消息中心" description="统一管理独立站询盘与客户会话。" /><div className="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4 text-sm text-amber-800">当前角色没有查看消息中心的权限（customers.view）。</div></div>;
  }

  return (
    <div className="space-y-4">
      <PageHeader eyebrow="客户沟通" title="消息中心" description="独立站表单询盘先进入未分配公海，认领后在会话中跟进并转入 CRM；支持 AI 助手、双向翻译、写作、需求提取、语音转写与快捷回复模板。"
        actions={can('settings.manage') ? <Link to="/settings" className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50"><Settings size={15} />独立站站点管理</Link> : undefined} />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1 rounded-xl border border-white/70 bg-white/80 p-1 shadow-sm backdrop-blur-xl">
            {FILTERS.map((f) => (
              <button key={f.id} type="button" onClick={() => setFilter(f.id)} className={cn('inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-xs font-medium transition', filter === f.id ? 'bg-white text-blue-700 shadow-sm ring-1 ring-slate-200/80' : 'text-slate-500 hover:text-slate-800')}>
                {f.label}<span className={cn('rounded-full px-1.5 py-0.5 text-[10px] tabular-nums', filter === f.id ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-500')}>{counts[f.id]}</span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1 rounded-xl border border-white/70 bg-white/80 p-1 shadow-sm backdrop-blur-xl">
            {REVIEW_FILTERS.map((item) => (
              <button key={item.id} type="button" onClick={() => setReview(item.id)} className={cn('rounded-lg px-3 py-1.5 text-xs font-medium transition', review === item.id ? 'bg-white text-blue-700 shadow-sm ring-1 ring-slate-200/80' : 'text-slate-500 hover:text-slate-800')}>
                {item.id === 'pending' ? '待审' : item.id === 'spam' ? '垃圾' : '正常'}
              </button>
            ))}
          </div>
          <button type="button" onClick={() => setWaWindowOnly((prev) => !prev)} className={cn('rounded-xl border px-3.5 py-2 text-xs font-medium shadow-sm transition', waWindowOnly ? 'border-amber-300 bg-amber-50 text-amber-800' : 'border-white/70 bg-white/80 text-slate-500 hover:text-slate-800')}>
            24h 即将到期
          </button>
        </div>
        <Input className="w-[280px] bg-white/85" placeholder="搜索联系人 / 公司 / 邮箱 / 标签 / 备注" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
      </div>

      <div className={cn('grid gap-4', dockOpen ? 'xl:grid-cols-[200px_minmax(0,1fr)_310px]' : 'xl:grid-cols-[340px_minmax(0,1fr)]')}>
        <section className="flex max-h-[calc(100vh-210px)] min-h-[520px] flex-col overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          {loading ? <LoadingBlock label="加载会话…" /> : sorted.length === 0 ? <div className="p-6"><EmptyState title="暂无会话" description={filter === 'unassigned' ? '目前没有未分配的新询盘。' : '独立站提交询盘或切换筛选后再试。'} /></div> : (
            <div className="flex-1 divide-y divide-slate-100 overflow-y-auto">
              {sorted.map((c) => (
                <button key={c.id} type="button" onClick={() => setSelectedId(c.id)} className={cn('block w-full px-4 py-3.5 text-left transition hover:bg-slate-50', selectedId === c.id && 'bg-blue-50/70')}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5"><span className="truncate text-sm font-semibold text-slate-800">{c.companyName || c.contactName || c.email || c.phone || '未知联系人'}</span>{c.unreadCount > 0 ? <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-semibold text-white">{c.unreadCount}</span> : null}</div>
                      <div className="mt-0.5 truncate text-[11px] text-slate-400">{c.contactName}{c.country ? ' · ' + c.country : ''} · {c.channel === 'website' ? '独立站' : c.channel === 'whatsapp' ? 'WhatsApp' : c.channel}</div>
                    </div>
                    <span className="shrink-0 text-[10px] text-slate-400">{formatDateTime(c.lastMessageAt).slice(5, 16)}</span>
                  </div>
                  <div className="mt-1.5 line-clamp-2 text-xs leading-5 text-slate-500">{c.subject ? '【' + c.subject + '】' : ''}{c.lastMessagePreview || '—'}</div>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {c.channel === 'whatsapp' ? <Badge tone="green">WhatsApp</Badge> : null}
                    {c.channel === 'whatsapp' && c.waWindow ? <Badge tone={waWindowTone(c.waWindow)}>{waWindowText(c.waWindow)}</Badge> : null}
                    {c.pinned ? <Badge tone="blue">置顶</Badge> : null}
                    {c.starred ? <Badge tone="amber">星标</Badge> : null}
                    {c.spamState === 'pending' ? <Badge tone="amber">待审</Badge> : c.spamState === 'spam' ? <Badge tone="red">垃圾</Badge> : null}
                    {c.ownerId === null ? <Badge tone="amber">公海待认领</Badge> : c.ownerId === user?.id ? <Badge tone="blue">我的会话</Badge> : <Badge tone="gray">{c.ownerName || '已认领'}</Badge>}
                    {c.customerId ? <Badge tone="green">已转 CRM</Badge> : null}
                    {c.status === 'archived' ? <Badge tone="gray">已归档</Badge> : null}
                    {(c.labels ?? []).map((label) => <span key={label} className="rounded-full bg-violet-50 px-2 py-0.5 text-[10px] text-violet-700">{label}</span>)}
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="flex max-h-[calc(100vh-210px)] min-h-[520px] min-w-0 flex-col overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          {!selectedId ? <div className="flex flex-1 items-center justify-center"><EmptyState title="选择左侧会话" description="查看买家的询盘内容、回复并转入 CRM。" /></div> : detailLoading && !detail ? <LoadingBlock label="加载会话…" /> : detail && activeConv ? (
            <div className="flex min-h-0 flex-1 flex-col xl:flex-row">
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2"><h2 className="text-base font-semibold text-slate-900">{activeConv.companyName || activeConv.contactName || activeConv.email || activeConv.phone}</h2><Badge tone={activeConv.channel === 'website' ? 'blue' : activeConv.channel === 'whatsapp' ? 'green' : 'violet'}>{activeConv.channel === 'website' ? '独立站询盘' : activeConv.channel === 'whatsapp' ? 'WhatsApp' : activeConv.channel}</Badge>{activeConv.channel === 'whatsapp' && activeConv.waWindow ? <Badge tone={waWindowTone(activeConv.waWindow)}>{waWindowText(activeConv.waWindow)}</Badge> : null}{activeConv.status === 'archived' ? <Badge tone="gray">已归档</Badge> : null}{activeConv.spamState === 'pending' ? <Badge tone="amber">待审</Badge> : activeConv.spamState === 'spam' ? <Badge tone="red">垃圾</Badge> : null}{activeConv.pinned ? <Badge tone="blue">已置顶</Badge> : null}{activeConv.starred ? <Badge tone="amber">已星标</Badge> : null}</div>
                    <div className="mt-1 text-xs text-slate-500">{activeConv.contactName || '—'}{activeConv.country ? ' · ' + activeConv.country : ''}{activeConv.email ? ' · ' + activeConv.email : ''}{activeConv.phone ? ' · ' + activeConv.phone : ''}</div>
                    <div className="mt-1 text-[11px] text-slate-400">{activeConv.ownerId === null ? '未分配公海' : '负责人：' + (activeConv.ownerName || '—')}{activeConv.subject ? ' · 主题：' + activeConv.subject : ''}</div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button variant={activeConv.pinned ? 'primary' : 'outline'} size="sm" onClick={() => void toggleFlag('pinned')} title={activeConv.pinned ? '取消置顶' : '置顶会话'}><Pin size={13} />{activeConv.pinned ? '取消置顶' : '置顶'}</Button>
                    <Button variant={activeConv.starred ? 'primary' : 'outline'} size="sm" onClick={() => void toggleFlag('starred')} title={activeConv.starred ? '取消星标' : '加星标'}><Star size={13} />{activeConv.starred ? '取消星标' : '星标'}</Button>
                    {canEdit && activeConv.ownerId !== null ? <Button variant="outline" size="sm" disabled={busy === 'release'} onClick={() => void releaseConversation()}><Undo2 size={13} />{busy === 'release' ? '处理中…' : '退回公海'}</Button> : null}
                    <Button variant={copilotOpen ? 'primary' : 'outline'} size="sm" onClick={() => setCopilotOpen((prev) => !prev)}><Bot size={13} />AI 助手</Button>
                    {canEdit && activeConv.ownerId === null ? <Button size="sm" disabled={busy === 'claim'} onClick={() => void claim()}>{busy === 'claim' ? <Spinner /> : <MessageSquare size={13} />}认领</Button> : null}
                    {canEdit && activeConv.customerId === null && activeConv.ownerId === user?.id ? <Button variant="outline" size="sm" disabled={busy === 'convert'} onClick={() => void convert()}><UserPlus size={13} />{busy === 'convert' ? '处理中…' : '转入 CRM'}</Button> : null}
                    {activeConv.customerId ? <a href="/customers" className="inline-flex h-8 items-center gap-1 rounded-lg bg-emerald-50 px-2.5 text-xs font-medium text-emerald-700 hover:bg-emerald-100">已关联客户：{activeConv.customerName || '#' + activeConv.customerId}</a> : null}
                    {canEdit && activeConv.status === 'open' ? <Button variant="ghost" size="sm" disabled={busy === 'status'} onClick={() => void setStatus('archived')}><Archive size={13} />归档</Button> : null}
                    {canEdit && activeConv.status === 'archived' ? <Button variant="ghost" size="sm" disabled={busy === 'status'} onClick={() => void setStatus('open')}><RotateCcw size={13} />重新打开</Button> : null}
                  </div>
                </div>
                <div className="min-h-0 flex-1 space-y-3 overflow-y-auto bg-slate-50/50 px-5 py-4">
                  {(detail.attachments ?? []).filter((attachment) => attachment.kind === 'audio').map((attachment) => <AudioAttachmentBubble key={attachment.id} attachment={attachment} onReload={() => void refreshDetail()} />)}
                  {detail.messages.length === 0 && (detail.attachments ?? []).length === 0 ? <div className="text-center text-xs text-slate-400">还没有消息记录。</div> : detail.messages.map((m) => (
                    <div key={m.id} className={cn('flex', m.direction === 'outbound' ? 'justify-end' : 'justify-start')}>
                      <div className={cn('max-w-[84%] rounded-2xl px-4 py-2.5 text-sm leading-6 shadow-sm', m.direction === 'outbound' ? 'bg-blue-600 text-white' : 'border border-slate-200 bg-white text-slate-800')}>
                        <div className={cn('mb-1 text-[10px]', m.direction === 'outbound' ? 'text-blue-100' : 'text-slate-400')}>{m.senderName || (m.direction === 'inbound' ? '买家' : '我们')} · {formatDateTime(m.createdAt)}</div>
                        <div className="whitespace-pre-wrap break-words">{m.content}</div>
                        {(m.attachments ?? []).length > 0 ? (
                          <div className="mt-2 flex flex-wrap items-start gap-1.5">
                            {(m.attachments ?? []).map((attachment, index) => (
                              attachment.kind === 'image' ? (
                                <button key={attachment.name + '-' + index} type="button" onClick={() => void downloadAttachment(m.id, index, attachment)} title={'下载图片 · ' + Math.ceil(attachment.sizeBytes / 1024) + ' KB'} className="block overflow-hidden rounded-lg border border-slate-200 bg-white">
                                  <img src={attachment.attachmentId ? '/api/inbox/attachments/' + attachment.attachmentId + '/file' : '/api/inbox/messages/' + m.id + '/attachments/' + index} alt={attachment.name} className="h-36 max-w-[220px] object-cover" />
                                </button>
                              ) : (
                                <button key={attachment.name + '-' + index} type="button" onClick={() => void downloadAttachment(m.id, index, attachment)}
                                  className={cn('inline-flex max-w-full items-center gap-1 rounded-lg px-2 py-1 text-[11px] transition', m.direction === 'outbound' ? 'bg-white/15 text-blue-50 hover:bg-white/25' : 'bg-slate-100 text-slate-600 hover:bg-slate-200')}
                                  title={'下载附件 · ' + Math.ceil(attachment.sizeBytes / 1024) + ' KB'}>
                                  <Download size={11} /><span className="truncate max-w-[180px]">{attachment.name}</span>
                                </button>
                              )
                            ))}
                          </div>
                        ) : null}
                        {m.direction === 'outbound' && m.channel === 'whatsapp' && m.deliveryStatus ? (
                          <div className={cn('mt-2 flex flex-wrap items-center gap-1.5 text-[10px]', m.direction === 'outbound' ? 'text-blue-100' : 'text-slate-400')}>
                            {m.deliveryStatus === 'queued' ? <span>提交中…</span> : null}
                            {m.deliveryStatus === 'sent' ? <span>已发送 ✓</span> : null}
                            {m.deliveryStatus === 'delivered' ? <span>已送达 ✓✓</span> : null}
                            {m.deliveryStatus === 'read' ? <span className="font-semibold text-sky-200">已读 ✓✓</span> : null}
                            {m.deliveryStatus === 'failed' ? <>
                              <span className="rounded bg-rose-100 px-1.5 py-0.5 font-medium text-rose-700">发送失败 · 可重试</span>
                              {m.deliveryError ? <span className="max-w-[180px] truncate" title={m.deliveryError}>{m.deliveryError}</span> : null}
                              <button type="button" onClick={() => void resendMessage(m.id)} className="rounded bg-white/90 px-1.5 py-0.5 font-medium text-rose-700 hover:bg-white">重试</button>
                            </> : null}
                            {m.deliveryStatus === 'unknown' ? <span className="rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800" title={m.deliveryError}>发送结果待确认 · 请勿盲目重发</span> : null}
                          </div>
                        ) : null}
                        {m.direction === 'inbound' ? <TranslationActions message={m} onUpdated={(patch) => patchMessage(m.id, patch)} /> : null}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="space-y-2.5 border-t border-slate-100 bg-white px-5 py-4">
                  {activeConv.ownerId === null ? <div className="rounded-lg bg-amber-50 px-3 py-2 text-[11px] text-amber-800">该询盘在未分配公海，请先点击右上角「认领」后再回复。</div> : activeConv.ownerId !== user?.id ? <div className="rounded-lg bg-slate-100 px-3 py-2 text-[11px] text-slate-500">该会话由 {activeConv.ownerName || '其他同事'} 负责，仅可查看。</div> : activeConv.status === 'archived' ? <div className="rounded-lg bg-slate-100 px-3 py-2 text-[11px] text-slate-500">会话已归档，重新打开后可以继续回复。</div> : null}
                  {canReply ? (
                    <>
                      {isWhatsappConv && waWindowExpired ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-[11px] leading-5 text-rose-800">
                          <span>WhatsApp 24 小时免费服务窗口已过期，自由文本/媒体发送已锁定；请发送 Meta 审核模板重开窗口。</span>
                          {!showTemplatePanel ? <Button size="sm" onClick={() => setShowWaTemplates(true)}>发送模板消息</Button> : null}
                        </div>
                      ) : null}
                      {showTemplatePanel ? (
                        <WaTemplatePanel key={'wa-tpl-' + activeConv.id} conversationId={activeConv.id} onSent={() => refreshAll()} onClose={!waWindowExpired ? () => setShowWaTemplates(false) : undefined} />
                      ) : null}
                      {showFreeComposer ? (
                        <>
                          {!isWhatsappConv && activeConv.email && emailConfigured === false ? <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-5 text-amber-800">该客户有邮箱 {activeConv.email}，但你还没绑定个人发件邮箱。请先到 <Link to="/me/email" className="font-medium underline">个人邮箱</Link> 完成 SMTP 配置，才能实际发送邮件。</div> : null}
                          <div className="flex flex-wrap items-center gap-2">
                            <select value={templateId} onChange={(e) => applyTemplate(e.target.value)} className="h-8 rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-600"><option value="">插入快捷回复模板…</option>{templates.map((t) => <option key={t.id} value={t.id}>{t.shared ? '[团队] ' : ''}{t.name}</option>)}</select>
                            <Button variant="ghost" size="sm" onClick={() => void openTemplates()}><Plus size={13} />管理模板</Button>
                            <AiWriteMenu key={'write-' + activeConv.id} conversationId={activeConv.id} reply={reply} setReply={setReply} />
                            {!isWhatsappConv ? <AudioUploadButton key={'audio-' + activeConv.id} conversationId={activeConv.id} onUploaded={() => void refreshDetail()} /> : null}
                            <Button variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}><Paperclip size={13} />附件</Button>
                            <input ref={fileInputRef} type="file" multiple={!isWhatsappConv} className="hidden" onChange={(e) => pickFiles(e.target.files)} />
                            {!isWhatsappConv ? <>
                              <Button variant="outline" size="sm" onClick={() => void openDriveLinks()}><Paperclip size={13} />插入云盘文件</Button>
                              <Button variant="outline" size="sm" onClick={() => void openProductCards()}>插入产品卡片</Button>
                            </> : null}
                            {isWhatsappConv && whatsappEnabled ? <Button variant="outline" size="sm" onClick={() => setShowWaTemplates(true)}>发送模板消息</Button> : null}
                            <span className="ml-auto text-[10px] text-slate-400">{isWhatsappConv ? '通过 WhatsApp Cloud API 发送 · 图片≤5MB，音视频/文档≤16MB' : activeConv.email ? '将通过你绑定的个人邮箱发送到 ' + activeConv.email : '该会话没有客户邮箱，仅记录回复'}</span>
                          </div>
                          {pendingFiles.length > 0 ? (
                            <div className="flex flex-wrap gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-[11px] text-slate-600">
                              {pendingFiles.map((file, index) => (
                                <span key={file.name + '-' + index} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 ring-1 ring-slate-200">{file.name}（{Math.ceil(file.size / 1024)} KB）<button type="button" aria-label={'移除附件 ' + file.name} className="text-slate-400 hover:text-rose-600" onClick={() => { setPendingFiles((prev) => prev.filter((_, i) => i !== index)); if (fileInputRef.current) fileInputRef.current.value = ''; }}><X size={11} /></button></span>
                              ))}
                              <span className="ml-auto text-slate-400">合计 {Math.ceil(pendingFiles.reduce((sum, file) => sum + file.size, 0) / 1024)} KB / {isWhatsappConv ? '16MB（图片5MB）' : '12MB'}</span>
                            </div>
                          ) : null}
                          <DraftTranslateControls key={'translate-' + activeConv.id} conversationId={activeConv.id} reply={reply} setReply={setReply} replyLang={activeConv.replyLang} replyLangLocked={activeConv.replyLangLocked} onConversationUpdated={replaceConversation} />
                          <Textarea rows={3} placeholder="输入回复内容…" value={reply} onChange={(e) => setReply(e.target.value)} onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void sendReply(); } }} />
                          <div className="flex items-center justify-between"><span className="text-[10px] text-slate-400">Ctrl / ⌘ + Enter 发送 · AI 结果仅回填输入框，不会自动外发</span><Button size="sm" disabled={sending || !reply.trim()} onClick={() => void sendReply()}>{sending ? <Spinner /> : <Send size={13} />}{sending ? '发送中…' : isWhatsappConv ? '发送 WhatsApp' : activeConv.email ? '发送邮件回复' : '记录回复'}</Button></div>
                        </>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </div>
              <aside className="flex max-h-[300px] min-h-[280px] w-full shrink-0 flex-col overflow-y-auto border-t border-slate-100 xl:max-h-none xl:w-[220px] xl:border-l xl:border-t-0 2xl:w-[250px]">
                <div className="space-y-2 border-b border-slate-100 p-3.5">
                  <div className="text-xs font-semibold text-slate-700">协作管理</div>
                  <div className="flex flex-wrap gap-1.5">
                    {canEdit ? (['normal', 'pending', 'spam'] as ReviewFilter[]).map((next) => (
                      <Button key={next} variant={activeConv.spamState === next ? 'primary' : 'outline'} size="sm" disabled={busy === 'meta'} onClick={() => void saveMeta({ spamState: next })}>{next === 'normal' ? '恢复正常' : next === 'pending' ? '标为待审' : '标为垃圾'}</Button>
                    )) : null}
                  </div>
                  <div>
                    <div className="mb-1 text-[11px] text-slate-500">团队标签（逗号分隔，最多 10 个）</div>
                    <div className="flex gap-1.5">
                      <Input className="h-8 text-xs" value={labelsDraft} disabled={!canEdit} onChange={(e) => setLabelsDraft(e.target.value)} placeholder="VIP, 重点跟进" />
                      {canEdit ? <Button variant="outline" size="sm" disabled={busy === 'meta'} onClick={saveLabels}>保存</Button> : null}
                    </div>
                    {(activeConv.labels ?? []).length > 0 ? <div className="mt-1.5 flex flex-wrap gap-1">{activeConv.labels.map((label) => <span key={label} className="rounded-full bg-violet-50 px-2 py-0.5 text-[10px] text-violet-700">{label}</span>)}</div> : null}
                  </div>
                </div>
                <div className="min-h-[250px] flex-1">
                  <NotesPanel
                    key={'notes-' + activeConv.id}
                    conversationId={activeConv.id}
                    internalNote={activeConv.internalNote}
                    replyLang={activeConv.replyLang}
                    replyLangLocked={activeConv.replyLangLocked}
                    canEdit={canEdit}
                    pendingSync={pendingNoteSync}
                    onConsumedSync={() => setPendingNoteSync(null)}
                    onSaved={replaceConversation}
                  />
                </div>
                <FxWidget />
              </aside>
            </div>
          ) : null}
        </section>

        {dockOpen ? (
          <aside className="min-h-[520px] min-w-0 max-h-[calc(100vh-210px)]">
            <AiCopilot
              key={'copilot-' + selectedId}
              conversationId={selectedId!}
              mode={copilotMode}
              onModeChange={changeCopilotMode}
              onClose={() => setCopilotOpen(false)}
              onAppendReply={(text) => setReply((prev) => (prev.trim() ? prev.trimEnd() + '\n' + text : text))}
              appendDisabledReason={isWhatsappConv && waWindowExpired ? '窗口已过期，请先发送审核模板重开窗口' : undefined}
              onSyncDraft={(text) => setPendingNoteSync({ id: Date.now(), text })}
            />
          </aside>
        ) : null}
      </div>

      {floatingOpen ? (
        <AiCopilot
          key={'copilot-floating-' + selectedId}
          conversationId={selectedId!}
          mode={copilotMode}
          onModeChange={changeCopilotMode}
          onClose={() => setCopilotOpen(false)}
          onAppendReply={(text) => setReply((prev) => (prev.trim() ? prev.trimEnd() + '\n' + text : text))}
          appendDisabledReason={isWhatsappConv && waWindowExpired ? '窗口已过期，请先发送审核模板重开窗口' : undefined}
          onSyncDraft={(text) => setPendingNoteSync({ id: Date.now(), text })}
        />
      ) : null}

      <Modal open={tplOpen} onClose={() => setTplOpen(false)} title="快捷回复模板" subtitle="个人模板仅自己可见；管理员可勾选团队共享。" size="lg" footer={<Button onClick={() => setTplOpen(false)}>完成</Button>}>
        <div className="space-y-4">
          <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
            <Field label="模板名称"><Input className="bg-white" placeholder="如：报价待确认" value={tplForm.name} onChange={(e) => setTplForm((p) => ({ ...p, name: e.target.value }))} /></Field>
            <Field label="模板内容"><Textarea className="bg-white" rows={2} placeholder="Thanks for your inquiry..." value={tplForm.content} onChange={(e) => setTplForm((p) => ({ ...p, content: e.target.value }))} /></Field>
            <div className="flex items-center justify-between"><label className="flex items-center gap-2 text-xs text-slate-600"><input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={tplForm.shared} onChange={(e) => setTplForm((p) => ({ ...p, shared: e.target.checked }))} />团队共享（需管理员）</label><Button size="sm" onClick={() => void createTemplate()}><Plus size={13} />新增模板</Button></div>
          </div>
          {templates.length === 0 ? <div className="rounded-xl border border-dashed border-slate-200 px-4 py-6 text-center text-xs text-slate-400">还没有快捷回复模板。</div> : <div className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200">{templates.map((t) => <div key={t.id} className="flex items-start gap-3 px-3.5 py-3"><div className="min-w-0 flex-1"><div className="flex items-center gap-2 text-xs font-semibold text-slate-800">{t.name}{t.shared ? <Badge tone="blue">团队</Badge> : <Badge tone="gray">个人</Badge>}</div><div className="mt-1 whitespace-pre-wrap text-[11px] leading-5 text-slate-500">{t.content}</div></div><button type="button" onClick={() => void removeTemplate(t)} className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600" aria-label="删除模板"><Trash2 size={14} /></button></div>)}</div>}
        </div>
      </Modal>

      <Modal open={driveOpen} onClose={() => setDriveOpen(false)} title="插入云盘文件" subtitle="选择企业云盘公共空间文件，生成受控短链并插入回复正文；不会暴露私有目录。" size="lg" footer={<Button variant="outline" onClick={() => setDriveOpen(false)}>取消</Button>}>
        {driveLoading ? <LoadingBlock label="加载公共文件…" /> : driveFiles.length === 0 ? <EmptyState title="暂无公共文件" description="企业云盘公共空间还没有未删除文件。" /> : (
          <div className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200">
            {driveFiles.map((file) => (
              <div key={file.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <div className="min-w-0"><div className="truncate text-xs font-medium text-slate-800">{file.name}</div><div className="text-[10px] text-slate-400">{Math.ceil(file.sizeBytes / 1024)} KB</div></div>
                <Button size="sm" disabled={inserting} onClick={() => void insertDriveLink(file)}>{inserting ? <Spinner /> : <Plus size={12} />}插入短链</Button>
              </div>
            ))}
          </div>
        )}
      </Modal>

      <Modal open={productOpen} onClose={() => setProductOpen(false)} title="插入产品卡片" subtitle="最多选择 5 款产品；由服务端按公开字段白名单生成 Markdown，零价格、零成本。" size="lg" footer={<><Button variant="outline" onClick={() => setProductOpen(false)}>取消</Button><Button disabled={inserting || productIds.length === 0} onClick={() => void insertProductCards()}>{inserting ? <Spinner /> : null}插入 {productIds.length} 款产品</Button></>}>
        {productChoices.length === 0 ? <EmptyState title="暂无产品" description="产品库中没有启用产品。" /> : (
          <div className="max-h-[420px] divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200">
            {productChoices.map((product) => (
              <label key={product.id} className="flex cursor-pointer items-center gap-3 px-3.5 py-2.5 text-xs hover:bg-slate-50">
                <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={productIds.includes(product.id)} onChange={() => toggleProductChoice(product.id)} />
                <div className="min-w-0"><div className="truncate font-medium text-slate-800">{product.nameZh || product.nameEn}</div><div className="text-[10px] text-slate-400">{product.sku}{product.nameEn ? ' · ' + product.nameEn : ''}</div></div>
              </label>
            ))}
          </div>
        )}
      </Modal>
    </div>
  );
}
