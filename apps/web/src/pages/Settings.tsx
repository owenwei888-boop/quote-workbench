import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import {
  Badge,
  Button,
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
import { FeishuSettings } from '../components/FeishuSettings';
import { ApiKeysSettings } from '../components/ApiKeysSettings';
import { SmtpSettingsForm } from '../components/SmtpSettingsForm';
import { AiEngineSettings } from '../components/AiEngineSettings';
import { SiteListSettings } from '../components/SiteListSettings';
import { HeartbeatSettings } from '../components/HeartbeatSettings';
import { ProfileSecurity } from '../components/ProfileSecurity';
import { WhatsAppSettings } from '../components/WhatsAppSettings';
import {
  api,
  errorMessage,
  type BankAccount,
  type CompanyProfile,
  type QuoteTemplate,
  type QuoteTemplateField,
  type SettingsData,
  type TermTemplate,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime, formatNumber, localDateTimeInput } from '../lib/format';

type SettingsTab = 'company' | 'banks' | 'templates' | 'terms' | 'containers' | 'fx' | 'feishu' | 'api' | 'ai' | 'email' | 'sites' | 'heartbeat' | 'profile' | 'whatsapp';

const TABS: { id: SettingsTab; label: string; hint: string }[] = [
  { id: 'company', label: '公司信息', hint: '报价单抬头与银行信息' },
  { id: 'banks', label: '收款账户', hint: '多主体、多币种银行账户' },
  { id: 'templates', label: '报价模板', hint: 'A4 / Letter、版式、字段与配色' },
  { id: 'terms', label: '条款模板', hint: '付款、交期、质保与有效期' },
  { id: 'containers', label: '柜型规格', hint: '装柜 L1 的容积与限重上限' },
  { id: 'fx', label: '汇率', hint: '报价币种兑人民币' },
  { id: 'feishu', label: '飞书通知', hint: '群机器人 Webhook 与提醒事件' },
  { id: 'api', label: '开放接口', hint: 'API Key 与产品同步' },
  { id: 'ai', label: 'AI 引擎', hint: '文本/语音转写引擎与翻译开关' },
  { id: 'email', label: '系统邮箱', hint: '每周备份邮件与系统通知' },
  { id: 'sites', label: '独立站接入', hint: '多站点 Token、域名白名单与探测灯' },
  { id: 'heartbeat', label: '心跳巡检', hint: '外部集成定时巡检与告警邮箱' },
  { id: 'whatsapp', label: 'WhatsApp 通道', hint: 'Meta Cloud API 凭证、中继与模板同步' },
  { id: 'profile', label: '个人设置', hint: '商务名片与活跃设备管理' },
];

interface CompanyFormState {
  nameZh: string;
  nameEn: string;
  addressZh: string;
  addressEn: string;
  phone: string;
  email: string;
  website: string;
  taxId: string;
  customsCode: string;
  defaultLanguage: 'zh' | 'en';
  active: boolean;
  beneficiary: string;
  bankName: string;
  bankAddress: string;
  accountNo: string;
  swiftCode: string;
}

function companyToForm(c: CompanyProfile): CompanyFormState {
  return {
    nameZh: c.nameZh,
    nameEn: c.nameEn,
    addressZh: c.addressZh,
    addressEn: c.addressEn,
    phone: c.phone,
    email: c.email,
    website: c.website,
    taxId: c.taxId,
    customsCode: c.customsCode,
    defaultLanguage: c.defaultLanguage,
    active: c.active ?? true,
    beneficiary: c.bankInfo.beneficiary,
    bankName: c.bankInfo.bankName,
    bankAddress: c.bankInfo.bankAddress,
    accountNo: c.bankInfo.accountNo,
    swiftCode: c.bankInfo.swiftCode,
  };
}

function blankCompanyForm(): CompanyFormState {
  return {
    nameZh: '', nameEn: '', addressZh: '', addressEn: '', phone: '', email: '', website: '', taxId: '', customsCode: '',
    defaultLanguage: 'zh', active: true, beneficiary: '', bankName: '', bankAddress: '', accountNo: '', swiftCode: '',
  };
}

interface BankFormState {
  companyProfileId: string;
  name: string;
  currency: string;
  beneficiary: string;
  bankName: string;
  bankAddress: string;
  accountNo: string;
  swiftCode: string;
  isDefault: boolean;
  active: boolean;
}

const emptyBankForm: BankFormState = {
  companyProfileId: '', name: '', currency: 'USD', beneficiary: '', bankName: '', bankAddress: '', accountNo: '', swiftCode: '', isDefault: false, active: true,
};

interface QTemplateFormState {
  name: string;
  language: 'zh' | 'en';
  headerStyle: 'classic' | 'modern';
  layout: 'standard' | 'single';
  paper: 'A4' | 'Letter';
  accentColor: string;
  visibleFields: QuoteTemplateField[];
  defaultTermTemplateId: string;
  isDefault: boolean;
  active: boolean;
}

const TEMPLATE_FIELD_OPTIONS: { key: QuoteTemplateField; label: string }[] = [
  { key: 'sku', label: 'SKU' }, { key: 'specs', label: '规格参数' }, { key: 'desc', label: '产品描述' },
  { key: 'terms', label: '条款与说明' }, { key: 'bank', label: '收款银行' },
  { key: 'signatures', label: '签字区' }, { key: 'stamp', label: '公章提示' },
];

const defaultQTemplateForm: QTemplateFormState = {
  name: '', language: 'en', headerStyle: 'classic', layout: 'standard', paper: 'A4', accentColor: '#2563eb',
  visibleFields: TEMPLATE_FIELD_OPTIONS.map((f) => f.key), defaultTermTemplateId: '', isDefault: false, active: true,
};

interface TermFormState {
  name: string;
  tradeTerm: string;
  validityDays: string;
  paymentTermsZh: string;
  paymentTermsEn: string;
  deliveryTermsZh: string;
  deliveryTermsEn: string;
  warrantyZh: string;
  warrantyEn: string;
  extraTermsText: string;
  isDefault: boolean;
}

function blankTermForm(): TermFormState {
  return {
    name: '',
    tradeTerm: 'FOB',
    validityDays: '30',
    paymentTermsZh: '',
    paymentTermsEn: '',
    deliveryTermsZh: '',
    deliveryTermsEn: '',
    warrantyZh: '',
    warrantyEn: '',
    extraTermsText: '',
    isDefault: false,
  };
}

function termToForm(t: TermTemplate): TermFormState {
  return {
    name: t.name,
    tradeTerm: t.tradeTerm,
    validityDays: String(t.validityDays),
    paymentTermsZh: t.paymentTermsZh,
    paymentTermsEn: t.paymentTermsEn,
    deliveryTermsZh: t.deliveryTermsZh,
    deliveryTermsEn: t.deliveryTermsEn,
    warrantyZh: t.warrantyZh,
    warrantyEn: t.warrantyEn,
    extraTermsText: t.extraTerms.join('\n'),
    isDefault: t.isDefault,
  };
}

interface ContainerFormState {
  id: number;
  code: string;
  name: string;
  usableVolumeM3: string;
  maxPayloadKg: string;
  note: string;
  active: boolean;
}

const TRADE_TERMS = ['EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'];

export default function Settings() {
  const { can, user } = useAuth();
  const canManageSettings = can('settings.manage');
  const toast = useToast();
  const [tab, setTab] = useState<SettingsTab>('company');
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [loading, setLoading] = useState(true);

  // 公司信息
  const [companyId, setCompanyId] = useState<number | null>(null);
  const [companyForm, setCompanyForm] = useState<CompanyFormState | null>(null);
  const [savingCompany, setSavingCompany] = useState(false);

  // 收款账户
  const [bankOpen, setBankOpen] = useState(false);
  const [editingBank, setEditingBank] = useState<BankAccount | null>(null);
  const [bankForm, setBankForm] = useState<BankFormState>(emptyBankForm);
  const [savingBank, setSavingBank] = useState(false);

  // 报价 / PI 打印模板
  const [quoteTemplates, setQuoteTemplates] = useState<QuoteTemplate[]>([]);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [editingQTemplate, setEditingQTemplate] = useState<QuoteTemplate | null>(null);
  const [qTemplateForm, setQTemplateForm] = useState<QTemplateFormState>(defaultQTemplateForm);
  const [savingQTemplate, setSavingQTemplate] = useState(false);

  // 条款模板
  const [termOpen, setTermOpen] = useState(false);
  const [editingTerm, setEditingTerm] = useState<TermTemplate | null>(null);
  const [termForm, setTermForm] = useState<TermFormState>(blankTermForm);
  const [savingTerm, setSavingTerm] = useState(false);

  // 柜型
  const [containerForms, setContainerForms] = useState<ContainerFormState[]>([]);
  const [savingContainerId, setSavingContainerId] = useState<number | null>(null);

  // 汇率
  const [fxCurrency, setFxCurrency] = useState('USD');
  const [fxRate, setFxRate] = useState('');
  const [fxEffectiveAt, setFxEffectiveAt] = useState(localDateTimeInput());
  const [savingFx, setSavingFx] = useState(false);

  const applySettings = useCallback((data: SettingsData) => {
    setSettings(data);
    const company = data.companyProfiles.find((c) => c.isDefault) ?? data.companyProfiles[0];
    if (company) {
      setCompanyId(company.id);
      setCompanyForm(companyToForm(company));
    } else {
      setCompanyId(0);
      setCompanyForm(blankCompanyForm());
    }
    setContainerForms(
      data.containers.map((c) => ({
        id: c.id,
        code: c.code,
        name: c.name,
        usableVolumeM3: String(c.usableVolumeM3),
        maxPayloadKg: String(c.maxPayloadKg),
        note: c.note,
        active: c.active,
      })),
    );
  }, []);

  const load = useCallback(async () => {
    try {
      const [data, tpl] = await Promise.all([
        api<SettingsData>('/api/settings'),
        api<{ templates: QuoteTemplate[] }>('/api/quote-templates'),
      ]);
      applySettings(data);
      setQuoteTemplates(tpl.templates);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [applySettings, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const reloadSettings = async () => {
    const data = await api<SettingsData>('/api/settings');
    setSettings(data);
    return data;
  };

  const reloadTemplates = async () => {
    const res = await api<{ templates: QuoteTemplate[] }>('/api/quote-templates');
    setQuoteTemplates(res.templates);
    return res.templates;
  };

  // ---------- 公司信息 ----------
  const setCompanyField = <K extends keyof CompanyFormState>(key: K, value: CompanyFormState[K]) => {
    setCompanyForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const openNewCompany = () => {
    setCompanyId(0);
    setCompanyForm(blankCompanyForm());
  };

  const selectCompany = (id: number) => {
    const picked = settings?.companyProfiles.find((c) => c.id === id);
    if (!picked) return;
    setCompanyId(id);
    setCompanyForm(companyToForm(picked));
  };

  const handleSaveCompany = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (companyId === null || !companyForm || !settings) return;
    setSavingCompany(true);
    try {
      const existing = settings.companyProfiles.find((c) => c.id === companyId);
      const body = {
          nameZh: companyForm.nameZh.trim(),
          nameEn: companyForm.nameEn.trim(),
          addressZh: companyForm.addressZh.trim(),
          addressEn: companyForm.addressEn.trim(),
          phone: companyForm.phone.trim(),
          email: companyForm.email.trim(),
          website: companyForm.website.trim(),
          taxId: companyForm.taxId.trim(),
          customsCode: companyForm.customsCode.trim(),
          defaultLanguage: companyForm.defaultLanguage,
          isDefault: companyId === 0 ? settings.companyProfiles.length === 0 : (existing?.isDefault ?? true),
          active: companyForm.active,
          bankInfo: {
            beneficiary: companyForm.beneficiary.trim(),
            bankName: companyForm.bankName.trim(),
            bankAddress: companyForm.bankAddress.trim(),
            accountNo: companyForm.accountNo.trim(),
            swiftCode: companyForm.swiftCode.trim(),
          },
        };
      const res = companyId === 0
        ? await api<{ companyProfile: CompanyProfile }>('/api/company-profiles', { method: 'POST', body })
        : await api<{ companyProfile: CompanyProfile }>(`/api/company-profiles/${companyId}`, { method: 'PUT', body });
      const data = await reloadSettings();
      applySettings(data);
      if (companyId === 0) {
        setCompanyId(res.companyProfile.id);
        setCompanyForm(companyToForm(res.companyProfile));
        setTab('banks');
      }
      toast.success('公司信息已保存');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingCompany(false);
    }
  };

  const setBankField = <K extends keyof BankFormState>(key: K, value: BankFormState[K]) => {
    setBankForm((prev) => ({ ...prev, [key]: value }));
  };

  const openBankCreate = () => {
    setEditingBank(null);
    const firstCompany = settings?.companyProfiles.find((c) => c.id === companyId) ?? settings?.companyProfiles[0];
    setBankForm({ ...emptyBankForm, companyProfileId: firstCompany ? String(firstCompany.id) : '' });
    setBankOpen(true);
  };

  const openBankEdit = (account: BankAccount) => {
    setEditingBank(account);
    setBankForm({
      companyProfileId: String(account.companyProfileId), name: account.name, currency: account.currency,
      beneficiary: account.beneficiary, bankName: account.bankName, bankAddress: account.bankAddress,
      accountNo: account.accountNo, swiftCode: account.swiftCode, isDefault: account.isDefault, active: account.active,
    });
    setBankOpen(true);
  };

  const saveBank = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!bankForm.companyProfileId) {
      toast.error('请选择所属外销主体');
      return;
    }
    setSavingBank(true);
    try {
      const body = {
        companyProfileId: Number(bankForm.companyProfileId), name: bankForm.name.trim(),
        currency: bankForm.currency.trim().toUpperCase(), beneficiary: bankForm.beneficiary.trim(),
        bankName: bankForm.bankName.trim(), bankAddress: bankForm.bankAddress.trim(),
        accountNo: bankForm.accountNo.trim(), swiftCode: bankForm.swiftCode.trim(),
        isDefault: bankForm.isDefault, active: bankForm.active,
      };
      if (editingBank) await api(`/api/bank-accounts/${editingBank.id}`, { method: 'PUT', body });
      else await api('/api/bank-accounts', { method: 'POST', body });
      setBankOpen(false);
      applySettings(await reloadSettings());
      toast.success(editingBank ? '收款账户已更新' : '收款账户已创建');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingBank(false);
    }
  };

  const removeBank = async (account: BankAccount) => {
    if (!window.confirm('确定删除收款账户「' + account.name + '」吗？')) return;
    try {
      await api(`/api/bank-accounts/${account.id}`, { method: 'DELETE' });
      applySettings(await reloadSettings());
      toast.success('收款账户已删除');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const openTemplateCreate = () => {
    setEditingQTemplate(null);
    setQTemplateForm({ ...defaultQTemplateForm, visibleFields: [...defaultQTemplateForm.visibleFields] });
    setTemplateOpen(true);
  };

  const openTemplateEdit = (tpl: QuoteTemplate) => {
    setEditingQTemplate(tpl);
    setQTemplateForm({
      name: tpl.name, language: tpl.language, headerStyle: tpl.headerStyle, layout: tpl.layout, paper: tpl.paper,
      accentColor: tpl.accentColor, visibleFields: [...tpl.visibleFields],
      defaultTermTemplateId: tpl.defaultTermTemplateId ? String(tpl.defaultTermTemplateId) : '',
      isDefault: tpl.isDefault, active: tpl.active,
    });
    setTemplateOpen(true);
  };

  const toggleTemplateField = (field: QuoteTemplateField) => {
    setQTemplateForm((prev) => ({
      ...prev,
      visibleFields: prev.visibleFields.includes(field) ? prev.visibleFields.filter((f) => f !== field) : [...prev.visibleFields, field],
    }));
  };

  const saveQTemplate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingQTemplate(true);
    try {
      const body = {
        ...qTemplateForm,
        name: qTemplateForm.name.trim(),
        defaultTermTemplateId: qTemplateForm.defaultTermTemplateId ? Number(qTemplateForm.defaultTermTemplateId) : null,
      };
      if (editingQTemplate) await api(`/api/quote-templates/${editingQTemplate.id}`, { method: 'PUT', body });
      else await api('/api/quote-templates', { method: 'POST', body });
      setTemplateOpen(false);
      await reloadTemplates();
      toast.success(editingQTemplate ? '打印模板已更新' : '打印模板已创建');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingQTemplate(false);
    }
  };

  const removeQTemplate = async (tpl: QuoteTemplate) => {
    if (!window.confirm('确定删除打印模板「' + tpl.name + '」吗？已冻结的历史版本仍保留旧样式。')) return;
    try {
      await api(`/api/quote-templates/${tpl.id}`, { method: 'DELETE' });
      await reloadTemplates();
      toast.success('打印模板已删除');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  // ---------- 条款模板 ----------
  const openTermCreate = () => {
    setEditingTerm(null);
    setTermForm(blankTermForm());
    setTermOpen(true);
  };

  const openTermEdit = (term: TermTemplate) => {
    setEditingTerm(term);
    setTermForm(termToForm(term));
    setTermOpen(true);
  };

  const setTermField = <K extends keyof TermFormState>(key: K, value: TermFormState[K]) => {
    setTermForm((prev) => ({ ...prev, [key]: value }));
  };

  const handleSaveTerm = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingTerm(true);
    try {
      const days = Number(termForm.validityDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('报价有效期必须是 1–365 的整数天');
      const payload = {
        name: termForm.name.trim(),
        tradeTerm: termForm.tradeTerm,
        validityDays: days,
        paymentTermsZh: termForm.paymentTermsZh.trim(),
        paymentTermsEn: termForm.paymentTermsEn.trim(),
        deliveryTermsZh: termForm.deliveryTermsZh.trim(),
        deliveryTermsEn: termForm.deliveryTermsEn.trim(),
        warrantyZh: termForm.warrantyZh.trim(),
        warrantyEn: termForm.warrantyEn.trim(),
        extraTerms: termForm.extraTermsText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        isDefault: termForm.isDefault,
      };
      if (editingTerm) {
        await api(`/api/term-templates/${editingTerm.id}`, { method: 'PUT', body: payload });
        toast.success('条款模板已更新');
      } else {
        await api('/api/term-templates', { method: 'POST', body: payload });
        toast.success('条款模板已创建');
      }
      setTermOpen(false);
      applySettings(await reloadSettings());
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingTerm(false);
    }
  };

  const handleDeleteTerm = async (term: TermTemplate) => {
    if (!window.confirm(`确定删除条款模板「${term.name}」吗？`)) return;
    try {
      await api(`/api/term-templates/${term.id}`, { method: 'DELETE' });
      toast.success('条款模板已删除');
      applySettings(await reloadSettings());
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  // ---------- 柜型 ----------
  const setContainerField = (id: number, key: keyof ContainerFormState, value: string | boolean) => {
    setContainerForms((prev) => prev.map((c) => (c.id === id ? { ...c, [key]: value } : c)));
  };

  const handleSaveContainer = async (row: ContainerFormState) => {
    setSavingContainerId(row.id);
    try {
      const usableVolumeM3 = Number(row.usableVolumeM3);
      const maxPayloadKg = Number(row.maxPayloadKg);
      if (!Number.isFinite(usableVolumeM3) || usableVolumeM3 <= 0) throw new Error('可用容积必须大于 0');
      if (!Number.isFinite(maxPayloadKg) || maxPayloadKg <= 0) throw new Error('限重必须大于 0');
      await api(`/api/containers/${row.id}`, {
        method: 'PUT',
        body: {
          name: row.name.trim() || row.code,
          usableVolumeM3,
          maxPayloadKg,
          note: row.note.trim(),
          active: row.active,
        },
      });
      applySettings(await reloadSettings());
      toast.success(`柜型 ${row.code} 已保存`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingContainerId(null);
    }
  };

  // ---------- 汇率 ----------
  const handleSaveFx = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingFx(true);
    try {
      const rate = Number(fxRate);
      if (!fxCurrency.trim() || !/^[A-Za-z]{3}$/.test(fxCurrency.trim())) throw new Error('币种为 3 位字母，如 USD');
      if (!Number.isFinite(rate) || rate <= 0) throw new Error('汇率必须大于 0');
      const effective = fxEffectiveAt ? new Date(fxEffectiveAt) : new Date();
      if (Number.isNaN(effective.getTime())) throw new Error('生效时间格式不正确');
      await api('/api/fx-rates', {
        method: 'POST',
        body: {
          quoteCurrency: fxCurrency.trim().toUpperCase(),
          rate,
          effectiveAt: effective.toISOString(),
          source: 'manual',
        },
      });
      setFxRate('');
      setFxEffectiveAt(localDateTimeInput());
      applySettings(await reloadSettings());
      toast.success('汇率已更新，新建报价将使用最新汇率');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingFx(false);
    }
  };

  if (loading) return <LoadingBlock label="加载基础资料…" />;
  if (!settings || !companyForm) {
    return <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">基础资料加载失败，请刷新重试。</div>;
  }

  const latestList = Object.values(settings.latestFx).sort((a, b) => a.quoteCurrency.localeCompare(b.quoteCurrency));
  const visibleTabs = TABS.filter((item) => (item.id === 'ai' || item.id === 'sites' || item.id === 'heartbeat' || item.id === 'whatsapp') ? canManageSettings : true);
  const canCreateTemplate = canManageSettings || can('quotes.edit');
  const canEditTemplate = (tpl: QuoteTemplate) => !tpl.isSystem && (canManageSettings || (tpl.createdBy === user?.id && !tpl.isDefault));
  const setTemplateDefault = async (tpl: QuoteTemplate) => {
    try {
      await api('/api/quote-templates/' + tpl.id, { method: 'PUT', body: {
        name: tpl.name, language: tpl.language, headerStyle: tpl.headerStyle, layout: tpl.layout, paper: tpl.paper,
        accentColor: tpl.accentColor, visibleFields: tpl.visibleFields, defaultTermTemplateId: tpl.defaultTermTemplateId,
        isDefault: true, active: tpl.active,
      } });
      await reloadTemplates();
      toast.success('已设为默认打印模板');
    } catch (err) { toast.error(errorMessage(err)); }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="资料与设置"
        title="基础资料"
        description="公司抬头、条款模板、柜型上限与汇率统一在这里维护；报价单与打印模板只引用这里的数据。"
        actions={!canManageSettings ? <Badge tone="amber">只读视图</Badge> : undefined}
      />

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
        {visibleTabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={cn(
              'max-w-full flex-1 rounded-lg px-3 py-2 text-left transition sm:flex-none',
              tab === t.id ? 'bg-slate-900 text-white shadow-sm' : 'text-slate-600 hover:bg-slate-50',
            )}
          >
            <span className="block text-sm font-medium">{t.label}</span>
            <span className={cn('mt-0.5 block text-[10px]', tab === t.id ? 'text-slate-300' : 'text-slate-400')}>{t.hint}</span>
          </button>
        ))}
      </div>

      {/* 公司信息 */}
      {tab === 'company' ? (
        <form className="space-y-6" onSubmit={handleSaveCompany}>
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">{companyId === 0 ? '新增外销主体' : '公司抬头 / 外销主体'}</h2>
                <span className="text-xs text-slate-400">可维护多个公司主体；报价单 / PI 上可选择使用哪一个</span>
              </div>
              {canManageSettings ? (
                <div className="flex items-center gap-2">
                  <Select className="h-8 w-[190px] text-xs" value={companyId === 0 ? '' : (companyId ?? '')} onChange={(e) => { if (e.target.value) selectCompany(Number(e.target.value)); }}>
                    {companyId === 0 ? <option value="">正在新增主体…</option> : null}
                    {settings.companyProfiles.map((c) => <option key={c.id} value={c.id}>{c.nameZh}{c.isDefault ? '（默认）' : ''}{!c.active ? '（已停用）' : ''}</option>)}
                  </Select>
                  <Button type="button" variant="outline" size="sm" onClick={openNewCompany}><Plus size={13} />新增主体</Button>
                </div>
              ) : null}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="中文名称" required>
                <Input disabled={!canManageSettings} value={companyForm.nameZh} onChange={(e) => setCompanyField('nameZh', e.target.value)} />
              </Field>
              <Field label="英文名称">
                <Input disabled={!canManageSettings} value={companyForm.nameEn} onChange={(e) => setCompanyField('nameEn', e.target.value)} />
              </Field>
              <Field label="中文地址">
                <Input disabled={!canManageSettings} value={companyForm.addressZh} onChange={(e) => setCompanyField('addressZh', e.target.value)} />
              </Field>
              <Field label="英文地址">
                <Input disabled={!canManageSettings} value={companyForm.addressEn} onChange={(e) => setCompanyField('addressEn', e.target.value)} />
              </Field>
              <Field label="电话">
                <Input disabled={!canManageSettings} value={companyForm.phone} onChange={(e) => setCompanyField('phone', e.target.value)} />
              </Field>
              <Field label="邮箱">
                <Input disabled={!canManageSettings} value={companyForm.email} onChange={(e) => setCompanyField('email', e.target.value)} />
              </Field>
              <Field label="网站">
                <Input disabled={!canManageSettings} value={companyForm.website} onChange={(e) => setCompanyField('website', e.target.value)} />
              </Field>
              <Field label="税号 / Tax ID">
                <Input disabled={!canManageSettings} value={companyForm.taxId} onChange={(e) => setCompanyField('taxId', e.target.value)} />
              </Field>
              <Field label="海关编码 / Customs Code">
                <Input disabled={!canManageSettings} value={companyForm.customsCode} onChange={(e) => setCompanyField('customsCode', e.target.value)} />
              </Field>
              <Field label="默认报价语言">
                <Select
                  disabled={!canManageSettings}
                  value={companyForm.defaultLanguage}
                  onChange={(e) => setCompanyField('defaultLanguage', e.target.value as 'zh' | 'en')}
                >
                  <option value="zh">中文</option>
                  <option value="en">English</option>
                </Select>
              </Field>
            </div>
            <label className="mt-4 flex items-center gap-2 text-xs text-slate-600">
              <input type="checkbox" disabled={!canManageSettings} className="h-3.5 w-3.5 accent-blue-600" checked={companyForm.active} onChange={(e) => setCompanyField('active', e.target.checked)} />
              启用该外销主体（停用前需先停用其下所有启用中的收款银行账户；默认主体不可停用）
            </label>
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">收款银行信息</h2>
              <span className="text-xs text-slate-400">显示在报价单 / PI 底部</span>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="收款人 / Beneficiary">
                <Input disabled={!canManageSettings} value={companyForm.beneficiary} onChange={(e) => setCompanyField('beneficiary', e.target.value)} />
              </Field>
              <Field label="开户行 / Bank Name">
                <Input disabled={!canManageSettings} value={companyForm.bankName} onChange={(e) => setCompanyField('bankName', e.target.value)} />
              </Field>
              <Field label="账号 / Account No.">
                <Input disabled={!canManageSettings} value={companyForm.accountNo} onChange={(e) => setCompanyField('accountNo', e.target.value)} />
              </Field>
              <Field label="SWIFT Code">
                <Input disabled={!canManageSettings} value={companyForm.swiftCode} onChange={(e) => setCompanyField('swiftCode', e.target.value)} />
              </Field>
              <Field label="银行地址 / Bank Address" className="sm:col-span-2">
                <Input disabled={!canManageSettings} value={companyForm.bankAddress} onChange={(e) => setCompanyField('bankAddress', e.target.value)} />
              </Field>
            </div>
          </section>

          {canManageSettings ? (
            <div className="flex justify-end">
              <Button type="submit" disabled={savingCompany}>
                {savingCompany ? <Spinner /> : null}
                {savingCompany ? '保存中…' : '保存公司信息'}
              </Button>
            </div>
          ) : null}
        </form>
      ) : null}

      {/* 收款账户 */}
      {tab === 'banks' ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-slate-500">共 {settings.bankAccounts.length} 个收款账户；挂在各外销主体下，可在报价编辑器表头选择。</div>
            {canManageSettings ? <Button size="sm" onClick={openBankCreate}><Plus size={14} />新增收款账户</Button> : <Badge tone="amber">只读视图</Badge>}
          </div>
          {settings.bankAccounts.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-200 bg-white/70 px-5 py-12 text-center text-sm text-slate-400">还没有收款账户，点击右上角新增。</div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-white/70 bg-white/90 shadow-sm backdrop-blur-xl">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[920px] text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-100 bg-slate-50/70 text-[11px] font-medium text-slate-400">
                      <th className="px-5 py-3">账户</th>
                      <th className="px-4 py-3">所属外销主体</th>
                      <th className="px-4 py-3">币种 / 银行</th>
                      <th className="px-4 py-3">账号 / SWIFT</th>
                      <th className="px-4 py-3">状态</th>
                      <th className="px-5 py-3 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {settings.bankAccounts.map((account) => {
                      const company = settings.companyProfiles.find((c) => c.id === account.companyProfileId);
                      return (
                        <tr key={account.id} className="align-middle hover:bg-slate-50/60">
                          <td className="px-5 py-3.5">
                            <div className="font-medium text-slate-800">{account.name} {account.isDefault ? <Badge tone="blue" className="ml-1">默认</Badge> : null}</div>
                            <div className="mt-0.5 text-[11px] text-slate-400">{account.beneficiary || '未填收款人'}</div>
                          </td>
                          <td className="px-4 py-3.5 text-xs text-slate-600">{company?.nameZh ?? '—'}</td>
                          <td className="px-4 py-3.5 text-xs text-slate-600"><Badge tone="gray">{account.currency}</Badge><div className="mt-1 max-w-[220px] truncate">{account.bankName || '—'}</div></td>
                          <td className="px-4 py-3.5 text-xs text-slate-600"><div className="font-mono">{account.accountNo || '—'}</div><div className="mt-0.5 text-slate-400">{account.swiftCode || '—'}</div></td>
                          <td className="px-4 py-3.5"><Badge tone={account.active ? 'green' : 'gray'}>{account.active ? '启用' : '停用'}</Badge></td>
                          <td className="px-5 py-3.5 text-right">
                            {canManageSettings ? (
                              <div className="flex justify-end gap-1.5">
                                <Button variant="outline" size="sm" onClick={() => openBankEdit(account)}><Pencil size={12} />编辑</Button>
                                <Button variant="danger" size="sm" onClick={() => void removeBank(account)}><Trash2 size={12} />删除</Button>
                              </div>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {/* 报价 / PI 打印模板 */}
      {tab === 'templates' ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-slate-500">共 {quoteTemplates.length} 套模板；内置 Classic / Modern 只读，可新建自定义模板并在报价「预览与导出」中选择。</div>
            {canCreateTemplate ? <Button size="sm" onClick={openTemplateCreate}><Plus size={14} />新增打印模板</Button> : <Badge tone="amber">只读视图</Badge>}
          </div>
          <div className="grid gap-4 xl:grid-cols-2">
            {quoteTemplates.map((tpl) => (
              <article key={tpl.code} className="rounded-2xl border border-white/70 bg-white/90 p-5 shadow-sm backdrop-blur-xl">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">{tpl.name}</h3>
                      {tpl.isSystem ? <Badge tone="blue">内置</Badge> : <Badge tone="violet">自定义</Badge>}
                      {tpl.isDefault ? <Badge tone="green">默认</Badge> : null}
                      {!tpl.active ? <Badge tone="gray">停用</Badge> : null}
                    </div>
                    <div className="mt-1 font-mono text-[10px] text-slate-400">{tpl.code}</div>
                  </div>
                  {canEditTemplate(tpl) ? (
                    <div className="flex gap-1.5">
                      {canManageSettings && !tpl.isSystem && !tpl.isDefault ? <Button variant="outline" size="sm" onClick={() => void setTemplateDefault(tpl)}>设为默认</Button> : null}
                      {canEditTemplate(tpl) ? <>
                        <Button variant="outline" size="sm" onClick={() => openTemplateEdit(tpl)}><Pencil size={12} />编辑</Button>
                        <Button variant="danger" size="sm" onClick={() => void removeQTemplate(tpl)}><Trash2 size={12} />删除</Button>
                      </> : null}
                    </div>
                  ) : null}
                </div>
                <div className="mt-3 flex flex-wrap gap-1.5 text-[11px]">
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-600">{tpl.paper} · {tpl.layout === 'single' ? '单页连续' : '标准分页'}</span>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-600">{tpl.headerStyle === 'modern' ? '现代色块页眉' : '经典商务页眉'}</span>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-600">{tpl.language === 'zh' ? '中文' : 'English'}</span>
                  <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-slate-600"><i className="h-2.5 w-2.5 rounded-full" style={{ background: tpl.accentColor }} />{tpl.accentColor}</span>
                </div>
                <div className="mt-3 flex flex-wrap gap-1.5 border-t border-slate-100 pt-3 text-[11px] text-slate-500">
                  {TEMPLATE_FIELD_OPTIONS.map((f) => (
                    <span key={f.key} className={tpl.visibleFields.includes(f.key) ? 'rounded bg-blue-50 px-1.5 py-0.5 text-blue-700' : 'rounded bg-slate-50 px-1.5 py-0.5 text-slate-300 line-through'}>{f.label}</span>
                  ))}
                </div>
              </article>
            ))}
          </div>
        </div>
      ) : null}

      {/* 条款模板 */}
      {tab === 'terms' ? (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-xs text-slate-500">共 {settings.termTemplates.length} 套模板；默认模板会在新建报价时自动带入。</div>
            {canManageSettings ? (
              <Button size="sm" onClick={openTermCreate}>
                <Plus size={14} />
                新增条款模板
              </Button>
            ) : null}
          </div>
          <div className="grid gap-4 xl:grid-cols-2">
            {settings.termTemplates.map((term) => (
              <article key={term.id} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">{term.name}</h3>
                      <Badge tone="blue">{term.tradeTerm}</Badge>
                      {term.isDefault ? <Badge tone="green">默认</Badge> : null}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-400">报价有效期 {term.validityDays} 天</div>
                  </div>
                  {canManageSettings ? (
                    <div className="flex shrink-0 gap-1.5">
                      <Button variant="outline" size="sm" onClick={() => openTermEdit(term)}>
                        <Pencil size={13} />
                        编辑
                      </Button>
                      <Button variant="danger" size="sm" onClick={() => void handleDeleteTerm(term)} title="删除模板">
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  ) : null}
                </div>
                <dl className="mt-4 grid gap-x-5 gap-y-3 border-t border-slate-100 pt-4 text-xs sm:grid-cols-2">
                  <div>
                    <dt className="font-medium text-slate-400">付款条款 · 中</dt>
                    <dd className="mt-1 leading-5 text-slate-600">{term.paymentTermsZh || '—'}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-slate-400">Payment Terms · EN</dt>
                    <dd className="mt-1 leading-5 text-slate-600">{term.paymentTermsEn || '—'}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-slate-400">交期 · 中</dt>
                    <dd className="mt-1 leading-5 text-slate-600">{term.deliveryTermsZh || '—'}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-slate-400">Delivery · EN</dt>
                    <dd className="mt-1 leading-5 text-slate-600">{term.deliveryTermsEn || '—'}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-slate-400">质保 · 中</dt>
                    <dd className="mt-1 leading-5 text-slate-600">{term.warrantyZh || '—'}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-slate-400">Warranty · EN</dt>
                    <dd className="mt-1 leading-5 text-slate-600">{term.warrantyEn || '—'}</dd>
                  </div>
                  {term.extraTerms.length > 0 ? (
                    <div className="sm:col-span-2">
                      <dt className="font-medium text-slate-400">附加条款</dt>
                      <dd className="mt-1 space-y-1 leading-5 text-slate-600">
                        {term.extraTerms.map((line, i) => (
                          <div key={i}>· {line}</div>
                        ))}
                      </dd>
                    </div>
                  ) : null}
                </dl>
              </article>
            ))}
          </div>
        </div>
      ) : null}

      {/* 柜型规格 */}
      {tab === 'containers' ? (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
          <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">柜型规格（40HQ 默认 68m³ / 26.5t）</h2>
            <span className="text-xs text-slate-400">请按常用船公司与目的国陆运限重核对后修改；只影响之后的试算</span>
          </div>
          <div className="space-y-3">
            {containerForms.map((row) => (
              <div key={row.id} className="grid grid-cols-12 items-end gap-3 rounded-xl border border-slate-100 p-3">
                <div className="col-span-6 sm:col-span-2">
                  <div className="mb-1.5 text-[11px] font-medium text-slate-400">柜型</div>
                  <div className="flex h-9 items-center rounded-lg bg-slate-100 px-3 font-mono text-sm font-semibold text-slate-700">{row.code}</div>
                </div>
                <div className="col-span-6 sm:col-span-2">
                  <Field label="可用容积（m³）">
                    <Input
                      type="number"
                      min={0}
                      step="any"
                      disabled={!canManageSettings}
                      value={row.usableVolumeM3}
                      onChange={(e) => setContainerField(row.id, 'usableVolumeM3', e.target.value)}
                    />
                  </Field>
                </div>
                <div className="col-span-6 sm:col-span-2">
                  <Field label="限重（kg）">
                    <Input
                      type="number"
                      min={0}
                      step="any"
                      disabled={!canManageSettings}
                      value={row.maxPayloadKg}
                      onChange={(e) => setContainerField(row.id, 'maxPayloadKg', e.target.value)}
                    />
                  </Field>
                </div>
                <div className="col-span-12 sm:col-span-4">
                  <Field label="备注">
                    <Input
                      disabled={!canManageSettings}
                      value={row.note}
                      onChange={(e) => setContainerField(row.id, 'note', e.target.value)}
                    />
                  </Field>
                </div>
                <div className="col-span-12 flex items-center justify-between gap-2 sm:col-span-2 sm:justify-end">
                  <label className="flex items-center gap-1.5 text-xs text-slate-600">
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-blue-600"
                      disabled={!canManageSettings}
                      checked={row.active}
                      onChange={(e) => setContainerField(row.id, 'active', e.target.checked)}
                    />
                    启用
                  </label>
                  {canManageSettings ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={savingContainerId === row.id}
                      onClick={() => void handleSaveContainer(row)}
                    >
                      {savingContainerId === row.id ? <Spinner /> : null}
                      保存
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* 汇率 */}
      {tab === 'fx' ? (
        <div className="grid gap-6 xl:grid-cols-5">
          <div className="space-y-6 xl:col-span-2">
            <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
              <h2 className="text-sm font-semibold text-slate-900">当前生效汇率</h2>
              <p className="mt-0.5 text-xs text-slate-400">口径：1 外币 = X 人民币（如 1 USD = 7.235 CNY）</p>
              <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-1">
                {latestList.map((fx) => (
                  <div key={fx.quoteCurrency} className="rounded-xl bg-slate-50 px-4 py-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-slate-500">1 {fx.quoteCurrency} =</span>
                      <span className="text-[11px] text-slate-400">{formatDateTime(fx.effectiveAt)}</span>
                    </div>
                    <div className="mt-1 text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
                      {formatNumber(fx.rate, 4)} <span className="text-sm font-normal text-slate-400">CNY</span>
                    </div>
                  </div>
                ))}
                {latestList.length === 0 ? <p className="text-xs text-slate-400">还没有汇率，请在右侧录入。</p> : null}
              </div>
            </section>

            {canManageSettings ? (
              <form className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6" onSubmit={handleSaveFx}>
                <h2 className="text-sm font-semibold text-slate-900">更新汇率</h2>
                <p className="mt-0.5 text-xs leading-5 text-slate-400">
                  每次更新都会保留历史；已有报价单的汇率是创建/保存时的快照，不会被这里改动。
                </p>
                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                  <Field label="币种">
                    <Select value={fxCurrency} onChange={(e) => setFxCurrency(e.target.value)}>
                      {['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'CAD'].map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="汇率（1 外币 = ? CNY）" required>
                    <Input type="number" min={0} step="0.0001" value={fxRate} onChange={(e) => setFxRate(e.target.value)} placeholder="7.235" />
                  </Field>
                  <Field label="生效时间" className="sm:col-span-2">
                    <Input type="datetime-local" value={fxEffectiveAt} onChange={(e) => setFxEffectiveAt(e.target.value)} />
                  </Field>
                </div>
                <div className="mt-4 flex justify-end">
                  <Button type="submit" disabled={savingFx}>
                    {savingFx ? <Spinner /> : null}
                    {savingFx ? '保存中…' : '保存汇率'}
                  </Button>
                </div>
              </form>
            ) : null}
          </div>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6 xl:col-span-3">
            <h2 className="text-sm font-semibold text-slate-900">汇率历史</h2>
            <p className="mt-0.5 text-xs text-slate-400">最近 30 条，按生效时间倒序</p>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[420px] text-left text-xs">
                <thead>
                  <tr className="text-[11px] text-slate-400">
                    <th className="pb-2 font-medium">生效时间</th>
                    <th className="pb-2 font-medium">币种对</th>
                    <th className="pb-2 text-right font-medium">汇率</th>
                    <th className="pb-2 text-right font-medium">来源</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {settings.fxHistory.map((fx) => (
                    <tr key={fx.id}>
                      <td className="py-2.5 whitespace-nowrap text-slate-500">{formatDateTime(fx.effectiveAt)}</td>
                      <td className="py-2.5 font-medium text-slate-700">
                        1 {fx.quoteCurrency} = ? {fx.baseCurrency}
                      </td>
                      <td className="py-2.5 text-right font-semibold tabular-nums text-slate-800">{formatNumber(fx.rate, 4)}</td>
                      <td className="py-2.5 text-right text-slate-400">{fx.source === 'manual' ? '手动录入' : fx.source}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      ) : null}

      {/* 飞书联动 */}
      {tab === 'feishu' ? <FeishuSettings /> : null}

      {/* 开放接口 */}
      {tab === 'api' ? <ApiKeysSettings /> : null}

      {/* AI 引擎 */}
      {tab === 'ai' && canManageSettings ? <AiEngineSettings /> : null}

      {/* 系统发件邮箱 */}
      {tab === 'email' ? <SmtpSettingsForm endpoint="/api/settings/email" personal={false} /> : null}
      {tab === 'sites' && canManageSettings ? <SiteListSettings /> : null}
      {tab === 'heartbeat' && canManageSettings ? <HeartbeatSettings /> : null}
      {tab === 'whatsapp' && canManageSettings ? <WhatsAppSettings /> : null}
      {tab === 'profile' ? <ProfileSecurity /> : null}

      {/* 条款模板编辑弹窗 */}
      <Modal
        open={termOpen}
        onClose={() => {
          if (!savingTerm) setTermOpen(false);
        }}
        title={editingTerm ? `编辑条款模板 · ${editingTerm.name}` : '新增条款模板'}
        subtitle="中英文内容分别用于中文版与英文版报价单。"
        size="xl"
        footer={
          <>
            <Button variant="outline" disabled={savingTerm} onClick={() => setTermOpen(false)}>
              取消
            </Button>
            <Button type="submit" form="term-form" disabled={savingTerm}>
              {savingTerm ? <Spinner /> : null}
              {savingTerm ? '保存中…' : '保存模板'}
            </Button>
          </>
        }
      >
        <form id="term-form" className="space-y-4" onSubmit={handleSaveTerm}>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="模板名称" required className="sm:col-span-2">
              <Input value={termForm.name} onChange={(e) => setTermField('name', e.target.value)} placeholder="标准出口条款（FOB 宁波）" />
            </Field>
            <Field label="贸易术语">
              <Select value={termForm.tradeTerm} onChange={(e) => setTermField('tradeTerm', e.target.value)}>
                {TRADE_TERMS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="报价有效期（天）" required>
              <Input type="number" min={1} max={365} step={1} value={termForm.validityDays} onChange={(e) => setTermField('validityDays', e.target.value)} />
            </Field>
            <label className="flex items-end gap-2 pb-2 text-sm text-slate-700 sm:col-span-2">
              <input
                type="checkbox"
                className="h-4 w-4 accent-blue-600"
                checked={termForm.isDefault}
                onChange={(e) => setTermField('isDefault', e.target.checked)}
              />
              设为默认模板（新建报价自动带入）
            </label>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="付款条款 · 中文">
              <Textarea rows={2} value={termForm.paymentTermsZh} onChange={(e) => setTermField('paymentTermsZh', e.target.value)} />
            </Field>
            <Field label="Payment Terms · English">
              <Textarea rows={2} value={termForm.paymentTermsEn} onChange={(e) => setTermField('paymentTermsEn', e.target.value)} />
            </Field>
            <Field label="交期 · 中文">
              <Textarea rows={2} value={termForm.deliveryTermsZh} onChange={(e) => setTermField('deliveryTermsZh', e.target.value)} />
            </Field>
            <Field label="Delivery · English">
              <Textarea rows={2} value={termForm.deliveryTermsEn} onChange={(e) => setTermField('deliveryTermsEn', e.target.value)} />
            </Field>
            <Field label="质保 · 中文">
              <Textarea rows={2} value={termForm.warrantyZh} onChange={(e) => setTermField('warrantyZh', e.target.value)} />
            </Field>
            <Field label="Warranty · English">
              <Textarea rows={2} value={termForm.warrantyEn} onChange={(e) => setTermField('warrantyEn', e.target.value)} />
            </Field>
            <Field label="附加条款（每行一条）" className="sm:col-span-2">
              <Textarea rows={3} value={termForm.extraTermsText} onChange={(e) => setTermField('extraTermsText', e.target.value)} placeholder={'报价不含目的港费用及进口关税。\n包装：出口标准纸箱，适合海运。'} />
            </Field>
          </div>
        </form>
      </Modal>

      <Modal
        open={bankOpen}
        onClose={() => { if (!savingBank) setBankOpen(false); }}
        title={editingBank ? '编辑收款账户 · ' + editingBank.name : '新增收款账户'}
        subtitle="每个收款账户绑定一个外销主体；报价 / PI 可在表头选择具体收款账户。"
        size="lg"
        footer={
          <>
            <Button variant="outline" disabled={savingBank} onClick={() => setBankOpen(false)}>取消</Button>
            <Button type="submit" form="bank-form" disabled={savingBank}>{savingBank ? <Spinner /> : null}{savingBank ? '保存中…' : '保存收款账户'}</Button>
          </>
        }
      >
        <form id="bank-form" className="space-y-4" onSubmit={saveBank}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="所属外销主体" required>
              <Select value={bankForm.companyProfileId} onChange={(e) => setBankField('companyProfileId', e.target.value)}>
                <option value="">请选择</option>
                {settings.companyProfiles.map((c) => <option key={c.id} value={c.id}>{c.nameZh}</option>)}
              </Select>
            </Field>
            <Field label="账户别名" required hint="例如：中行台州 · USD 主账户">
              <Input value={bankForm.name} onChange={(e) => setBankField('name', e.target.value)} placeholder="USD 主账户" />
            </Field>
            <Field label="币种" required>
              <Input value={bankForm.currency} maxLength={3} onChange={(e) => setBankField('currency', e.target.value.toUpperCase())} placeholder="USD" />
            </Field>
            <Field label="收款人 / Beneficiary">
              <Input value={bankForm.beneficiary} onChange={(e) => setBankField('beneficiary', e.target.value)} />
            </Field>
            <Field label="开户行 / Bank Name">
              <Input value={bankForm.bankName} onChange={(e) => setBankField('bankName', e.target.value)} />
            </Field>
            <Field label="SWIFT Code">
              <Input value={bankForm.swiftCode} onChange={(e) => setBankField('swiftCode', e.target.value)} />
            </Field>
            <Field label="账号 / Account No.">
              <Input value={bankForm.accountNo} onChange={(e) => setBankField('accountNo', e.target.value)} />
            </Field>
            <Field label="银行地址 / Bank Address">
              <Input value={bankForm.bankAddress} onChange={(e) => setBankField('bankAddress', e.target.value)} />
            </Field>
          </div>
          <div className="flex flex-wrap gap-5 text-sm text-slate-700">
            <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-blue-600" checked={bankForm.isDefault} onChange={(e) => setBankField('isDefault', e.target.checked)} />设为该主体默认账户</label>
            <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-blue-600" checked={bankForm.active} onChange={(e) => setBankField('active', e.target.checked)} />启用</label>
          </div>
        </form>
      </Modal>

      <Modal
        open={templateOpen}
        onClose={() => { if (!savingQTemplate) setTemplateOpen(false); }}
        title={editingQTemplate ? '编辑打印模板 · ' + editingQTemplate.name : '新增打印模板'}
        subtitle="设置纸张、版式、页眉风格、强调色和显示字段；历史已冻结版本仍按生成时的模板样式渲染。"
        size="xl"
        footer={
          <>
            <Button variant="outline" disabled={savingQTemplate} onClick={() => setTemplateOpen(false)}>取消</Button>
            <Button type="submit" form="quote-template-form" disabled={savingQTemplate}>{savingQTemplate ? <Spinner /> : null}{savingQTemplate ? '保存中…' : '保存模板'}</Button>
          </>
        }
      >
        <form id="quote-template-form" className="space-y-4" onSubmit={saveQTemplate}>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="模板名称" required className="sm:col-span-2">
              <Input value={qTemplateForm.name} onChange={(e) => setQTemplateForm((p) => ({ ...p, name: e.target.value }))} placeholder="如：欧洲新能源客户 · 英文版" />
            </Field>
            <Field label="默认语言">
              <Select value={qTemplateForm.language} onChange={(e) => setQTemplateForm((p) => ({ ...p, language: e.target.value as 'zh' | 'en' }))}>
                <option value="en">English</option><option value="zh">中文</option>
              </Select>
            </Field>
            <Field label="页眉风格">
              <Select value={qTemplateForm.headerStyle} onChange={(e) => setQTemplateForm((p) => ({ ...p, headerStyle: e.target.value as 'classic' | 'modern' }))}>
                <option value="classic">经典商务</option><option value="modern">现代色块</option>
              </Select>
            </Field>
            <Field label="版式">
              <Select value={qTemplateForm.layout} onChange={(e) => setQTemplateForm((p) => ({ ...p, layout: e.target.value as 'standard' | 'single' }))}>
                <option value="standard">标准分页 A4</option><option value="single">单页连续（紧凑）</option>
              </Select>
            </Field>
            <Field label="纸张">
              <Select value={qTemplateForm.paper} onChange={(e) => setQTemplateForm((p) => ({ ...p, paper: e.target.value as 'A4' | 'Letter' }))}>
                <option value="A4">A4</option><option value="Letter">US Letter</option>
              </Select>
            </Field>
            <Field label="强调色">
              <div className="flex items-center gap-2">
                <input type="color" className="h-9 w-12 cursor-pointer rounded border border-slate-200 bg-white p-1" value={qTemplateForm.accentColor} onChange={(e) => setQTemplateForm((p) => ({ ...p, accentColor: e.target.value }))} aria-label="强调色" />
                <Input value={qTemplateForm.accentColor} onChange={(e) => setQTemplateForm((p) => ({ ...p, accentColor: e.target.value }))} placeholder="#2563eb" />
              </div>
            </Field>
            <Field label="默认条款模板（新建报价自动带入）">
              <Select value={qTemplateForm.defaultTermTemplateId} onChange={(e) => setQTemplateForm((p) => ({ ...p, defaultTermTemplateId: e.target.value }))}>
                <option value="">跟随系统默认</option>
                {settings.termTemplates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </Select>
            </Field>
          </div>
          <Field label="显示字段">
            <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-4">
              {TEMPLATE_FIELD_OPTIONS.map((f) => (
                <label key={f.key} className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-700">
                  <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={qTemplateForm.visibleFields.includes(f.key)} onChange={() => toggleTemplateField(f.key)} />{f.label}
                </label>
              ))}
            </div>
          </Field>
          <div className="flex flex-wrap gap-5 text-sm text-slate-700">
            {canManageSettings ? <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-blue-600" checked={qTemplateForm.isDefault} onChange={(e) => setQTemplateForm((p) => ({ ...p, isDefault: e.target.checked }))} />设为默认打印模板</label> : null}
            <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-blue-600" checked={qTemplateForm.active} onChange={(e) => setQTemplateForm((p) => ({ ...p, active: e.target.checked }))} />启用</label>
          </div>
        </form>
      </Modal>
    </div>
  );
}

