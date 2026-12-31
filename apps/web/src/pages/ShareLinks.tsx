import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import QRCode from 'qrcode';
import { Copy, Download, ExternalLink, Eye, FileText, Globe, Link2, Pause, Play, Plus, QrCode, Search, Settings, Trash2, X } from 'lucide-react';
import {
  Badge, Button, EmptyState, Field, Input, LoadingBlock, Modal, PageHeader, Select, Spinner, cn,
} from '../components/ui';
import { useToast } from '../components/Toast';
import {
  api, errorMessage,
  type DriveAssetCandidate, type Product, type ShareCandidate, type ShareGroup, type ShareLinkSummary, type ShareDocType,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime, formatMoney, localDateTimeInput, type Tone } from '../lib/format';

type EffectiveStatus = 'active' | 'paused' | 'revoked' | 'expired';
type CreateKind = 'document' | 'datasheet' | 'drive_asset' | 'external_url';

const STATUS_META: Record<EffectiveStatus, { label: string; tone: Tone }> = {
  active: { label: '生效中', tone: 'green' },
  paused: { label: '已暂停', tone: 'amber' },
  revoked: { label: '已撤回', tone: 'gray' },
  expired: { label: '已过期', tone: 'amber' },
};

const DOC_META: Record<ShareDocType, { label: string; tone: Tone }> = {
  quotation: { label: '商业报价单', tone: 'blue' },
  proforma_invoice: { label: '形式发票 PI', tone: 'violet' },
  datasheet: { label: '技术规格书', tone: 'green' },
  drive_asset: { label: '云盘资料', tone: 'amber' },
  external_url: { label: '外部链接', tone: 'gray' },
};

const FILTERS: { value: 'all' | EffectiveStatus; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '生效中' },
  { value: 'paused', label: '已暂停' },
  { value: 'revoked', label: '已撤回' },
];

const KIND_OPTIONS: { value: CreateKind; label: string }[] = [
  { value: 'document', label: '报价版本 / PI 快照' },
  { value: 'datasheet', label: '产品规格书' },
  { value: 'drive_asset', label: '云盘公共资料' },
  { value: 'external_url', label: '外部 URL 跳转' },
];

function effectiveStatus(link: ShareLinkSummary): EffectiveStatus {
  if (link.status === 'active' && link.expiresAt && new Date(link.expiresAt).getTime() <= Date.now()) return 'expired';
  return link.status;
}

function candidateLabel(c: ShareCandidate): string {
  const kind = c.docType === 'proforma_invoice' ? '形式发票 PI' : '商业报价单';
  return kind + ' · ' + c.docNo + ' ' + c.versionLabel + ' · ' + (c.customerName || '—') + ' · ' + formatMoney(c.totalAmount, c.currency);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

export default function ShareLinks() {
  const { can } = useAuth();
  const canManageShare = can('share.manage');
  const toast = useToast();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [links, setLinks] = useState<ShareLinkSummary[]>([]);
  const [groups, setGroups] = useState<ShareGroup[]>([]);
  const [candidates, setCandidates] = useState<ShareCandidate[]>([]);
  const [driveAssets, setDriveAssets] = useState<DriveAssetCandidate[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [statusFilter, setStatusFilter] = useState<'all' | EffectiveStatus>('all');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [keyword, setKeyword] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [kind, setKind] = useState<CreateKind>('document');
  const [candidateKey, setCandidateKey] = useState('');
  const [assetId, setAssetId] = useState('');
  const [targetUrl, setTargetUrl] = useState('');
  const [utm, setUtm] = useState({ source: '', medium: '', campaign: '', term: '', content: '' });
  const [title, setTitle] = useState('');
  const [ogTitle, setOgTitle] = useState('');
  const [ogDescription, setOgDescription] = useState('');
  const [productIds, setProductIds] = useState<number[]>([]);
  const [dsKeyword, setDsKeyword] = useState('');
  const [dsLang, setDsLang] = useState<'zh' | 'en'>('en');
  const [dsBrand, setDsBrand] = useState<'official' | 'neutral'>('official');
  const [dsPaper, setDsPaper] = useState<'A4' | 'Letter'>('A4');
  const [dsGallery, setDsGallery] = useState(true);
  const [groupId, setGroupId] = useState<string>('');
  const [password, setPassword] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [allowDownload, setAllowDownload] = useState(true);
  const [creating, setCreating] = useState(false);
  const [createdLink, setCreatedLink] = useState<ShareLinkSummary | null>(null);

  const [qrLink, setQrLink] = useState<ShareLinkSummary | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrSvg, setQrSvg] = useState('');

  const [groupsOpen, setGroupsOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupDesc, setNewGroupDesc] = useState('');

  useEffect(() => {
    if (!canManageShare) { setLoading(false); return; }
    const controller = new AbortController();
    Promise.all([
      api<{ shareLinks: ShareLinkSummary[] }>('/api/share-links', { signal: controller.signal }),
      api<{ candidates: ShareCandidate[]; driveAssets: DriveAssetCandidate[] }>('/api/share-links/candidates', { signal: controller.signal }),
      api<{ groups: ShareGroup[] }>('/api/share-groups', { signal: controller.signal }),
      api<{ products: Product[] }>('/api/products', { signal: controller.signal }),
    ])
      .then(([l, c, g, pr]) => {
        setLinks(l.shareLinks);
        setCandidates(c.candidates);
        setDriveAssets(c.driveAssets ?? []);
        setGroups(g.groups);
        setProducts(pr.products);
        setError(null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if ((err as Error).name !== 'AbortError') { setError(errorMessage(err)); setLoading(false); }
      });
    return () => controller.abort();
  }, [reloadKey, canManageShare]);

  const resetCreateForm = () => {
    setKind('document');
    setCandidateKey(candidates[0]?.key ?? '');
    setAssetId('');
    setTargetUrl('');
    setUtm({ source: '', medium: '', campaign: '', term: '', content: '' });
    setTitle('');
    setOgTitle('');
    setOgDescription('');
    setProductIds([]);
    setDsKeyword('');
    setDsLang('en');
    setDsBrand('official');
    setDsPaper('A4');
    setDsGallery(true);
    setGroupId('');
    setPassword('');
    setExpiresAt('');
    setAllowDownload(true);
    setCreatedLink(null);
  };

  const openCreate = () => {
    resetCreateForm();
    setCreateOpen(true);
  };

  // 从报价 / PI 预览跳转：自动预选候选
  const docParam = searchParams.get('doc');
  useEffect(() => {
    if (!docParam || loading || !canManageShare) return;
    const found = candidates.find((c) => c.key === docParam);
    if (found) {
      resetCreateForm();
      setKind('document');
      setCandidateKey(found.key);
      setCreateOpen(true);
    }
    setSearchParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docParam, loading, canManageShare, candidates, setSearchParams]);

  // 从规格书工作台跳转：预填产品、语言、品牌、纸张
  const dsParam = searchParams.get('datasheet');
  useEffect(() => {
    if (!dsParam || loading || !canManageShare) return;
    const ids = dsParam.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);
    resetCreateForm();
    setKind('datasheet');
    setProductIds(ids);
    setDsLang(searchParams.get('lang') === 'zh' ? 'zh' : 'en');
    setDsBrand(searchParams.get('brand') === 'neutral' ? 'neutral' : 'official');
    setDsPaper(searchParams.get('paper') === 'Letter' ? 'Letter' : 'A4');
    setDsGallery(searchParams.get('gallery') !== '0');
    setCreateOpen(true);
    setSearchParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dsParam, loading, canManageShare, setSearchParams]);

  const counts = useMemo(() => {
    const result = { all: links.length, active: 0, paused: 0, revoked: 0, expired: 0 };
    for (const link of links) result[effectiveStatus(link)] += 1;
    return result;
  }, [links]);

  const groupMap = useMemo(() => new Map(groups.map((g) => [g.id, g.name])), [groups]);

  const filtered = useMemo(() => {
    const k = keyword.trim().toLowerCase();
    return links.filter((link) => {
      const eff = effectiveStatus(link);
      if (statusFilter !== 'all' && eff !== statusFilter) return false;
      if (groupFilter === 'none') { if (link.groupId !== null) return false; }
      else if (groupFilter !== 'all' && String(link.groupId ?? '') !== groupFilter) return false;
      if (!k) return true;
      return [link.docNo, link.label, link.customerName, link.versionLabel, link.targetUrl ?? '', link.groupId ? groupMap.get(link.groupId) ?? '' : '']
        .join(' ').toLowerCase().includes(k);
    });
  }, [links, statusFilter, groupFilter, keyword, groupMap]);

  const dsFiltered = useMemo(() => {
    const k = dsKeyword.trim().toLowerCase();
    return products.filter((p) => p.active && (!k || [p.sku, p.nameZh, p.nameEn].join(' ').toLowerCase().includes(k)));
  }, [products, dsKeyword]);

  const toggleProduct = (id: number) => setProductIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const payload: Record<string, unknown> = {
      groupId: groupId === '' ? null : Number(groupId),
      password,
      expiresAt: null,
      allowDownload,
    };
    if (kind === 'document') {
      const candidate = candidates.find((c) => c.key === candidateKey);
      if (!candidate) { toast.error('请选择要分享的报价版本或 PI'); return; }
      payload.docType = candidate.docType;
      payload.docId = candidate.docId;
      if (candidate.versionNo) payload.versionNo = candidate.versionNo;
    } else if (kind === 'drive_asset') {
      const id = Number(assetId);
      if (!id) { toast.error('请选择要分享的云盘公共文件'); return; }
      payload.docType = 'drive_asset';
      payload.docId = id;
      if (title.trim()) payload.title = title.trim();
    } else if (kind === 'external_url') {
      const url = targetUrl.trim();
      if (!/^https?:\/\//i.test(url)) { toast.error('外部链接需以 http:// 或 https:// 开头'); return; }
      payload.docType = 'external_url';
      payload.targetUrl = url;
      payload.utm = utm;
      if (title.trim()) payload.title = title.trim();
    } else {
      if (productIds.length === 0) { toast.error('请至少选择一款产品'); return; }
      payload.docType = 'datasheet';
      payload.productIds = products.filter((p) => productIds.includes(p.id)).map((p) => p.id);
      payload.language = dsLang;
      payload.brand = dsBrand;
      payload.paper = dsPaper;
      payload.gallery = dsGallery;
      payload.title = title.trim() || '产品技术规格书';
    }
    payload.ogTitle = ogTitle.trim();
    payload.ogDescription = ogDescription.trim();
    if (password.length > 0 && (password.length < 4 || password.length > 64)) {
      toast.error('访问密码需为 4–64 位，留空表示不设密码');
      return;
    }
    if (expiresAt.trim() !== '') {
      const d = new Date(expiresAt);
      if (Number.isNaN(d.getTime()) || d.getTime() <= Date.now()) { toast.error('有效期必须晚于当前时间'); return; }
      payload.expiresAt = d.toISOString();
    }
    setCreating(true);
    try {
      const res = await api<{ shareLink: ShareLinkSummary }>('/api/share-links', { method: 'POST', body: payload });
      setCreatedLink(res.shareLink);
      setReloadKey((k) => k + 1);
      toast.success('分享链接已生成');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  const copyText = async (text: string, okMsg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(okMsg);
    } catch {
      window.prompt('复制下面的内容：', text);
    }
  };
  const copyLink = (link: ShareLinkSummary) => copyText(window.location.origin + link.path, '分享链接已复制');

  useEffect(() => {
    if (!qrLink) { setQrDataUrl(''); setQrSvg(''); return; }
    let alive = true;
    const url = window.location.origin + qrLink.path;
    QRCode.toDataURL(url, { width: 360, margin: 1, errorCorrectionLevel: 'M' })
      .then((url) => { if (alive) setQrDataUrl(url); })
      .catch(() => { if (alive) setQrDataUrl(''); });
    QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })
      .then((svg) => { if (alive) setQrSvg(svg); })
      .catch(() => { if (alive) setQrSvg(''); });
    return () => { alive = false; };
  }, [qrLink]);

  const act = async (link: ShareLinkSummary, action: 'pause' | 'resume' | 'revoke' | 'expire') => {
    if (action === 'revoke' && !window.confirm('撤回后该链接将永久失效，买家打开只会看到中性的提示页。确定撤回吗？')) return;
    if (action === 'expire' && !window.confirm('确定让该链接立即失效吗？买家再次打开只会看到中性的失效提示页。')) return;
    setBusyId(link.id);
    try {
      await api('/api/share-links/' + link.id + '/' + action, { method: 'POST' });
      toast.success(action === 'pause' ? '已暂停该链接的访问' : action === 'resume' ? '已恢复该链接的访问' : action === 'expire' ? '链接已立即失效' : '已撤回该链接');
      setReloadKey((k) => k + 1);
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusyId(null); }
  };

  const createGroup = async () => {
    const name = newGroupName.trim();
    if (!name) { toast.error('请输入分组名称'); return; }
    try {
      await api('/api/share-groups', { method: 'POST', body: { name, description: newGroupDesc.trim() } });
      toast.success('分组已创建');
      setNewGroupName('');
      setNewGroupDesc('');
      setReloadKey((k) => k + 1);
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const renameGroup = async (group: ShareGroup) => {
    const name = window.prompt('重命名分组：', group.name);
    if (!name || !name.trim() || name.trim() === group.name) return;
    try {
      await api('/api/share-groups/' + group.id, { method: 'PUT', body: { name: name.trim(), description: group.description, sortOrder: group.sortOrder } });
      toast.success('分组已重命名');
      setReloadKey((k) => k + 1);
    } catch (err) { toast.error(errorMessage(err)); }
  };

  const removeGroup = async (group: ShareGroup) => {
    if (!window.confirm('删除分组「' + group.name + '」？组内链接不会被删除，只会变为未分组。')) return;
    try {
      await api('/api/share-groups/' + group.id, { method: 'DELETE' });
      toast.success('分组已删除');
      if (groupFilter === String(group.id)) setGroupFilter('all');
      setReloadKey((k) => k + 1);
    } catch (err) { toast.error(errorMessage(err)); }
  };

  if (!canManageShare) {
    return (
      <div className="space-y-6">
        <PageHeader eyebrow="客户交付" title="安全短链" description="把冻结的报价版本、形式发票、规格书或公共资料生成可撤回的只读在线页面，可设访问密码、有效期与下载开关。" />
        <div className="rounded-2xl border border-amber-200 bg-amber-50/80 px-5 py-4 text-sm leading-6 text-amber-800">当前角色没有安全短链管理权限：可以预览与下载报价单、PI，但不能新建或管理分享短链。</div>
      </div>
    );
  }

  if (loading) return <LoadingBlock label="加载分享短链…" />;
  if (error) return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">{error}</div>;

  const fullCreatedUrl = createdLink ? window.location.origin + createdLink.path : '';
  const hasAnySource = candidates.length > 0 || driveAssets.length > 0 || products.some((p) => p.active);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="客户交付"
        title="安全短链"
        description="把报价 / PI 快照、产品规格书、云盘公共资料或外部 URL 生成受控短链，支持分组、访问密码、有效期、下载开关、暂停 / 恢复 / 撤回、二维码与意向热度。"
        actions={
          <>
            <Button variant="outline" onClick={() => navigate('/quotes/pi')}>形式发票 PI</Button>
            <Button onClick={openCreate} disabled={!hasAnySource}><Plus size={16} />新建分享链接</Button>
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-2xl border border-white/70 bg-white/75 px-4 py-3 text-[11px] leading-5 text-slate-500 shadow-sm backdrop-blur-xl">
        <span className="font-medium text-slate-700">安全说明</span>
        <span>· 报价 / PI 只分享已冻结版本；草稿与已作废 PI 不可分享</span>
        <span>· 规格书只含产品公开资料，不含底价、加点、利润或内部备注</span>
        <span>· 云盘仅公共空间未删除文件可分享；规格书与云盘资料在创建时冻结</span>
        <span>· PI 作废 / 来源报价删除时，对应分享链接自动撤回</span>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1 rounded-xl border border-white/70 bg-white/75 p-1 shadow-sm backdrop-blur-xl">
            {FILTERS.map((f) => {
              const active = statusFilter === f.value;
              const count = f.value === 'all' ? counts.all : counts[f.value];
              return (
                <button key={f.value} type="button" onClick={() => setStatusFilter(f.value)} className={cn('inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-xs font-medium transition', active ? 'bg-white text-blue-700 shadow-sm ring-1 ring-slate-200/80' : 'text-slate-500 hover:text-slate-800')}>
                  {f.label}
                  <span className={cn('rounded-full px-1.5 py-0.5 text-[10px] tabular-nums', active ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-500')}>{count}</span>
                </button>
              );
            })}
          </div>
          <Select className="h-9 w-[160px] bg-white/85" value={groupFilter} onChange={(e) => setGroupFilter(e.target.value)}>
            <option value="all">全部分组</option>
            <option value="none">未分组</option>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </Select>
          <Button variant="outline" size="sm" onClick={() => setGroupsOpen(true)}><Settings size={14} />分组管理</Button>
        </div>
        <div className="relative">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <Input className="w-[280px] pl-9" placeholder="搜索单号 / 客户 / 分组 / 链接" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
        </div>
      </div>

      {links.length === 0 ? (
        <EmptyState
          title="还没有分享链接"
          description={hasAnySource ? '选择报价版本 / PI、产品规格书、云盘公共文件或外部 URL，设置密码、有效期与下载开关，即可生成只读分享链接。' : '目前没有可分享的内容。请先生成报价版本或 PI、上传公共资料，或先在产品库添加产品。'}
          action={hasAnySource ? <Button size="sm" onClick={openCreate}><Plus size={14} />新建分享链接</Button> : <Button size="sm" onClick={() => navigate('/quotes')}>去报价列表</Button>}
        />
      ) : filtered.length === 0 ? (
        <EmptyState title="没有符合条件的分享链接" description="换个状态筛选、分组或搜索关键词试试。" />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1040px] text-left text-sm">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/70 text-[11px] font-medium text-slate-400">
                  <th className="min-w-[250px] px-5 py-3">分享内容</th>
                  <th className="w-[120px] whitespace-nowrap px-4 py-3">状态 / 热度</th>
                  <th className="min-w-[220px] px-4 py-3">安全设置与访问统计</th>
                  <th className="w-[130px] whitespace-nowrap px-4 py-3">创建时间</th>
                  <th className="min-w-[260px] px-5 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((link) => {
                  const eff = effectiveStatus(link);
                  const meta = STATUS_META[eff];
                  const dm = DOC_META[link.docType];
                  const hasMoney = link.docType === 'quotation' || link.docType === 'proforma_invoice';
                  const heatTone: Tone = link.heat.level === 'hot' ? 'red' : link.heat.level === 'warm' ? 'amber' : 'gray';
                  return (
                    <tr key={link.id} className="align-top transition-colors hover:bg-slate-50/60">
                      <td className="px-5 py-3.5">
                        <div className="flex items-start gap-2.5">
                          <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-lg', link.docType === 'proforma_invoice' ? 'bg-violet-50 text-violet-600' : link.docType === 'datasheet' ? 'bg-emerald-50 text-emerald-600' : link.docType === 'drive_asset' ? 'bg-amber-50 text-amber-600' : link.docType === 'external_url' ? 'bg-slate-100 text-slate-600' : 'bg-blue-50 text-blue-600')}>
                            {link.docType === 'external_url' ? <Globe size={15} /> : link.docType === 'datasheet' || link.docType === 'drive_asset' ? <FileText size={15} /> : <Link2 size={15} />}
                          </span>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge tone={dm.tone}>{dm.label}</Badge>
                              <span className="max-w-[240px] truncate font-mono text-[12px] font-semibold text-slate-800" title={link.docNo}>{link.docNo}</span>
                              {link.versionLabel ? <span className="text-[11px] text-slate-400">{link.versionLabel}</span> : null}
                              {link.groupId && groupMap.get(link.groupId) ? <span className="rounded-md bg-indigo-50 px-1.5 py-0.5 text-[10px] text-indigo-600">{groupMap.get(link.groupId)}</span> : null}
                            </div>
                            <div className="mt-1 max-w-[290px] truncate text-xs text-slate-500" title={link.targetUrl ?? link.customerName ?? link.label}>
                              {hasMoney ? (link.customerName || '—') + ' · ' + formatMoney(link.totalAmount, link.currency) : (link.customerName || link.label || link.targetUrl || '—')}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={meta.tone}>{meta.label}</Badge>
                          <Badge tone={heatTone}>{link.heat.label}</Badge>
                          {link.docType !== 'external_url' ? <span className="text-[10px] tabular-nums text-slate-400" title="由浏览、独立访客与下载综合计算">{link.heat.score} 分</span> : null}
                        </div>
                        {link.revokedAt ? <div className="mt-1 text-[11px] text-slate-400">撤回于 {formatDateTime(link.revokedAt)}</div> : null}
                      </td>
                      <td className="min-w-[220px] px-4 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          <span className={cn('rounded-md px-1.5 py-0.5 font-medium', link.passwordProtected ? 'bg-slate-800 text-white' : 'bg-slate-100 text-slate-500')}>{link.passwordProtected ? '密码保护' : '无需密码'}</span>
                          <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-slate-500">{link.expiresAt ? '至 ' + formatDateTime(link.expiresAt).slice(0, 10) : '长期有效'}</span>
                          <span className={cn('rounded-md px-1.5 py-0.5', link.allowDownload ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700')}>{link.allowDownload ? '允许下载' : '仅在线查看'}</span>
                        </div>
                        <div className="mt-1.5 text-[11px] text-slate-500">
                          浏览 <b className="text-slate-700">{link.stats.views}</b> · 访客 <b className="text-slate-700">{link.stats.uniqueVisitors}</b> · 下载 <b className="text-slate-700">{link.stats.downloads}</b>
                          {link.stats.lastViewedAt ? ' · 最近 ' + formatDateTime(link.stats.lastViewedAt) : ' · 暂无访问'}
                        </div>
                      </td>
                      <td className="px-4 py-3.5 text-xs leading-5 whitespace-nowrap text-slate-500">{formatDateTime(link.createdAt)}</td>
                      <td className="px-5 py-3.5">
                        <div className="flex max-w-[280px] flex-wrap items-center justify-end gap-1">
                          <Button variant="ghost" size="sm" onClick={() => void copyLink(link)}><Copy size={13} />复制</Button>
                          <Button variant="ghost" size="sm" onClick={() => setQrLink(link)}><QrCode size={13} />二维码</Button>
                          <a href={'/api/share-links/' + link.id + '/preview'} target="_blank" rel="noreferrer" className={cn('inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 text-xs font-medium text-slate-600 transition hover:bg-slate-100', eff !== 'active' && 'pointer-events-none opacity-40')}><Eye size={13} />只读预览</a>
                          <a href={link.path} target="_blank" rel="noreferrer" className={cn('inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 text-xs font-medium text-slate-600 transition hover:bg-slate-100', eff !== 'active' && 'pointer-events-none opacity-40')}><ExternalLink size={13} />打开</a>
                          {link.status === 'active' ? <Button variant="outline" size="sm" disabled={busyId === link.id} onClick={() => void act(link, 'pause')}>{busyId === link.id ? <Spinner /> : <Pause size={13} />}暂停</Button> : null}
                          {link.status === 'paused' ? <Button variant="outline" size="sm" disabled={busyId === link.id} onClick={() => void act(link, 'resume')}>{busyId === link.id ? <Spinner /> : <Play size={13} />}恢复</Button> : null}
                          {link.status !== 'revoked' && eff !== 'expired' ? <Button variant="outline" size="sm" disabled={busyId === link.id} onClick={() => void act(link, 'expire')}>立即失效</Button> : null}
                          {link.status !== 'revoked' ? <Button variant="danger" size="sm" disabled={busyId === link.id} onClick={() => void act(link, 'revoke')}><X size={13} />撤回</Button> : null}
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

      <Modal
        open={createOpen}
        onClose={() => { if (!creating) { setCreateOpen(false); setCreatedLink(null); } }}
        title={createdLink ? '分享链接已生成' : '新建安全分享链接'}
        subtitle={createdLink ? '复制链接或二维码发给客户即可；内部员工登录状态下预览不会计入买家统计。' : '按来源选择要分享的内容；报价 / PI 快照不含底价、加点、利润或内部备注。'}
        size="lg"
        footer={createdLink ? (
          <>
            <Button variant="outline" onClick={() => setQrLink(createdLink)}><QrCode size={15} />二维码</Button>
            <a href={'/api/share-links/' + createdLink.id + '/preview'} target="_blank" rel="noreferrer" className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50"><Eye size={15} />只读预览</a>
            <a href={createdLink.path} target="_blank" rel="noreferrer" className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50"><ExternalLink size={15} />打开分享页</a>
            <Button onClick={() => { setCreateOpen(false); setCreatedLink(null); }}>完成</Button>
          </>
        ) : (
          <>
            <Button variant="outline" disabled={creating} onClick={() => setCreateOpen(false)}>取消</Button>
            <Button type="submit" form="share-create-form" disabled={creating}><Spinner className={creating ? '' : 'hidden'} /><Link2 size={15} className={creating ? 'hidden' : ''} />{creating ? '生成中…' : '生成分享链接'}</Button>
          </>
        )}
      >
        {createdLink ? (
          <div className="space-y-4">
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4">
              <div className="text-xs font-medium text-emerald-800">已为 {DOC_META[createdLink.docType].label}「{createdLink.customerName || createdLink.label || createdLink.docNo}」生成只读分享页</div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Input readOnly value={fullCreatedUrl} className="min-w-0 flex-1 font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
                <Button onClick={() => void copyLink(createdLink)}><Copy size={14} />复制链接</Button>
              </div>
              <div className="mt-3 flex flex-wrap gap-1.5 text-[11px]">
                <span className="rounded-md bg-white px-2 py-0.5 text-slate-600 ring-1 ring-slate-200">{createdLink.passwordProtected ? '已设置访问密码' : '无需密码'}</span>
                <span className="rounded-md bg-white px-2 py-0.5 text-slate-600 ring-1 ring-slate-200">{createdLink.expiresAt ? '有效期至 ' + formatDateTime(createdLink.expiresAt) : '长期有效'}</span>
                <span className="rounded-md bg-white px-2 py-0.5 text-slate-600 ring-1 ring-slate-200">{createdLink.allowDownload ? '允许下载' : '仅在线查看'}</span>
                {createdLink.groupId && groupMap.get(createdLink.groupId) ? <span className="rounded-md bg-white px-2 py-0.5 text-indigo-600 ring-1 ring-indigo-100">分组：{groupMap.get(createdLink.groupId)}</span> : null}
              </div>
            </div>
            <p className="text-xs leading-5 text-slate-500">可随时在本页暂停、恢复或撤回该链接；撤回或过期后，买家只会看到中性的「链接已失效」提示页。若设置了访问密码，请通过另一条渠道把密码告诉客户。</p>
          </div>
        ) : (
          <form id="share-create-form" className="space-y-4" onSubmit={handleCreate}>
            <Field label="分享来源" required>
              <Select value={kind} onChange={(e) => setKind(e.target.value as CreateKind)}>
                {KIND_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </Select>
            </Field>

            {kind === 'document' ? (
              candidates.length === 0 ? <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-800">还没有可分享的报价版本或 PI。请先把报价单生成正式版本并标记已发送，或先签发一张 PI。</div> : (
                <Field label="选择要分享的报价版本 / PI" required hint="只列出已冻结的报价版本与未作废的 PI">
                  <Select value={candidateKey} onChange={(e) => setCandidateKey(e.target.value)}>
                    {candidates.map((c) => <option key={c.key} value={c.key}>{candidateLabel(c)}</option>)}
                  </Select>
                </Field>
              )
            ) : null}

            {kind === 'drive_asset' ? (
              driveAssets.length === 0 ? <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-800">公共空间还没有可分享的文件，请先到「企业云盘」上传到公共空间。</div> : (
                <>
                  <Field label="选择云盘公共文件" required hint="仅列出公共空间且未删除的文件；私有空间与客户专属文档不可分享">
                    <Select value={assetId} onChange={(e) => setAssetId(e.target.value)}>
                      <option value="">请选择文件</option>
                      {driveAssets.map((a) => <option key={a.id} value={a.id}>{a.name} · {formatSize(a.sizeBytes)}</option>)}
                    </Select>
                  </Field>
                  <Field label="展示标题（选填）"><Input placeholder="留空则使用文件名" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
                </>
              )
            ) : null}

            {kind === 'external_url' ? (
              <>
                <Field label="目标 URL" required hint="仅支持 http:// 或 https:// 开头的外部链接，访客将被 302 跳转">
                  <Input placeholder="https://example.com/catalog" value={targetUrl} onChange={(e) => setTargetUrl(e.target.value)} />
                </Field>
                <Field label="链接名称（选填）"><Input placeholder="如：2026 产品目录在线版" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
                <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-3">
                  <div className="mb-2 text-xs font-medium text-slate-700">UTM 归因参数（选填，自动拼接到目标 URL）</div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {([['source', 'utm_source', '如：whatsapp'], ['medium', 'utm_medium', '如：social'], ['campaign', 'utm_campaign', '如：canton-fair-2026'], ['term', 'utm_term', '选填'], ['content', 'utm_content', '选填']] as const).map(([key, label, ph]) => (
                      <Input key={key} className="h-8 bg-white text-xs" placeholder={label + '（' + ph + '）'} value={utm[key]} onChange={(e) => setUtm((prev) => ({ ...prev, [key]: e.target.value }))} />
                    ))}
                  </div>
                </div>
              </>
            ) : null}

            {kind === 'datasheet' ? (
              <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-700">选择产品（已选 {productIds.length} 款）</span>
                  <div className="flex items-center gap-2">
                    <Input className="h-8 w-[180px] bg-white text-xs" placeholder="搜索 SKU / 品名" value={dsKeyword} onChange={(e) => setDsKeyword(e.target.value)} />
                    <button type="button" className="text-[11px] font-medium text-blue-600 hover:text-blue-700" onClick={() => setProductIds(dsFiltered.map((p) => p.id))}>全选当前</button>
                    <button type="button" className="text-[11px] text-slate-500 hover:text-slate-700" onClick={() => setProductIds([])}>清空</button>
                  </div>
                </div>
                <div className="max-h-[180px] space-y-1 overflow-y-auto">
                  {dsFiltered.length === 0 ? <div className="px-2 py-3 text-xs text-slate-400">没有匹配的在售产品</div> : dsFiltered.map((p) => {
                    const on = productIds.includes(p.id);
                    return (
                      <label key={p.id} className={cn('flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-1.5 text-xs', on ? 'border-blue-200 bg-blue-50/70' : 'border-transparent hover:bg-white')}>
                        <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={on} onChange={() => toggleProduct(p.id)} />
                        <span className="font-mono text-[10px] text-blue-700">{p.sku}</span>
                        <span className="min-w-0 flex-1 truncate text-slate-700">{p.nameZh}{p.nameEn ? ' / ' + p.nameEn : ''}</span>
                      </label>
                    );
                  })}
                </div>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <Field label="文档语言"><Select className="bg-white" value={dsLang} onChange={(e) => setDsLang(e.target.value as 'zh' | 'en')}><option value="en">English</option><option value="zh">中文</option></Select></Field>
                  <Field label="品牌呈现"><Select className="bg-white" value={dsBrand} onChange={(e) => setDsBrand(e.target.value as 'official' | 'neutral')}><option value="official">公司抬头 · 官方版</option><option value="neutral">中性 OEM · 不露公司信息</option></Select></Field>
                  <Field label="纸张"><Select className="bg-white" value={dsPaper} onChange={(e) => setDsPaper(e.target.value as 'A4' | 'Letter')}><option value="A4">A4</option><option value="Letter">US Letter</option></Select></Field>
                  <Field label="图片展示"><Select className="bg-white" value={dsGallery ? 'gallery' : 'cover'} onChange={(e) => setDsGallery(e.target.value === 'gallery')}><option value="gallery">多图展示（单品≤4张）</option><option value="cover">仅封面图（紧凑单图）</option></Select></Field>
                </div>
                <Field label="规格书标题（选填）"><Input className="bg-white" placeholder="留空则为「产品技术规格书」" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
                <p className="text-[11px] leading-5 text-slate-400">生成时冻结为 HTML 快照，不含价格与成本；产品图片会内嵌进快照。</p>
              </div>
            ) : null}

            {kind !== 'external_url' ? (
              <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
                <div className="mb-2 text-xs font-medium text-slate-700">社交分享卡片 OG 信息（选填，用于 WhatsApp / LinkedIn 等链接预览）</div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Input className="bg-white" placeholder="OG 标题（留空则使用分享内容标题）" value={ogTitle} onChange={(e) => setOgTitle(e.target.value)} />
                  <Input className="bg-white" placeholder="OG 简介（一句话说明，建议 60–120 字）" value={ogDescription} onChange={(e) => setOgDescription(e.target.value)} />
                </div>
              </div>
            ) : null}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="访问密码（选填，4–64 位）" hint="留空则任何拿到链接的人都能查看">
                <Input type="text" autoComplete="off" placeholder="如：Pump-2026（留空表示不设密码）" value={password} onChange={(e) => setPassword(e.target.value)} />
              </Field>
              <Field label="有效期至（选填）" hint="留空表示长期有效；过期后自动显示失效页">
                <Input type="datetime-local" min={localDateTimeInput()} value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
              </Field>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="短链分组（选填）" hint="在「分组管理」中创建与维护分组">
                <Select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                  <option value="">未分组</option>
                  {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                </Select>
              </Field>
            </div>
            <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3">
              <input type="checkbox" className="mt-0.5 h-4 w-4 accent-blue-600" checked={allowDownload} onChange={(e) => setAllowDownload(e.target.checked)} />
              <span>
                <span className="block text-sm font-medium text-slate-800">允许买家下载文件 / PDF</span>
                <span className="mt-0.5 block text-[11px] leading-5 text-slate-500">关闭后买家只能在线查看，下载入口会隐藏，直接访问下载或 PDF 地址也会被拒绝（外部链接仍只做跳转）。</span>
              </span>
            </label>
          </form>
        )}
      </Modal>

      <Modal open={qrLink !== null} onClose={() => setQrLink(null)} title="分享二维码" size="md"
        footer={<>
          {qrLink ? <Button variant="outline" onClick={() => void copyLink(qrLink)}><Copy size={14} />复制链接</Button> : null}
          {qrDataUrl ? <a href={qrDataUrl} download={'share-qr-' + qrLink?.id + '.png'} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 text-sm font-medium text-white hover:bg-blue-700"><Download size={15} />下载 PNG</a> : null}
          {qrSvg ? <a href={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(qrSvg)} download={'share-qr-' + qrLink?.id + '.svg'} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 hover:bg-slate-50"><Download size={15} />下载 SVG</a> : null}
          <Button onClick={() => setQrLink(null)}>关闭</Button>
        </>}>
        {qrLink ? (
          <div className="flex flex-col items-center gap-3 py-2 text-center">
            {qrDataUrl ? <img src={qrDataUrl} alt="分享链接二维码" className="h-[280px] w-[280px] rounded-2xl border border-slate-200 bg-white p-2 shadow-sm" /> : <div className="flex h-[280px] w-[280px] items-center justify-center rounded-2xl border border-dashed border-slate-200 text-xs text-slate-400">二维码生成中…</div>}
            <div className="text-sm font-medium text-slate-800">{DOC_META[qrLink.docType].label} · {qrLink.customerName || qrLink.label || qrLink.docNo}</div>
            <div className="max-w-full break-all font-mono text-[11px] text-slate-500">{window.location.origin + qrLink.path}</div>
            <p className="text-[11px] leading-5 text-slate-400">客户扫码即可打开分享页；若设置了访问密码，请另渠道告知密码。撤回或过期后二维码随之失效。</p>
          </div>
        ) : null}
      </Modal>

      <Modal open={groupsOpen} onClose={() => setGroupsOpen(false)} title="短链分组管理" subtitle="分组用于整理不同客户、展会或产品线的分享链接；删除分组不会删除其中的链接。" size="lg"
        footer={<Button onClick={() => setGroupsOpen(false)}>完成</Button>}>
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-2 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
            <div className="min-w-[150px] flex-1"><div className="mb-1 text-[11px] font-medium text-slate-600">分组名称</div><Input className="bg-white" placeholder="如：2026 春季广交会" value={newGroupName} onChange={(e) => setNewGroupName(e.target.value)} /></div>
            <div className="min-w-[180px] flex-[2]"><div className="mb-1 text-[11px] font-medium text-slate-600">说明（选填）</div><Input className="bg-white" placeholder="备注用途" value={newGroupDesc} onChange={(e) => setNewGroupDesc(e.target.value)} /></div>
            <Button onClick={() => void createGroup()}><Plus size={14} />新增分组</Button>
          </div>
          {groups.length === 0 ? <div className="rounded-xl border border-dashed border-slate-200 px-4 py-6 text-center text-xs text-slate-400">还没有分组，先在上方新增一个。</div> : (
            <div className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200">
              {groups.map((g) => {
                const count = links.filter((l) => l.groupId === g.id).length;
                return (
                  <div key={g.id} className="flex items-center gap-3 px-3.5 py-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-sm font-medium text-slate-800">{g.name}<span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-normal text-slate-500">{count} 条链接</span></div>
                      {g.description ? <div className="mt-0.5 truncate text-[11px] text-slate-400">{g.description}</div> : null}
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => void renameGroup(g)}>重命名</Button>
                    <Button variant="danger" size="sm" onClick={() => void removeGroup(g)}><Trash2 size={13} />删除</Button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
}

