import { useEffect, useState } from 'react';
import { cn } from '../ui';

/** 本地编辑、失焦/回车提交的数字输入框；服务端拒绝时自动回滚显示。 */
export default function CommitNumberInput({
  value,
  onCommit,
  disabled,
  className,
  step = 'any',
  min,
  ariaLabel,
}: {
  value: number;
  onCommit: (next: number) => Promise<boolean>;
  disabled?: boolean;
  className?: string;
  step?: string;
  min?: number;
  ariaLabel?: string;
}) {
  const [text, setText] = useState(String(value));

  useEffect(() => {
    setText(String(value));
  }, [value]);

  const commit = async () => {
    const trimmed = text.trim();
    const n = Number(trimmed);
    if (trimmed === '' || !Number.isFinite(n) || n === value) {
      setText(String(value));
      return;
    }
    const ok = await onCommit(n);
    if (!ok) setText(String(value));
  };

  return (
    <input
      type="number"
      inputMode="decimal"
      step={step}
      min={min}
      aria-label={ariaLabel}
      disabled={disabled}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        void commit();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          (e.target as HTMLInputElement).blur();
        }
      }}
      className={cn(
        'h-8 w-20 rounded-lg border border-slate-200 bg-white px-2 text-right text-xs tabular-nums text-slate-800 outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-400',
        className,
      )}
    />
  );
}
