import { useState } from 'react';
import { ArrowRightLeft } from 'lucide-react';
import { Button, Input, Select, Spinner } from '../ui';
import { api, errorMessage } from '../../lib/api';
import { useToast } from '../Toast';

const CURRENCIES = ['USD', 'CNY', 'EUR', 'GBP', 'JPY', 'AUD', 'CAD', 'HKD', 'SGD', 'NZD', 'CHF', 'KRW'];

export function FxWidget() {
  const toast = useToast();
  const [from, setFrom] = useState('USD');
  const [to, setTo] = useState('CNY');
  const [amount, setAmount] = useState('100');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ rate: number | null; converted: number | null; from: string; to: string; amount: number; message?: string } | null>(null);

  const convert = async () => {
    const value = Number(amount);
    if (!Number.isFinite(value) || value < 0) { toast.error('请输入有效的非负金额'); return; }
    setBusy(true);
    try {
      const res = await api<{ from: string; to: string; amount: number; rate: number | null; converted: number | null; message?: string }>('/api/fx/convert?' + new URLSearchParams({ from, to, amount: String(value) }).toString());
      setResult(res);
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusy(false); }
  };

  const swap = () => { setFrom(to); setTo(from); setResult(null); };

  return (
    <div className="space-y-2 border-t border-slate-100 p-3.5">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700"><ArrowRightLeft size={13} />汇率换算小工具</div>
      <Input type="number" min="0" step="any" value={amount} onChange={(e) => { setAmount(e.target.value); setResult(null); }} className="h-8" placeholder="金额" />
      <div className="flex items-center gap-1.5">
        <Select className="h-8 min-w-0 flex-1 px-2 text-xs" value={from} onChange={(e) => { setFrom(e.target.value); setResult(null); }} aria-label="原币种">{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</Select>
        <button type="button" onClick={swap} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label="互换币种"><ArrowRightLeft size={13} /></button>
        <Select className="h-8 min-w-0 flex-1 px-2 text-xs" value={to} onChange={(e) => { setTo(e.target.value); setResult(null); }} aria-label="目标币种">{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</Select>
      </div>
      <Button size="sm" className="w-full" disabled={busy} onClick={() => void convert()}>{busy ? <Spinner /> : <ArrowRightLeft size={12} />}换算</Button>
      {result ? (
        <div className="rounded-lg bg-slate-50 px-2.5 py-2 text-[11px] leading-5 text-slate-700">
          {result.rate === null ? <span className="text-amber-700">{result.message || '缺少币种汇率，请先在设置维护'}</span> : (
            <>
              <div>1 {result.from} = <span className="font-semibold tabular-nums">{result.rate}</span> {result.to}</div>
              <div>{result.amount} {result.from} = <span className="font-semibold tabular-nums">{result.converted}</span> {result.to}</div>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
