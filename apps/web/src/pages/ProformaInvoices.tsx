import { useEffect, useMemo, useState, type SyntheticEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Check, Download, Eye, FileText, Link2, Search, X } from 'lucide-react';
import {
  Badge,
  Button,
  EmptyState,
  Field,
  Input,
  LoadingBlock,
  Modal,
  PageHeader,
  Spinner,
  Textarea,
  cn,
} from '../components/ui';
import { useToast } from '../components/Toast';
import {
  api,
  errorMessage,
  type PiStatus,
  type ProformaInvoiceSummary,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime, formatMoney, type Tone } from '../lib/format';

const PI_STATUS_META: Record<PiStatus, { label: string; tone: Tone }> = {
  issued: { label: '待赢单 · Issued', tone: 'blue' },
  won: { label: '已赢单 · Won', tone: 'green' },
  cancelled: { label: '已作废 · Cancelled', tone: 'gray' },
};

const FILTERS: { value: 'all' | PiStatus; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'issued', label: '待赢单' },
  { value: 'won', label: '已赢单' },
  { value: 'cancelled', label: '已作废' },
];

export default function ProformaInvoices() {
  const { can } = useAuth();
  const canCreateQuotes = can('quotes.create');
  const canWinPi = can('pi.win');
  const toast = useToast();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [pis, setPis] = useState<ProformaInvoiceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [statusFilter, setStatusFilter] = useState<'all' | PiStatus>('all');
  const [keyword, setKeyword] = useState('');

  const [previewPi, setPreviewPi] = useState<ProformaInvoiceSummary | null>(null);
  const [previewHeight, setPreviewHeight] = useState(1160);
  const [actionPi, setActionPi] = useState<ProformaInvoiceSummary | null>(null);
  const [actionMode, setActionMode] = useState<'won' | 'cancel'>('won');
  const [reason, setReason] = useState('');
  const [acting, setActing] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api<{ pis: ProformaInvoiceSummary[] }>('/api/proforma-invoices', { signal: controller.signal })
      .then((res) => {
        setPis(res.pis);
        setError(null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if ((err as Error).name !== 'AbortError') {
          setError(errorMessage(err));
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [reloadKey]);

  // 从报价编辑器签发 PI 后跳转过来时自动打开预览
  const highlight = searchParams.get('highlight');
  useEffect(() => {
    if (!highlight || pis.length === 0) return;
    const found = pis.find((p) => String(p.id) === highlight);
    if (found) {
      setPreviewHeight(1160);
      setPreviewPi(found);
    }
    setSearchParams({}, { replace: true });
  }, [highlight, pis, setSearchParams]);

  const counts = useMemo(
    () => ({
      all: pis.length,
      issued: pis.filter((p) => p.status === 'issued').length,
      won: pis.filter((p) => p.status === 'won').length,
      cancelled: pis.filter((p) => p.status === 'cancelled').length,
    }),
    [pis],
  );

  const filtered = useMemo(() => {
    const k = keyword.trim().toLowerCase();
    return pis.filter((p) => {
      if (statusFilter !== 'all' && p.status !== statusFilter) return false;
      if (!k) return true;
      return [p.piNo, p.customerName, p.quoteNo ?? '', p.wonNote ?? '', p.cancelReason ?? ''].join(' ').toLowerCase().includes(k);
    });
  }, [pis, statusFilter, keyword]);

  const openPreview = (pi: ProformaInvoiceSummary) => {
    setPreviewHeight(1160);
    setPreviewPi(pi);
  };

  const openAction = (pi: ProformaInvoiceSummary, mode: 'won' | 'cancel') => {
    setPreviewPi(null);
    setActionPi(pi);
    setActionMode(mode);
    setReason('');
  };

  const handleFrameLoad = (event: SyntheticEvent<HTMLIFrameElement>) => {
    try {
      const doc = event.currentTarget.contentDocument;
      if (doc) setPreviewHeight(Math.max(1160, doc.documentElement.scrollHeight + 8));
    } catch {
      // 忽略测量失败
    }
  };

  const submitAction = async () => {
    if (!actionPi) return;
    setActing(true);
    try {
      const path = '/api/proforma-invoices/' + actionPi.id + '/' + actionMode;
      const body = actionMode === 'won' ? { note: reason.trim() } : { reason: reason.trim() };
      const res = await api<{ pi: ProformaInvoiceSummary }>(path, { method: 'POST', body });
      toast.success(actionMode === 'won' ? '已标记赢单：' + res.pi.piNo : '已作废 PI：' + res.pi.piNo + '，来源报价已恢复为可修订');
      setActionPi(null);
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setActing(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="报价管理"
        title="形式发票（PI）"
        description="由已发送的报价版本签发。签发即冻结公司抬头、银行账号、商品、单价、总额与模板样式快照，来源报价同步锁定；支持标记赢单交接，或作废后回到报价派生新版本。"
        actions={
          <>
            <Button variant="outline" onClick={() => navigate('/quotes')}>
              报价列表
            </Button>
            <Button onClick={() => navigate('/quotes?new=1')} disabled={!canCreateQuotes}>
              <FileText size={15} />
              新建报价
            </Button>
          </>
        }
      />

      {/* 流程提示 */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-2xl border border-white/70 bg-white/75 px-4 py-3 text-[11px] leading-5 text-slate-500 shadow-sm backdrop-blur-xl">
        <span className="font-medium text-slate-700">售前单据流程</span>
        <span>草稿</span>
        <span className="text-slate-300">→</span>
        <span>生成正式版本（已发送）</span>
        <span className="text-slate-300">→</span>
        <span className="font-medium text-blue-700">签发 PI（不可变快照 + 锁定来源报价）</span>
        <span className="text-slate-300">→</span>
        <span className="text-emerald-700">客户回签 → 标记赢单（Won）</span>
        <span className="text-slate-300">/</span>
        <span>作废 → 来源报价回到「已发送」→ 可派生新版本</span>
      </div>

      {/* 状态筛选 + 搜索 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 rounded-xl border border-white/70 bg-white/75 p-1 shadow-sm backdrop-blur-xl">
          {FILTERS.map((f) => {
            const active = statusFilter === f.value;
            return (
              <button
                key={f.value}
                type="button"
                onClick={() => setStatusFilter(f.value)}
                className={cn(
                  'inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-xs font-medium transition',
                  active ? 'bg-white text-blue-700 shadow-sm ring-1 ring-slate-200/80' : 'text-slate-500 hover:text-slate-800',
                )}
              >
                {f.label}
                <span className={cn('rounded-full px-1.5 py-0.5 text-[10px] tabular-nums', active ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-500')}>
                  {counts[f.value]}
                </span>
              </button>
            );
          })}
        </div>
        <div className="relative">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <Input
            className="w-[320px] pl-9"
            placeholder="搜索 PI 号 / 客户 / 来源报价"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
        </div>
      </div>

      {loading ? (
        <LoadingBlock label="加载形式发票…" />
      ) : error ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error}</div>
      ) : pis.length === 0 ? (
        <EmptyState
          title="还没有形式发票（PI）"
          description="先打开一张报价单，在「预览与导出」页签生成正式版本并标记已发送，再点击「签发形式发票 PI」。签发后 PI 会出现在这里，并可下载 PDF、标记赢单或作废。"
          action={
            <Button size="sm" onClick={() => navigate('/quotes')}>
              去报价列表
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        <EmptyState title="没有符合条件的 PI" description="换个状态筛选或搜索关键词试试。" />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1120px] text-left text-sm">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/70 text-[11px] font-medium text-slate-400">
                  <th className="px-5 py-3">PI 编号 / 来源报价</th>
                  <th className="px-4 py-3">客户</th>
                  <th className="px-4 py-3 text-right">总金额</th>
                  <th className="px-4 py-3">状态</th>
                  <th className="px-4 py-3">签发时间</th>
                  <th className="px-5 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((pi) => {
                  const meta = PI_STATUS_META[pi.status];
                  return (
                    <tr key={pi.id} className="align-top transition-colors hover:bg-slate-50/60">
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-2">
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-600">
                            <FileText size={16} />
                          </span>
                          <div>
                            <div className="font-mono text-[13px] font-semibold text-slate-800">{pi.piNo}</div>
                            <div className="mt-0.5 text-[11px] text-slate-400">
                              来源 {pi.quoteNo || '报价单'} · v{pi.versionNo} · {pi.language === 'zh' ? '中文' : 'EN'} ·{' '}
                              {pi.templateCode === 'modern' ? '现代蓝' : '经典'}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="max-w-[170px] truncate text-[13px] font-medium text-slate-700">{pi.customerName || '—'}</div>
                      </td>
                      <td className="px-4 py-3.5 text-right font-semibold whitespace-nowrap tabular-nums text-slate-900">
                        {formatMoney(pi.totalAmount, pi.currency)}
                      </td>
                      <td className="px-4 py-3.5">
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                        {pi.status === 'won' && pi.wonNote ? (
                          <div className="mt-1 max-w-[180px] truncate text-[11px] text-slate-400" title={pi.wonNote}>
                            交接：{pi.wonNote}
                          </div>
                        ) : null}
                        {pi.status === 'cancelled' && pi.cancelReason ? (
                          <div className="mt-1 max-w-[180px] truncate text-[11px] text-slate-400" title={pi.cancelReason}>
                            原因：{pi.cancelReason}
                          </div>
                        ) : null}
                      </td>
                      <td className="px-4 py-3.5 text-xs leading-5 whitespace-nowrap text-slate-500">
                        {formatDateTime(pi.issuedAt)}
                        {pi.status === 'won' && pi.wonAt ? (
                          <div className="text-[11px] text-emerald-600">赢单 {formatDateTime(pi.wonAt)}</div>
                        ) : null}
                        {pi.status === 'cancelled' && pi.cancelledAt ? (
                          <div className="text-[11px] text-slate-400">作废 {formatDateTime(pi.cancelledAt)}</div>
                        ) : null}
                      </td>
                      <td className="px-5 py-3.5">
                        <div className="flex flex-nowrap items-center justify-end gap-1.5">
                          <Button variant="outline" size="sm" onClick={() => openPreview(pi)}>
                            <Eye size={13} />
                            预览
                          </Button>
                          <a
                            href={'/api/proforma-invoices/' + pi.id + '/pdf'}
                            className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50"
                          >
                            <Download size={13} />
                            PDF
                          </a>
                    {canWinPi && pi.status === 'issued' ? (
                            <>
                              <Button size="sm" onClick={() => openAction(pi, 'won')}>
                                <Check size={13} />
                                标记赢单
                              </Button>
                              <Button variant="danger" size="sm" onClick={() => openAction(pi, 'cancel')}>
                                <X size={13} />
                                作废
                              </Button>
                            </>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 预览弹窗 */}
      <Modal
        open={previewPi !== null}
        onClose={() => setPreviewPi(null)}
        title={previewPi ? previewPi.piNo + ' · 形式发票预览' : '形式发票预览'}
        subtitle={
          previewPi
            ? previewPi.customerName + ' · 来源 ' + (previewPi.quoteNo || '—') + ' v' + previewPi.versionNo + ' · 快照已冻结'
            : undefined
        }
        size="3xl"
        footer={
          previewPi ? (
            <>
                  {canWinPi && previewPi.status !== 'cancelled' ? (
                <Button
                  variant="outline"
                  onClick={() => {
                    const target = previewPi;
                    setPreviewPi(null);
                    navigate('/share-links?doc=' + encodeURIComponent('pi:' + target.id));
                  }}
                >
                  <Link2 size={14} />
                  生成分享链接
                </Button>
              ) : null}
              <a
                href={'/api/proforma-invoices/' + previewPi.id + '/pdf'}
                className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50"
              >
                <Download size={15} />
                下载 PDF
              </a>
                  {canWinPi && previewPi.status === 'issued' ? (
                <>
                  <Button variant="outline" onClick={() => openAction(previewPi, 'cancel')}>
                    <X size={14} />
                    作废 PI
                  </Button>
                  <Button onClick={() => openAction(previewPi, 'won')}>
                    <Check size={15} />
                    标记赢单
                  </Button>
                </>
              ) : null}
              <Button variant="outline" onClick={() => setPreviewPi(null)}>
                关闭
              </Button>
            </>
          ) : undefined
        }
      >
        {previewPi ? (
          <div className="flex justify-center overflow-x-auto rounded-xl bg-slate-200/60 p-3 sm:p-4">
            <iframe
              key={previewPi.id}
              title="形式发票预览"
              src={'/api/proforma-invoices/' + previewPi.id + '/print'}
              onLoad={handleFrameLoad}
              style={{ width: '794px', height: previewHeight + 'px' }}
              className="shrink-0 rounded border-0 bg-white shadow-lg shadow-slate-900/15"
            />
          </div>
        ) : null}
      </Modal>

      {/* 赢单 / 作废 弹窗 */}
      <Modal
        open={actionPi !== null}
        onClose={() => {
          if (!acting) setActionPi(null);
        }}
        title={
          actionMode === 'won'
            ? '标记赢单 · ' + (actionPi?.piNo ?? '')
            : '作废 PI · ' + (actionPi?.piNo ?? '')
        }
        subtitle={
          actionMode === 'won'
            ? '确认已收到客户回签后标记赢单并记录交接备注；赢单后状态不可回退。'
            : '作废后 PI 继续留档（状态变为已作废），来源报价恢复为「已发送」，可派生新版本重新报价或重新签发 PI。'
        }
        size="md"
        footer={
          <>
            <Button variant="outline" disabled={acting} onClick={() => setActionPi(null)}>
              取消
            </Button>
            <Button variant={actionMode === 'cancel' ? 'danger' : 'primary'} disabled={acting} onClick={() => void submitAction()}>
              {acting ? <Spinner /> : actionMode === 'won' ? <Check size={15} /> : <X size={15} />}
              {actionMode === 'won' ? '确认赢单' : '确认作废'}
            </Button>
          </>
        }
      >
        <Field label={actionMode === 'won' ? '赢单交接备注（选填）' : '作废原因（选填）'}>
          <Textarea
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={
              actionMode === 'won'
                ? '如：客户已回签 PI，交期 30 天，订金下周安排…'
                : '如：客户要求调整数量 / 价格，重新报价…'
            }
          />
        </Field>
        {actionPi ? (
          <div className="mt-4 rounded-xl bg-slate-50 px-3.5 py-3 text-xs leading-5 text-slate-500">
            <div>
              客户：<span className="font-medium text-slate-700">{actionPi.customerName}</span>
            </div>
            <div>
              金额：<span className="font-medium text-slate-700">{formatMoney(actionPi.totalAmount, actionPi.currency)}</span>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
