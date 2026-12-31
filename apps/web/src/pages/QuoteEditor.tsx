import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRightLeft, Check, Copy, Save, Send, Trash2, Undo2, X } from 'lucide-react';
import {
  Badge,
  Button,
  Field,
  Input,
  LoadingBlock,
  Modal,
  Select,
  Spinner,
  Textarea,
  cn,
} from '../components/ui';
import { useToast } from '../components/Toast';
import ItemsTab from '../components/quote/ItemsTab';
import LoadingTab from '../components/quote/LoadingTab';
import PreviewTab from '../components/quote/PreviewTab';
import {
  api,
  errorMessage,
  type Customer,
  type DocLanguage,
  type DocTemplate,
  type Product,
  type QuoteDetail,
  type QuoteTemplate,
  type QuoteVersion,
  type SettingsData,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { QUOTE_STATUS_META, formatDateTime, formatMoney, formatPercent } from '../lib/format';

type TabId = 'header' | 'items' | 'loading' | 'preview';

interface HeaderDraft {
  title: string;
  customerId: number;
  companyProfileId: number | null;
  bankAccountId: number | null;
  termTemplateId: number | null;
  language: 'zh' | 'en';
  tradeTerm: string;
  portLoading: string;
  portDischarge: string;
  validUntil: string;
  paymentTermsOverride: string;
  note: string;
  fxRate: string;
}

function toHeaderDraft(q: QuoteDetail): HeaderDraft {
  return {
    title: q.title,
    customerId: q.customerId,
    companyProfileId: q.companyProfileId,
    bankAccountId: q.bankAccountId,
    termTemplateId: q.termTemplateId,
    language: q.language,
    tradeTerm: q.tradeTerm,
    portLoading: q.portLoading,
    portDischarge: q.portDischarge,
    validUntil: q.validUntil ?? '',
    paymentTermsOverride: q.paymentTermsOverride ?? '',
    note: q.note,
    fxRate: String(q.fxRate),
  };
}

function isHeaderDirty(q: QuoteDetail, h: HeaderDraft): boolean {
  const fx = Number(h.fxRate);
  return (
    h.title !== q.title ||
    h.customerId !== q.customerId ||
    h.companyProfileId !== q.companyProfileId ||
    h.bankAccountId !== q.bankAccountId ||
    h.termTemplateId !== q.termTemplateId ||
    h.language !== q.language ||
    h.tradeTerm !== q.tradeTerm ||
    h.portLoading !== q.portLoading ||
    h.portDischarge !== q.portDischarge ||
    h.validUntil !== (q.validUntil ?? '') ||
    h.paymentTermsOverride !== (q.paymentTermsOverride ?? '') ||
    h.note !== q.note ||
    !Number.isFinite(fx) ||
    fx !== q.fxRate
  );
}

export default function QuoteEditor() {
  const { id } = useParams();
  const quoteId = Number(id);
  const validId = Number.isInteger(quoteId) && quoteId > 0;
  const { can } = useAuth();
  const canCreateQuotes = can('quotes.create');
  const canIssueQuotes = can('quotes.issue');
  const canViewCost = can('quotes.cost.view') || can('products.manage');
  const canPriceEdit = can('quotes.price.edit');
  const canViewCustomers = can('customers.view');
  const canViewProducts = can('products.view');
  const toast = useToast();
  const navigate = useNavigate();

  const [detail, setDetail] = useState<QuoteDetail | null>(null);
  const [headerDraft, setHeaderDraft] = useState<HeaderDraft | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [versions, setVersions] = useState<QuoteVersion[]>([]);
  const [quoteTemplates, setQuoteTemplates] = useState<QuoteTemplate[]>([]);
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>('items');
  const [savingHeader, setSavingHeader] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [approvalModal, setApprovalModal] = useState<'approve' | 'reject' | null>(null);
  const [approvalNote, setApprovalNote] = useState('');
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferTargets, setTransferTargets] = useState<{ id: number; name: string; departmentName: string | null }[]>([]);
  const [transferOwnerId, setTransferOwnerId] = useState('');
  const [transferring, setTransferring] = useState(false);

  useEffect(() => {
    if (!validId) {
      setLoadError('报价单 ID 不合法');
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setBusyAction(false);
    setSavedAt(null);
    setTab('items');
    setVersions([]);
    Promise.all([
      api<{ quote: QuoteDetail }>('/api/quotes/' + quoteId),
      canViewCustomers ? api<{ customers: Customer[] }>('/api/customers') : Promise.resolve({ customers: [] }),
      canViewProducts ? api<{ products: Product[] }>('/api/products?withVariants=1') : Promise.resolve({ products: [] }),
      api<SettingsData>('/api/settings'),
      api<{ versions: QuoteVersion[] }>('/api/quotes/' + quoteId + '/versions'),
      api<{ templates: QuoteTemplate[] }>('/api/quote-templates?active=1'),
    ])
      .then(([q, c, p, s, v, t]) => {
        if (cancelled) return;
        setDetail(q.quote);
        setHeaderDraft(toHeaderDraft(q.quote));
        setCustomers(c.customers);
        setProducts(p.products);
        setVersions(v.versions);
        setQuoteTemplates(t.templates);
        setSettings(s);
        setLoadError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [quoteId, validId, canViewCustomers, canViewProducts]);

  const editable = Boolean(detail && detail.canEdit);
  const dirty = Boolean(detail && headerDraft && isHeaderDirty(detail, headerDraft));

  const saveHeader = async (): Promise<boolean> => {
    if (!detail || !headerDraft || !editable) return true;
    if (!isHeaderDirty(detail, headerDraft)) return true;
    const fx = Number(headerDraft.fxRate);
    if (!Number.isFinite(fx) || fx <= 0) {
      toast.error('汇率必须是大于 0 的数字');
      return false;
    }
    setSavingHeader(true);
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/quotes/' + detail.id, {
        method: 'PUT',
        body: {
          title: headerDraft.title.trim(),
          customerId: headerDraft.customerId,
          companyProfileId: headerDraft.companyProfileId,
          bankAccountId: headerDraft.bankAccountId,
          termTemplateId: headerDraft.termTemplateId,
          language: headerDraft.language,
          tradeTerm: headerDraft.tradeTerm,
          portLoading: headerDraft.portLoading.trim(),
          portDischarge: headerDraft.portDischarge.trim(),
          validUntil: headerDraft.validUntil || null,
          paymentTermsOverride: headerDraft.paymentTermsOverride.trim() ? headerDraft.paymentTermsOverride : null,
          note: headerDraft.note.trim(),
          fxRate: fx,
        },
      });
      setDetail(res.quote);
      setHeaderDraft(toHeaderDraft(res.quote));
      setSavedAt(new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }));
      toast.success('草稿已保存');
      return true;
    } catch (err) {
      toast.error(errorMessage(err));
      return false;
    } finally {
      setSavingHeader(false);
    }
  };

  // Ctrl+S / Cmd+S 保存草稿
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (editable && dirty && !savingHeader) void saveHeader();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const updateItem = async (itemId: number, body: Record<string, unknown>): Promise<boolean> => {
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/quotes/' + quoteId + '/items/' + itemId, {
        method: 'PUT',
        body,
      });
      setDetail(res.quote);
      return true;
    } catch (err) {
      toast.error(errorMessage(err));
      return false;
    }
  };

  const deleteItem = async (itemId: number): Promise<void> => {
    if (!window.confirm('确定删除该明细行吗？')) return;
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/quotes/' + quoteId + '/items/' + itemId, {
        method: 'DELETE',
      });
      setDetail(res.quote);
      toast.success('明细行已删除');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const batchMarkup = async (pct: number): Promise<boolean> => {
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/quotes/' + quoteId + '/batch-markup', {
        method: 'POST',
        body: { markupPct: pct },
      });
      setDetail(res.quote);
      toast.success('已将全部明细改为按成本加成 ' + pct + '%');
      return true;
    } catch (err) {
      toast.error(errorMessage(err));
      return false;
    }
  };

  const addProduct = async (productId: number, variantId: number | null): Promise<boolean> => {
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/quotes/' + quoteId + '/items', {
        method: 'POST',
        body: { productId, variantId, qty: 1, priceMode: 'percent', markupPct: 20 },
      });
      setDetail(res.quote);
      toast.success(variantId === null ? '已加入主产品明细（1 件）' : '已加入规格变体明细（1 件）');
      return true;
    } catch (err) {
      toast.error(errorMessage(err));
      return false;
    }
  };

  const refreshVersions = async (id: number): Promise<void> => {
    const res = await api<{ versions: QuoteVersion[] }>('/api/quotes/' + id + '/versions');
    setVersions(res.versions);
  };

  const issueVersion = async (opts: { language: DocLanguage; templateCode: DocTemplate }): Promise<void> => {
    if (!detail) return;
    setBusyAction(true);
    try {
      const res = await api<{ quote: QuoteDetail; version: { versionNo: number } }>(
        '/api/quotes/' + detail.id + '/issue-version',
        { method: 'POST', body: opts },
      );
      setDetail(res.quote);
      setHeaderDraft(toHeaderDraft(res.quote));
      await refreshVersions(detail.id);
      setSavedAt(null);
      toast.success('已生成正式版本 v' + res.version.versionNo + ' 并标记为已发送');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyAction(false);
    }
  };

  const reviseQuote = async (): Promise<void> => {
    if (!detail) return;
    setBusyAction(true);
    try {
      const res = await api<{ quote: QuoteDetail; fromVersion: number }>(
        '/api/quotes/' + detail.id + '/revise',
        { method: 'POST' },
      );
      setDetail(res.quote);
      setHeaderDraft(toHeaderDraft(res.quote));
      await refreshVersions(detail.id);
      setSavedAt(null);
      toast.success('已基于 v' + res.fromVersion + ' 派生新草稿，修改后发出将生成新版本');
      setTab('items');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyAction(false);
    }
  };

  const issuePi = async (opts: { language: DocLanguage; templateCode: DocTemplate; versionNo?: number }): Promise<void> => {
    if (!detail) return;
    setBusyAction(true);
    try {
      const res = await api<{ pi: { id: number; piNo: string } }>(
        '/api/quotes/' + detail.id + '/proforma-invoices',
        { method: 'POST', body: opts },
      );
      toast.success('已签发形式发票 ' + res.pi.piNo);
      setBusyAction(false);
      navigate('/quotes/pi?highlight=' + res.pi.id);
    } catch (err) {
      toast.error(errorMessage(err));
      setBusyAction(false);
    }
  };

  const duplicateQuote = async () => {
    setBusyAction(true);
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/quotes/' + quoteId + '/duplicate', { method: 'POST' });
      toast.success('已复制为新草稿 ' + res.quote.quoteNo);
      setBusyAction(false);
      navigate('/quotes/' + res.quote.id);
    } catch (err) {
      toast.error(errorMessage(err));
      setBusyAction(false);
    }
  };

  const submitApproval = async () => {
    if (!detail) return;
    if (!window.confirm('确定提交报价 ' + detail.quoteNo + ' 审批吗？提交后内容将锁定，待审批通过或撤回后才能继续编辑。')) return;
    setBusyAction(true);
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/quotes/' + detail.id + '/submit-approval', {
        method: 'POST',
        body: { note: '' },
      });
      setDetail(res.quote);
      setHeaderDraft(toHeaderDraft(res.quote));
      setSavedAt(null);
      toast.success('已提交报价审批');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyAction(false);
    }
  };

  const withdrawApproval = async () => {
    if (!detail) return;
    if (!window.confirm('确定撤回该报价的审批申请吗？撤回后报价将回到草稿，可继续修改。')) return;
    setBusyAction(true);
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/quotes/' + detail.id + '/withdraw-approval', { method: 'POST' });
      setDetail(res.quote);
      setHeaderDraft(toHeaderDraft(res.quote));
      toast.success('已撤回审批，报价回到草稿');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyAction(false);
    }
  };

  const openApprovalModal = (mode: 'approve' | 'reject') => {
    setApprovalNote('');
    setApprovalModal(mode);
  };

  const decideApproval = async () => {
    if (!detail || !approvalModal) return;
    if (approvalModal === 'reject' && !approvalNote.trim()) {
      toast.error('请填写驳回原因');
      return;
    }
    setBusyAction(true);
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/quotes/' + detail.id + '/' + approvalModal, {
        method: 'POST',
        body: approvalModal === 'approve' ? { note: approvalNote.trim() } : { reason: approvalNote.trim() },
      });
      setDetail(res.quote);
      setHeaderDraft(toHeaderDraft(res.quote));
      setApprovalModal(null);
      setApprovalNote('');
      toast.success(approvalModal === 'approve' ? '已通过审批，报价已锁定并可生成正式版本' : '已驳回审批，报价退回草稿供提交人修改');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyAction(false);
    }
  };

  const deleteQuote = async () => {
    if (!detail) return;
    if (!window.confirm('确定删除报价 ' + detail.quoteNo + ' 吗？该操作不可恢复。')) return;
    setBusyAction(true);
    try {
      await api('/api/quotes/' + detail.id, { method: 'DELETE' });
      toast.success('报价已删除');
      navigate('/quotes');
    } catch (err) {
      toast.error(errorMessage(err));
      setBusyAction(false);
    }
  };

  const openTransfer = async () => {
    setTransferOwnerId('');
    setTransferOpen(true);
    try {
      const res = await api<{ users: { id: number; name: string; departmentName: string | null }[] }>('/api/quote-transfer-targets');
      setTransferTargets(res.users);
    } catch (err) {
      toast.error(errorMessage(err));
      setTransferOpen(false);
    }
  };

  const confirmTransfer = async () => {
    if (!detail) return;
    if (!transferOwnerId) {
      toast.error('请选择新的负责人');
      return;
    }
    setTransferring(true);
    try {
      const res = await api<{ ok: boolean; ownerName: string }>('/api/quotes/' + detail.id + '/transfer', {
        method: 'POST',
        body: { ownerId: Number(transferOwnerId) },
      });
      toast.success('已转交给 ' + res.ownerName);
      setTransferOpen(false);
      navigate('/quotes');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setTransferring(false);
    }
  };

  const switchTab = async (next: TabId) => {
    if (next === tab) return;
    if (editable && dirty) {
      const ok = await saveHeader();
      if (!ok) return;
    }
    setTab(next);
  };

  const patchHeader = (patch: Partial<HeaderDraft>) => {
    setHeaderDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  if (loading) return <LoadingBlock label="加载报价单…" />;

  if (loadError || !detail || !headerDraft || !settings) {
    return (
      <div className="space-y-4">
        <Link to="/quotes" className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-800">
          <ArrowLeft size={14} />
          返回报价列表
        </Link>
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">
          加载报价单失败：{loadError ?? '数据不完整'}
        </div>
      </div>
    );
  }

  const statusMeta = QUOTE_STATUS_META[detail.status];
  const tabs: { id: TabId; label: string }[] = [
    { id: 'header', label: '客户与条款' },
    { id: 'items', label: '产品与价格' },
    { id: 'loading', label: '装柜试算' },
    { id: 'preview', label: '预览与导出' },
  ];
  const readOnlyNotice = editable
    ? null
    : detail.status === 'pending_approval'
      ? '报价审批中，内容已锁定；审批通过或撤回后才能继续编辑。'
      : detail.status === 'approved'
        ? '报价已通过审批，内容已锁定，可直接生成正式版本。'
        : !can('quotes.edit')
          ? '当前角色对报价只读。' + (canViewCost ? '' : '底价、加点、利润未下发到浏览器，仅展示客户可见价格。')
          : '当前报价不是草稿状态，内容已锁定，仅供查看。';
  const loadingVersionKey =
    detail.updatedAt + '-' + detail.items.map((item) => item.id + ':' + item.qty).join(',');
  const profit = detail.totals.totalProfit ?? 0;
  const customerLine =
    (detail.customer?.name ?? '—') +
    (detail.customer?.country ? ' · ' + detail.customer.country : '') +
    ' · 负责人 ' +
    (detail.owner?.name ?? '—');

  return (
    <div className="space-y-5">
      {/* 顶部：返回 + 标题 + 操作 */}
      <div>
        <Link to="/quotes" className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 transition-colors hover:text-slate-800">
          <ArrowLeft size={14} />
          返回报价列表
        </Link>
        <div className="mt-3 flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs text-slate-400">{detail.quoteNo}</span>
              <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
              {dirty ? <Badge tone="amber">有未保存修改</Badge> : null}
              {savedAt && !dirty ? <span className="text-[11px] text-emerald-600">已保存 {savedAt}</span> : null}
            </div>
            <h1 className="mt-1.5 truncate text-2xl font-semibold tracking-tight text-slate-900">
              {detail.title || '未命名报价'}
            </h1>
            <p className="mt-1 text-xs text-slate-500">
              {customerLine} · 更新于 {formatDateTime(detail.updatedAt)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {editable ? (
              <Button onClick={() => void saveHeader()} disabled={!dirty || savingHeader}>
                {savingHeader ? <Spinner /> : <Save size={15} />}
                保存草稿
                <kbd className="ml-1 rounded bg-white/20 px-1.5 py-0.5 text-[10px] font-normal">Ctrl+S</kbd>
              </Button>
            ) : null}
            {detail.canSubmitApproval ? (
              <Button variant={detail.approvalRequired ? 'primary' : 'outline'} onClick={() => void submitApproval()} disabled={busyAction || savingHeader}>
                <Send size={14} />
                提交审批
              </Button>
            ) : null}
            {detail.canWithdrawApproval ? (
              <Button variant="outline" onClick={() => void withdrawApproval()} disabled={busyAction}>
                <Undo2 size={14} />
                撤回审批
              </Button>
            ) : null}
            {detail.canApprove ? (
              <>
                <Button onClick={() => openApprovalModal('approve')} disabled={busyAction}>
                  <Check size={15} />
                  通过审批
                </Button>
                <Button variant="danger" onClick={() => openApprovalModal('reject')} disabled={busyAction}>
                  <X size={15} />
                  驳回
                </Button>
              </>
            ) : null}
            {can('quotes.transfer') && detail.status !== 'pending_approval' ? (
              <Button variant="outline" onClick={() => void openTransfer()} disabled={busyAction}>
                <ArrowRightLeft size={14} />
                转交负责人
              </Button>
            ) : null}
            {canCreateQuotes ? (
              <Button variant="outline" onClick={() => void duplicateQuote()} disabled={busyAction}>
                {busyAction ? <Spinner /> : <Copy size={14} />}
                复制报价
              </Button>
            ) : null}
            {detail.canDelete ? (
              <Button variant="danger" onClick={() => void deleteQuote()} disabled={busyAction}>
                <Trash2 size={14} />
                删除报价
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      {/* 汇总条：客户可见总额 + 内部利润（仅 admin） */}
      <div className="grid gap-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm lg:grid-cols-[minmax(0,320px)_1fr]">
        <div>
          <div className="text-[11px] font-medium tracking-wider text-slate-400">报价总金额 · 客户可见</div>
          <div className="mt-1.5 text-3xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {formatMoney(detail.totals.totalAmount, detail.currency)}
          </div>
          <div className="mt-1.5 text-[11px] text-slate-400">
            汇率快照 1 {detail.currency} = {detail.fxRate} CNY · {formatDateTime(detail.fxRateAt)}
          </div>
        </div>
        {canViewCost && detail.profitUnavailableReason === 'COST_FX_MISSING' ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-800 lg:ml-5">
            第三币种采购成本缺少有效汇率，成本、利润与毛利率已隐藏，避免按 1:1 误算。请管理员先在「基础资料 → 汇率」补充对应币种汇率，再提交审批或签发正式版本。
          </div>
        ) : canViewCost ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:border-l lg:border-slate-100 lg:pl-5">
            {[
              { label: '预估总成本', value: formatMoney(detail.totals.totalCost, detail.currency), hint: '固化底价 × 数量' },
              { label: '预估总利润', value: formatMoney(detail.totals.totalProfit, detail.currency), hint: '金额 − 未舍入成本' },
              { label: '成本加成率', value: formatPercent(detail.totals.markupOnCostPct), hint: '利润 ÷ 成本' },
              { label: '毛利率', value: formatPercent(detail.totals.grossMarginPct), hint: '利润 ÷ 金额' },
            ].map((metric) => (
              <div key={metric.label} className="rounded-xl bg-slate-50/80 px-3 py-2.5">
                <div className="text-[11px] font-medium text-slate-500">{metric.label}</div>
                <div className="mt-1 truncate text-base font-semibold tabular-nums text-slate-900">{metric.value}</div>
                <div className="mt-0.5 text-[10px] text-slate-400">{metric.hint}</div>
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded-xl bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-800 lg:ml-5">
            当前角色不可查看成本：本页仅显示客户可见的单价、小计与总金额；底价、加点方式与利润未下发到浏览器。
          </div>
        )}
      </div>

      {/* 审批状态与规则提示 */}
      {detail.status === 'pending_approval' && detail.latestApproval ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs leading-5 text-amber-900">
          <b>审批中：</b>{detail.latestApproval.triggerReason} · 提交人 {detail.latestApproval.requestedBy?.name ?? '—'} · {formatDateTime(detail.latestApproval.requestedAt)}
          {detail.latestApproval.requestNote ? <span className="block text-amber-800/80">提交说明：{detail.latestApproval.requestNote}</span> : null}
          {detail.approvalSelfBlocked ? <span className="block font-medium text-amber-900">已开启提交人不可自审：当前申请由你提交，请由其他审批人处理。</span> : null}
        </div>
      ) : null}
      {detail.status === 'approved' && detail.latestApproval ? (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 px-4 py-3 text-xs leading-5 text-emerald-900">
          <b>已通过审批：</b>审批人 {detail.latestApproval.decidedBy?.name ?? '—'} · {formatDateTime(detail.latestApproval.decidedAt)}
          {detail.latestApproval.decisionNote ? <span className="block text-emerald-800/80">审批意见：{detail.latestApproval.decisionNote}</span> : null}
        </div>
      ) : null}
      {detail.status === 'draft' && detail.latestApproval?.status === 'rejected' ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50/80 px-4 py-3 text-xs leading-5 text-rose-900">
          <b>上次审批被驳回：</b>{detail.latestApproval.decisionNote || '未填写原因'} · 审批人 {detail.latestApproval.decidedBy?.name ?? '—'} · {formatDateTime(detail.latestApproval.decidedAt)}。修改后可重新提交。
        </div>
      ) : null}
      {detail.status === 'draft' && detail.approvalRequired ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs leading-5 text-amber-800">
          <b>该报价触发审批规则：</b>{detail.approvalRuleReasons.join('；')}（最低毛利率要求 {formatPercent(detail.approvalMinGrossMarginPct)}）。需审批通过后才能生成正式版本。
        </div>
      ) : null}

      {/* 页签（可自由跳转；有未保存表头修改时自动先保存） */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-200 bg-white p-1.5 shadow-sm">
        {tabs.map((t, index) => {
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => void switchTab(t.id)}
              className={cn(
                'inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-sm transition-colors',
                active ? 'bg-blue-50 font-medium text-blue-700' : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900',
              )}
            >
              <span
                className={cn(
                  'flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-semibold',
                  active ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-500',
                )}
              >
                {index + 1}
              </span>
              {t.label}
              {t.id === 'items' ? (
                <span className={cn('rounded-full px-1.5 py-0.5 text-[10px]', active ? 'bg-white text-blue-700' : 'bg-slate-100 text-slate-500')}>
                  {detail.items.length}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* 页签内容 */}
      {tab === 'header' ? (
        <HeaderTab
          detail={detail}
          header={headerDraft}
          onChange={patchHeader}
          editable={editable}
          customers={customers}
          settings={settings}
          readOnlyNotice={readOnlyNotice}
        />
      ) : null}

      {tab === 'items' ? (
        <ItemsTab
          detail={detail}
          editable={editable}
          canCost={canViewCost}
          canPriceEdit={canPriceEdit}
          products={products}
          onUpdateItem={updateItem}
          onDeleteItem={deleteItem}
          onBatchMarkup={batchMarkup}
          onAddProduct={addProduct}
          profit={profit}
          readOnlyNotice={readOnlyNotice}
        />
      ) : null}

      {tab === 'loading' ? (
        <LoadingTab
          quoteId={detail.id}
          versionKey={loadingVersionKey}
          containers={settings.containers}
          items={detail.items}
        />
      ) : null}

      {tab === 'preview' ? (
        <PreviewTab
          detail={detail}
          canIssueVersion={detail.canIssueVersion}
          canRevise={canIssueQuotes && ['sent', 'expired'].includes(detail.status)}
          canIssuePi={can('pi.issue')}
          canShare={can('share.manage')}
          templates={quoteTemplates}
          versions={versions}
          busy={busyAction || savingHeader}
          onIssueVersion={issueVersion}
          onRevise={reviseQuote}
          onIssuePi={issuePi}
          onGoPi={() => navigate('/quotes/pi')}
        />
      ) : null}

      <Modal
        open={approvalModal !== null}
        onClose={() => { if (!busyAction) setApprovalModal(null); }}
        title={approvalModal === 'approve' ? '通过报价审批' : '驳回报价审批'}
        subtitle={approvalModal === 'approve' ? '通过后报价保持锁定，提交人可生成正式版本；审批意见选填。' : '驳回后报价退回草稿，提交人可修改并重新提交；请填写驳回原因。'}
        size="md"
        footer={
          <>
            <Button variant="outline" disabled={busyAction} onClick={() => setApprovalModal(null)}>取消</Button>
            <Button variant={approvalModal === 'reject' ? 'danger' : 'primary'} disabled={busyAction} onClick={() => void decideApproval()}>
              {busyAction ? <Spinner /> : approvalModal === 'reject' ? <X size={15} /> : <Check size={15} />}
              {approvalModal === 'reject' ? '确认驳回' : '确认通过'}
            </Button>
          </>
        }
      >
        <Field label={approvalModal === 'reject' ? '驳回原因' : '审批意见（选填）'} required={approvalModal === 'reject'}>
          <Textarea
            rows={4}
            value={approvalNote}
            onChange={(e) => setApprovalNote(e.target.value)}
            placeholder={approvalModal === 'reject' ? '说明需要调整的价格、条款或资料，便于提交人修改后重新提交。' : '如：同意按此价格与条款执行。'}
          />
        </Field>
      </Modal>

      <Modal
        open={transferOpen}
        onClose={() => { if (!transferring) setTransferOpen(false); }}
        title="转交报价负责人"
        subtitle={detail ? '当前报价 ' + detail.quoteNo + ' 将转交给新负责人；原负责人若不在新负责人的数据范围内，将不能再查看该报价。' : undefined}
        size="md"
        footer={
          <>
            <Button variant="outline" disabled={transferring} onClick={() => setTransferOpen(false)}>取消</Button>
            <Button disabled={transferring} onClick={() => void confirmTransfer()}>
              {transferring ? <Spinner /> : <ArrowRightLeft size={14} />}
              {transferring ? '转交中…' : '确认转交'}
            </Button>
          </>
        }
      >
        <Field label="新负责人" required hint="仅列出启用中的成员；审批中的报价需先撤回或完成审批再转交">
          <Select value={transferOwnerId} onChange={(e) => setTransferOwnerId(e.target.value)}>
            <option value="">请选择成员</option>
            {transferTargets.filter((u) => u.id !== detail?.ownerId).map((u) => (
              <option key={u.id} value={u.id}>{u.name}{u.departmentName ? ' · ' + u.departmentName : ''}</option>
            ))}
          </Select>
        </Field>
      </Modal>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 页签 ①：客户与条款
// ---------------------------------------------------------------------------
function HeaderTab({
  detail,
  header,
  onChange,
  editable,
  customers,
  settings,
  readOnlyNotice,
}: {
  detail: QuoteDetail;
  header: HeaderDraft;
  onChange: (patch: Partial<HeaderDraft>) => void;
  editable: boolean;
  customers: Customer[];
  settings: SettingsData;
  readOnlyNotice: string | null;
}) {
  const set = <K extends keyof HeaderDraft>(key: K, value: HeaderDraft[K]) => {
    onChange({ [key]: value } as Partial<HeaderDraft>);
  };
  const changedCustomer = header.customerId !== detail.customerId;
  const fxLabel = '汇率 · 1 ' + detail.currency + ' = ? CNY';
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      {readOnlyNotice ? (
        <div className="mb-5 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs leading-5 text-amber-800">
          {readOnlyNotice}
        </div>
      ) : null}
      <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="客户" required hint={changedCustomer ? '保存后将切换为客户；默认币种等不会自动改动' : undefined}>
          <Select disabled={!editable} value={header.customerId} onChange={(e) => set('customerId', Number(e.target.value))}>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name + (c.country ? ' · ' + c.country : '')}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="报价标题（内部识别用）" className="lg:col-span-2">
          <Input
            disabled={!editable}
            value={header.title}
            onChange={(e) => set('title', e.target.value)}
            placeholder="如：美国客户 · 太阳能深潜泵样机报价"
          />
        </Field>
        <Field label="公司抬头（报价方）">
          <Select
            disabled={!editable}
            value={header.companyProfileId ?? ''}
            onChange={(e) => {
              const nextCompanyId = e.target.value ? Number(e.target.value) : null;
              const nextBank = settings.bankAccounts.find((b) => b.companyProfileId === nextCompanyId && b.active && b.isDefault)
                ?? settings.bankAccounts.find((b) => b.companyProfileId === nextCompanyId && b.active);
              set('companyProfileId', nextCompanyId);
              set('bankAccountId', nextBank?.id ?? null);
            }}
          >
            <option value="">不指定</option>
            {settings.companyProfiles.map((c) => (
              <option key={c.id} value={c.id}>
                {c.nameZh + (c.nameEn ? ' / ' + c.nameEn : '')}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="收款银行账户">
          <Select
            disabled={!editable}
            value={header.bankAccountId ?? ''}
            onChange={(e) => set('bankAccountId', e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">使用主体默认银行信息</option>
            {settings.bankAccounts
              .filter((b) => b.companyProfileId === header.companyProfileId && (b.active || b.id === header.bankAccountId))
              .map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name + ' · ' + b.currency + (b.isDefault ? '（默认）' : '')}
                </option>
              ))}
          </Select>
        </Field>
        <Field label="条款模板">
          <Select
            disabled={!editable}
            value={header.termTemplateId ?? ''}
            onChange={(e) => set('termTemplateId', e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">不使用模板</option>
            {settings.termTemplates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="报价语言">
          <Select disabled={!editable} value={header.language} onChange={(e) => set('language', e.target.value as 'zh' | 'en')}>
            <option value="en">English · 英语</option>
            <option value="zh">中文</option>
          </Select>
        </Field>
        <Field label="贸易术语">
          <Select disabled={!editable} value={header.tradeTerm} onChange={(e) => set('tradeTerm', e.target.value)}>
            {['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'].map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="装运港">
          <Input
            disabled={!editable}
            value={header.portLoading}
            onChange={(e) => set('portLoading', e.target.value)}
            placeholder="Ningbo, China"
          />
        </Field>
        <Field label="目的港">
          <Input
            disabled={!editable}
            value={header.portDischarge}
            onChange={(e) => set('portDischarge', e.target.value)}
            placeholder="Los Angeles, USA"
          />
        </Field>
        <Field label="报价有效期">
          <Input disabled={!editable} type="date" value={header.validUntil} onChange={(e) => set('validUntil', e.target.value)} />
        </Field>
        <Field label={fxLabel} hint="修改并保存后，会按已固化的底价重算全部明细的单价与小计">
          <Input
            disabled={!editable}
            type="number"
            min={0}
            step="0.0001"
            value={header.fxRate}
            onChange={(e) => set('fxRate', e.target.value)}
          />
        </Field>
        <div className="rounded-xl bg-slate-50 px-3.5 py-3 text-[11px] leading-5 text-slate-500 sm:col-span-2 lg:col-span-1">
          <div className="font-medium text-slate-600">当前条款模板</div>
          {detail.termTemplate ? (
            <div className="mt-1">
              {detail.termTemplate.name}
              <br />
              默认有效期 {detail.termTemplate.validityDays} 天 · {detail.termTemplate.tradeTerm}
            </div>
          ) : (
            <div className="mt-1">未使用模板，可在「基础资料 → 条款模板」新增后在左侧选择。</div>
          )}
        </div>
        <Field label="付款条款（覆盖模板，可留空）" className="sm:col-span-2 lg:col-span-3">
          <Textarea
            rows={2}
            disabled={!editable}
            value={header.paymentTermsOverride}
            onChange={(e) => set('paymentTermsOverride', e.target.value)}
            placeholder="留空则使用条款模板里的付款条款"
          />
        </Field>
        <Field label="内部备注（不会出现在客户预览与打印模板中）" className="sm:col-span-2 lg:col-span-3">
          <Textarea
            rows={2}
            disabled={!editable}
            value={header.note}
            onChange={(e) => set('note', e.target.value)}
            placeholder="如：客户目标价、交期风险、议价底线等"
          />
        </Field>
      </div>
    </div>
  );
}
