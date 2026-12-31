import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, Check, Clock, FileText, RefreshCw, Settings, ShieldCheck, X } from 'lucide-react';
import { Badge, Button, EmptyState, Field, Input, LoadingBlock, Modal, PageHeader, Spinner, Textarea, cn } from '../components/ui';
import { useToast } from '../components/Toast';
import { api, errorMessage, type ApprovalSettings, type QuoteApprovalQueueItem, type QuoteApprovalStatus } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime, formatMoney, formatPercent } from '../lib/format';

interface ApprovalQueueData {
  pending: QuoteApprovalQueueItem[];
  history: QuoteApprovalQueueItem[];
  settings: ApprovalSettings;
  canEditSettings: boolean;
}

const APPROVAL_META: Record<QuoteApprovalStatus, { label: string; tone: 'amber' | 'green' | 'red' | 'gray' }> = {
  pending: { label: '待审批', tone: 'amber' },
  approved: { label: '已通过', tone: 'green' },
  rejected: { label: '已驳回', tone: 'red' },
  withdrawn: { label: '已撤回', tone: 'gray' },
};

export default function ApprovalQueue() {
  const { user, can } = useAuth();
  const canApprove = can('quotes.approve');
  const navigate = useNavigate();
  const toast = useToast();
  const [tab, setTab] = useState<'pending' | 'history'>('pending');
  const [data, setData] = useState<ApprovalQueueData>({
    pending: [],
    history: [],
    settings: { minGrossMarginPct: 10, blockSelfApproval: false },
    canEditSettings: false,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [target, setTarget] = useState<QuoteApprovalQueueItem | null>(null);
  const [mode, setMode] = useState<'approve' | 'reject'>('approve');
  const [note, setNote] = useState('');
  const [acting, setActing] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [marginInput, setMarginInput] = useState('10');
  const [blockSelfInput, setBlockSelfInput] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api<ApprovalQueueData>('/api/quote-approvals');
      setData(res);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canApprove) void load();
    else setLoading(false);
  }, [canApprove, load, reloadKey]);

  const openDecision = (item: QuoteApprovalQueueItem, nextMode: 'approve' | 'reject') => {
    setTarget(item);
    setMode(nextMode);
    setNote('');
  };

  const submitDecision = async () => {
    if (!target) return;
    if (mode === 'reject' && !note.trim()) {
      toast.error('请填写驳回原因');
      return;
    }
    setActing(true);
    try {
      await api('/api/quotes/' + target.quoteId + '/' + mode, {
        method: 'POST',
        body: mode === 'approve' ? { note: note.trim() } : { reason: note.trim() },
      });
      toast.success(mode === 'approve' ? '已通过「' + target.quoteNo + '」的审批' : '已驳回「' + target.quoteNo + '」，报价已退回草稿');
      setTarget(null);
      setNote('');
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setActing(false);
    }
  };

  const openSettings = () => {
    setMarginInput(String(data.settings.minGrossMarginPct));
    setBlockSelfInput(data.settings.blockSelfApproval);
    setSettingsOpen(true);
  };

  const saveSettings = async () => {
    const margin = Number(marginInput);
    if (marginInput.trim() === '' || !Number.isFinite(margin) || margin < 0 || margin > 100) {
      toast.error('最低毛利率请输入 0–100 之间的数字');
      return;
    }
    setSavingSettings(true);
    try {
      const res = await api<{ settings: ApprovalSettings }>('/api/quote-approval-settings', {
        method: 'PUT',
        body: { minGrossMarginPct: margin, blockSelfApproval: blockSelfInput },
      });
      setData((prev) => ({ ...prev, settings: res.settings }));
      setSettingsOpen(false);
      toast.success('审批规则已更新，立即生效');
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingSettings(false);
    }
  };

  if (!canApprove) {
    return (
      <div className="space-y-6">
        <PageHeader eyebrow="报价管理" title="报价审批" description="审批低毛利或主动提交审批的报价草稿。" />
        <div className="rounded-2xl border border-amber-200 bg-amber-50/80 px-5 py-4 text-sm leading-6 text-amber-800">当前角色没有报价审批权限（quotes.approve）。</div>
      </div>
    );
  }
  if (loading) return <LoadingBlock label="加载报价审批队列…" />;
  if (error) return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error}</div>;

  const rows = tab === 'pending' ? data.pending : data.history;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="报价管理"
        title="报价审批"
        description="毛利率低于下方审批规则或预估利润为负的报价会自动触发审批，也可主动提交审批。提交后报价内容锁定；审批通过后才能生成正式版本，驳回则退回草稿。"
        actions={<Button variant="outline" onClick={() => setReloadKey((k) => k + 1)}><RefreshCw size={14} />刷新</Button>}
      />

      <div className="rounded-xl border border-blue-100 bg-blue-50/70 px-4 py-3 text-xs leading-5 text-blue-800">
        审批队列按你的数据范围过滤；审批记录会保留提交人、审批人、触发原因、提交说明、审批意见与当时金额 / 毛利快照。
      </div>

      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/70 bg-white/85 px-5 py-4 shadow-sm backdrop-blur-xl">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-slate-500">
          <span className="flex items-center gap-1.5 font-semibold text-slate-800"><Settings size={15} className="text-blue-600" />审批规则</span>
          <span>最低毛利率 <b className="text-slate-900 tabular-nums">{formatPercent(data.settings.minGrossMarginPct)}</b></span>
          <span>提交人不可自审：<b className={data.settings.blockSelfApproval ? 'text-blue-700' : 'text-slate-700'}>{data.settings.blockSelfApproval ? '已开启' : '关闭'}</b></span>
          <span className="text-slate-400">预估总利润为负时始终触发审批</span>
        </div>
        {data.canEditSettings ? (
          <Button variant="outline" size="sm" onClick={openSettings}><Settings size={13} />配置规则</Button>
        ) : (
          <span className="text-[11px] text-slate-400">修改规则需要「维护基础资料」权限</span>
        )}
      </section>

      <div className="flex items-center gap-1 rounded-xl border border-white/70 bg-white/80 p-1 shadow-sm backdrop-blur-xl sm:w-fit">
        {([
          { key: 'pending' as const, label: '待审批', count: data.pending.length },
          { key: 'history' as const, label: '审批记录', count: data.history.length },
        ]).map((t) => (
          <button key={t.key} type="button" onClick={() => setTab(t.key)} className={cn('inline-flex flex-1 items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition sm:flex-none', tab === t.key ? 'bg-white text-blue-700 shadow-sm ring-1 ring-slate-200/80' : 'text-slate-500 hover:text-slate-800')}>
            {t.key === 'pending' ? <Clock size={15} /> : <ShieldCheck size={15} />}
            {t.label}
            <span className={cn('rounded-full px-1.5 py-0.5 text-[10px] tabular-nums', tab === t.key ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-500')}>{t.count}</span>
          </button>
        ))}
      </div>

      {rows.length === 0 ? (
        <EmptyState
          title={tab === 'pending' ? '当前没有待审批报价' : '还没有审批记录'}
          description={tab === 'pending' ? '业务员在报价编辑器提交审批后，会出现在这里。' : '通过、驳回或撤回审批后，记录会保留在这里。'}
        />
      ) : tab === 'pending' ? (
        <div className="space-y-3">
          {data.pending.map((item) => {
            const selfBlocked = data.settings.blockSelfApproval && item.requestedBy?.id === user?.id;
            return (
            <article key={item.id} className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs text-slate-400">{item.quoteNo}</span>
                    <Badge tone="amber">待审批</Badge>
                    <h2 className="text-base font-semibold text-slate-900">{item.title || '未命名报价'}</h2>
                  </div>
                  <div className="mt-1.5 text-xs text-slate-500">
                    客户：{item.customerName || '—'} · 负责人：{item.ownerName || '—'} · 提交人：{item.requestedBy?.name ?? '—'} · {formatDateTime(item.requestedAt)}
                  </div>
                  <div className="mt-3 rounded-xl border border-amber-100 bg-amber-50/70 px-3.5 py-2.5 text-xs leading-5 text-amber-900">
                    <b>触发原因：</b>{item.triggerReason}
                    {item.requestNote ? <span className="block text-amber-800/80">提交说明：{item.requestNote}</span> : null}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="outline" onClick={() => navigate('/quotes/' + item.quoteId)}>
                    <FileText size={14} />查看报价<ArrowRight size={13} />
                  </Button>
                  {selfBlocked ? (
                    <Badge tone="gray">本人提交 · 不可自审</Badge>
                  ) : (
                    <>
                      <Button onClick={() => openDecision(item, 'approve')}><Check size={15} />通过</Button>
                      <Button variant="danger" onClick={() => openDecision(item, 'reject')}><X size={15} />驳回</Button>
                    </>
                  )}
                </div>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-3 border-t border-slate-100 pt-4 sm:grid-cols-4">
                <Metric label="报价金额" value={formatMoney(item.totalAmount, item.currency)} />
                <Metric label="预估总成本" value={formatMoney(item.totalCost, item.currency)} />
                <Metric label="预估总利润" value={formatMoney(item.totalProfit, item.currency)} danger={item.totalProfit < 0} />
                <Metric label="毛利率" value={formatPercent(item.grossMarginPct)} danger={(item.grossMarginPct ?? 0) < data.settings.minGrossMarginPct} />
              </div>
            </article>
            );
          })}
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1060px] text-left text-sm">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/70 text-[11px] font-medium text-slate-400">
                  <th className="px-5 py-3">报价</th>
                  <th className="px-4 py-3">结果</th>
                  <th className="px-4 py-3">金额 / 毛利快照</th>
                  <th className="px-4 py-3">提交与审批</th>
                  <th className="px-5 py-3">原因与意见</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.history.map((item) => {
                  const meta = APPROVAL_META[item.status];
                  return (
                    <tr key={item.id} className="align-top transition-colors hover:bg-slate-50/60">
                      <td className="px-5 py-3.5">
                        <button type="button" className="text-left" onClick={() => navigate('/quotes/' + item.quoteId)}>
                          <div className="font-medium text-slate-800 hover:text-blue-700">{item.title || '未命名报价'}</div>
                          <div className="mt-0.5 font-mono text-[11px] text-slate-400">{item.quoteNo}</div>
                          <div className="mt-0.5 text-[11px] text-slate-400">{item.customerName || '—'} · {item.ownerName || '—'}</div>
                        </button>
                      </td>
                      <td className="px-4 py-3.5"><Badge tone={meta.tone}>{meta.label}</Badge></td>
                      <td className="px-4 py-3.5 text-xs whitespace-nowrap text-slate-600">
                        <div className="font-medium text-slate-800">{formatMoney(item.totalAmount, item.currency)}</div>
                        <div className="mt-0.5">利润 {formatMoney(item.totalProfit, item.currency)} · 毛利 {formatPercent(item.grossMarginPct)}</div>
                      </td>
                      <td className="px-4 py-3.5 text-xs leading-5 text-slate-500">
                        <div>{item.requestedBy?.name ?? '—'} 提交 · {formatDateTime(item.requestedAt)}</div>
                        <div>{item.decidedBy?.name ?? '—'} 处理 · {formatDateTime(item.decidedAt)}</div>
                      </td>
                      <td className="max-w-[300px] px-5 py-3.5 text-xs leading-5 text-slate-600">
                        <div><span className="text-slate-400">触发：</span>{item.triggerReason}</div>
                        {item.requestNote ? <div><span className="text-slate-400">说明：</span>{item.requestNote}</div> : null}
                        {item.decisionNote ? <div><span className="text-slate-400">{item.status === 'rejected' ? '驳回：' : '意见：'}</span>{item.decisionNote}</div> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <Modal
        open={target !== null}
        onClose={() => { if (!acting) setTarget(null); }}
        title={mode === 'approve' ? '通过报价审批' : '驳回报价审批'}
        subtitle={target ? target.quoteNo + ' · ' + (target.title || '未命名报价') : undefined}
        size="md"
        footer={
          <>
            <Button variant="outline" disabled={acting} onClick={() => setTarget(null)}>取消</Button>
            <Button variant={mode === 'reject' ? 'danger' : 'primary'} disabled={acting} onClick={() => void submitDecision()}>
              {acting ? <Spinner /> : mode === 'reject' ? <X size={15} /> : <Check size={15} />}
              {mode === 'reject' ? '确认驳回' : '确认通过'}
            </Button>
          </>
        }
      >
        <Field label={mode === 'reject' ? '驳回原因' : '审批意见（选填）'} required={mode === 'reject'}>
          <Textarea
            rows={4}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={mode === 'reject' ? '说明需要调整的价格、条款或资料，便于提交人修改后重新提交。' : '如：同意按此价格与条款执行。'}
          />
        </Field>
      </Modal>

      <Modal
        open={settingsOpen}
        onClose={() => { if (!savingSettings) setSettingsOpen(false); }}
        title="报价审批规则配置"
        subtitle="保存后立即生效，作用于新的提交、生成正式版本与审批操作；已锁定的历史审批快照不会改写。"
        size="md"
        footer={
          <>
            <Button variant="outline" disabled={savingSettings} onClick={() => setSettingsOpen(false)}>取消</Button>
            <Button disabled={savingSettings} onClick={() => void saveSettings()}>
              {savingSettings ? <Spinner /> : <Check size={15} />}
              {savingSettings ? '保存中…' : '保存规则'}
            </Button>
          </>
        }
      >
        <form id="approval-settings-form" className="space-y-4" onSubmit={(e) => { e.preventDefault(); void saveSettings(); }}>
          <Field label="最低毛利率（%）" required hint="可填 0–100；毛利率低于该值时触发审批；预估总利润为负时始终触发审批。填 0 表示只拦截负毛利。">
            <Input
              type="number"
              min={0}
              max={100}
              step={0.1}
              value={marginInput}
              onChange={(e) => setMarginInput(e.target.value)}
              aria-label="最低毛利率"
            />
          </Field>
          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3.5">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600"
              checked={blockSelfInput}
              onChange={(e) => setBlockSelfInput(e.target.checked)}
            />
            <span>
              <span className="block text-sm font-medium text-slate-800">提交人不可自审</span>
              <span className="mt-0.5 block text-xs leading-5 text-slate-500">开启后，报价的提交人即使拥有审批权限，也不能通过或驳回自己提交的待审批申请，必须由其他审批人处理。</span>
            </span>
          </label>
          <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
        </form>
      </Modal>
    </div>
  );
}

function Metric({ label, value, danger }: { label: string; value: string; danger?: boolean }) {
  return (
    <div className="rounded-xl bg-slate-50/80 px-3 py-2.5">
      <div className="text-[11px] font-medium text-slate-500">{label}</div>
      <div className={cn('mt-1 truncate text-base font-semibold tabular-nums', danger ? 'text-rose-600' : 'text-slate-900')}>{value}</div>
    </div>
  );
}

