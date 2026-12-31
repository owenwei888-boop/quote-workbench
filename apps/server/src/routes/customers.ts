import { and, asc, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import {
  customerFollowups,
  customers,
  driveFiles,
  quoteItems,
  quotes,
  users,
  type CustomerRow,
} from '../db/schema.js';
import { fail, nowIso, parseBody, parseId, parseJsonArray, requirePermission, type AppEnv } from '../lib/http.js';
import { calcForItems, type Contact } from '../services/quotes.js';
import { CUSTOMER_STAGES, STAGE_META, normalizeEmail, phoneMatchKey } from '../services/crm.js';
import { writeAudit } from '../services/audit.js';
import { csvCell } from '../lib/csv.js';
import { canAccessOwner, getScopedOwnerIds } from '../services/rbac.js';
import { strictUploadMime, CUSTOMER_DOC_MAX_BYTES } from '../lib/upload-magic.js';

function privateDocDir(): string {
  return process.env.QW_UPLOAD_DIR?.trim()
    ? path.resolve(process.env.QW_UPLOAD_DIR.trim())
    : fileURLToPath(new URL('../../../../data/uploads', import.meta.url));
}

const SAFE_DOWNLOAD_EXTS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.zip', '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt', '.txt', '.csv']);

function safeDownloadDisposition(row: typeof driveFiles.$inferSelect): string {
  const rawExt = path.extname(row.storedName || '').toLowerCase();
  const ext = SAFE_DOWNLOAD_EXTS.has(rawExt) ? rawExt : '';
  const baseName = String(row.name || '')
    .normalize('NFKC')
    .replace(/[\x00-\x1f\x7f"\\/:*?<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const withoutExt = ext && baseName.toLowerCase().endsWith(ext) ? baseName.slice(0, -ext.length) : baseName;
  const cleaned = withoutExt.slice(0, 100) || 'private-doc-' + row.id;
  const encoded = encodeURIComponent(cleaned.replace(/[\u0000-\u001f\u007f]/g, '_') + ext)
    .replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return 'attachment; filename="private-doc-' + row.id + ext + '"; filename*=UTF-8\'\'' + encoded;
}

function customerDocToJson(row: typeof driveFiles.$inferSelect, uploadedByName = '') {
  return { id: row.id, name: row.name, note: row.note, mimeType: row.mimeType, sizeBytes: row.sizeBytes, uploadedBy: row.uploadedBy, uploadedByName, createdAt: row.createdAt };
}

const contactSchema = z.object({
  name: z.string().trim().max(100).optional().default(''),
  email: z.string().trim().max(200).optional().default(''),
  phone: z.string().trim().max(60).optional().default(''),
});

const customerSchema = z.object({
  name: z.string().trim().min(1, '客户名称必填').max(200),
  country: z.string().trim().max(100).optional().default(''),
  contacts: z.array(contactSchema).max(10).optional().default([]),
  language: z.enum(['zh', 'en']).optional().default('en'),
  defaultCurrency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, '币种为 3 位字母').optional().default('USD'),
  defaultTradeTerm: z.string().trim().max(20).optional().default('FOB'),
  defaultPaymentTerms: z.string().trim().max(500).optional().default(''),
  creditLimit: z.number().finite().nonnegative().nullable().optional(),
  stage: z.enum(CUSTOMER_STAGES).optional(),
  note: z.string().trim().max(2000).optional().default(''),
});

const stageSchema = z.object({ stage: z.enum(CUSTOMER_STAGES) });

const followupSchema = z.object({
  content: z.string().trim().min(1, '跟进内容必填').max(2000),
  channel: z.enum(['note', 'email', 'whatsapp', 'phone', 'other']).optional().default('note'),
  direction: z.enum(['outbound', 'inbound']).optional().default('outbound'),
  subject: z.string().trim().max(200).optional().default(''),
  nextFollowAt: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, '下次跟进日期格式 YYYY-MM-DD')
    .nullable()
    .optional(),
});

function customerToJson(row: CustomerRow) {
  const contacts = parseJsonArray<Contact>(row.contactsJson, []);
  return {
    id: row.id,
    name: row.name,
    country: row.country,
    contacts,
    language: row.language,
    defaultCurrency: row.defaultCurrency,
    defaultTradeTerm: row.defaultTradeTerm,
    defaultPaymentTerms: row.defaultPaymentTerms,
    creditLimit: row.creditLimit,
    stage: row.stage,
    stageUpdatedAt: row.stageUpdatedAt,
    ownerId: row.ownerId,
    note: row.note,
    active: row.active,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function listFollowups(db: AppDb, customerId: number) {
  const rows = db
    .select()
    .from(customerFollowups)
    .where(eq(customerFollowups.customerId, customerId))
    .orderBy(desc(customerFollowups.createdAt), desc(customerFollowups.id))
    .all();
  const userRows = db.select({ id: users.id, name: users.name }).from(users).all();
  const userMap = new Map(userRows.map((u) => [u.id, u.name]));
  return rows.map((row) => ({
    id: row.id,
    customerId: row.customerId,
    quoteId: row.quoteId,
    content: row.content,
    channel: row.channel,
    direction: row.direction,
    subject: row.subject,
    nextFollowAt: row.nextFollowAt,
    createdByName: row.createdBy !== null ? (userMap.get(row.createdBy) ?? '') : '',
    createdAt: row.createdAt,
  }));
}

export function registerCustomerRoutes(app: Hono<AppEnv>, db: AppDb): void {
  app.get('/api/customers', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const user = c.get('user');
    const rows = db.select().from(customers).orderBy(asc(customers.id)).all().filter((row) => canAccessOwner(db, user, row.ownerId));
    return c.json({ customers: rows.map(customerToJson) });
  });

  // 客户跟进看板：6 个标准阶段 + 每个客户的报价摘要与最近待跟进日期
  app.get('/api/customers/board', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const user = c.get('user');
    const allRows = db
      .select()
      .from(customers)
      .where(eq(customers.active, true))
      .orderBy(desc(customers.stageUpdatedAt), desc(customers.updatedAt), asc(customers.id))
      .all();
    const rows = allRows.filter((row) => canAccessOwner(db, user, row.ownerId));
    const quoteRows = db
      .select()
      .from(quotes)
      .orderBy(desc(quotes.updatedAt), desc(quotes.id))
      .all()
      .filter((quote) => canAccessOwner(db, user, quote.ownerId));
    const itemRows = db.select().from(quoteItems).all();
    type ItemRow = (typeof itemRows)[number];
    const itemsByQuote = new Map<number, ItemRow[]>();
    for (const item of itemRows) {
      const list = itemsByQuote.get(item.quoteId) ?? [];
      list.push(item);
      itemsByQuote.set(item.quoteId, list);
    }
    const quoteCountByCustomer = new Map<number, number>();
    for (const quote of quoteRows) {
      quoteCountByCustomer.set(quote.customerId, (quoteCountByCustomer.get(quote.customerId) ?? 0) + 1);
    }
    const latestQuoteByCustomer = new Map<number, Record<string, unknown>>();
    for (const quote of quoteRows) {
      if (latestQuoteByCustomer.has(quote.customerId)) continue;
      const calc = calcForItems(itemsByQuote.get(quote.id) ?? [], quote.fxRate, db);
      latestQuoteByCustomer.set(quote.customerId, {
        lastQuoteId: quote.id,
        lastQuoteNo: quote.quoteNo,
        lastQuoteStatus: quote.status,
        lastQuoteCurrency: quote.currency,
        lastQuoteAmount: calc.totalAmount,
        lastQuoteAt: quote.updatedAt,
      });
    }
    const today = new Date();
    const todayStr =
      today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    const followupRows = db
      .select()
      .from(customerFollowups)
      .where(isNotNull(customerFollowups.nextFollowAt))
      .orderBy(asc(customerFollowups.nextFollowAt))
      .all();
    const nextFollowByCustomer = new Map<number, string>();
    for (const f of followupRows) {
      if (!f.nextFollowAt) continue;
      const existing = nextFollowByCustomer.get(f.customerId);
      if (!existing) {
        nextFollowByCustomer.set(f.customerId, f.nextFollowAt);
      } else if (existing < todayStr && f.nextFollowAt >= todayStr) {
        nextFollowByCustomer.set(f.customerId, f.nextFollowAt);
      }
    }
    type Card = ReturnType<typeof customerToJson> & {
      quoteCount: number;
      lastQuoteId: number | null;
      lastQuoteNo: string | null;
      lastQuoteStatus: string | null;
      lastQuoteCurrency: string | null;
      lastQuoteAmount: number | null;
      lastQuoteAt: string | null;
      nextFollowAt: string | null;
    };
    const buckets = new Map<string, Card[]>();
    for (const meta of STAGE_META) buckets.set(meta.key, []);
    for (const row of rows) {
      const stat = latestQuoteByCustomer.get(row.id);
      const card: Card = {
        ...customerToJson(row),
        quoteCount: quoteCountByCustomer.get(row.id) ?? 0,
        lastQuoteId: (stat?.lastQuoteId as number | undefined) ?? null,
        lastQuoteNo: (stat?.lastQuoteNo as string | undefined) ?? null,
        lastQuoteStatus: (stat?.lastQuoteStatus as string | undefined) ?? null,
        lastQuoteCurrency: (stat?.lastQuoteCurrency as string | undefined) ?? null,
        lastQuoteAmount: (stat?.lastQuoteAmount as number | undefined) ?? null,
        lastQuoteAt: (stat?.lastQuoteAt as string | undefined) ?? null,
        nextFollowAt: nextFollowByCustomer.get(row.id) ?? null,
      };
      buckets.get(row.stage)?.push(card);
    }
    return c.json({
      stages: STAGE_META.map((meta) => ({ ...meta, customers: buckets.get(meta.key) ?? [] })),
      totals: {
        total: rows.length,
        active: rows.filter((r) => r.stage !== 'won' && r.stage !== 'dormant').length,
        won: rows.filter((r) => r.stage === 'won').length,
        dormant: rows.filter((r) => r.stage === 'dormant').length,
      },
    });
  });

  // 建档查重：标准化邮箱完全相同，或手机号后 7 位相同（带区号/分隔符也能识别）
  app.get('/api/customers/check-duplicate', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const email = normalizeEmail(c.req.query('email'));
    const phoneKey = phoneMatchKey(c.req.query('phone'));
    const excludeRaw = c.req.query('excludeId');
    const excludeId = excludeRaw ? parseId(excludeRaw) : null;
    if (!email && !phoneKey) return c.json({ duplicates: [] });
    const scopeIds = getScopedOwnerIds(db, c.get('user'));
    const rows = db.select().from(customers).all().filter((row) => scopeIds === null || (row.ownerId !== null && scopeIds.includes(row.ownerId)));
    const duplicates: { id: number; name: string; matchedBy: string[] }[] = [];
    for (const row of rows) {
      if (excludeId !== null && row.id === excludeId) continue;
      const contacts = parseJsonArray<Contact>(row.contactsJson, []);
      const matched: string[] = [];
      if (email && contacts.some((x) => normalizeEmail(x.email) === email)) matched.push('email');
      if (phoneKey && contacts.some((x) => phoneMatchKey(x.phone) === phoneKey)) matched.push('phone');
      if (matched.length > 0) duplicates.push({ id: row.id, name: row.name, matchedBy: matched });
    }
    return c.json({ duplicates });
  });

  // 更新客户跟进阶段（管理员与销售都可操作，用于看板拖拽 / 快捷移动）
  app.patch('/api/customers/:id/stage', async (c) => {
    const permForbidden = requirePermission(c, 'customers.edit');
    if (permForbidden) return permForbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '客户 ID 不合法');
    const existing = db.select().from(customers).where(eq(customers.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    if (!canAccessOwner(db, c.get('user'), existing.ownerId)) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    const parsed = await parseBody(c, stageSchema);
    if (!parsed.ok) return parsed.response;
    const now = nowIso();
    const updated = db
      .update(customers)
      .set({ stage: parsed.data.stage, stageUpdatedAt: now, updatedAt: now })
      .where(eq(customers.id, id))
      .returning()
      .get();
    writeAudit(db, c.get('user').id, 'CUSTOMER_STAGE_CHANGE', 'customer', id, {
      name: updated.name,
      fromStage: existing.stage,
      toStage: updated.stage,
    });
    return c.json({ customer: customerToJson(updated) });
  });

  // 客户数据导出（CSV，仅管理员；防公式注入，UTF-8 BOM 方便 Excel / WPS 直接打开）
  app.get('/api/customers/export', (c) => {
    const forbidden = requirePermission(c, 'customers.export');
    if (forbidden) return forbidden;
    const user = c.get('user');
    const rows = db.select().from(customers).orderBy(asc(customers.id)).all().filter((row) => canAccessOwner(db, user, row.ownerId));
    const stageLabel = new Map(STAGE_META.map((m) => [m.key, m.label]));
    const header = ['客户名称', '国家', '跟进阶段', '默认币种', '贸易术语', '联系人', '邮箱', '电话', '信用额度', '备注', '创建时间'];
    const lines = [header.map(csvCell).join(',')];
    for (const row of rows) {
      const contacts = parseJsonArray<Contact>(row.contactsJson, []);
      lines.push(
        [
          row.name,
          row.country,
          stageLabel.get(row.stage) ?? row.stage,
          row.defaultCurrency,
          row.defaultTradeTerm,
          contacts.map((x) => x.name).filter(Boolean).join(' / '),
          contacts.map((x) => x.email).filter(Boolean).join(' / '),
          contacts.map((x) => x.phone).filter(Boolean).join(' / '),
          row.creditLimit ?? '',
          row.note,
          row.createdAt,
        ]
          .map(csvCell)
          .join(','),
      );
    }
    const now = new Date();
    const stamp = String(now.getFullYear()) + String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', 'attachment; filename="customers-' + stamp + '.csv"');
    c.header('Cache-Control', 'no-store');
    writeAudit(db, c.get('user').id, 'CUSTOMER_EXPORT', 'customer', null, { count: rows.length });
    return c.body('\uFEFF' + lines.join('\r\n'), 200);
  });

  app.get('/api/customers/:id', (c) => {
    const forbidden = requirePermission(c, 'customers.view');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '客户 ID 不合法');
    const row = db.select().from(customers).where(eq(customers.id, id)).get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    if (!canAccessOwner(db, c.get('user'), row.ownerId)) return fail(c, 404, 'NOT_FOUND', '客户不存在');

    const quoteRows = db
      .select()
      .from(quotes)
      .where(eq(quotes.customerId, id))
      .orderBy(desc(quotes.updatedAt), desc(quotes.id))
      .all()
      .filter((quote) => canAccessOwner(db, c.get('user'), quote.ownerId));
    const itemRows = quoteRows.length
      ? db.select().from(quoteItems).where(inArray(quoteItems.quoteId, quoteRows.map((q) => q.id))).all()
      : [];
    const quoteSummaries = quoteRows.map((quote) => {
      const calc = calcForItems(
        itemRows.filter((item) => item.quoteId === quote.id),
        quote.fxRate,
        db,
      );
      return {
        id: quote.id,
        quoteNo: quote.quoteNo,
        title: quote.title,
        status: quote.status,
        currency: quote.currency,
        totalAmount: calc.totalAmount,
        updatedAt: quote.updatedAt,
      };
    });

    return c.json({
      customer: customerToJson(row),
      followups: listFollowups(db, id),
      quotes: quoteSummaries,
    });
  });

  app.post('/api/customers', async (c) => {
    const forbidden = requirePermission(c, 'customers.create');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, customerSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const user = c.get('user');
    const now = nowIso();
    const inserted = db
      .insert(customers)
      .values({
        name: data.name,
        country: data.country,
        contactsJson: JSON.stringify(data.contacts),
        language: data.language,
        defaultCurrency: data.defaultCurrency,
        defaultTradeTerm: data.defaultTradeTerm,
        defaultPaymentTerms: data.defaultPaymentTerms,
        creditLimit: data.creditLimit ?? null,
        stage: data.stage ?? 'new_inquiry',
        stageUpdatedAt: now,
        ownerId: user.id,
        note: data.note,
        active: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    writeAudit(db, user.id, 'CUSTOMER_CREATE', 'customer', inserted.id, { name: inserted.name, stage: inserted.stage });
    return c.json({ customer: customerToJson(inserted) }, 201);
  });

  app.put('/api/customers/:id', async (c) => {
    const permForbidden = requirePermission(c, 'customers.edit');
    if (permForbidden) return permForbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '客户 ID 不合法');
    const existing = db.select().from(customers).where(eq(customers.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    if (!canAccessOwner(db, c.get('user'), existing.ownerId)) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    const parsed = await parseBody(c, customerSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const now = nowIso();
    const updated = db
      .update(customers)
      .set({
        name: data.name,
        country: data.country,
        contactsJson: JSON.stringify(data.contacts),
        language: data.language,
        defaultCurrency: data.defaultCurrency,
        defaultTradeTerm: data.defaultTradeTerm,
        defaultPaymentTerms: data.defaultPaymentTerms,
        creditLimit: data.creditLimit ?? null,
        ...(data.stage !== undefined ? { stage: data.stage, stageUpdatedAt: now } : {}),
        note: data.note,
        updatedAt: now,
      })
      .where(eq(customers.id, id))
      .returning()
      .get();
    writeAudit(db, c.get('user').id, 'CUSTOMER_UPDATE', 'customer', id, { name: updated.name });
    return c.json({ customer: customerToJson(updated) });
  });

  app.delete('/api/customers/:id', (c) => {
    const forbidden = requirePermission(c, 'customers.delete');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '客户 ID 不合法');
    const existing = db.select().from(customers).where(eq(customers.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    if (!canAccessOwner(db, c.get('user'), existing.ownerId)) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    const referenced = db
      .select({ id: quotes.id })
      .from(quotes)
      .where(eq(quotes.customerId, id))
      .limit(1)
      .get();
    if (referenced) return fail(c, 409, 'CUSTOMER_IN_USE', '该客户已有报价单，不能删除；可改为停用');
    db.delete(customers).where(eq(customers.id, id)).run();
    writeAudit(db, c.get('user').id, 'CUSTOMER_DELETE', 'customer', id, { name: existing.name });
    return c.json({ ok: true });
  });

  app.post('/api/customers/:id/followups', async (c) => {
    const permForbidden = requirePermission(c, 'customers.edit');
    if (permForbidden) return permForbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '客户 ID 不合法');
    const existing = db.select({ id: customers.id }).from(customers).where(eq(customers.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    const target = db.select({ ownerId: customers.ownerId }).from(customers).where(eq(customers.id, id)).get();
    if (!canAccessOwner(db, c.get('user'), target?.ownerId ?? null)) return fail(c, 404, 'NOT_FOUND', '客户不存在');
    const parsed = await parseBody(c, followupSchema);
    if (!parsed.ok) return parsed.response;
    const user = c.get('user');
    db.insert(customerFollowups)
      .values({
        customerId: id,
        quoteId: null,
        content: parsed.data.content,
        channel: parsed.data.channel,
        direction: parsed.data.direction,
        subject: parsed.data.subject,
        nextFollowAt: parsed.data.nextFollowAt ?? null,
        createdBy: user.id,
        createdAt: nowIso(),
      })
      .run();
    writeAudit(db, user.id, 'CUSTOMER_FOLLOWUP_ADD', 'customer', id, { nextFollowAt: parsed.data.nextFollowAt ?? null, channel: parsed.data.channel, direction: parsed.data.direction });
    return c.json({ followups: listFollowups(db, id) }, 201);
  });

  // ---- 客户专属私密文档：复用 drive_files space='customer'，按客户数据范围鉴权 ----
  function privateDocAccess(c: { get: (key: 'user') => any }, customerId: number, write = false): { ownerId: number | null } | Response {
    const forbidden = requirePermission(c as any, write ? 'customers.edit' : 'customers.view');
    if (forbidden) return forbidden;
    const existing = db.select({ ownerId: customers.ownerId }).from(customers).where(eq(customers.id, customerId)).get();
    if (!existing) return fail(c as any, 404, 'NOT_FOUND', '客户不存在');
    if (!canAccessOwner(db, c.get('user'), existing.ownerId)) return fail(c as any, 403, 'FORBIDDEN', '无权访问该客户的私密文档');
    return existing;
  }

  app.get('/api/customers/:id/private-docs', (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '客户 ID 不合法');
    const access = privateDocAccess(c, id, false);
    if (access instanceof Response) return access;
    const names = new Map(db.select({ id: users.id, name: users.name }).from(users).all().map((u) => [u.id, u.name]));
    const rows = db.select().from(driveFiles).where(and(eq(driveFiles.space, 'customer'), eq(driveFiles.customerId, id), isNotNull(driveFiles.createdAt))).orderBy(desc(driveFiles.createdAt), desc(driveFiles.id)).all().filter((row) => row.deletedAt === null);
    return c.json({ documents: rows.map((row) => customerDocToJson(row, row.uploadedBy ? (names.get(row.uploadedBy) ?? '') : '')) });
  });

  app.post('/api/customers/:id/private-docs', async (c) => {
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '客户 ID 不合法');
    const access = privateDocAccess(c, id, true);
    if (access instanceof Response) return access;
    let form: Record<string, unknown>;
    try { form = await c.req.parseBody(); } catch { return fail(c, 400, 'INVALID_FORM', '上传表单解析失败'); }
    const raw = form.file;
    if (!raw || typeof raw === 'string' || Array.isArray(raw) || typeof (raw as { arrayBuffer?: unknown }).arrayBuffer !== 'function') return fail(c, 400, 'NO_FILE', '请选择文件');
    const file = raw as File;
    if (file.size <= 0) return fail(c, 400, 'EMPTY_FILE', '不能上传空文件');
    if (file.size > CUSTOMER_DOC_MAX_BYTES) return fail(c, 400, 'FILE_TOO_LARGE', '客户私密文档不能超过 50MB');
    const bytes = Buffer.from(await file.arrayBuffer());
    const originalName = (file.name || 'document').slice(0, 200);
    const sniffed = strictUploadMime(bytes, file.type, originalName);
    if ('error' in sniffed) return fail(c, 400, sniffed.error, sniffed.message);
    const storedName = randomUUID() + (path.extname(originalName).toLowerCase().slice(0, 12) || '');
    fs.mkdirSync(privateDocDir(), { recursive: true });
    fs.writeFileSync(path.join(privateDocDir(), storedName), bytes);
    const note = typeof form.note === 'string' ? form.note.trim().slice(0, 500) : '';
    const now = nowIso();
    const row = db.insert(driveFiles).values({
      space: 'customer', customerId: id, folderId: null, name: originalName, storedName, mimeType: sniffed.mime, sizeBytes: bytes.length, uploadedBy: c.get('user').id, note, createdAt: now, deletedAt: null, deletedBy: null,
    }).returning().get();
    writeAudit(db, c.get('user').id, 'CUSTOMER_DOC_UPLOAD', 'customer', id, { docId: row.id, name: row.name, mimeType: row.mimeType, sizeBytes: row.sizeBytes });
    return c.json({ document: customerDocToJson(row, c.get('user').name) }, 201);
  });

  app.put('/api/customers/:id/private-docs/:docId', async (c) => {
    const id = parseId(c.req.param('id')); const docId = parseId(c.req.param('docId'));
    if (id === null || docId === null) return fail(c, 400, 'INVALID_ID', 'ID 不合法');
    const access = privateDocAccess(c, id, true);
    if (access instanceof Response) return access;
    const existing = db.select().from(driveFiles).where(and(eq(driveFiles.id, docId), eq(driveFiles.customerId, id), eq(driveFiles.space, 'customer'))).get();
    if (!existing || existing.deletedAt) return fail(c, 404, 'NOT_FOUND', '客户文档不存在');
    const parsed = await parseBody(c, z.object({ name: z.string().trim().min(1).max(200).optional(), note: z.string().trim().max(500).optional() }));
    if (!parsed.ok) return parsed.response;
    const row = db.update(driveFiles).set({ ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}), ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}) }).where(eq(driveFiles.id, docId)).returning().get();
    writeAudit(db, c.get('user').id, 'CUSTOMER_DOC_UPDATE', 'customer', id, { docId, fields: Object.keys(parsed.data) });
    return c.json({ document: customerDocToJson(row, c.get('user').name) });
  });

  app.delete('/api/customers/:id/private-docs/:docId', (c) => {
    const id = parseId(c.req.param('id')); const docId = parseId(c.req.param('docId'));
    if (id === null || docId === null) return fail(c, 400, 'INVALID_ID', 'ID 不合法');
    const access = privateDocAccess(c, id, true);
    if (access instanceof Response) return access;
    const existing = db.select().from(driveFiles).where(and(eq(driveFiles.id, docId), eq(driveFiles.customerId, id), eq(driveFiles.space, 'customer'))).get();
    if (!existing || existing.deletedAt) return fail(c, 404, 'NOT_FOUND', '客户文档不存在');
    db.update(driveFiles).set({ deletedAt: nowIso(), deletedBy: c.get('user').id }).where(eq(driveFiles.id, docId)).run();
    writeAudit(db, c.get('user').id, 'CUSTOMER_DOC_DELETE', 'customer', id, { docId, name: existing.name });
    return c.json({ ok: true });
  });

  app.get('/api/customers/:id/private-docs/:docId/download', (c) => {
    const id = parseId(c.req.param('id')); const docId = parseId(c.req.param('docId'));
    if (id === null || docId === null) return fail(c, 400, 'INVALID_ID', 'ID 不合法');
    const access = privateDocAccess(c, id, false);
    if (access instanceof Response) return access;
    const row = db.select().from(driveFiles).where(and(eq(driveFiles.id, docId), eq(driveFiles.customerId, id), eq(driveFiles.space, 'customer'))).get();
    if (!row || row.deletedAt) return fail(c, 404, 'NOT_FOUND', '客户文档不存在');
    if (!row.storedName || path.basename(row.storedName) !== row.storedName) return fail(c, 404, 'FILE_MISSING', '文件不存在');
    const filePath = path.join(privateDocDir(), row.storedName);
    if (!fs.existsSync(filePath)) return fail(c, 404, 'FILE_MISSING', '文件不存在');
    return new Response(new Uint8Array(fs.readFileSync(filePath)), { status: 200, headers: { 'Content-Type': row.mimeType, 'Content-Disposition': safeDownloadDisposition(row), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
  });
}
