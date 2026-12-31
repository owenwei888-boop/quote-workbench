import { useEffect, useMemo, useState, type DragEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Kanban, Plus, RefreshCw, Users } from 'lucide-react';
import { Button, LoadingBlock, PageHeader, cn } from '../components/ui';
import { useToast } from '../components/Toast';
import {
  api,
  errorMessage,
  type CustomerBoardCard,
  type CustomerBoardData,
  type CustomerStage,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { STAGE_META, STAGE_ORDER } from '../lib/crm';
import { formatDateTime, formatMoney } from '../lib/format';

export default function CustomerBoard() {
  const { user, can } = useAuth();
  const canManage = can('customers.edit');
  const toast = useToast();
  const navigate = useNavigate();
  const [data, setData] = useState<CustomerBoardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [keyword, setKeyword] = useState('');
  const [draggingId, setDraggingId] = useState<number | null>(null);
  const [dragOverStage, setDragOverStage] = useState<CustomerStage | null>(null);
  const [movingId, setMovingId] = useState<number | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api<CustomerBoardData>('/api/customers/board', { signal: controller.signal })
      .then((res) => {
        setData(res);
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

  const allCards = useMemo(() => (data ? data.stages.flatMap((s) => s.customers) : []), [data]);

  const filteredByStage = useMemo(() => {
    const map = new Map<CustomerStage, CustomerBoardCard[]>();
    const k = keyword.trim().toLowerCase();
    for (const stage of data?.stages ?? []) {
      map.set(
        stage.key,
        stage.customers.filter((c) => {
          if (!k) return true;
          const haystack = [c.name, c.country, c.note, ...c.contacts.map((x) => [x.name, x.email, x.phone].join(' '))].join(' ').toLowerCase();
          return haystack.includes(k);
        }),
      );
    }
    return map;
  }, [data, keyword]);

  const derivedTotals = useMemo(() => {
    const won = allCards.filter((c) => c.stage === 'won').length;
    const dormant = allCards.filter((c) => c.stage === 'dormant').length;
    return { total: allCards.length, won, dormant, active: allCards.length - won - dormant };
  }, [allCards]);

  const moveCustomer = async (card: CustomerBoardCard, toStage: CustomerStage) => {
    if (!canManage) return;
    if (card.stage === toStage) return;
    setMovingId(card.id);
    const now = new Date().toISOString();
    setData((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        stages: prev.stages.map((stage) => {
          if (stage.key === card.stage) return { ...stage, customers: stage.customers.filter((c) => c.id !== card.id) };
          if (stage.key === toStage) {
            return { ...stage, customers: [{ ...card, stage: toStage, stageUpdatedAt: now }, ...stage.customers] };
          }
          return stage;
        }),
      };
    });
    try {
      await api('/api/customers/' + card.id + '/stage', { method: 'PATCH', body: { stage: toStage } });
      toast.success('已将「' + card.name + '」移至「' + STAGE_META[toStage].label + '」');
    } catch (err) {
      toast.error(errorMessage(err));
      setReloadKey((k) => k + 1);
    } finally {
      setMovingId(null);
    }
  };

  const handleDragStart = (event: DragEvent<HTMLElement>, card: CustomerBoardCard) => {
    if (!canManage) return;
    event.dataTransfer.setData('text/plain', String(card.id));
    event.dataTransfer.effectAllowed = 'move';
    setDraggingId(card.id);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>, stage: CustomerStage) => {
    event.preventDefault();
    if (!canManage) return;
    setDragOverStage(null);
    const id = Number(event.dataTransfer.getData('text/plain'));
    const card = allCards.find((c) => c.id === id);
    setDraggingId(null);
    if (card && card.stage !== stage) void moveCustomer(card, stage);
  };

  if (loading) return <LoadingBlock label="加载客户跟进看板…" />;
  if (error || !data) {
    return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error ?? '加载失败'}</div>;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="客户管理 · CRM"
        title="客户跟进看板"
        description="按 6 个标准阶段推进商机：新询盘 → 需求确认 → 已报价 → 打样 / PI → 已赢单；暂时搁置的商机移入沉睡，后续可随时重新激活。拖拽卡片或使用卡片右下角的阶段选择即可更新阶段。"
        actions={
          <>
            <Button variant="outline" onClick={() => setReloadKey((k) => k + 1)}>
              <RefreshCw size={14} />
              刷新
            </Button>
            <Button variant="outline" onClick={() => navigate('/customers')}>
              <Users size={15} />
              客户列表
            </Button>
            {canManage ? (
              <Button onClick={() => navigate('/customers?new=1')}>
                <Plus size={15} />
                新增客户
              </Button>
            ) : null}
          </>
        }
      />

      {/* 概览指标 + 搜索 */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="grid flex-1 grid-cols-2 gap-3 sm:grid-cols-4 xl:max-w-3xl">
          {[
            { label: '全部客户', value: derivedTotals.total, hint: (user?.roleName ?? '当前角色') + ' · ' + (user?.dataScope === 'all' ? '全公司数据' : user?.dataScope === 'department' ? '本部门数据' : '仅本人数据'), tone: 'text-slate-900' },
            { label: '活跃商机', value: derivedTotals.active, hint: '不含已赢单 / 沉睡', tone: 'text-blue-700' },
            { label: '已赢单', value: derivedTotals.won, hint: 'Won', tone: 'text-emerald-700' },
            { label: '沉睡', value: derivedTotals.dormant, hint: 'Dormant · 可重新激活', tone: 'text-slate-500' },
          ].map((s) => (
            <div key={s.label} className="rounded-2xl border border-white/70 bg-white/85 px-4 py-3 shadow-sm backdrop-blur-xl">
              <div className="text-[11px] font-medium text-slate-500">{s.label}</div>
              <div className={cn('mt-1 text-2xl font-bold tracking-tight tabular-nums', s.tone)}>{s.value}</div>
              <div className="mt-0.5 truncate text-[10px] text-slate-400">{s.hint}</div>
            </div>
          ))}
        </div>
        <input
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          placeholder="搜索客户 / 国家 / 联系人 / 备注"
          aria-label="搜索看板客户"
          className="h-10 w-full rounded-xl border border-white/80 bg-white/85 px-3.5 text-sm text-slate-800 shadow-sm outline-none backdrop-blur placeholder:text-slate-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 sm:w-[280px]"
        />
      </div>

      {/* 看板 */}
      <div className="overflow-x-auto pb-2">
        <div className="flex min-w-max gap-4">
          {STAGE_ORDER.map((stageKey) => {
            const meta = STAGE_META[stageKey];
            const cards = filteredByStage.get(stageKey) ?? [];
            const isOver = dragOverStage === stageKey;
            return (
              <div
                key={stageKey}
                data-stage={stageKey}
                onDragOver={(event) => {
                  if (!canManage) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  if (dragOverStage !== stageKey) setDragOverStage(stageKey);
                }}
                onDragLeave={(event) => {
                  if (event.currentTarget === event.target) setDragOverStage(null);
                }}
                onDrop={(event) => handleDrop(event, stageKey)}
                className={cn(
                  'flex w-[288px] shrink-0 flex-col overflow-hidden rounded-2xl border bg-white/70 shadow-sm backdrop-blur-xl transition',
                  isOver ? 'border-blue-400 ring-2 ring-blue-400/30' : 'border-white/70',
                  stageKey === 'dormant' && 'opacity-95',
                )}
              >
                <div className={cn('h-1.5 w-full', meta.columnBar)} />
                <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-3.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={cn('h-2 w-2 shrink-0 rounded-full', meta.dot)} />
                    <span className="truncate text-sm font-semibold text-slate-800">{meta.label}</span>
                    <span className="truncate text-[10px] text-slate-400">{meta.en}</span>
                  </div>
                  <span className="shrink-0 rounded-full bg-white px-2 py-0.5 text-[11px] font-semibold tabular-nums text-slate-600 ring-1 ring-slate-200/80">
                    {cards.length}
                  </span>
                </div>
                <div className={cn('flex-1 space-y-2.5 rounded-b-2xl px-3 pb-3.5 pt-1.5', meta.columnBg)} style={{ minHeight: 300 }}>
                  {cards.length === 0 ? (
                    <div className="flex h-[148px] items-center justify-center rounded-xl border border-dashed border-slate-300/70 px-4 text-center text-[11px] leading-5 text-slate-400">
                      {keyword ? '没有匹配的客户' : stageKey === 'dormant' ? '暂无沉睡客户' : stageKey === 'won' ? '还没有赢单客户，继续加油' : '暂无客户 · 可把卡片拖到此阶段'}
                    </div>
                  ) : (
                    cards.map((card) => {
                      const dragging = draggingId === card.id;
                      const contact = card.contacts[0];
                      return (
                        <article
                          key={card.id}
                          draggable={canManage}
                          onDragStart={(event) => handleDragStart(event, card)}
                          onDragEnd={() => {
                            setDraggingId(null);
                            setDragOverStage(null);
                          }}
                          className={cn(
                            'group cursor-grab rounded-xl border border-white/90 bg-white p-3.5 shadow-sm transition hover:-translate-y-0.5 hover:border-blue-200 hover:shadow-md active:cursor-grabbing',
                            dragging && 'opacity-45',
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => navigate('/customers?selected=' + card.id)}
                            className="flex w-full items-start gap-2.5 text-left"
                            title="查看客户详情"
                          >
                            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-slate-700 to-slate-900 text-xs font-semibold text-white">
                              {card.name.slice(0, 1).toUpperCase()}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[13px] font-semibold text-slate-800 group-hover:text-blue-700">{card.name}</span>
                              <span className="mt-0.5 block truncate text-[11px] text-slate-400">
                                {[card.country, contact?.name].filter(Boolean).join(' · ') || '—'}
                              </span>
                            </span>
                          </button>
                          {card.note ? <p className="mt-2.5 line-clamp-2 text-[11px] leading-5 text-slate-500">{card.note}</p> : null}
                          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                            {card.quoteCount > 0 ? (
                              <span className="inline-flex items-center rounded-md bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                                报价 {card.quoteCount} 张
                                {card.lastQuoteAmount !== null ? ' · ' + formatMoney(card.lastQuoteAmount, card.lastQuoteCurrency ?? 'USD') : ''}
                              </span>
                            ) : (
                              <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-400">暂无报价</span>
                            )}
                            {card.nextFollowAt ? (
                              <span className="inline-flex items-center rounded-md bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700">
                                跟进 {card.nextFollowAt.slice(5)}
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-3 flex items-center justify-between gap-2 border-t border-slate-100 pt-2.5">
                            <span className="truncate text-[10px] text-slate-400">
                              {card.stageUpdatedAt ? '阶段更新 ' + formatDateTime(card.stageUpdatedAt).slice(0, 10) : '尚未更新阶段'}
                            </span>
                            <select
                              aria-label="移动阶段"
                              disabled={!canManage || movingId === card.id}
                              value={card.stage}
                              onMouseDown={(event) => event.stopPropagation()}
                              onDragStart={(event) => event.preventDefault()}
                              onChange={(event) => void moveCustomer(card, event.target.value as CustomerStage)}
                              className="h-7 shrink-0 rounded-lg border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-600 outline-none transition hover:border-blue-300 focus:border-blue-500 disabled:opacity-50"
                            >
                              {STAGE_ORDER.map((k) => (
                                <option key={k} value={k}>
                                  {STAGE_META[k].label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </article>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-2xl border border-white/70 bg-white/70 px-4 py-3 text-[11px] leading-5 text-slate-500 shadow-sm backdrop-blur-xl">
        <span className="inline-flex items-center gap-1.5 font-medium text-slate-700">
          <Kanban size={13} />
          使用提示
        </span>
        <span>· 按住卡片拖到另一列即可更新阶段（自动保存，失败会回滚）</span>
        <span>· 点击客户名称进入客户 360 详情，维护联系人与跟进记录</span>
        <span>· 客户阶段更新无需重载页面，失败时自动恢复原阶段</span>
      </div>
    </div>
  );
}
