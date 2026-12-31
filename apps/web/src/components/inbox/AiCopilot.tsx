import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Bot, Maximize2, PanelRight, Plus, Send, Square, Trash2, X } from 'lucide-react';
import { Badge, Button, EmptyState, Modal, Select, Spinner, Textarea, cn } from '../ui';
import { useToast } from '../Toast';
import { api, errorMessage, type AiChatHistoryItem } from '../../lib/api';
import { streamSse } from '../../lib/sse';

export type CopilotMode = 'dock' | 'floating';

interface ProductLite { id: number; sku: string; nameZh: string; nameEn: string; active: boolean }
interface CopilotItem { id?: number; role: 'user' | 'assistant'; content: string; meta?: AiChatHistoryItem['meta']; live?: boolean }
interface DraftCard { text: string; textZh: string; filled: boolean }
interface AskPayload { question: string; scope: number | 'all'; productIds: number[]; includeDraft: boolean }
interface CopilotGeometry { x: number; y: number; width: number; height: number }

const GEOMETRY_KEY = 'qw.aiCopilotGeometry';

function clampGeometry(geometry: CopilotGeometry): CopilotGeometry {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  const width = Math.max(340, Math.min(geometry.width, vw - 16));
  const height = Math.max(380, Math.min(geometry.height, vh - 16));
  return {
    width, height,
    x: Math.max(8, Math.min(geometry.x, vw - width - 8)),
    y: Math.max(8, Math.min(geometry.y, vh - height - 8)),
  };
}

function defaultGeometry(): CopilotGeometry {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  return clampGeometry({ x: vw - 456, y: 100, width: 430, height: Math.min(680, vh - 130) });
}

function loadGeometry(): CopilotGeometry {
  try {
    const raw = window.localStorage.getItem(GEOMETRY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CopilotGeometry>;
      if ([parsed.x, parsed.y, parsed.width, parsed.height].every((value) => typeof value === 'number')) return clampGeometry(parsed as CopilotGeometry);
    }
  } catch { /* ignore */ }
  return defaultGeometry();
}

function inlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={keyPrefix + '-' + index} className="font-semibold text-slate-900">{part.slice(2, -2)}</strong>;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={keyPrefix + '-' + index} className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px] text-slate-700">{part.slice(1, -1)}</code>;
    return <span key={keyPrefix + '-' + index}>{part}</span>;
  });
}

/** 自写轻量安全 Markdown：仅段落/换行/加粗/列表/代码，React 文本节点天然转义，绝不直出 HTML。 */
function SafeMarkdown({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let code: string[] | null = null;
  let paragraph: string[] = [];
  let list: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push(<p key={'p-' + blocks.length} className="whitespace-pre-wrap break-words">{inlineMarkdown(paragraph.join('\n'), 'p-' + blocks.length)}</p>);
    paragraph = [];
  };
  const flushList = () => {
    if (list.length === 0) return;
    blocks.push(<ul key={'ul-' + blocks.length} className="list-disc space-y-0.5 pl-5">{list.map((item, index) => <li key={index}>{inlineMarkdown(item, 'li-' + blocks.length + '-' + index)}</li>)}</ul>);
    list = [];
  };
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      if (code === null) { flushParagraph(); flushList(); code = []; }
      else { blocks.push(<pre key={'pre-' + blocks.length} className="overflow-x-auto rounded-lg bg-slate-900 px-2.5 py-2 text-[11px] leading-5 text-slate-100"><code>{code.join('\n')}</code></pre>); code = null; }
      continue;
    }
    if (code !== null) { code.push(line); continue; }
    if (/^\s*[-*]\s+/.test(line)) { flushParagraph(); list.push(line.replace(/^\s*[-*]\s+/, '')); continue; }
    flushList();
    if (!line.trim()) { flushParagraph(); continue; }
    paragraph.push(line);
  }
  flushList();
  flushParagraph();
  if (code !== null) blocks.push(<pre key={'pre-' + blocks.length} className="overflow-x-auto rounded-lg bg-slate-900 px-2.5 py-2 text-[11px] leading-5 text-slate-100"><code>{code.join('\n')}</code></pre>);
  return <div className="space-y-1.5">{blocks.length > 0 ? blocks : <span className="text-slate-400">…</span>}</div>;
}

export function AiCopilot({
  conversationId,
  mode,
  onModeChange,
  onClose,
  onAppendReply,
  onSyncDraft,
  appendDisabledReason,
}: {
  conversationId: number;
  mode: CopilotMode;
  onModeChange: (mode: CopilotMode) => void;
  onClose: () => void;
  onAppendReply: (text: string) => void;
  onSyncDraft: (text: string) => void;
  appendDisabledReason?: string;
}) {
  const toast = useToast();
  const [history, setHistory] = useState<CopilotItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [question, setQuestion] = useState('');
  const [scope, setScope] = useState('20');
  const [streaming, setStreaming] = useState(false);
  const [metaInfo, setMetaInfo] = useState<{ model: string; readCount: number; requestId: string } | null>(null);
  const [draft, setDraft] = useState<DraftCard | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<{ message: string; requestId: string } | null>(null);
  const [stopped, setStopped] = useState(false);
  const [lastPayload, setLastPayload] = useState<AskPayload | null>(null);
  const [products, setProducts] = useState<ProductLite[]>([]);
  const [selectedProductIds, setSelectedProductIds] = useState<number[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerKeyword, setPickerKeyword] = useState('');
  const [geometry, setGeometry] = useState<CopilotGeometry>(() => defaultGeometry());
  const convRef = useRef(conversationId);
  const abortRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef<string>('');
  const stoppedRef = useRef(false);
  const historyEndRef = useRef<HTMLDivElement | null>(null);

  const persistGeometry = (next: CopilotGeometry) => {
    setGeometry(next);
    try { window.localStorage.setItem(GEOMETRY_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };

  useEffect(() => { if (mode === 'floating') setGeometry(loadGeometry()); }, [mode]);
  useEffect(() => {
    const onResize = () => { if (mode === 'floating') setGeometry((prev) => clampGeometry(prev)); };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [mode]);

  useEffect(() => {
    api<{ products: ProductLite[] }>('/api/products?withVariants=1')
      .then((res) => setProducts(res.products.filter((product) => product.active)))
      .catch(() => setProducts([]));
  }, []);

  useEffect(() => {
    convRef.current = conversationId;
    abortRef.current?.abort();
    setStreaming(false);
    setQuestion('');
    setScope('20');
    setDraft(null);
    setMetaInfo(null);
    setError(null);
    setStopped(false);
    setTruncated(false);
    setSelectedProductIds([]);
    setLastPayload(null);
    setHistory([]);
    setHistoryLoading(true);
    let alive = true;
    api<{ history: AiChatHistoryItem[] }>('/api/inbox/conversations/' + conversationId + '/ai/history')
      .then((res) => { if (alive) setHistory(res.history.map((item) => ({ id: item.id, role: item.role, content: item.content, meta: item.meta }))); })
      .catch(() => { if (alive) setHistory([]); })
      .finally(() => { if (alive) setHistoryLoading(false); });
    return () => {
      alive = false;
      abortRef.current?.abort();
    };
  }, [conversationId]);

  useEffect(() => { historyEndRef.current?.scrollIntoView({ block: 'end' }); }, [history, draft, streaming]);

  const updateLiveAssistant = (updater: (content: string) => string) => {
    setHistory((prev) => {
      const next = [...prev];
      for (let i = next.length - 1; i >= 0; i -= 1) {
        if (next[i]!.role === 'assistant' && next[i]!.live) { next[i] = { ...next[i]!, content: updater(next[i]!.content) }; break; }
      }
      return next;
    });
  };

  const ask = async (payloadOverride?: AskPayload) => {
    const q = (payloadOverride?.question ?? question).trim();
    if (!q || streaming) return;
    const requestedConversationId = conversationId;
    const requestedScope = payloadOverride?.scope ?? scope;
    const payload: AskPayload = {
      question: q,
      scope: requestedScope === 'all' ? 'all' : Number(requestedScope),
      productIds: payloadOverride?.productIds ?? selectedProductIds,
      includeDraft: true,
    };
    setLastPayload(payload);
    setQuestion('');
    setDraft(null);
    setMetaInfo(null);
    setError(null);
    setStopped(false);
    setTruncated(false);
    stoppedRef.current = false;
    requestIdRef.current = '';
    setStreaming(true);
    setHistory((prev) => [...prev, { role: 'user', content: q }, { role: 'assistant', content: '', live: true }]);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await streamSse('/api/inbox/conversations/' + requestedConversationId + '/ai/chat', {
        method: 'POST',
        body: payload,
        signal: controller.signal,
        onEvent: ({ event, data }) => {
          if (convRef.current !== requestedConversationId) return;
          if (event === 'meta') {
            requestIdRef.current = data.requestId ?? '';
            setMetaInfo({ model: String(data.model ?? ''), readCount: Number(data.readCount ?? 0), requestId: String(data.requestId ?? '') });
          } else if (event === 'delta') {
            updateLiveAssistant((content) => content + String(data.text ?? ''));
          } else if (event === 'draft') {
            setDraft({ text: String(data.text ?? ''), textZh: String(data.textZh ?? ''), filled: false });
          } else if (event === 'done') {
            setTruncated(Boolean(data.truncated));
          } else if (event === 'error') {
            if (stoppedRef.current) setStopped(true);
            else setError({ requestId: String(data.requestId ?? ''), message: String(data.message ?? 'AI 生成失败') });
          }
        },
      });
    } catch (err) {
      if (convRef.current === requestedConversationId && !stoppedRef.current && !(err instanceof DOMException && err.name === 'AbortError')) {
        setError({ requestId: requestIdRef.current, message: errorMessage(err) });
      }
    } finally {
      if (convRef.current === requestedConversationId) {
        setStreaming(false);
        setHistory((prev) => prev.map((item) => (item.live ? { ...item, live: false, meta: { scope: payload.scope, readCount: metaInfo?.readCount, model: metaInfo?.model } } : item)));
      }
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const stop = () => {
    stoppedRef.current = true;
    abortRef.current?.abort();
    setStreaming(false);
    setHistory((prev) => prev.map((item) => (item.live ? { ...item, live: false } : item)));
    if (requestIdRef.current) {
      void api('/api/inbox/conversations/' + conversationId + '/ai/stop', { method: 'POST', body: { requestId: requestIdRef.current } }).catch(() => undefined);
    }
  };

  const clearHistory = async () => {
    if (!window.confirm('清空当前会话的 AI 助手对话历史？')) return;
    try {
      await api('/api/inbox/conversations/' + conversationId + '/ai/history', { method: 'DELETE' });
      setHistory([]); setDraft(null); setError(null); setMetaInfo(null); setTruncated(false); setStopped(false);
      toast.success('AI 助手对话已清空');
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const toggleProduct = (productId: number) => {
    setSelectedProductIds((prev) => {
      if (prev.includes(productId)) return prev.filter((id) => id !== productId);
      if (prev.length >= 5) { toast.error('最多选择 5 款参考产品'); return prev; }
      return [...prev, productId];
    });
  };

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (mode !== 'floating' || (event.target as HTMLElement).closest('button')) return;
    event.preventDefault();
    const startX = event.clientX; const startY = event.clientY; const origin = geometry;
    const onMove = (move: PointerEvent) => {
      persistGeometry(clampGeometry({ ...origin, x: origin.x + move.clientX - startX, y: origin.y + move.clientY - startY }));
    };
    const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (mode !== 'floating') return;
    event.preventDefault(); event.stopPropagation();
    const startX = event.clientX; const startY = event.clientY; const origin = geometry;
    const onMove = (move: PointerEvent) => {
      persistGeometry(clampGeometry({ ...origin, width: origin.width + move.clientX - startX, height: origin.height + move.clientY - startY }));
    };
    const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const filteredProducts = products.filter((product) => !pickerKeyword.trim() || [product.sku, product.nameZh, product.nameEn].join(' ').toLowerCase().includes(pickerKeyword.trim().toLowerCase()));

  return (
    <div
      className={cn(
        mode === 'floating'
          ? 'fixed z-50 flex flex-col overflow-hidden rounded-2xl border border-white/70 bg-white/95 shadow-2xl shadow-slate-900/20 backdrop-blur-xl'
          : 'flex h-full min-h-[520px] flex-col overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl',
      )}
      style={mode === 'floating' ? { left: geometry.x, top: geometry.y, width: geometry.width, height: geometry.height } : undefined}
      data-testid="ai-copilot"
    >
      <div className={cn('flex items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-3', mode === 'floating' && 'cursor-move select-none')} onPointerDown={startDrag}>
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-600"><Bot size={15} /></span>
          <div className="min-w-0"><div className="text-sm font-semibold text-slate-900">AI 助手</div><div className="truncate text-[10px] text-slate-400">仅分析当前会话；结果需人工确认，不会自动发送</div></div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button type="button" onClick={() => onModeChange('dock')} className={cn('rounded p-1.5 transition', mode === 'dock' ? 'bg-blue-50 text-blue-600' : 'text-slate-400 hover:bg-slate-100')} title="右侧停靠" aria-label="右侧停靠"><PanelRight size={14} /></button>
          <button type="button" onClick={() => onModeChange('floating')} className={cn('rounded p-1.5 transition', mode === 'floating' ? 'bg-blue-50 text-blue-600' : 'text-slate-400 hover:bg-slate-100')} title="悬浮窗" aria-label="悬浮窗"><Maximize2 size={14} /></button>
          <button type="button" onClick={onClose} className="rounded p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700" title="关闭助手" aria-label="关闭 AI 助手"><X size={14} /></button>
        </div>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto bg-slate-50/50 px-3.5 py-3">
        {historyLoading ? <div className="flex justify-center py-8"><Spinner /></div> : history.length === 0 ? (
          <EmptyState title="开始向 AI 助手提问" description="可询问客户需求、生成跟进思路，或勾选最多 5 款参考产品进行选型建议。AI 接口需管理员先在「设置 → AI 引擎」完成配置。" />
        ) : history.map((item, index) => (
          <div key={item.id ?? 'local-' + index} className={cn('flex', item.role === 'user' ? 'justify-end' : 'justify-start')}>
            <div className={cn('max-w-[92%] rounded-2xl px-3 py-2.5 text-xs leading-5 shadow-sm', item.role === 'user' ? 'bg-blue-600 text-white' : 'border border-slate-200 bg-white text-slate-700')}>
              {item.role === 'assistant' && item.meta?.readCount ? <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-400"><Badge tone="blue">读取 {item.meta.readCount} 条</Badge>{item.meta.model ? <span className="font-mono">{item.meta.model}</span> : null}{item.meta.truncated ? <Badge tone="amber">已截断</Badge> : null}</div> : null}
              {item.role === 'assistant' ? <SafeMarkdown text={item.content} /> : <div className="whitespace-pre-wrap break-words">{item.content}</div>}
              {item.live && streaming && index === history.length - 1 ? <span className="ml-1 inline-block h-3 w-1 animate-pulse bg-blue-500 align-middle" /> : null}
            </div>
          </div>
        ))}
        {metaInfo ? <div className="flex justify-end text-[10px] text-slate-400">本次读取 {metaInfo.readCount} 条 · 模型 {metaInfo.model || '—'}</div> : null}
        {truncated ? <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-5 text-amber-800">回复因长度上限被截断（truncated）；可继续追问剩余内容。</div> : null}
        {stopped ? <div className="rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 text-[11px] text-slate-600">已停止生成。</div> : null}
        {error ? <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] leading-5 text-rose-700"><div>{error.message}</div>{error.requestId ? <div className="mt-0.5 font-mono text-[10px] text-rose-500">requestId: {error.requestId}</div> : null}<Button variant="outline" size="sm" className="mt-2" onClick={() => { if (lastPayload) void ask(lastPayload); }}>重试</Button></div> : null}
        {draft ? (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3">
            <div className="mb-2 flex items-center justify-between"><span className="text-xs font-semibold text-emerald-800">建议回复（客户语种 + 中文对照）</span>{draft.filled ? <Badge tone="green">已填入输入框</Badge> : null}</div>
            <div className="space-y-2 text-xs leading-5 text-slate-700">
              {draft.text ? <div><div className="mb-0.5 text-[10px] font-medium text-slate-400">客户语种草稿</div><div className="whitespace-pre-wrap rounded-lg bg-white px-2.5 py-2">{draft.text}</div></div> : null}
              {draft.textZh ? <div><div className="mb-0.5 text-[10px] font-medium text-slate-400">中文对照</div><div className="whitespace-pre-wrap rounded-lg bg-white/70 px-2.5 py-2 text-slate-600">{draft.textZh}</div></div> : null}
            </div>
            <div className="mt-2.5 flex flex-wrap justify-end gap-1.5">
              {appendDisabledReason ? <span className="self-center text-[11px] text-amber-700">{appendDisabledReason}</span> : (
                <Button variant="outline" size="sm" disabled={!draft.text} onClick={() => { onAppendReply(draft.text); setDraft((prev) => prev ? { ...prev, filled: true } : prev); toast.success('已追加到回复输入框，请检查后手动发送'); }}>填入输入框</Button>
              )}
              <Button variant="outline" size="sm" disabled={!draft.text} onClick={() => onSyncDraft(draft.text)}>同步到备注</Button>
            </div>
          </div>
        ) : null}
        <div ref={historyEndRef} />
      </div>

      <div className="space-y-2 border-t border-slate-100 bg-white px-3.5 py-3">
        {selectedProductIds.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1">
            {selectedProductIds.map((id) => { const product = products.find((item) => item.id === id); return product ? <button key={id} type="button" onClick={() => toggleProduct(id)} className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 font-mono text-[10px] text-blue-700 hover:bg-blue-100" title="点击移除">{product.sku}<X size={9} /></button> : null; })}
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-1.5">
          <Button variant="outline" size="sm" onClick={() => setPickerOpen(true)}><Plus size={12} />选择产品</Button>
          <Select className="h-8 w-[112px] text-xs" value={scope} onChange={(e) => setScope(e.target.value)} aria-label="读取范围">
            <option value="20">最近 20 条</option><option value="50">最近 50 条</option><option value="100">最近 100 条</option><option value="all">全部</option>
          </Select>
          <Button variant="ghost" size="sm" disabled={history.length === 0} onClick={() => void clearHistory()}><Trash2 size={12} />清空对话</Button>
        </div>
        <Textarea rows={2} maxLength={4000} className="text-xs" placeholder="询问 AI 助手…（仅 AI 参考，不会发给客户）" value={question} onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void ask(); } }} disabled={streaming} />
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] text-slate-400">Ctrl / ⌘ + Enter 发送 · 已选 {selectedProductIds.length}/5 款</span>
          {streaming ? <Button size="sm" variant="danger" onClick={stop}><Square size={12} />停止生成</Button> : <Button size="sm" disabled={!question.trim()} onClick={() => void ask()}><Send size={12} />发送</Button>}
        </div>
      </div>
      {mode === 'floating' ? <div onPointerDown={startResize} className="absolute bottom-0 right-0 h-5 w-5 cursor-nwse-resize" title="拖动缩放" aria-label="拖动缩放" /> : null}

      <Modal
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title="选择 AI 参考产品"
        subtitle="最多 5 款；仅 AI 参考，不会发给客户，也不会向 AI 发送底价/成本/参考价/供应商等内部字段。"
        size="lg"
        footer={<Button onClick={() => setPickerOpen(false)}>完成（已选 {selectedProductIds.length} 款）</Button>}
      >
        <div className="space-y-3">
          <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-[11px] leading-5 text-blue-800">仅 AI 参考，不会发给客户。服务端只向外部 LLM 发送产品公开字段，不发送任何采购底价、成本、利润、参考售价或供应商信息。</div>
          <input value={pickerKeyword} onChange={(e) => setPickerKeyword(e.target.value)} placeholder="搜索 SKU / 中英文品名" className="h-8 w-full rounded-lg border border-slate-200 px-2.5 text-xs outline-none focus:border-blue-500" />
          <div className="max-h-[320px] space-y-1.5 overflow-y-auto">
            {filteredProducts.length === 0 ? <div className="py-6 text-center text-xs text-slate-400">没有匹配的在售产品</div> : filteredProducts.map((product) => {
              const checked = selectedProductIds.includes(product.id);
              const blocked = !checked && selectedProductIds.length >= 5;
              return (
                <label key={product.id} className={cn('flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-xs', checked ? 'border-blue-200 bg-blue-50/70' : 'border-slate-100 hover:bg-slate-50', blocked && 'cursor-not-allowed opacity-45')}>
                  <input type="checkbox" className="mt-0.5 h-3.5 w-3.5 accent-blue-600" checked={checked} disabled={blocked} onChange={() => toggleProduct(product.id)} />
                  <span className="min-w-0"><span className="mr-2 font-mono text-[10px] text-blue-700">{product.sku}</span><span className="text-slate-700">{product.nameZh}{product.nameEn ? ' / ' + product.nameEn : ''}</span></span>
                </label>
              );
            })}
          </div>
        </div>
      </Modal>
    </div>
  );
}
