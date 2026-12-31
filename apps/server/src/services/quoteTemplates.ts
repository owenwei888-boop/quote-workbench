import { eq } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import { quoteTemplates, type QuoteTemplateRow } from '../db/schema.js';
import { parseJsonArray } from '../lib/http.js';
import type { DocTemplateOptions, DocVisibleField } from '../documents/types.js';

export const ALL_TEMPLATE_FIELDS: DocVisibleField[] = ['sku', 'specs', 'desc', 'terms', 'bank', 'signatures', 'stamp'];

const BUILTIN_TEMPLATES: (QuoteTemplateRow & { isSystem: boolean })[] = [
  {
    id: -1, code: 'classic', name: '经典商务 Classic', language: 'en', headerStyle: 'classic', layout: 'standard',
    paper: 'A4', accentColor: '#2563eb', visibleFieldsJson: JSON.stringify(ALL_TEMPLATE_FIELDS),
    defaultTermTemplateId: null, isDefault: true, active: true, createdBy: null, isSystem: true, createdAt: '', updatedAt: '',
  },
  {
    id: -2, code: 'modern', name: '现代蓝 Modern', language: 'en', headerStyle: 'modern', layout: 'standard',
    paper: 'A4', accentColor: '#2563eb', visibleFieldsJson: JSON.stringify(ALL_TEMPLATE_FIELDS),
    defaultTermTemplateId: null, isDefault: false, active: true, createdBy: null, isSystem: true, createdAt: '', updatedAt: '',
  },
];

export function normalizeVisibleFields(value: unknown): DocVisibleField[] {
  if (!Array.isArray(value)) return [...ALL_TEMPLATE_FIELDS];
  const set = new Set(value.filter((v): v is DocVisibleField => typeof v === 'string' && (ALL_TEMPLATE_FIELDS as string[]).includes(v)));
  return ALL_TEMPLATE_FIELDS.filter((f) => set.has(f));
}

export function templateRowToOptions(row: Pick<QuoteTemplateRow, 'code' | 'name' | 'headerStyle' | 'layout' | 'paper' | 'accentColor' | 'visibleFieldsJson'>): DocTemplateOptions {
  return {
    code: row.code,
    name: row.name,
    headerStyle: row.headerStyle === 'modern' ? 'modern' : 'classic',
    layout: row.layout === 'single' ? 'single' : 'standard',
    paper: row.paper === 'Letter' ? 'Letter' : 'A4',
    accentColor: /^#[0-9a-fA-F]{6}$/.test(row.accentColor) ? row.accentColor : '#2563eb',
    visibleFields: normalizeVisibleFields(parseJsonArray<string>(row.visibleFieldsJson, [...ALL_TEMPLATE_FIELDS])),
  };
}

export function getTemplateOptions(db: AppDb, code: string | null | undefined): DocTemplateOptions {
  const normalized = (code ?? 'classic').trim() || 'classic';
  const custom = db.select().from(quoteTemplates).where(eq(quoteTemplates.code, normalized)).get();
  if (custom) return templateRowToOptions(custom);
  const builtin = BUILTIN_TEMPLATES.find((t) => t.code === normalized) ?? BUILTIN_TEMPLATES[0]!;
  return templateRowToOptions(builtin);
}

export function templateExists(db: AppDb, code: string): boolean {
  if (BUILTIN_TEMPLATES.some((t) => t.code === code)) return true;
  return Boolean(db.select({ id: quoteTemplates.id }).from(quoteTemplates).where(eq(quoteTemplates.code, code)).get());
}

export function templateToJson(row: QuoteTemplateRow | (typeof BUILTIN_TEMPLATES)[number]) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    language: row.language,
    headerStyle: row.headerStyle,
    layout: row.layout,
    paper: row.paper,
    accentColor: row.accentColor,
    visibleFields: normalizeVisibleFields(parseJsonArray<string>(row.visibleFieldsJson, [...ALL_TEMPLATE_FIELDS])),
    defaultTermTemplateId: row.defaultTermTemplateId,
    isDefault: row.isDefault,
    active: row.active,
    createdBy: 'createdBy' in row ? row.createdBy : null,
    isSystem: 'isSystem' in row && row.isSystem,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function listQuoteTemplates(db: AppDb, activeOnly = false) {
  const custom = db.select().from(quoteTemplates).all().map((row) => ({ ...templateToJson(row), isSystem: false }));
  const hasDefaultCustom = custom.some((t) => t.isDefault && t.active);
  const builtins = BUILTIN_TEMPLATES.map((row) => ({
    ...templateToJson(row),
    isDefault: !hasDefaultCustom && row.code === 'classic',
  }));
  const all = [...builtins, ...custom];
  return activeOnly ? all.filter((t) => t.active) : all;
}

