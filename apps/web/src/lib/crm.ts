import type { CustomerStage } from './api';
import type { Tone } from './format';

export interface StageMeta {
  key: CustomerStage;
  label: string;
  en: string;
  tone: Tone;
  /** 看板列顶部色条 */
  columnBar: string;
  /** 阶段圆点 / 强调色 */
  dot: string;
  /** 列背景 */
  columnBg: string;
}

export const STAGE_ORDER: CustomerStage[] = ['new_inquiry', 'qualifying', 'quoted', 'sample_or_pi', 'won', 'dormant'];

export const STAGE_META: Record<CustomerStage, StageMeta> = {
  new_inquiry: {
    key: 'new_inquiry',
    label: '新询盘',
    en: 'New Inquiry',
    tone: 'blue',
    columnBar: 'bg-blue-500',
    dot: 'bg-blue-500',
    columnBg: 'bg-blue-50/40',
  },
  qualifying: {
    key: 'qualifying',
    label: '需求确认',
    en: 'Qualifying',
    tone: 'violet',
    columnBar: 'bg-violet-500',
    dot: 'bg-violet-500',
    columnBg: 'bg-violet-50/40',
  },
  quoted: {
    key: 'quoted',
    label: '已报价',
    en: 'Quoted',
    tone: 'amber',
    columnBar: 'bg-amber-500',
    dot: 'bg-amber-500',
    columnBg: 'bg-amber-50/40',
  },
  sample_or_pi: {
    key: 'sample_or_pi',
    label: '打样 / PI',
    en: 'Sample or PI',
    tone: 'green',
    columnBar: 'bg-emerald-500',
    dot: 'bg-emerald-500',
    columnBg: 'bg-emerald-50/40',
  },
  won: {
    key: 'won',
    label: '已赢单',
    en: 'Won',
    tone: 'green',
    columnBar: 'bg-emerald-700',
    dot: 'bg-emerald-700',
    columnBg: 'bg-emerald-50/70',
  },
  dormant: {
    key: 'dormant',
    label: '沉睡',
    en: 'Dormant',
    tone: 'gray',
    columnBar: 'bg-slate-400',
    dot: 'bg-slate-400',
    columnBg: 'bg-slate-100/60',
  },
};
