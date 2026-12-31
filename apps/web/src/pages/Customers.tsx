import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Clock, Download, Kanban, Mail, Pencil, Phone, Plus, X } from 'lucide-react';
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
  Textarea,
  cn,
} from '../components/ui';
import { useToast } from '../components/Toast';
import {
  api,
  errorMessage,
  type Customer,
  type CustomerDetail,
  type CustomerStage,
  type DuplicateMatch,
  type Followup,
  type QuoteDetail,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { CustomerPrivateDocs } from '../components/CustomerPrivateDocs';
import { STAGE_META, STAGE_ORDER } from '../lib/crm';
import { QUOTE_STATUS_META, formatDateTime, formatMoney } from '../lib/format';

interface CustomerFormState {
  name: string;
  country: string;
  language: 'zh' | 'en';
  defaultCurrency: string;
  defaultTradeTerm: string;
  defaultPaymentTerms: string;
  creditLimit: string;
  contacts: { name: string; email: string; phone: string }[];
  note: string;
}

const TRADE_TERMS = ['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'];

function blankForm(): CustomerFormState {
  return {
    name: '',
    country: '',
    language: 'en',
    defaultCurrency: 'USD',
    defaultTradeTerm: 'FOB',
    defaultPaymentTerms: '',
    creditLimit: '',
    contacts: [{ name: '', email: '', phone: '' }],
    note: '',
  };
}

function customerToForm(c: Customer): CustomerFormState {
  return {
    name: c.name,
    country: c.country,
    language: c.language,
    defaultCurrency: c.defaultCurrency,
    defaultTradeTerm: c.defaultTradeTerm,
    defaultPaymentTerms: c.defaultPaymentTerms,
    creditLimit: c.creditLimit === null ? '' : String(c.creditLimit),
    contacts: c.contacts.length > 0 ? c.contacts.map((x) => ({ name: x.name ?? '', email: x.email ?? '', phone: x.phone ?? '' })) : [{ name: '', email: '', phone: '' }],
    note: c.note,
  };
}

export default function Customers() {
  const { can } = useAuth();
  const canCreateCustomers = can('customers.create');
  const canEditCustomers = can('customers.edit');
  const canExportCustomers = can('customers.export');
  const canCreateQuotes = can('quotes.create');
  const toast = useToast();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<CustomerDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [stageFilter, setStageFilter] = useState<'all' | CustomerStage>('all');
  const [duplicates, setDuplicates] = useState<DuplicateMatch[]>([]);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<Customer | null>(null);
  const [form, setForm] = useState<CustomerFormState>(blankForm);
  const [saving, setSaving] = useState(false);

  const [followContent, setFollowContent] = useState('');
  const [followDate, setFollowDate] = useState('');
  const [followChannel, setFollowChannel] = useState<'note' | 'email' | 'whatsapp' | 'phone' | 'other'>('email');
  const [followDirection, setFollowDirection] = useState<'outbound' | 'inbound'>('outbound');
  const [followSubject, setFollowSubject] = useState('');
  const [savingFollow, setSavingFollow] = useState(false);
  const [creatingQuote, setCreatingQuote] = useState(false);

  const loadCustomers = useCallback(async (preferId?: number) => {
    try {
      const res = await api<{ customers: Customer[] }>('/api/customers');
      setCustomers(res.customers);
      setSelectedId((prev) => {
        if (preferId !== undefined) return preferId;
        if (prev !== null && res.customers.some((c) => c.id === prev)) return prev;
        return res.customers[0]?.id ?? null;
      });
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setListLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void loadCustomers();
  }, [loadCustomers]);

  useEffect(() => {
    if (selectedId === null) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    setDetailLoading(true);
    api<CustomerDetail>(`/api/customers/${selectedId}`, { signal: controller.signal })
      .then((res) => {
        setDetail(res);
        setDetailLoading(false);
      })
      .catch((err: unknown) => {
        if ((err as Error).name !== 'AbortError') {
          toast.error(errorMessage(err));
          setDetailLoading(false);
        }
      });
    return () => controller.abort();
  }, [selectedId, toast]);

  const filtered = customers.filter((c) => {
    if (stageFilter !== 'all' && c.stage !== stageFilter) return false;
    const k = keyword.trim().toLowerCase();
    if (!k) return true;
    return `${c.name} ${c.country} ${c.contacts.map((x) => x.name).join(' ')}`.toLowerCase().includes(k);
  });

  const setField = <K extends keyof CustomerFormState>(key: K, value: CustomerFormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const openCreate = () => {
    setEditing(null);
    setForm(blankForm());
    setDuplicates([]);
    setEditorOpen(true);
  };

  const openEdit = (c: Customer) => {
    setEditing(c);
    setForm(customerToForm(c));
    setDuplicates([]);
    setEditorOpen(true);
  };

  // 支持从跟进看板跳转：/customers?new=1 自动打开新增；?selected=ID 自动选中客户
  useEffect(() => {
    if (listLoading) return;
    const wantNew = searchParams.get('new') === '1';
    const selectedRaw = searchParams.get('selected');
    if (!wantNew && !selectedRaw) return;
    if (wantNew && canCreateCustomers) {
      openCreate();
    } else if (selectedRaw) {
      const id = Number(selectedRaw);
      if (Number.isInteger(id) && customers.some((c) => c.id === id)) setSelectedId(id);
    }
    setSearchParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listLoading, searchParams, customers, setSearchParams]);

  const checkDuplicates = async (contacts: { name: string; email: string; phone: string }[], excludeId?: number): Promise<DuplicateMatch[]> => {
    const agg = new Map<number, DuplicateMatch>();
    for (const contact of contacts) {
      if (!contact.email.trim() && !contact.phone.trim()) continue;
      try {
        const params = new URLSearchParams();
        if (contact.email.trim()) params.set('email', contact.email.trim());
        if (contact.phone.trim()) params.set('phone', contact.phone.trim());
        if (excludeId !== undefined) params.set('excludeId', String(excludeId));
        const res = await api<{ duplicates: DuplicateMatch[] }>('/api/customers/check-duplicate?' + params.toString());
        for (const d of res.duplicates) {
          const cur = agg.get(d.id);
          if (cur) cur.matchedBy = Array.from(new Set([...cur.matchedBy, ...d.matchedBy]));
          else agg.set(d.id, { ...d, matchedBy: [...d.matchedBy] });
        }
      } catch {
        // 查重失败不阻断编辑
      }
    }
    const list = Array.from(agg.values());
    setDuplicates(list);
    return list;
  };

  const setContactField = (index: number, key: 'name' | 'email' | 'phone', value: string) => {
    setForm((prev) => ({ ...prev, contacts: prev.contacts.map((c, i) => (i === index ? { ...c, [key]: value } : c)) }));
  };
  const addContact = () => setForm((prev) => ({ ...prev, contacts: [...prev.contacts, { name: '', email: '', phone: '' }] }));
  const removeContact = (index: number) =>
    setForm((prev) => ({ ...prev, contacts: prev.contacts.length > 1 ? prev.contacts.filter((_, i) => i !== index) : [{ name: '', email: '', phone: '' }] }));

  const changeStage = async (customerId: number, stage: CustomerStage) => {
    try {
      const res = await api<{ customer: Customer }>('/api/customers/' + customerId + '/stage', {
        method: 'PATCH',
        body: { stage },
      });
      setCustomers((prev) => prev.map((c) => (c.id === customerId ? res.customer : c)));
      setDetail((prev) => (prev ? { ...prev, customer: res.customer } : prev));
      toast.success('跟进阶段已更新为「' + STAGE_META[stage].label + '」');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    try {
      let creditLimit: number | null = null;
      if (form.creditLimit.trim() !== '') {
        const n = Number(form.creditLimit);
        if (!Number.isFinite(n) || n < 0) throw new Error('信用额度必须是非负数字');
        creditLimit = n;
      }
      const payload = {
        name: form.name.trim(),
        country: form.country.trim(),
        contacts: form.contacts.map((c) => ({ name: c.name.trim(), email: c.email.trim(), phone: c.phone.trim() })).filter((c) => c.name || c.email || c.phone),
        language: form.language,
        defaultCurrency: form.defaultCurrency.trim().toUpperCase(),
        defaultTradeTerm: form.defaultTradeTerm,
        defaultPaymentTerms: form.defaultPaymentTerms.trim(),
        creditLimit,
        note: form.note.trim(),
      };
      // 建档 / 编辑前查重：邮箱完全相同或手机号后 7 位相同，提示疑似撞单
      const found = await checkDuplicates(form.contacts, editing?.id);
      if (found.length > 0) {
        const detail = found
          .map((d) => {
            const why = d.matchedBy.map((m) => (m === 'email' ? '邮箱相同' : '手机号后 7 位相同')).join('、');
            return d.name + '（' + why + '）';
          })
          .join('；');
        const ok = window.confirm('发现疑似重复客户：' + detail + '。\n请确认是否同一买家；如确认不是，仍可继续保存。');
        if (!ok) {
          setSaving(false);
          return;
        }
      }
      let savedId: number;
      if (editing) {
        const res = await api<{ customer: Customer }>(`/api/customers/${editing.id}`, { method: 'PUT', body: payload });
        savedId = res.customer.id;
        toast.success('客户资料已更新');
      } else {
        const res = await api<{ customer: Customer }>('/api/customers', { method: 'POST', body: payload });
        savedId = res.customer.id;
        toast.success('客户已创建');
      }
      setEditorOpen(false);
      await loadCustomers(savedId);
      setSelectedId(savedId);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleAddFollowup = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selectedId === null) return;
    if (!followContent.trim()) {
      toast.error('请填写跟进内容');
      return;
    }
    setSavingFollow(true);
    try {
      const res = await api<{ followups: Followup[] }>(`/api/customers/${selectedId}/followups`, {
        method: 'POST',
        body: { content: followContent.trim(), nextFollowAt: followDate || null, channel: followChannel, direction: followDirection, subject: followSubject.trim() },
      });
      setDetail((prev) => (prev ? { ...prev, followups: res.followups } : prev));
      setFollowContent('');
      setFollowDate('');
      setFollowSubject('');
      toast.success('跟进记录已添加');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingFollow(false);
    }
  };

  const handleCreateQuote = async () => {
    if (selectedId === null) return;
    setCreatingQuote(true);
    try {
      const res = await api<{ quote: QuoteDetail }>('/api/quotes', { method: 'POST', body: { customerId: selectedId } });
      toast.success(`已创建草稿 ${res.quote.quoteNo}`);
      navigate(`/quotes/${res.quote.id}`);
    } catch (err) {
      toast.error(errorMessage(err));
      setCreatingQuote(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="轻量 CRM"
        title="客户管理"
        description="维护客户档案、默认币种与贸易条款、跟进记录；新建报价时会自动带出这些默认值。"
        actions={
          <>
            {canExportCustomers ? (
              <a
                href="/api/customers/export"
                className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50"
              >
                <Download size={15} />
                导出 CSV
              </a>
            ) : null}
            <Button variant="outline" onClick={() => navigate('/customers/board')}>
              <Kanban size={15} />
              跟进看板
            </Button>
            {canCreateCustomers ? (
              <Button onClick={openCreate}>
                <Plus size={16} />
                新增客户
              </Button>
            ) : null}
          </>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
        {/* 左侧客户列表 */}
        <section className="rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="space-y-2.5 border-b border-slate-100 p-3.5">
            <Input placeholder="搜索客户名称 / 国家 / 联系人" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
            <Select value={stageFilter} onChange={(e) => setStageFilter(e.target.value as 'all' | CustomerStage)} aria-label="按跟进阶段筛选">
              <option value="all">全部阶段（{customers.length}）</option>
              {STAGE_ORDER.map((key) => (
                <option key={key} value={key}>
                  {STAGE_META[key].label}（{customers.filter((c) => c.stage === key).length}）
                </option>
              ))}
            </Select>
          </div>
          {listLoading ? (
            <LoadingBlock label="加载客户…" />
          ) : filtered.length === 0 ? (
            <div className="p-4 text-center text-xs text-slate-400">{keyword ? '没有匹配的客户' : '还没有客户，点击右上角新增'}</div>
          ) : (
            <ul className="max-h-[640px] space-y-1 overflow-y-auto p-2">
              {filtered.map((c) => {
                const first = c.contacts[0];
                const active = c.id === selectedId;
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(c.id)}
                      className={cn(
                        'w-full rounded-xl px-3 py-2.5 text-left transition',
                        active ? 'bg-blue-50 ring-1 ring-inset ring-blue-200' : 'hover:bg-slate-50',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className={cn('truncate text-sm font-medium', active ? 'text-blue-800' : 'text-slate-800')}>
                          {c.name}
                        </span>
                        <span className="shrink-0 rounded-md bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-500 ring-1 ring-slate-200">
                          {c.defaultCurrency}
                        </span>
                      </div>
                      <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-slate-400">
                        <span className="truncate">{[c.country, first?.name].filter(Boolean).join(' · ') || '—'}</span>
                        <Badge tone={STAGE_META[c.stage].tone}>{STAGE_META[c.stage].label}</Badge>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* 右侧详情 */}
        <section className="min-w-0">
          {selectedId === null ? (
            <EmptyState title="选择或新增一个客户" description="客户详情会展示联系方式、默认报价条件、跟进记录与该客户的报价单。" />
          ) : detailLoading && !detail ? (
            <div className="rounded-2xl border border-slate-200 bg-white shadow-sm">
              <LoadingBlock label="加载客户详情…" />
            </div>
          ) : detail ? (
            <div className="space-y-6">
              {/* 客户资料卡 */}
              <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="flex min-w-0 items-center gap-3.5">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-slate-800 to-slate-900 text-base font-semibold text-white">
                      {detail.customer.name.slice(0, 1).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <h2 className="truncate text-lg font-semibold tracking-tight text-slate-900">{detail.customer.name}</h2>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        {detail.customer.country ? <span className="text-xs text-slate-500">{detail.customer.country}</span> : null}
                        <Badge tone="blue">{detail.customer.defaultCurrency}</Badge>
                        <Badge tone="gray">{detail.customer.defaultTradeTerm}</Badge>
                        <Badge tone="gray">{detail.customer.language === 'zh' ? '中文报价' : 'English'}</Badge>
                        <Badge tone={STAGE_META[detail.customer.stage].tone}>{STAGE_META[detail.customer.stage].label}</Badge>
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Select
                      className="h-8 w-[124px] text-xs"
                      aria-label="客户跟进阶段"
                      value={detail.customer.stage}
                      disabled={!canEditCustomers}
                      onChange={(e) => void changeStage(detail.customer.id, e.target.value as CustomerStage)}
                    >
                      {STAGE_ORDER.map((key) => (
                        <option key={key} value={key}>
                          {STAGE_META[key].label}
                        </option>
                      ))}
                    </Select>
                    {canEditCustomers ? (
                      <Button variant="outline" size="sm" onClick={() => openEdit(detail.customer)}>
                        <Pencil size={13} />
                        编辑资料
                      </Button>
                    ) : null}
                    {canCreateQuotes ? (
                      <Button size="sm" disabled={creatingQuote} onClick={() => void handleCreateQuote()}>
                        {creatingQuote ? <Spinner /> : <Plus size={14} />}
                        新建报价
                      </Button>
                    ) : null}
                  </div>
                </div>

                <div className="mt-5 grid gap-x-6 gap-y-4 border-t border-slate-100 pt-5 sm:grid-cols-2 lg:grid-cols-3">
                  <div>
                    <div className="text-[11px] font-medium tracking-wider text-slate-400">联系人</div>
                    {detail.customer.contacts.filter((c) => c.name || c.email || c.phone).length === 0 ? (
                      <div className="mt-1 text-sm text-slate-400">未填写</div>
                    ) : (
                      detail.customer.contacts
                        .filter((c) => c.name || c.email || c.phone)
                        .map((contact, index) => (
                          <div key={index} className="mt-1.5 space-y-1 text-[13px] text-slate-700">
                            {contact.name ? <div className="font-medium">{contact.name}</div> : null}
                            {contact.email ? (
                              <div className="flex items-center gap-1.5 text-slate-500">
                                <Mail size={12} />
                                {contact.email}
                              </div>
                            ) : null}
                            {contact.phone ? (
                              <div className="flex items-center gap-1.5 text-slate-500">
                                <Phone size={12} />
                                {contact.phone}
                              </div>
                            ) : null}
                          </div>
                        ))
                    )}
                  </div>
                  <div>
                    <div className="text-[11px] font-medium tracking-wider text-slate-400">默认报价条件</div>
                    <dl className="mt-1.5 space-y-1.5 text-[13px]">
                      <div className="flex justify-between gap-3">
                        <dt className="text-slate-400">币种</dt>
                        <dd className="font-medium text-slate-700">{detail.customer.defaultCurrency}</dd>
                      </div>
                      <div className="flex justify-between gap-3">
                        <dt className="text-slate-400">贸易术语</dt>
                        <dd className="font-medium text-slate-700">{detail.customer.defaultTradeTerm}</dd>
                      </div>
                      <div className="flex justify-between gap-3">
                        <dt className="text-slate-400">信用额度</dt>
                        <dd className="font-medium text-slate-700">
                          {detail.customer.creditLimit === null ? '—' : `USD ${detail.customer.creditLimit.toLocaleString('en-US')}`}
                        </dd>
                      </div>
                    </dl>
                  </div>
                  <div className="sm:col-span-2 lg:col-span-1">
                    <div className="text-[11px] font-medium tracking-wider text-slate-400">默认付款条款</div>
                    <p className="mt-1.5 text-[13px] leading-5 text-slate-600">{detail.customer.defaultPaymentTerms || '未填写'}</p>
                    {detail.customer.note ? (
                      <>
                        <div className="mt-3 text-[11px] font-medium tracking-wider text-slate-400">备注</div>
                        <p className="mt-1 text-[13px] leading-5 text-slate-600">{detail.customer.note}</p>
                      </>
                    ) : null}
                  </div>
                </div>
              </div>

              {can('customers.view') && detail ? <CustomerPrivateDocs key={detail.customer.id} customerId={detail.customer.id} canEdit={canEditCustomers} /> : null}

              <div className="grid gap-6 xl:grid-cols-5">
                {/* 跟进记录 */}
                <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6 xl:col-span-3">
                  <h3 className="text-sm font-semibold text-slate-900">跟进与邮件沟通记录</h3>
                  {canEditCustomers ? <form className="mt-3 space-y-2.5 rounded-xl bg-slate-50/80 p-3.5" onSubmit={handleAddFollowup}>
                    <div className="flex flex-wrap items-center gap-2">
                      <Select aria-label="沟通方式" className="h-8 w-[130px] text-xs" value={followChannel} onChange={(e) => setFollowChannel(e.target.value as typeof followChannel)}>
                        <option value="email">邮件往来</option><option value="whatsapp">WhatsApp</option><option value="phone">电话</option><option value="note">内部备注</option><option value="other">其他</option>
                      </Select>
                      {followChannel !== 'note' ? <Select aria-label="沟通方向" className="h-8 w-[130px] text-xs" value={followDirection} onChange={(e) => setFollowDirection(e.target.value as typeof followDirection)}><option value="outbound">我方发出</option><option value="inbound">客户回复</option></Select> : null}
                      {followChannel === 'email' ? <Input className="h-8 min-w-[200px] flex-1 text-xs" placeholder="邮件主题（选填）" value={followSubject} onChange={(e) => setFollowSubject(e.target.value)} /> : null}
                    </div>
                    <Textarea
                      rows={2}
                      placeholder={followChannel === 'email' ? '录入本次邮件最新情况，例如：已发送报价与交期，客户回复下周一确认数量…' : '记录本次沟通要点…'}
                      value={followContent}
                      onChange={(e) => setFollowContent(e.target.value)}
                    />
                    <div className="flex flex-wrap items-center gap-2.5">
                      <label className="flex items-center gap-1.5 text-xs text-slate-500">
                        <Clock size={13} className="text-slate-400" />
                        下次跟进
                        <Input
                          type="date"
                          className="h-8 w-[150px]"
                          value={followDate}
                          onChange={(e) => setFollowDate(e.target.value)}
                        />
                      </label>
                      <Button type="submit" size="sm" className="ml-auto" disabled={savingFollow}>
                        {savingFollow ? <Spinner /> : <Plus size={14} />}
                        {followChannel === 'email' ? '保存邮件记录' : '添加跟进'}
                      </Button>
                    </div>
                  </form> : null}

                  {detail.followups.length === 0 ? (
                    <p className="mt-4 text-xs text-slate-400">还没有跟进记录。</p>
                  ) : (
                    <ol className="mt-4 space-y-3">
                      {detail.followups.map((f) => (
                        <li key={f.id} className="relative rounded-xl border border-slate-100 px-3.5 py-3">
                          {f.channel && f.channel !== 'note' ? (
                            <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                              <span className="rounded-md bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                                {f.channel === 'email' ? '邮件' : f.channel === 'whatsapp' ? 'WhatsApp' : f.channel === 'phone' ? '电话' : '其他'} · {f.direction === 'inbound' ? '客户回复' : '我方发出'}
                              </span>
                              {f.subject ? <span className="text-xs font-medium text-slate-700">{f.subject}</span> : null}
                            </div>
                          ) : null}
                          <p className="text-[13px] leading-5 text-slate-700">{f.content}</p>
                          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400">
                            <span>{f.createdByName || '—'}</span>
                            <span>{formatDateTime(f.createdAt)}</span>
                            {f.nextFollowAt ? (
                              <span className="rounded-full bg-blue-50 px-2 py-0.5 font-medium text-blue-700">
                                下次跟进 {f.nextFollowAt}
                              </span>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>

                {/* 该客户的报价 */}
                <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6 xl:col-span-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-slate-900">该客户的报价</h3>
                    {canCreateQuotes ? (
                      <button
                        type="button"
                        onClick={() => void handleCreateQuote()}
                        className="text-xs font-medium text-blue-600 hover:text-blue-700"
                      >
                        + 新建
                      </button>
                    ) : null}
                  </div>
                  {detail.quotes.length === 0 ? (
                    <p className="mt-4 text-xs leading-5 text-slate-400">该客户还没有报价单。</p>
                  ) : (
                    <ul className="mt-3 space-y-2">
                      {detail.quotes.map((q) => {
                        const meta = QUOTE_STATUS_META[q.status];
                        return (
                          <li key={q.id}>
                            <Link
                              to={`/quotes/${q.id}`}
                              className="block rounded-xl border border-slate-100 px-3 py-2.5 transition hover:border-blue-200 hover:bg-blue-50/40"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-[13px] font-medium text-slate-800">{q.title || '未命名报价'}</span>
                                <Badge tone={meta.tone}>{meta.label}</Badge>
                              </div>
                              <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-400">
                                <span className="font-mono">{q.quoteNo}</span>
                                <span className="font-medium text-slate-600 tabular-nums">{formatMoney(q.totalAmount, q.currency)}</span>
                              </div>
                            </Link>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          ) : null}
        </section>
      </div>

      {/* 客户编辑弹窗 */}
      <Modal
        open={editorOpen}
        onClose={() => {
          if (!saving) setEditorOpen(false);
        }}
        title={editing ? `编辑客户 · ${editing.name}` : '新增客户'}
        subtitle="默认币种、贸易术语与语言会在新建报价时自动带入。"
        size="lg"
        footer={
          <>
            <Button variant="outline" disabled={saving} onClick={() => setEditorOpen(false)}>
              取消
            </Button>
            <Button type="submit" form="customer-form" disabled={saving}>
              {saving ? <Spinner /> : null}
              {saving ? '保存中…' : '保存客户'}
            </Button>
          </>
        }
      >
        <form id="customer-form" className="space-y-4" onSubmit={handleSubmit}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="客户名称" required className="sm:col-span-2">
              <Input value={form.name} onChange={(e) => setField('name', e.target.value)} placeholder="Agro Solar Solutions LLC" />
            </Field>
            <Field label="国家 / 地区">
              <Input value={form.country} onChange={(e) => setField('country', e.target.value)} placeholder="United States" />
            </Field>
            <Field label="默认语言（报价单）">
              <Select value={form.language} onChange={(e) => setField('language', e.target.value as 'zh' | 'en')}>
                <option value="en">English · 英语</option>
                <option value="zh">中文</option>
              </Select>
            </Field>
            <Field label="默认币种" hint="3 位字母，如 USD / EUR；需先在基础资料录入对应汇率">
              <Input
                maxLength={3}
                value={form.defaultCurrency}
                onChange={(e) => setField('defaultCurrency', e.target.value.toUpperCase())}
                placeholder="USD"
              />
            </Field>
            <Field label="默认贸易术语">
              <Select value={form.defaultTradeTerm} onChange={(e) => setField('defaultTradeTerm', e.target.value)}>
                {TRADE_TERMS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="信用额度（USD）">
              <Input type="number" min={0} step="any" value={form.creditLimit} onChange={(e) => setField('creditLimit', e.target.value)} placeholder="50000" />
            </Field>
            <div className="sm:col-span-2">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-xs font-medium text-slate-600">联系人（可维护采购、决策人、财务等多位联系人；第一位视为主要联系人）</span>
                <button type="button" onClick={addContact} className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-blue-600 transition hover:bg-blue-50"><Plus size={13} />添加联系人</button>
              </div>
              <div className="space-y-2">
                {form.contacts.map((contact, index) => (
                  <div key={index} className="grid grid-cols-12 items-center gap-2 rounded-xl bg-slate-50/80 p-2">
                    <div className="col-span-12 sm:col-span-3"><Input className="h-8" value={contact.name} onChange={(e) => setContactField(index, 'name', e.target.value)} placeholder={index === 0 ? 'John Miller' : '联系人姓名'} aria-label={'联系人 ' + (index + 1) + ' 姓名'} /></div>
                    <div className="col-span-12 sm:col-span-4"><Input className="h-8" value={contact.email} onChange={(e) => setContactField(index, 'email', e.target.value)} onBlur={() => void checkDuplicates(form.contacts, editing?.id)} placeholder={index === 0 ? 'john@example.com' : 'email@example.com'} aria-label={'联系人 ' + (index + 1) + ' 邮箱'} /></div>
                    <div className="col-span-10 sm:col-span-4"><Input className="h-8" value={contact.phone} onChange={(e) => setContactField(index, 'phone', e.target.value)} onBlur={() => void checkDuplicates(form.contacts, editing?.id)} placeholder={index === 0 ? '+1-555-0142' : '+1-555-0100'} aria-label={'联系人 ' + (index + 1) + ' 电话'} /></div>
                    <div className="col-span-2 flex justify-end"><button type="button" onClick={() => removeContact(index)} className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white hover:text-rose-600" title="移除联系人" aria-label="移除联系人"><X size={14} /></button></div>
                  </div>
                ))}
              </div>
            </div>
            {duplicates.length > 0 ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-3 text-xs leading-5 text-amber-800 sm:col-span-2">
                <div className="font-semibold">疑似撞单提醒</div>
                <ul className="mt-1 space-y-0.5">
                  {duplicates.map((d) => (
                    <li key={d.id}>
                      · {d.name}（{d.matchedBy.map((m) => (m === 'email' ? '邮箱相同' : '手机号后 7 位相同')).join('、')}）
                    </li>
                  ))}
                </ul>
                <div className="mt-1 text-[11px] text-amber-700">
                  系统按标准化邮箱与手机号后 7 位自动比对；请先核实是否已有同事在跟进，确认不是同一买家后再继续保存。
                </div>
              </div>
            ) : null}
            <Field label="默认付款条款" className="sm:col-span-2">
              <Textarea rows={2} value={form.defaultPaymentTerms} onChange={(e) => setField('defaultPaymentTerms', e.target.value)} placeholder="T/T 30% deposit, 70% against copy of B/L." />
            </Field>
            <Field label="备注" className="sm:col-span-2">
              <Textarea rows={2} value={form.note} onChange={(e) => setField('note', e.target.value)} placeholder="客户偏好、交期要求等" />
            </Field>
          </div>
        </form>
      </Modal>
    </div>
  );
}
