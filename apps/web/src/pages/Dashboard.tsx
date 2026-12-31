import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, Clock, FileText, Link2, Package, Plus, Settings as SettingsIcon, Users } from 'lucide-react';
import { Badge, Button, EmptyState, LoadingBlock, PageHeader, cn } from '../components/ui';
import { api, errorMessage, type DashboardData, type SettingsData } from '../lib/api';
import { useAuth } from '../lib/auth';
import { QUOTE_STATUS_META, formatDateTime, formatMoney } from '../lib/format';

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 6) return '夜深了';
  if (hour < 12) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

export default function Dashboard() {
  const { user, can } = useAuth();
  const navigate = useNavigate();
  const canViewCost = can('quotes.cost.view');
  const canCreateQuotes = can('quotes.create');
  const canEditQuotes = can('quotes.edit');
  const canManageSettings = can('settings.manage');
  const [data, setData] = useState<DashboardData | null>(null);
  const [setup, setSetup] = useState<{ hasCompany: boolean; hasUsdFx: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api<DashboardData>('/api/dashboard', { signal: controller.signal })
      .then((res) => {
        setData(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if ((err as Error).name !== 'AbortError') setError(errorMessage(err));
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!canManageSettings) {
      setSetup(null);
      return;
    }
    const controller = new AbortController();
    api<SettingsData>('/api/settings', { signal: controller.signal })
      .then((res) => setSetup({ hasCompany: res.companyProfiles.length > 0, hasUsdFx: Boolean(res.latestFx.USD) }))
      .catch(() => setSetup(null));
    return () => controller.abort();
  }, [canManageSettings]);

  if (error) {
    return (
      <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">
        加载失败：{error}
      </div>
    );
  }
  if (!data) return <LoadingBlock label="正在加载工作台数据…" />;

  const s = data.stats;
  const setupMissing = setup ? [!setup.hasCompany ? '公司抬头' : null, !setup.hasUsdFx ? 'USD 汇率' : null].filter(Boolean) : [];
  const quickLinks: { to: string; label: string; hint: string; icon: typeof Package; tone: string }[] = [];
  if (can('quotes.view')) {
    quickLinks.push({ to: '/quotes', label: '报价管理', hint: canCreateQuotes ? '新建、编辑与跟踪报价' : '查看报价与历史版本', icon: FileText, tone: 'bg-blue-50 text-blue-600' });
  }
  if (can('customers.view')) {
    quickLinks.push({ to: '/customers', label: '客户管理', hint: '客户档案、跟进与沟通', icon: Users, tone: 'bg-emerald-50 text-emerald-600' });
  }
  if (can('products.view')) {
    quickLinks.push({ to: '/products', label: '产品目录', hint: '产品资料、规格与图库', icon: Package, tone: 'bg-amber-50 text-amber-600' });
  }
  if (can('customers.view')) {
    quickLinks.push({ to: '/customers/board', label: '跟进看板', hint: '按阶段查看客户推进', icon: Clock, tone: 'bg-violet-50 text-violet-600' });
  }
  if (can('share.manage')) {
    quickLinks.push({ to: '/share-links', label: '安全短链', hint: '管理分享链接与访问统计', icon: Link2, tone: 'bg-rose-50 text-rose-600' });
  }
  if (canManageSettings) {
    quickLinks.push({ to: '/settings', label: '基础资料', hint: '公司抬头、汇率、模板与邮箱', icon: SettingsIcon, tone: 'bg-slate-100 text-slate-600' });
  }
  const statCards: {
    label: string;
    value: string | number;
    hint: string;
    icon: typeof Package;
    tone: string;
    to?: string;
  }[] = [
    {
      label: '产品档案',
      value: s.products ?? 0,
      hint: '已启用 SKU',
      icon: Package,
      tone: 'bg-blue-50 text-blue-600',
      to: '/products',
    },
    {
      label: '客户',
      value: s.customers ?? 0,
      hint: '活跃客户',
      icon: Users,
      tone: 'bg-emerald-50 text-emerald-600',
      to: '/customers',
    },
    {
      label: '报价单',
      value: s.quotes ?? 0,
      hint: `其中草稿 ${s.drafts ?? 0} 张`,
      icon: FileText,
      tone: 'bg-violet-50 text-violet-600',
      to: '/quotes',
    },
    {
      label: '本月报价额',
      value: formatMoney(s.monthAmount ?? 0, 'USD'),
      hint: `本月新建 ${s.monthQuotes ?? 0} 张`,
      icon: FileText,
      tone: 'bg-amber-50 text-amber-600',
    },
  ];
  if (canViewCost) {
    statCards.push({
      label: '本月预估利润',
      value: formatMoney(s.monthProfit ?? 0, 'USD'),
      hint: '按引擎口径，未扣运费等费用',
      icon: ArrowRight,
      tone: 'bg-rose-50 text-rose-600',
    });
  }

  return (
    <div className="space-y-7">
      <PageHeader
        eyebrow="工作台"
        title={`${greeting()}，${user?.name ?? ''}`}
        description="以报价单为轴：维护客户与产品，完成自动算价、装柜、审批与出单。"
        actions={
          <>
            <Button variant="outline" onClick={() => navigate('/quotes')}>
              全部报价
            </Button>
            {canCreateQuotes ? (
              <Button onClick={() => navigate('/quotes?new=1')}>
                <Plus size={16} />
                新建报价
              </Button>
            ) : null}
          </>
        }
      />

      {!canEditQuotes || !canViewCost ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs leading-5 text-amber-800">
          {!canEditQuotes
            ? '当前角色对报价只读：底价、加点、利润等内部字段已由服务端按权限脱敏；新建或编辑报价需要「报价管理」权限。'
            : '当前角色不显示底价、加点与利润：敏感字段已由服务端按权限脱敏。'}
        </div>
      ) : null}

      {/* 指标卡 */}
      <div className={cn('grid gap-4 sm:grid-cols-2', canViewCost ? 'xl:grid-cols-5' : 'xl:grid-cols-4')}>
        {statCards.map((card) => {
          const Icon = card.icon;
          const inner = (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="text-xs font-medium text-slate-500">{card.label}</div>
                <span className={cn('flex h-8 w-8 items-center justify-center rounded-lg', card.tone)}>
                  <Icon size={16} />
                </span>
              </div>
              <div className="mt-2 truncate text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
                {card.value}
              </div>
              <div className="mt-1 truncate text-[11px] text-slate-400">{card.hint}</div>
            </>
          );
          return card.to ? (
            <Link
              key={card.label}
              to={card.to}
              className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm transition hover:border-blue-200 hover:shadow-md"
            >
              {inner}
            </Link>
          ) : (
            <div key={card.label} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
              {inner}
            </div>
          );
        })}
      </div>

      <div className="grid gap-6 lg:grid-cols-5">
        {/* 最近报价 */}
        <section className="rounded-2xl border border-slate-200 bg-white shadow-sm lg:col-span-3">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">最近报价</h2>
              <p className="mt-0.5 text-xs text-slate-400">点击任意一行进入报价编辑器</p>
            </div>
            <Link to="/quotes" className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-700">
              查看全部
              <ArrowRight size={13} />
            </Link>
          </div>
          {data.recentQuotes.length === 0 ? (
            <div className="p-5">
              <EmptyState
                title="还没有报价单"
                description="新建一张报价单，选客户、加产品，系统会按底价与汇率自动算价。"
                action={
                  canCreateQuotes ? (
                    <Button size="sm" onClick={() => navigate('/quotes?new=1')}>
                      <Plus size={14} />
                      新建报价
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] text-left text-sm">
                <thead>
                  <tr className="text-[11px] font-medium text-slate-400">
                    <th className="px-5 py-2.5">报价号 / 标题</th>
                    <th className="px-3 py-2.5">客户</th>
                    <th className="px-3 py-2.5">状态</th>
                    <th className="px-3 py-2.5 text-right">金额</th>
                    <th className="px-5 py-2.5 text-right">更新时间</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.recentQuotes.map((q) => {
                    const meta = QUOTE_STATUS_META[q.status];
                    return (
                      <tr
                        key={q.id}
                        onClick={() => navigate(`/quotes/${q.id}`)}
                        className="cursor-pointer transition-colors hover:bg-slate-50/80"
                      >
                        <td className="px-5 py-3">
                          <div className="font-medium text-slate-800">{q.title || '未命名报价'}</div>
                          <div className="mt-0.5 font-mono text-[11px] text-slate-400">{q.quoteNo}</div>
                        </td>
                        <td className="px-3 py-3 text-[13px] text-slate-600">{q.customerName}</td>
                        <td className="px-3 py-3">
                          <Badge tone={meta.tone}>{meta.label}</Badge>
                        </td>
                        <td className="px-3 py-3 text-right font-medium tabular-nums text-slate-800">
                          {formatMoney(q.totalAmount, q.currency)}
                        </td>
                        <td className="px-5 py-3 text-right text-xs whitespace-nowrap text-slate-400">
                          {formatDateTime(q.updatedAt)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* 右列：待跟进 + 快捷入口 */}
        <div className="space-y-6 lg:col-span-2">
          {setupMissing.length > 0 ? (
            <section className="rounded-2xl border border-blue-200 bg-blue-50/70 p-5 shadow-sm">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-blue-950">初始化引导</h2>
                  <p className="mt-1 text-xs leading-5 text-blue-800">尚未配置：{setupMissing.join('、')}。完成基础资料后即可创建首张报价并导出 PDF。</p>
                </div>
                <Button size="sm" onClick={() => navigate('/settings')}>去配置</Button>
              </div>
            </section>
          ) : null}

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">待跟进</h2>
              <Clock size={15} className="text-slate-300" />
            </div>
            {data.upcomingFollowups.length === 0 ? (
              <p className="rounded-xl bg-slate-50 px-3 py-4 text-xs leading-5 text-slate-500">
                暂无跟进提醒。在「客户管理」里为跟进记录填写下次跟进日期，这里会按日期提醒。
              </p>
            ) : (
              <ul className="space-y-2.5">
                {data.upcomingFollowups.map((f) => (
                  <li key={f.id}>
                    <Link
                      to="/customers"
                      className="block rounded-xl border border-slate-100 px-3 py-2.5 transition hover:border-blue-200 hover:bg-blue-50/40"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-medium text-blue-700">{f.customerName ?? '客户'}</span>
                        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-500">
                          {f.nextFollowAt ? f.nextFollowAt.slice(5) : '待定'}
                        </span>
                      </div>
                      <p className="mt-1.5 line-clamp-2 text-xs leading-5 text-slate-600">{f.content}</p>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="text-sm font-semibold text-slate-900">常用快捷入口</h2>
            <p className="mt-0.5 text-xs text-slate-400">按当前账号权限展示常用业务入口</p>
            <div className="mt-3.5 grid gap-2 sm:grid-cols-2">
              {quickLinks.map((item) => {
                const Icon = item.icon;
                return (
                  <Link key={item.to} to={item.to} className="flex items-start gap-2.5 rounded-xl border border-slate-100 px-3 py-2.5 transition hover:border-blue-200 hover:bg-blue-50/40">
                    <span className={cn('mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg', item.tone)}>
                      <Icon size={14} />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-xs font-medium text-slate-800">{item.label}</span>
                      <span className="mt-0.5 block text-[11px] leading-4 text-slate-400">{item.hint}</span>
                    </span>
                  </Link>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
