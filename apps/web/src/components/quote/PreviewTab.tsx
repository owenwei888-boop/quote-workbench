import { useEffect, useState, type SyntheticEvent } from 'react';
import { Download, FileText, Link2, RefreshCw, Send } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import type { DocLanguage, DocTemplate, QuoteDetail, QuoteTemplate, QuoteVersion } from '../../lib/api';
import { Badge, Button, Field, Select, Spinner } from '../ui';

export default function PreviewTab({
  detail,
  canIssueVersion,
  canRevise,
  canIssuePi,
  canShare,
  templates,
  versions,
  busy,
  onIssueVersion,
  onRevise,
  onIssuePi,
  onGoPi,
}: {
  detail: QuoteDetail;
  canIssueVersion: boolean;
  canRevise: boolean;
  canIssuePi: boolean;
  canShare: boolean;
  templates: QuoteTemplate[];
  versions: QuoteVersion[];
  busy: boolean;
  onIssueVersion: (opts: { language: DocLanguage; templateCode: DocTemplate }) => Promise<void>;
  onRevise: () => Promise<void>;
  onIssuePi: (opts: { language: DocLanguage; templateCode: DocTemplate; versionNo?: number }) => Promise<void>;
  onGoPi: () => void;
}) {
  const [lang, setLang] = useState<DocLanguage>(detail.language);
  const templateChoices: { code: string; name: string }[] = templates.length > 0
    ? templates.map((t) => ({ code: t.code, name: t.name + (t.isDefault ? '（默认）' : '') }))
    : [{ code: 'classic', name: '经典商务 Classic' }, { code: 'modern', name: '现代蓝 Modern' }];
  const [template, setTemplate] = useState<DocTemplate>(templates.find((t) => t.isDefault)?.code ?? templateChoices[0]!.code);
  const [selection, setSelection] = useState<string>(detail.status === 'draft' ? 'live' : '');
  const [frameHeight, setFrameHeight] = useState(1160);
  const navigate = useNavigate();

  // 报价状态或版本变化后：草稿默认看实时草稿；已发送 / PI 状态默认看最新冻结版本
  useEffect(() => {
    if (detail.status === 'draft') {
      setSelection('live');
      return;
    }
    const latest = versions[0];
    if (latest) {
      setSelection(String(latest.versionNo));
      setLang(latest.language);
      setTemplate(latest.templateCode);
    }
  }, [detail.id, detail.status, versions]);

  const versionNo = selection !== 'live' && selection !== '' ? Number(selection) : null;
  const params = new URLSearchParams();
  params.set('lang', lang);
  params.set('template', template);
  if (versionNo !== null) params.set('version', String(versionNo));
  const query = params.toString();
  const printUrl = '/api/quotes/' + detail.id + '/print?' + query;
  const pdfUrl = '/api/quotes/' + detail.id + '/pdf?' + query;
  const nextVersionNo = (versions[0]?.versionNo ?? 0) + 1;
  const canIssuePiNow = canIssuePi && detail.status === 'sent';
  const piLocked = detail.status === 'pi_issued' || detail.status === 'won';

  const selectVersion = (value: string) => {
    setSelection(value);
    if (value !== 'live') {
      const picked = versions.find((v) => String(v.versionNo) === value);
      if (picked) {
        setLang(picked.language);
        setTemplate(picked.templateCode);
      }
    }
  };

  const handleFrameLoad = (event: SyntheticEvent<HTMLIFrameElement>) => {
    try {
      const doc = event.currentTarget.contentDocument;
      if (doc) setFrameHeight(Math.max(1160, doc.documentElement.scrollHeight + 8));
    } catch {
      // 忽略跨域测量失败
    }
  };

  const handleIssueVersion = () => {
    if (
      !window.confirm(
        '确定将当前草稿冻结为正式版本 v' + nextVersionNo + ' 并标记为「已发送」吗？发出后不能再直接编辑，需要调整时请派生新版本。',
      )
    ) {
      return;
    }
    void onIssueVersion({ language: lang, templateCode: template });
  };

  const handleRevise = () => {
    if (
      !window.confirm(
        '将基于最新的 v' + (versions[0]?.versionNo ?? 1) + ' 派生一个可编辑的新草稿；历史版本会保留，发出后成为 v' + nextVersionNo + '。继续吗？',
      )
    ) {
      return;
    }
    void onRevise();
  };

  const handleIssuePi = () => {
    const vLabel = versionNo !== null ? 'v' + versionNo : 'v' + (versions[0]?.versionNo ?? 1);
    if (
      !window.confirm(
        '将基于 ' + vLabel + ' 签发不可变形式发票（PI）。签发后冻结抬头、银行账号、商品、单价、总额与模板快照，来源报价同时锁定；如需修改须先作废 PI。继续吗？',
      )
    ) {
      return;
    }
    void onIssuePi({ language: lang, templateCode: template, ...(versionNo !== null ? { versionNo } : {}) });
  };

  return (
    <div className="space-y-4">
      {/* 工具栏 */}
      <div className="flex flex-wrap items-end justify-between gap-3 rounded-2xl border border-white/70 bg-white/85 p-4 shadow-sm backdrop-blur-xl">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="文档语言" className="w-[150px]">
            <Select value={lang} onChange={(e) => setLang(e.target.value as DocLanguage)}>
              <option value="en">English · 英语</option>
              <option value="zh">中文</option>
            </Select>
          </Field>
          <Field label="单据模板" className="w-[170px]">
            <Select value={template} onChange={(e) => setTemplate(e.target.value as DocTemplate)}>
              {templateChoices.some((t) => t.code === template) ? null : <option value={template}>{template}</option>}
              {templateChoices.map((t) => <option key={t.code} value={t.code}>{t.name}</option>)}
            </Select>
          </Field>
          {versions.length > 0 || detail.status === 'draft' ? (
            <Field label="预览版本" className="w-[268px]">
              <Select value={selection} onChange={(e) => selectVersion(e.target.value)}>
                {detail.status === 'draft' ? <option value="live">当前草稿（实时，未发出）</option> : null}
                {versions.map((v, index) => (
                  <option key={v.versionNo} value={String(v.versionNo)}>
                    v{v.versionNo}
                    {index === 0 ? '（最新）' : ''} · {v.language === 'zh' ? '中文' : 'EN'} ·{' '}
                    {v.templateCode === 'modern' ? '现代蓝' : '经典'} · {v.itemCount} 项
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canShare && versionNo !== null ? (
            <Button
              variant="outline"
              onClick={() => navigate('/share-links?doc=' + encodeURIComponent('quotation:' + detail.id + ':' + versionNo))}
            >
              <Link2 size={14} />
              生成分享链接
            </Button>
          ) : null}
          <a
            href={pdfUrl}
            className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50"
          >
            <Download size={15} />
            下载 PDF
          </a>
          {canIssueVersion ? (
            <Button onClick={handleIssueVersion} disabled={busy || detail.items.length === 0}>
              {busy ? <Spinner /> : <Send size={15} />}
              生成正式版本 v{nextVersionNo} 并标记已发送
            </Button>
          ) : null}
          {canRevise && detail.status === 'sent' ? (
            <Button variant="outline" onClick={handleRevise} disabled={busy}>
              {busy ? <Spinner /> : <RefreshCw size={14} />}
              派生新版本 v{nextVersionNo}
            </Button>
          ) : null}
          {canIssuePiNow ? (
            <>
              <Button onClick={handleIssuePi} disabled={busy}>
                {busy ? <Spinner /> : <FileText size={15} />}
                签发形式发票 PI
              </Button>
            </>
          ) : null}
          {piLocked ? (
            <>
              <Badge tone={detail.status === 'won' ? 'green' : 'blue'}>
                {detail.status === 'won' ? '已赢单 · PI 已确认' : 'PI 已签发 · 报价已锁定'}
              </Badge>
              <Button onClick={onGoPi}>
                <FileText size={15} />
                查看形式发票 PI
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {/* 提示条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-100 bg-blue-50/70 px-4 py-2.5 text-[11px] leading-5 text-blue-800">
        <span>
          预览与下载的 PDF 由同一份 A4 模板生成 · 客户视角，仅包含公司抬头、客户信息、明细、条款与银行信息，不包含任何底价、加点、利润或内部备注。
        </span>
        {versionNo !== null ? (
          <span className="font-medium">正在查看冻结版本 v{versionNo} 的快照（后续改产品、改汇率不会影响它）</span>
        ) : (
          <span className="font-medium">当前为实时草稿预览：修改明细或汇率后会自动更新</span>
        )}
      </div>

      {detail.status === 'pending_approval' ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-2.5 text-[11px] leading-5 text-amber-800">
          报价审批中：审批通过或撤回后才能继续编辑；审批通过后可生成正式版本。
        </div>
      ) : null}
      {detail.status === 'draft' && !canIssueVersion && detail.approvalRequired ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-2.5 text-[11px] leading-5 text-amber-800">
          该报价触发审批规则（{detail.approvalRuleReasons.join('；')}）：请先提交审批，通过后才能生成正式版本。
        </div>
      ) : null}
      {detail.status === 'draft' && !canIssueVersion && !detail.approvalRequired ? (
        <div className="rounded-xl border border-blue-100 bg-blue-50/70 px-4 py-2.5 text-[11px] leading-5 text-blue-800">
          当前草稿无需强制审批；生成正式版本需要「生成正式版本 / 派生新版本」权限。
        </div>
      ) : null}
      {detail.status === 'approved' && !canIssueVersion ? (
        <div className="rounded-xl border border-blue-100 bg-blue-50/70 px-4 py-2.5 text-[11px] leading-5 text-blue-800">
          报价已通过审批；生成正式版本需要「生成正式版本 / 派生新版本」权限。
        </div>
      ) : null}
      {detail.status === 'sent' && !canRevise ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-2.5 text-[11px] leading-5 text-amber-800">
          只读视图：可预览并下载正式报价单；派生版本需要「生成正式版本 / 派生新版本」权限，签发 PI 需要「签发 PI」权限。
        </div>
      ) : null}

      {/* A4 预览（服务端渲染的同一份 HTML） */}
      <div className="flex justify-center overflow-x-auto rounded-2xl border border-white/70 bg-slate-200/50 p-4 shadow-inner sm:p-6">
        <iframe
          key={printUrl}
          title="正式报价单预览"
          src={printUrl}
          onLoad={handleFrameLoad}
          style={{ width: '794px', height: frameHeight + 'px' }}
          className="shrink-0 rounded-md border-0 bg-white shadow-xl shadow-slate-900/15"
        />
      </div>
    </div>
  );
}
