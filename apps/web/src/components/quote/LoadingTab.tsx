import { useEffect, useMemo, useState } from 'react';
import { Ship } from 'lucide-react';
import { api, errorMessage, type ContainerSpec, type LoadingResponse, type QuoteItem } from '../../lib/api';
import { formatNumber } from '../../lib/format';
import { Badge, LoadingBlock, Select, cn } from '../ui';

const BINDING_LABEL: Record<string, string> = {
  volume: '体积先到上限',
  weight: '重量先到上限',
  none: '—',
};

const LIMITING_LABEL: Record<string, string> = {
  volume: '容积',
  weight: '限重',
  none: '装不下',
};

function Bar({ label, value, hint, tone }: { label: string; value: number; hint: string; tone: string }) {
  const width = Math.max(0, Math.min(100, value));
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-slate-600">{label}</span>
        <span className="text-sm font-semibold tabular-nums text-slate-900">{formatNumber(value, 2)}%</span>
      </div>
      <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-slate-100">
        <div className={cn('h-full rounded-full transition-all', tone)} style={{ width: `${width}%` }} />
      </div>
      <div className="mt-1 text-[11px] text-slate-400">{hint}</div>
    </div>
  );
}

/**
 * 装柜试算 L1：按明细行的包装参数（箱规/装箱数/毛重）与所选柜型的可用容积、限重估算。
 * 数据实时来自报价明细；任何明细数量变化后会自动重新请求。
 */
export default function LoadingTab({
  quoteId,
  versionKey,
  containers,
  items,
}: {
  quoteId: number;
  versionKey: string;
  containers: ContainerSpec[];
  items: QuoteItem[];
}) {
  const activeContainers = useMemo(() => containers.filter((c) => c.active), [containers]);
  const [code, setCode] = useState(() => {
    const hq = activeContainers.find((c) => c.code === '40HQ');
    return hq?.code ?? activeContainers[0]?.code ?? '40HQ';
  });
  const [data, setData] = useState<LoadingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (activeContainers.length > 0 && !activeContainers.some((c) => c.code === code)) {
      setCode(activeContainers[0]!.code);
    }
  }, [activeContainers, code]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    api<{ loading: LoadingResponse }>(
      `/api/quotes/${quoteId}/loading?container=${encodeURIComponent(code)}`,
      { signal: controller.signal },
    )
      .then((res) => {
        setData(res.loading);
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
  }, [quoteId, code, versionKey]);

  const itemMap = useMemo(() => new Map(items.map((item) => [String(item.id), item])), [items]);

  if (items.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-6 py-12 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-50 text-blue-600">
            <Ship size={20} />
          </div>
          <div className="mt-3 text-sm font-medium text-slate-700">还没有可装柜的明细</div>
          <div className="mt-1.5 max-w-md text-xs leading-5 text-slate-500">
            先在「产品与价格」中加入带箱规、每箱件数与毛重的产品，再回到这里选择柜型查看 L1 估算。
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* 工具条 */}
      <div className="flex flex-wrap items-end justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:px-5">
        <div className="flex flex-wrap items-end gap-3">
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-slate-600">柜型</span>
            <Select className="w-[240px]" value={code} onChange={(e) => setCode(e.target.value)}>
              {activeContainers.map((c) => (
                <option key={c.id} value={c.code}>
                  {c.code} · {c.usableVolumeM3}m³ / {(c.maxPayloadKg / 1000).toLocaleString('zh-CN')}t
                </option>
              ))}
            </Select>
          </label>
          <div className="pb-2 text-xs leading-5 text-slate-400">
            按明细行固化的包装参数估算 · 修改数量后自动重算
          </div>
        </div>
        <Badge tone="blue">L1 体积 / 限重估算</Badge>
      </div>

      {loading && !data ? (
        <div className="rounded-2xl border border-slate-200 bg-white shadow-sm">
          <LoadingBlock label="正在试算装柜…" />
        </div>
      ) : error ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error}</div>
      ) : data ? (
        <>
          {/* 核心结果 */}
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="text-xs font-medium text-slate-500">需要柜数</div>
              <div className="mt-1.5 flex items-baseline gap-1.5">
                <span className="text-3xl font-semibold tracking-tight text-slate-900 tabular-nums">
                  {data.result.containersNeeded}
                </span>
                <span className="text-sm text-slate-400">× {data.result.container.code}</span>
              </div>
              <div className="mt-1.5 text-[11px] text-slate-400">
                决定因素：{BINDING_LABEL[data.result.bindingConstraint]}
              </div>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="text-xs font-medium text-slate-500">总包装数</div>
              <div className="mt-1.5 text-3xl font-semibold tracking-tight text-slate-900 tabular-nums">
                {data.result.totalCartons.toLocaleString('en-US')}
                <span className="ml-1 text-sm font-normal text-slate-400">件</span>
              </div>
              <div className="mt-1.5 text-[11px] text-slate-400">共 {items.length} 个明细行</div>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="text-xs font-medium text-slate-500">总体积</div>
              <div className="mt-1.5 text-3xl font-semibold tracking-tight text-slate-900 tabular-nums">
                {formatNumber(data.result.totalVolumeM3, 3)}
                <span className="ml-1 text-sm font-normal text-slate-400">m³</span>
              </div>
              <div className="mt-1.5 text-[11px] text-slate-400">
                单柜可用 {data.result.container.usableVolumeM3} m³
              </div>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="text-xs font-medium text-slate-500">总毛重</div>
              <div className="mt-1.5 text-3xl font-semibold tracking-tight text-slate-900 tabular-nums">
                {formatNumber(data.result.totalWeightKg, 1)}
                <span className="ml-1 text-sm font-normal text-slate-400">kg</span>
              </div>
              <div className="mt-1.5 text-[11px] text-slate-400">
                单柜限重 {formatNumber(data.result.container.maxPayloadKg, 0)} kg
              </div>
            </div>
          </div>

          {/* 利用率 */}
          <div className="grid gap-6 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6 lg:grid-cols-2">
            <Bar
              label="容积利用率"
              value={data.result.volumeUtilizationPct}
              hint={`${formatNumber(data.result.totalVolumeM3, 3)} m³ ÷ (${data.result.containersNeeded} 柜 × ${data.result.container.usableVolumeM3} m³)`}
              tone={data.result.bindingConstraint === 'volume' ? 'bg-blue-600' : 'bg-blue-400'}
            />
            <Bar
              label="载重利用率"
              value={data.result.weightUtilizationPct}
              hint={`${formatNumber(data.result.totalWeightKg, 1)} kg ÷ (${data.result.containersNeeded} 柜 × ${formatNumber(data.result.container.maxPayloadKg, 0)} kg)`}
              tone={data.result.bindingConstraint === 'weight' ? 'bg-emerald-600' : 'bg-emerald-400'}
            />
          </div>

          {/* 提示 */}
          {data.result.warnings.length > 0 ? (
            <div className="space-y-1.5 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3.5 text-xs leading-5 text-amber-800">
              {data.result.warnings.map((w, index) => (
                <div key={index}>· {w.message}</div>
              ))}
            </div>
          ) : null}
          {data.skipped.length > 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3.5 text-xs leading-5 text-slate-600">
              <div className="font-medium text-slate-700">以下明细未计入估算（缺少包装参数）：</div>
              {data.skipped.map((s, index) => (
                <div key={index} className="mt-1">
                  · {s.name || `明细 #${s.itemId}`} —— {s.reason}
                </div>
              ))}
            </div>
          ) : null}

          {/* 单行明细 */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[960px] text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-100 bg-slate-50/60 text-[11px] font-medium text-slate-400">
                    <th className="px-4 py-3">产品</th>
                    <th className="px-3 py-3 text-right">数量</th>
                    <th className="px-3 py-3 text-right">包装数</th>
                    <th className="px-3 py-3 text-right">单件体积 m³</th>
                    <th className="px-3 py-3 text-right">总体积 m³</th>
                    <th className="px-3 py-3 text-right">单件毛重 kg</th>
                    <th className="px-3 py-3 text-right">总毛重 kg</th>
                    <th className="px-3 py-3 text-right">单柜最多</th>
                    <th className="px-4 py-3">单 SKU 受限</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.result.lines.map((line, lineIndex) => {
                    const item = line.id ? itemMap.get(line.id) : undefined;
                    return (
                      <tr key={(line.id ?? 'line') + '-' + lineIndex} className="align-middle">
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-800">{item?.nameZh ?? '—'}</div>
                          <div className="mt-0.5 font-mono text-[10px] text-slate-400">{item?.sku ?? ''}</div>
                        </td>
                        <td className="px-3 py-3 text-right tabular-nums text-slate-600">
                          {line.qty} {item?.unit ?? ''}
                        </td>
                        <td className="px-3 py-3 text-right font-semibold tabular-nums text-slate-800">{line.cartons}</td>
                        <td className="px-3 py-3 text-right tabular-nums text-slate-600">{formatNumber(line.cartonVolumeM3, 4)}</td>
                        <td className="px-3 py-3 text-right tabular-nums text-slate-600">{formatNumber(line.totalVolumeM3, 4)}</td>
                        <td className="px-3 py-3 text-right tabular-nums text-slate-600">{formatNumber(line.cartonWeightKg, 2)}</td>
                        <td className="px-3 py-3 text-right tabular-nums text-slate-600">{formatNumber(line.totalWeightKg, 2)}</td>
                        <td className="px-3 py-3 text-right whitespace-nowrap tabular-nums text-slate-700">
                          {line.maxCartonsPerContainer.toLocaleString('en-US')} 件
                          <div className="mt-0.5 text-[10px] text-slate-400">
                            ≈ {line.maxQtyPerContainer.toLocaleString('en-US')} 件
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <Badge tone={line.limitingFactor === 'volume' ? 'blue' : line.limitingFactor === 'weight' ? 'green' : 'red'}>
                            {LIMITING_LABEL[line.limitingFactor]}
                          </Badge>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <p className="rounded-xl bg-slate-100/80 px-4 py-3 text-[11px] leading-5 text-slate-500">
            {data.result.notes.join(' ')} 单 SKU 的「单柜最多」按该 SKU 独占一个整柜时的体积/限重上限估算；混装、朝向、堆叠层数、重心与卸货顺序将在 L2/L3 中处理。
          </p>
        </>
      ) : null}
    </div>
  );
}
