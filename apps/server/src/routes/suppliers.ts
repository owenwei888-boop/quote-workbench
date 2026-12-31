import { asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { supplierPrices, suppliers, type SupplierRow } from '../db/schema.js';
import { fail, nowIso, parseBody, parseId, requirePermission, type AppEnv } from '../lib/http.js';
import { writeAudit } from '../services/audit.js';

const supplierSchema = z.object({
  name: z.string().trim().min(1, '供应商名称必填').max(200),
  supplierType: z.enum(['factory', 'forwarder']).optional().default('factory'),
  country: z.string().trim().max(100).optional().default(''),
  specialty: z.string().trim().max(300).optional().default(''),
  contact: z.string().trim().max(300).optional().default(''),
  note: z.string().trim().max(2000).optional().default(''),
  active: z.boolean().optional().default(true),
});

function supplierToJson(row: SupplierRow) {
  return {
    id: row.id,
    name: row.name,
    supplierType: row.supplierType,
    country: row.country,
    specialty: row.specialty,
    contact: row.contact,
    note: row.note,
    active: row.active,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function registerSupplierRoutes(app: Hono<AppEnv>, db: AppDb): void {
  app.get('/api/suppliers', (c) => {
    const forbidden = requirePermission(c, 'suppliers.view');
    if (forbidden) return forbidden;
    const type = c.req.query('type');
    const rows = db.select().from(suppliers).orderBy(asc(suppliers.id)).all();
    const filtered = type === 'factory' || type === 'forwarder' ? rows.filter((r) => r.supplierType === type) : rows;
    return c.json({
      suppliers: filtered.map(supplierToJson),
      counts: {
        all: rows.length,
        factory: rows.filter((r) => r.supplierType === 'factory').length,
        forwarder: rows.filter((r) => r.supplierType === 'forwarder').length,
      },
    });
  });

  app.post('/api/suppliers', async (c) => {
    const forbidden = requirePermission(c, 'suppliers.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, supplierSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const now = nowIso();
    const inserted = db
      .insert(suppliers)
      .values({
        name: data.name,
        supplierType: data.supplierType,
        country: data.country,
        specialty: data.specialty,
        contact: data.contact,
        note: data.note,
        active: data.active,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    writeAudit(db, c.get('user').id, 'SUPPLIER_CREATE', 'supplier', inserted.id, { name: inserted.name, type: inserted.supplierType });
    return c.json({ supplier: supplierToJson(inserted) }, 201);
  });

  app.put('/api/suppliers/:id', async (c) => {
    const forbidden = requirePermission(c, 'suppliers.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '供应商 ID 不合法');
    const existing = db.select().from(suppliers).where(eq(suppliers.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '供应商不存在');
    const parsed = await parseBody(c, supplierSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const updated = db
      .update(suppliers)
      .set({
        name: data.name,
        supplierType: data.supplierType,
        country: data.country,
        specialty: data.specialty,
        contact: data.contact,
        note: data.note,
        active: data.active,
        updatedAt: nowIso(),
      })
      .where(eq(suppliers.id, id))
      .returning()
      .get();
    writeAudit(db, c.get('user').id, 'SUPPLIER_UPDATE', 'supplier', id, { name: updated.name, type: updated.supplierType, active: updated.active });
    return c.json({ supplier: supplierToJson(updated) });
  });

  app.delete('/api/suppliers/:id', (c) => {
    const forbidden = requirePermission(c, 'suppliers.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '供应商 ID 不合法');
    const existing = db.select().from(suppliers).where(eq(suppliers.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '供应商不存在');
    const referenced = db.select({ id: supplierPrices.id }).from(supplierPrices).where(eq(supplierPrices.supplierId, id)).limit(1).get();
    if (referenced) {
      db.update(suppliers).set({ active: false, updatedAt: nowIso() }).where(eq(suppliers.id, id)).run();
      writeAudit(db, c.get('user').id, 'SUPPLIER_DEACTIVATE', 'supplier', id, { name: existing.name });
      return c.json({ ok: true, deactivated: true });
    }
    db.delete(suppliers).where(eq(suppliers.id, id)).run();
    writeAudit(db, c.get('user').id, 'SUPPLIER_DELETE', 'supplier', id, { name: existing.name });
    return c.json({ ok: true, deleted: true });
  });
}
