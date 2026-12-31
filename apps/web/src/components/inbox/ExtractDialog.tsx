import { useEffect, useState } from 'react';
import { Copy, Sparkles } from 'lucide-react';
import { Badge, Button, Modal, Spinner, Textarea } from '../ui';

export function ExtractDialog({
  open,
  original,
  extracted,
  extracting,
  onClose,
  onApply,
  onCopy,
}: {
  open: boolean;
  original: string;
  extracted: string;
  extracting: boolean;
  onClose: () => void;
  onApply: (text: string) => void;
  onCopy: (text: string) => void;
}) {
  const [value, setValue] = useState(extracted);
  useEffect(() => { if (open) setValue(extracted); }, [open, extracted]);
  return (
    <Modal
      open={open}
      onClose={() => { if (!extracting) onClose(); }}
      title="AI 提取需求 · 对照确认"
      subtitle="提取结果只填充备注编辑框，不会自动保存或覆盖；请对照后确认，再点击「保存备注」生效。"
      size="xl"
      footer={
        <>
          <Button variant="outline" disabled={extracting || !value.trim()} onClick={() => onCopy(value)}><Copy size={14} />一键复制</Button>
          <Button variant="outline" disabled={extracting} onClick={onClose}>取消</Button>
          <Button disabled={extracting || !value.trim()} onClick={() => onApply(value.trim())}>{extracting ? <Spinner /> : <Sparkles size={14} />}{extracting ? '提取中…' : '应用到备注草稿'}</Button>
        </>
      }
    >
      {extracting ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-dashed border-slate-200 px-4 py-10 text-xs text-slate-400"><Spinner />正在提取会话需求…</div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-slate-700"><span>原内部备注</span><Badge tone="gray">{original.length} 字</Badge></div>
            <div className="min-h-[240px] whitespace-pre-wrap rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-3 text-xs leading-6 text-slate-600">{original || '（当前没有内部备注）'}</div>
          </div>
          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-slate-700"><span>AI 提取结果（可编辑）</span><Badge tone={value.length > 2000 ? 'red' : 'blue'}>{value.length} / 2000</Badge></div>
            <Textarea rows={11} maxLength={2000} value={value} onChange={(e) => setValue(e.target.value.slice(0, 2000))} placeholder="提取结果将显示在这里…" />
            <p className="mt-1.5 text-[10px] leading-5 text-slate-400">未提及的字段已省略；你可以直接修改措辞与型号，确认后仅更新左侧备注编辑框草稿。</p>
          </div>
        </div>
      )}
    </Modal>
  );
}
