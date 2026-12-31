import { useEffect, useRef, useState } from 'react';
import { PenLine, Sparkles } from 'lucide-react';
import { Button, Select, Spinner } from '../ui';
import { useToast } from '../Toast';
import { api, errorMessage } from '../../lib/api';

type WriteMode = 'polish' | 'concise' | 'formal' | 'draft_reply';

const MODE_LABEL: Record<WriteMode, string> = {
  polish: '润色', concise: '精简', formal: '正式化', draft_reply: 'AI 一键拟回复',
};

export function AiWriteMenu({
  conversationId,
  reply,
  setReply,
}: {
  conversationId: number;
  reply: string;
  setReply: (updater: string | ((prev: string) => string)) => void;
}) {
  const toast = useToast();
  const [mode, setMode] = useState<WriteMode>('polish');
  const [busy, setBusy] = useState(false);
  const currentConvRef = useRef(conversationId);
  currentConvRef.current = conversationId;

  useEffect(() => { setBusy(false); }, [conversationId]);

  const run = async () => {
    if (busy) return;
    if (mode !== 'draft_reply' && !reply.trim()) { toast.info('请先输入要' + MODE_LABEL[mode] + '的草稿'); return; }
    if (mode === 'draft_reply' && reply.trim()) {
      const ok = window.confirm('输入框已有未发送内容，AI 一键拟回复将覆盖当前输入框草稿。确定继续吗？');
      if (!ok) return;
    }
    const requestedConvId = conversationId;
    setBusy(true);
    try {
      const res = await api<{ conversationId: number; text: string }>('/api/inbox/conversations/' + requestedConvId + '/ai/write', {
        method: 'POST', body: { mode, ...(mode === 'draft_reply' ? {} : { text: reply }) },
      });
      // D7 防串写：请求发出后切换会话则静默丢弃响应。
      if (currentConvRef.current !== requestedConvId || res.conversationId !== requestedConvId) return;
      setReply(res.text);
      toast.success(mode === 'draft_reply' ? 'AI 已生成跟进草稿，请检查后手动发送' : '已' + MODE_LABEL[mode] + '并回填输入框，请检查后手动发送');
    } catch (err) {
      if (currentConvRef.current === requestedConvId) toast.error(errorMessage(err));
    } finally {
      if (currentConvRef.current === requestedConvId) setBusy(false);
    }
  };

  return (
    <div className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 p-1">
      <PenLine size={13} className="ml-1 text-blue-600" />
      <Select className="h-7 w-[126px] border-0 bg-transparent px-1 text-xs shadow-none" value={mode} disabled={busy} onChange={(e) => setMode(e.target.value as WriteMode)} aria-label="AI 写作模式">
        {(Object.keys(MODE_LABEL) as WriteMode[]).map((item) => <option key={item} value={item}>{MODE_LABEL[item]}</option>)}
      </Select>
      <Button size="sm" variant="ghost" className="h-7 px-2 text-[11px]" disabled={busy} onClick={() => void run()}>
        {busy ? <Spinner /> : <Sparkles size={12} />}{busy ? '生成中…' : 'AI 写作'}
      </Button>
    </div>
  );
}
