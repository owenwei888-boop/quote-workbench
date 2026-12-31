import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Copy, FileText, Plus, Search } from 'lucide-react';
import {
  Badge,
  Button,
  EmptyState,
  Field,
  Input,
  LoadingBlock,
  Modal,
  PageHeader,
  Select,
  Spinner,
  cn,
} from '../components/ui';
import { useToast } from '../components/Toast';
import { api, errorMessage, type Customer, type QuoteDetail, type QuoteStatus, type QuoteSummary } from '../lib/api';
import { useAuth } from '../lib/auth';
import { QUOTE_STATUS_META, formatDateTime, formatMoney, formatPercent } from '../lib/format';

const STATUS_OPTIONS: { value: string; label: string }[] = [
  { value: 'all', label: '全部状态' },
  { value: 'draft', label: '草稿' },
  { value: 'pending_approval', label: '待审批' },
  { value: 'approved', label: '已批准' },
  { value: 'sent', label: '已发送' },
  { value: 'pi_issued', label: 'PI 已签发' },
  { value: 'won', label: '已赢单' },
  { value: 'lost', label: '已丢单' },
  { value: 'accepted', label: '已接受' },
  { value: 'rejected', label: '已拒绝' },
  { value: 'expired', label: '已过期' },
];

export default function Quotes() {
  const { can } = useAuth();
  const canCreateQuotes = can('quotes.create');
  const canViewCost = can('quotes.cost.view');
  const toast = useToast();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [quotes, setQuotes] = useState<QuoteSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [statusFilter, setStatusFilter] = useState('all');
  const [search, setSearch] = useState('');

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [customerId, setCustomerId] = useState('');
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [duplicatingId, setDuplicatingId] = useState<number | null>(null);

  const openCreate = useCallback(() => {
    setCustomerId((prev) => prev || (customers[0] ? String(customers[0].id) : ''));
    setTitle('');
    setCreateOpen(true);
  }, [customers]);

  useEffect(() => {
    void api<{ customers: Customer[] }>('/api/customers')
      .then((res) => setCustomers(res.customers))
      .catch(() => undefined);
  }, []);

  // 从数据概览 / 客户页带 ?new=1 进入时自动打开新建弹窗
  useEffect(() => {
    if (canCreateQuotes && searchParams.get('new') === '1') {
      setCreateOpen(true);
      setCustomerId((prev) => prev || (customers[0] ? String(customers[0].id) : ''));
      setSearchParams({}, { replace: true });
    }
  }, [canCreateQuotes, searchParams, setSearchParams, customers]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams();
      if (statusFilter !== 'all') params.set('status', statusFilter);
      if (search.trim()) params.set('search', search.trim());
      const qs = params.toString();
      api<{ quotes: QuoteSummary[] }>(`/api/quotes${qs ? `?${qs}` : ''}`, { signal: controller.signal })
        .then((res) => {
          setQuotes(res.quotes);
          setError(null);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if ((err as Error).name !== 'AbortError') {
            setError(errorMessage(err));
            setLoading(false);
          }
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [statusFilter, search, reloadKey]);

  useEffect(() => {
    if (!createOpen) return;
    if (!customerId && customers[0]) setCustomerId(String(customers[0].id));
  }, [createOpen, customerId, customers]);

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!customerId) {
      toast.error('请选择客户');
      return;
    }
    setCreating(true);
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/quotes', {
        method: 'POST',
        body: { customerId: Number(customerId), title: title.trim() },
      });
      toast.success(`已创建草稿 ${res.quote.quoteNo}`);
      setCreateOpen(false);
      navigate(`/quotes/${res.quote.id}`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  const handleDuplicate = async (quote: QuoteSummary) => {
    setDuplicatingId(quote.id);
    try {
      const res = await api<{ quote: QuoteDetail }>(`/api/quotes/${quote.id}/duplicate`, { method: 'POST' });
      toast.success(`已复制为新草稿 ${res.quote.quoteNo}`);
      navigate(`/quotes/${res.quote.id}`);
    } catch (err) {
      toast.error(errorMessage(err));
      setDuplicatingId(null);
      setReloadKey((k) => k + 1);
    }
  };

  const selectedCustomer = customers.find((c) => String(c.id) === customerId);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="核心业务"
        title="报价管理"
        description="每张报价单都以「客户与条款 → 产品与价格 → 装柜试算 → 预览导出」组织，四个页签可自由跳转。"
        actions={
          canCreateQuotes ? (
            <>
              <Button variant="outline" onClick={() => navigate('/quotes/pi')}>
                形式发票 PI
              </Button>
              <Button onClick={openCreate}>
                <Plus size={16} />
                新建报价
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => navigate('/quotes/pi')}>
                形式发票 PI
              </Button>
              <Badge tone="amber">销售视图 · 只读</Badge>
            </>
          )
        }
      />

      {!canViewCost ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs leading-5 text-amber-800">
          当前角色不可查看成本：金额与单价正常显示，采购底价、加点与利润已由服务端脱敏。
        </div>
      ) : null}

      {/* 筛选条 */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <Input
            className="w-[280px] pl-9"
            placeholder="搜索报价号 / 标题 / 客户"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Select className="w-[150px]" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
          {STATUS_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </Select>
        <span className="ml-auto text-xs text-slate-400">共 {quotes.length} 张报价单</span>
      </div>

      {loading ? (
        <LoadingBlock label="加载报价列表…" />
      ) : error ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error}</div>
      ) : quotes.length === 0 ? (
        <EmptyState
          title={search || statusFilter !== 'all' ? '没有符合条件的报价单' : '还没有报价单'}
          description={
            search || statusFilter !== 'all'
              ? '换个关键词或状态筛选试试。'
              : '选择客户创建第一张草稿，再从产品库添加产品自动算价。'
          }
          action={
            canCreateQuotes && !search && statusFilter === 'all' ? (
              <Button size="sm" onClick={openCreate}>
                <Plus size={14} />
                新建报价
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-sm">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/60 text-[11px] font-medium text-slate-400">
                  <th className="px-5 py-3">报价号 / 标题</th>
                  <th className="px-4 py-3">客户</th>
                  <th className="px-4 py-3">状态</th>
                  <th className="px-4 py-3">明细</th>
                  <th className="px-4 py-3 text-right">总金额</th>
                  {canViewCost ? <th className="px-4 py-3 text-right">毛利率 / 加成率</th> : null}
                  <th className="px-4 py-3">更新时间</th>
                  {canCreateQuotes ? <th className="px-5 py-3 text-right">操作</th> : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {quotes.map((q) => {
                  const meta = QUOTE_STATUS_META[q.status as QuoteStatus] ?? QUOTE_STATUS_META.draft;
                  return (
                    <tr
                      key={q.id}
                      onClick={() => navigate(`/quotes/${q.id}`)}
                      className="cursor-pointer align-middle transition-colors hover:bg-slate-50/70"
                    >
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-2">
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-600">
                            <FileText size={16} />
                          </span>
                          <div className="min-w-0">
                            <div className="max-w-[260px] truncate font-medium text-slate-800">{q.title || '未命名报价'}</div>
                            <div className="mt-0.5 font-mono text-[11px] text-slate-400">{q.quoteNo}</div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="max-w-[180px] truncate text-[13px] text-slate-700">{q.customerName}</div>
                        <div className="mt-0.5 text-[11px] text-slate-400">
                          {q.currency} · {q.tradeTerm} · {q.language === 'zh' ? '中文' : 'EN'}
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                      </td>
                      <td className="px-4 py-3.5 text-xs whitespace-nowrap text-slate-500">
                        {q.itemCount} 行 · {q.totalQty} 件
                      </td>
                      <td className="px-4 py-3.5 text-right font-semibold whitespace-nowrap tabular-nums text-slate-900">
                        {formatMoney(q.totalAmount, q.currency)}
                      </td>
                      {canViewCost ? (
                        <td className="px-4 py-3.5 text-right whitespace-nowrap">
                          <div className="text-[13px] font-medium tabular-nums text-slate-700">{formatPercent(q.grossMarginPct)}</div>
                          <div className="mt-0.5 text-[11px] text-slate-400 tabular-nums">加成 {formatPercent(q.markupOnCostPct)}</div>
                        </td>
                      ) : null}
                      <td className="px-4 py-3.5 text-xs whitespace-nowrap text-slate-400">{formatDateTime(q.updatedAt)}</td>
                      {canCreateQuotes ? (
                        <td className="px-5 py-3.5 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={(e) => {
                                e.stopPropagation();
                                navigate(`/quotes/${q.id}`);
                              }}
                            >
                              打开
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              title="复制为新草稿"
                              disabled={duplicatingId === q.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleDuplicate(q);
                              }}
                            >
                              {duplicatingId === q.id ? <Spinner /> : <Copy size={13} />}
                              复制
                            </Button>
                          </div>
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 新建报价弹窗 */}
      <Modal
        open={createOpen}
        onClose={() => {
          if (!creating) setCreateOpen(false);
        }}
        title="新建报价单"
        subtitle="系统会自动带入客户默认币种、语言、贸易术语与最新汇率，创建后进入草稿。"
        size="md"
        footer={
          <>
            <Button variant="outline" disabled={creating} onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button type="submit" form="create-quote-form" disabled={creating || customers.length === 0}>
              {creating ? <Spinner /> : <Plus size={15} />}
              {creating ? '创建中…' : '创建草稿并开始报价'}
            </Button>
          </>
        }
      >
        {customers.length === 0 ? (
          <p className="rounded-xl bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-800">
            还没有客户档案。请先到「客户管理」新增客户，再回来新建报价。
          </p>
        ) : (
          <form id="create-quote-form" className="space-y-4" onSubmit={handleCreate}>
            <Field label="客户" required>
              <Select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.country ? ` · ${c.country}` : ''}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="报价标题（内部识别用，可稍后修改）">
              <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：太阳能深潜泵样机报价" />
            </Field>
            {selectedCustomer ? (
              <div className="grid grid-cols-3 gap-2 rounded-xl bg-slate-50 p-3 text-center">
                <div>
                  <div className="text-[10px] tracking-wider text-slate-400">默认币种</div>
                  <div className="mt-1 text-sm font-semibold text-slate-800">{selectedCustomer.defaultCurrency}</div>
                </div>
                <div>
                  <div className="text-[10px] tracking-wider text-slate-400">贸易术语</div>
                  <div className="mt-1 text-sm font-semibold text-slate-800">{selectedCustomer.defaultTradeTerm}</div>
                </div>
                <div>
                  <div className="text-[10px] tracking-wider text-slate-400">报价语言</div>
                  <div className="mt-1 text-sm font-semibold text-slate-800">{selectedCustomer.language === 'zh' ? '中文' : 'English'}</div>
                </div>
              </div>
            ) : null}
            {selectedCustomer && selectedCustomer.defaultCurrency !== 'USD' ? (
              <p className={cn('rounded-lg px-3 py-2 text-[11px] leading-5', 'bg-blue-50 text-blue-700')}>
                该客户默认使用 {selectedCustomer.defaultCurrency} 报价；请确认「基础资料 → 汇率」中已录入对应汇率，否则创建会失败。
              </p>
            ) : null}
          </form>
        )}
      </Modal>
    </div>
  );
}
