import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EngineError } from '@qw/core';
import { and, asc, desc, eq, gt, inArray, isNull } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import {
  apiIdempotency, apiKeys, apiOperationItems, apiOperations, driveFiles, driveFolders,
  productCategories, productExternalRefs, productImages, products, productVariants,
  suppliers, supplierPrices, users, type ApiKeyRow,
} from '../db/schema.js';
import { hasPermission, nowIso, parseJsonArray, type AppEnv } from '../lib/http.js';
import { specForProduct } from '../services/packaging.js';
import { loadAuthUser } from '../services/rbac.js';
import { hashApiKey } from './apiKeys.js';
import { sniffUploadMime } from './drive.js';
import { buildPackaging, productFields, productSchema } from './products.js';

const OPEN_UPLOAD_DIR = process.env.QW_UPLOAD_DIR?.trim()
  ? path.resolve(process.env.QW_UPLOAD_DIR.trim())
  : fileURLToPath(new URL('../../../../data/uploads', import.meta.url));

const RATE_LIMITS = {
  upload_targets: 60,
  import_references: 60,
  upload_image: 120,
  batch_import: 10,
  operation_get: 60,
  operation_items: 60,
  export_products: 30,
} as const;
type RateEndpoint = keyof typeof RATE_LIMITS;

const buckets = new Map<string, { windowStart: number; count: number }>();
export function resetOpenApiRateLimits(): void {
  buckets.clear();
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}
function requestId(c: Context<AppEnv>): string {
  return c.get('requestId') ?? 'req_unknown';
}
function apiError(c: Context<AppEnv>, status: number, code: string, message: string, param?: string): Response {
  return c.json(
    { error: { type: status >= 500 ? 'server_error' : 'invalid_request_error', code, message, ...(param ? { param } : {}), request_id: requestId(c) } },
    status as 200,
  );
}
function enforceRate(c: Context<AppEnv>, endpoint: RateEndpoint): Response | null {
  const key = c.get('apiKey');
  if (!key) return apiError(c, 401, 'UNAUTHORIZED', '缺少 API Key');
  const limit = RATE_LIMITS[endpoint];
  const windowStart = Math.floor(Date.now() / 60000) * 60000;
  const bucketKey = key.id + '|' + endpoint;
  let bucket = buckets.get(bucketKey);
  if (!bucket || bucket.windowStart !== windowStart) {
    bucket = { windowStart, count: 0 };
    buckets.set(bucketKey, bucket);
  }
  bucket.count += 1;
  c.header('X-RateLimit-Limit', String(limit));
  c.header('X-RateLimit-Remaining', String(Math.max(0, limit - bucket.count)));
  c.header('X-RateLimit-Reset', String(Math.floor((windowStart + 60000) / 1000)));
  if (bucket.count > limit) return apiError(c, 429, 'RATE_LIMITED', '该接口每分钟请求数已达上限，请稍后重试');
  return null;
}
function guard(c: Context<AppEnv>, profile: ApiKeyRow['profile'], permission: string): Response | null {
  const key = c.get('apiKey');
  if (!key || key.profile !== profile) return apiError(c, 403, 'PROFILE_MISMATCH', '该 API Key 无权访问此接口（集成 Profile 不匹配）');
  if (!hasPermission(c.get('user'), permission)) return apiError(c, 403, 'FORBIDDEN', 'API Key 归属员工缺少所需权限：' + permission);
  return null;
}

async function runIdempotent(
  c: Context<AppEnv>,
  db: AppDb,
  endpoint: string,
  requestHash: string,
  handler: () => Promise<{ status: number; body: Record<string, unknown> }>,
): Promise<Response> {
  const idemKey = c.req.header('idempotency-key') ?? '';
  if (!/^[\x21-\x7E]{1,128}$/.test(idemKey)) {
    return apiError(c, 400, 'IDEMPOTENCY_KEY_REQUIRED', '写接口必须携带 Idempotency-Key 请求头（1–128 字节可见 ASCII）', 'Idempotency-Key');
  }
  const apiKey = c.get('apiKey')!;
  const existing = db.select().from(apiIdempotency).where(and(eq(apiIdempotency.apiKeyId, apiKey.id), eq(apiIdempotency.idempotencyKey, idemKey))).get();
  if (existing) {
    if (existing.endpoint !== endpoint || existing.requestHash !== requestHash) {
      return apiError(c, 409, 'IDEMPOTENCY_CONFLICT', '相同 Idempotency-Key 已用于不同的请求载荷或接口');
    }
    return c.json(JSON.parse(existing.responseJson) as Record<string, unknown>, existing.statusCode as 200);
  }
  const result = await handler();
  if (result.status < 400) {
    db.insert(apiIdempotency).values({
      apiKeyId: apiKey.id, idempotencyKey: idemKey, endpoint, requestHash,
      statusCode: result.status, responseJson: JSON.stringify(result.body), createdAt: nowIso(),
    }).run();
  }
  return c.json(result.body, result.status as 200);
}

function activePublicFolders(db: AppDb) {
  const rows = db.select().from(driveFolders).where(and(eq(driveFolders.space, 'public'), isNull(driveFolders.deletedAt))).orderBy(asc(driveFolders.id)).all();
  const byId = new Map(rows.map((f) => [f.id, f]));
  const active = new Set<number>();
  const pathCache = new Map<number, string>();
  const isActive = (id: number, guard = 0): boolean => {
    if (active.has(id)) return true;
    const row = byId.get(id);
    if (!row || guard > 1000) return false;
    const ok = row.parentId === null || isActive(row.parentId, guard + 1);
    if (ok) active.add(id);
    return ok;
  };
  const folderPath = (id: number | null): string => {
    if (id === null) return '/';
    if (pathCache.has(id)) return pathCache.get(id)!;
    const row = byId.get(id);
    if (!row) return '/';
    const parent = folderPath(row.parentId);
    const full = (parent === '/' ? '' : parent) + '/' + row.name;
    pathCache.set(id, full);
    return full;
  };
  return rows.filter((r) => isActive(r.id)).map((r) => ({ id: r.id, name: r.name, parent_id: r.parentId, path: folderPath(r.id) }));
}

const imageRefSchema = z.union([z.string(), z.number().int().positive()]);
const batchItemSchema = z.object({
  external_id: z.string().trim().max(120).optional(),
  sku: z.string().trim().min(1, 'sku 必填').max(80),
  name: z.object({ en: z.string().trim().max(200).optional(), 'zh-CN': z.string().trim().max(200).optional(), zh: z.string().trim().max(200).optional() }).optional(),
  name_zh: z.string().trim().max(200).optional(),
  name_en: z.string().trim().max(200).optional(),
  desc_zh: z.string().trim().max(2000).optional(),
  desc_en: z.string().trim().max(2000).optional(),
  category_id: z.number().int().positive().nullable().optional(),
  unit: z.string().trim().max(20).optional().default('SET'),
  hs_code: z.string().trim().max(40).optional().default(''),
  moq: z.number().finite().nonnegative().nullable().optional(),
  specs: z.record(z.string(), z.union([z.string(), z.number()])).optional().default({}),
  packaging_model: z.enum(['carton_pack', 'multi_box', 'pallet_stack', 'roll_length']).optional().default('carton_pack'),
  packaging: z.record(z.string(), z.unknown()).optional().default({}),
  carton_l_cm: z.number().finite().positive().nullable().optional(),
  carton_w_cm: z.number().finite().positive().nullable().optional(),
  carton_h_cm: z.number().finite().positive().nullable().optional(),
  pcs_per_carton: z.number().finite().positive().nullable().optional(),
  gross_weight_kg: z.number().finite().positive().nullable().optional(),
  net_weight_kg: z.number().finite().positive().nullable().optional(),
  active: z.boolean().optional().default(true),
  images: z.array(imageRefSchema).max(30).optional().default([]),
});
const batchSchema = z.object({
  mode: z.enum(['create_only', 'upsert']).optional().default('create_only'),
  dry_run: z.boolean().optional().default(false),
  source_system: z.string().trim().max(80).optional().default('default'),
  items: z.array(batchItemSchema).min(1, 'items 不能为空').max(100, '单批最多 100 条'),
});

interface BatchItemResult {
  row_no: number;
  sku: string;
  external_id: string;
  status: 'succeeded' | 'failed';
  action: string;
  product_id: number | null;
  code: string;
  message: string;
}

export function registerOpenApiRoutes(app: Hono<AppEnv>, db: AppDb): void {
  app.use('/api/v1/*', async (c, next) => {
    const rid = 'req_' + randomBytes(10).toString('hex');
    c.set('requestId', rid);
    c.header('X-Request-Id', rid);
    c.header('Cache-Control', 'private, no-store');
    const auth = c.req.header('authorization') ?? '';
    if (!auth.startsWith('Bearer ')) return apiError(c, 401, 'UNAUTHORIZED', '请使用 Authorization: Bearer <API Key> 调用开放接口');
    const raw = auth.slice(7).trim();
    if (!raw) return apiError(c, 401, 'UNAUTHORIZED', 'API Key 不能为空');
    const row = db.select().from(apiKeys).where(eq(apiKeys.keyHash, hashApiKey(raw))).get();
    if (!row || !row.active || row.revokedAt) return apiError(c, 401, 'INVALID_API_KEY', 'API Key 不存在、已吊销或已停用');
    const owner = loadAuthUser(db, row.ownerId);
    if (!owner) return apiError(c, 403, 'OWNER_INACTIVE', 'API Key 归属员工已停用');
    db.update(apiKeys).set({ lastUsedAt: nowIso() }).where(eq(apiKeys.id, row.id)).run();
    c.set('user', owner);
    c.set('apiKey', row);
    await next();
  });

  // 1) 公共云盘可上传目录
  app.get('/api/v1/drive-entries:upload-targets', (c) => {
    const blocked = guard(c, 'product_import_v1', 'products.manage') ?? enforceRate(c, 'upload_targets');
    if (blocked) return blocked;
    const parentRaw = c.req.query('parent_id');
    let parentId: number | null = null;
    if (parentRaw !== undefined && parentRaw !== '' && parentRaw !== 'null') {
      if (!/^\d+$/.test(parentRaw)) return apiError(c, 400, 'INVALID_PARAMETER', 'parent_id 必须为整数', 'parent_id');
      parentId = Number(parentRaw);
    }
    const all = activePublicFolders(db);
    const entries = parentRaw === undefined ? all : all.filter((f) => f.parent_id === parentId);
    return c.json({ entries, total: entries.length });
  });

  // 2) 导入参考数据（品类 / 动态字段 / 脱敏供应商）
  app.get('/api/v1/products:import-references', (c) => {
    const blocked = guard(c, 'product_import_v1', 'products.manage') ?? enforceRate(c, 'import_references');
    if (blocked) return blocked;
    const categories = db.select().from(productCategories).orderBy(asc(productCategories.id)).all().map((cat) => ({
      id: cat.id, name: cat.name, name_en: cat.nameEn, default_packaging_model: cat.defaultPackagingModel,
      spec_fields: parseJsonArray<{ key: string; label: string; unit?: string }>(cat.specFieldsJson, []),
    }));
    const supplierRows = db.select({ id: suppliers.id, name: suppliers.name, specialty: suppliers.specialty, active: suppliers.active }).from(suppliers).where(eq(suppliers.supplierType, 'factory')).orderBy(asc(suppliers.id)).all();
    return c.json({
      categories,
      suppliers: supplierRows,
      packaging_models: ['carton_pack', 'multi_box', 'pallet_stack', 'roll_length'],
      modes: ['create_only', 'upsert'],
    });
  });

  // 3) 上传受控产品图片（写入公共云盘）
  app.post('/api/v1/products:upload-image', async (c) => {
    const blocked = guard(c, 'product_import_v1', 'products.manage') ?? enforceRate(c, 'upload_image');
    if (blocked) return blocked;
    let body: Record<string, unknown>;
    try { body = await c.req.parseBody(); } catch { return apiError(c, 400, 'INVALID_FORM', 'multipart/form-data 解析失败'); }
    const keys = Object.keys(body);
    if (keys.some((k) => k !== 'file' && k !== 'parent_id')) return apiError(c, 422, 'UNKNOWN_FIELD', '仅支持 file 与可选 parent_id 字段');
    const rawFile = body.file;
    if (!rawFile || typeof rawFile === 'string' || Array.isArray(rawFile) || typeof (rawFile as { arrayBuffer?: unknown }).arrayBuffer !== 'function') {
      return apiError(c, 422, 'FILE_REQUIRED', '必须且只能上传一个 file 文件字段', 'file');
    }
    const file = rawFile as File;
    if (file.size <= 0) return apiError(c, 422, 'EMPTY_FILE', '不能上传空文件');
    if (file.size > 10 * 1024 * 1024) return apiError(c, 413, 'FILE_TOO_LARGE', '单张产品图片不能超过 10 MiB');
    const parentRaw = typeof body.parent_id === 'string' && body.parent_id.trim() !== '' ? body.parent_id.trim() : '';
    let parentId: number | null = null;
    if (parentRaw) {
      if (!/^\d+$/.test(parentRaw)) return apiError(c, 422, 'INVALID_PARAMETER', 'parent_id 必须为云盘文件夹 ID', 'parent_id');
      parentId = Number(parentRaw);
      if (!activePublicFolders(db).some((f) => f.id === parentId)) return apiError(c, 404, 'NOT_FOUND', '目标云盘公共目录不存在');
    }
    const buffer = Buffer.from(await file.arrayBuffer());
    const sniffed = sniffUploadMime(buffer, file.type, file.name || 'image');
    const requestHash = sha256(Buffer.concat([Buffer.from('upload-image|' + (parentId ?? '') + '|'), buffer]));
    const result = await runIdempotent(c, db, 'products:upload-image', requestHash, async () => {
      if ('error' in sniffed) return { status: 422, body: { error: { type: 'invalid_request_error', code: sniffed.error, message: sniffed.message, request_id: requestId(c) } } };
      if (!/^image\/(png|jpeg|webp)$/i.test(sniffed.mime)) return { status: 422, body: { error: { type: 'invalid_request_error', code: 'INVALID_IMAGE_TYPE', message: '仅支持 JPEG / PNG / WebP 图片', request_id: requestId(c) } } };
      const ext = sniffed.mime === 'image/png' ? '.png' : sniffed.mime === 'image/webp' ? '.webp' : '.jpg';
      const storedName = randomUUID() + ext;
      fs.mkdirSync(OPEN_UPLOAD_DIR, { recursive: true });
      fs.writeFileSync(path.join(OPEN_UPLOAD_DIR, storedName), buffer);
      const user = c.get('user');
      const originalName = (file.name || ('image' + ext)).replace(/[\\/:*?"<>|]/g, '_').slice(0, 180);
      const inserted = db.insert(driveFiles).values({
        space: 'public', customerId: null, folderId: parentId, name: originalName, storedName,
        mimeType: sniffed.mime, sizeBytes: buffer.length, uploadedBy: user.id, createdAt: nowIso(),
      }).returning().get();
      const opId = 'op_' + randomBytes(12).toString('hex');
      db.insert(apiOperations).values({ id: opId, apiKeyId: c.get('apiKey')!.id, kind: 'upload_image', status: 'succeeded', summaryJson: JSON.stringify({ drive_entry_id: inserted.id, asset_ref: 'asset:' + inserted.id }), createdAt: nowIso(), updatedAt: nowIso() }).run();
      return { status: 201, body: { asset_ref: 'asset:' + inserted.id, drive_entry_id: inserted.id, operation_id: opId } };
    });
    return result;
  });

  // 4) 产品批量导入（预检 / 新增 / upsert，单批最多 100 条）
  app.post('/api/v1/products:batch-import', async (c) => {
    const blocked = guard(c, 'product_import_v1', 'products.manage') ?? enforceRate(c, 'batch_import');
    if (blocked) return blocked;
    const rawText = await c.req.text();
    const requestHash = sha256('batch-import|' + rawText);
    let rawJson: unknown;
    try { rawJson = JSON.parse(rawText); } catch { return apiError(c, 400, 'INVALID_JSON', '请求体不是合法 JSON'); }
    const parsed = batchSchema.safeParse(rawJson);
    if (!parsed.success) return apiError(c, 422, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '请求参数校验失败', parsed.error.issues[0]?.path.join('.'));
    const data = parsed.data;
    const user = c.get('user');
    const apiKey = c.get('apiKey')!;
    const result = await runIdempotent(c, db, 'products:batch-import', requestHash, async () => {
      const catRows = db.select().from(productCategories).all();
      const catMap = new Map(catRows.map((cat) => [cat.id, cat]));
      const outcomes: BatchItemResult[] = [];
      let created = 0;
      let updated = 0;
      let validated = 0;
      const resolveImageIds = (refs: (string | number)[]): { ids: number[] } | { error: string } => {
        const ids: number[] = [];
        for (const ref of refs) {
          let id = 0;
          if (typeof ref === 'number') id = ref;
          else if (/^asset:\d+$/.test(ref)) id = Number(ref.slice(6));
          else if (/^\d+$/.test(ref)) id = Number(ref);
          else return { error: '图片引用格式不合法：' + String(ref) + '（仅支持 asset:<id> 或数字 ID）' };
          const file = db.select().from(driveFiles).where(eq(driveFiles.id, id)).get();
          if (!file || file.deletedAt || file.space !== 'public' || !/^image\/(png|jpeg|webp|gif)$/i.test(file.mimeType)) {
            return { error: '图片资产不存在、已删除或不是公共空间图片：' + String(ref) };
          }
          if (!ids.includes(id)) ids.push(id);
        }
        return { ids };
      };
      for (let idx = 0; idx < data.items.length; idx += 1) {
        const item = data.items[idx]!;
        const rowNo = idx + 1;
        const externalId = item.external_id ?? '';
        const fail = (code: string, message: string) => outcomes.push({ row_no: rowNo, sku: item.sku, external_id: externalId, status: 'failed', action: 'none', product_id: null, code, message });
        try {
          const nameZh = item.name_zh ?? item.name?.['zh-CN'] ?? item.name?.zh ?? '';
          const nameEn = item.name_en ?? item.name?.en ?? '';
          if (!nameZh.trim()) { fail('VALIDATION_ERROR', 'name_zh 或 name["zh-CN"] 必填'); continue; }
          if (item.category_id !== undefined && item.category_id !== null && !catMap.has(item.category_id)) { fail('CATEGORY_NOT_FOUND', '品类不存在：' + item.category_id); continue; }
          const imageResult = resolveImageIds(item.images);
          if ('error' in imageResult) { fail('INVALID_IMAGE_REF', imageResult.error); continue; }
          const candidate = {
            sku: item.sku, categoryId: item.category_id ?? null, nameZh: nameZh.trim(), nameEn: nameEn.trim(),
            descZh: item.desc_zh ?? '', descEn: item.desc_en ?? '', specs: item.specs, unit: item.unit || 'SET',
            hsCode: item.hs_code ?? '', moq: item.moq ?? null, packagingModel: item.packaging_model, packaging: item.packaging,
            cartonLCm: item.carton_l_cm ?? null, cartonWCm: item.carton_w_cm ?? null, cartonHCm: item.carton_h_cm ?? null,
            pcsPerCarton: item.pcs_per_carton ?? null, grossWeightKg: item.gross_weight_kg ?? null, netWeightKg: item.net_weight_kg ?? null,
            active: item.active,
          };
          const productParsed = productSchema.safeParse(candidate);
          if (!productParsed.success) { fail('VALIDATION_ERROR', productParsed.error.issues[0]?.message ?? '字段校验失败'); continue; }
          const built = buildPackaging(productParsed.data);
          let refRow = externalId ? db.select().from(productExternalRefs).where(and(eq(productExternalRefs.sourceSystem, data.source_system), eq(productExternalRefs.externalId, externalId))).get() : undefined;
          let target = refRow ? db.select().from(products).where(eq(products.id, refRow.productId)).get() : undefined;
          const skuRow = db.select().from(products).where(eq(products.sku, item.sku)).get();
          if (!target && skuRow) target = skuRow;
          if (refRow && skuRow && refRow.productId !== skuRow.id) { fail('SKU_CONFLICT', 'external_id 对应产品与 sku 对应产品不一致'); continue; }
          if (data.mode === 'create_only') {
            if (refRow) { fail('EXTERNAL_ID_EXISTS', 'external_id 已存在（create_only 模式不更新）'); continue; }
            if (skuRow) { fail('SKU_EXISTS', 'SKU 已存在（create_only 模式不更新）'); continue; }
          }
          if (target && skuRow && skuRow.id !== target.id) { fail('SKU_EXISTS', 'SKU 已被其他产品使用：' + item.sku); continue; }
          if (data.dry_run) {
            validated += 1;
            outcomes.push({ row_no: rowNo, sku: item.sku, external_id: externalId, status: 'succeeded', action: target ? 'validate_update' : 'validate_create', product_id: target?.id ?? null, code: '', message: 'dry_run 校验通过' });
            continue;
          }
          const now = nowIso();
          let productId = target?.id ?? 0;
          if (target) {
            const existing = target;
            const changed = existing.packagingModel !== productParsed.data.packagingModel || JSON.stringify(specForProduct(existing)) !== JSON.stringify(built.spec);
            const verified = changed ? false : existing.packagingVerified;
            db.update(products).set({
              ...productFields(productParsed.data, built.spec, built.json, {
                packagingVerified: verified,
                packagingVerifiedAt: changed ? null : existing.packagingVerifiedAt,
                packagingVerifiedBy: changed ? null : existing.packagingVerifiedBy,
              }),
              updatedAt: now,
            }).where(eq(products.id, existing.id)).run();
            updated += 1;
            outcomes.push({ row_no: rowNo, sku: item.sku, external_id: externalId, status: 'succeeded', action: 'update', product_id: existing.id, code: '', message: '' });
          } else {
            const inserted = db.insert(products).values({
              ...productFields(productParsed.data, built.spec, built.json, { packagingVerified: false, packagingVerifiedAt: null, packagingVerifiedBy: null }),
              createdAt: now, updatedAt: now,
            }).returning().get();
            productId = inserted.id;
            created += 1;
            outcomes.push({ row_no: rowNo, sku: item.sku, external_id: externalId, status: 'succeeded', action: 'create', product_id: inserted.id, code: '', message: '' });
          }
          if (externalId) {
            refRow = db.select().from(productExternalRefs).where(and(eq(productExternalRefs.sourceSystem, data.source_system), eq(productExternalRefs.externalId, externalId))).get();
            if (refRow) db.update(productExternalRefs).set({ productId }).where(eq(productExternalRefs.id, refRow.id)).run();
            else db.insert(productExternalRefs).values({ productId, sourceSystem: data.source_system, externalId, createdAt: now }).run();
          }
          for (const driveFileId of imageResult.ids) {
            const attached = db.select({ id: productImages.id }).from(productImages).where(and(eq(productImages.productId, productId), eq(productImages.driveFileId, driveFileId))).get();
            if (!attached) {
              const maxOrder = db.select({ sortOrder: productImages.sortOrder }).from(productImages).where(eq(productImages.productId, productId)).orderBy(desc(productImages.sortOrder)).limit(1).get()?.sortOrder ?? 0;
              db.insert(productImages).values({ productId, driveFileId, caption: '', sortOrder: maxOrder + 1, createdAt: now }).run();
            }
          }
        } catch (error) {
          const code = error instanceof EngineError ? error.code : 'ITEM_FAILED';
          fail(code, error instanceof Error ? error.message : String(error));
        }
      }
      const succeeded = outcomes.filter((o) => o.status === 'succeeded').length;
      const failed = outcomes.length - succeeded;
      const opStatus = failed === 0 ? 'succeeded' : succeeded === 0 ? 'failed' : 'partial_success';
      const opId = 'op_' + randomBytes(12).toString('hex');
      const batchId = 'batch_' + randomBytes(8).toString('hex');
      const summary = { batch_id: batchId, dry_run: data.dry_run, mode: data.mode, source_system: data.source_system, total: data.items.length, succeeded, failed, created, updated, validated };
      db.transaction((tx) => {
        tx.insert(apiOperations).values({ id: opId, apiKeyId: apiKey.id, kind: 'products_batch_import', status: opStatus, summaryJson: JSON.stringify(summary), createdAt: nowIso(), updatedAt: nowIso() }).run();
        for (const o of outcomes) {
          tx.insert(apiOperationItems).values({ operationId: opId, rowNo: o.row_no, sku: o.sku, externalId: o.external_id, status: o.status, productId: o.product_id, message: o.message }).run();
        }
      });
      return {
        status: 200,
        body: {
          batch_id: batchId, operation_id: opId, status: opStatus, dry_run: data.dry_run,
          total: data.items.length, succeeded, failed, created, updated, validated,
          items: outcomes.map((o) => ({ row_no: o.row_no, sku: o.sku, external_id: o.external_id, status: o.status, action: o.action, product_id: o.product_id, code: o.code, message: o.message })),
        },
      };
    });
    void user;
    return result;
  });

  // 5) 查询导入 / 上传任务汇总
  app.get('/api/v1/operations/:id', (c) => {
    const blocked = guard(c, 'product_import_v1', 'products.manage') ?? enforceRate(c, 'operation_get');
    if (blocked) return blocked;
    const op = db.select().from(apiOperations).where(and(eq(apiOperations.id, c.req.param('id')), eq(apiOperations.apiKeyId, c.get('apiKey')!.id))).get();
    if (!op) return apiError(c, 404, 'NOT_FOUND', '操作任务不存在');
    return c.json({ id: op.id, kind: op.kind, status: op.status, summary: JSON.parse(op.summaryJson) as unknown, created_at: op.createdAt, updated_at: op.updatedAt });
  });

  // 6) 分页查询任务逐行明细
  app.get('/api/v1/operations/:id/items', (c) => {
    const blocked = guard(c, 'product_import_v1', 'products.manage') ?? enforceRate(c, 'operation_items');
    if (blocked) return blocked;
    const op = db.select().from(apiOperations).where(and(eq(apiOperations.id, c.req.param('id')), eq(apiOperations.apiKeyId, c.get('apiKey')!.id))).get();
    if (!op) return apiError(c, 404, 'NOT_FOUND', '操作任务不存在');
    const pageSize = c.req.query('page_size') ? Number(c.req.query('page_size')) : 50;
    const afterRow = c.req.query('after_row') ? Number(c.req.query('after_row')) : 0;
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return apiError(c, 400, 'INVALID_PARAMETER', 'page_size 必须为 1–100 的整数', 'page_size');
    if (!Number.isInteger(afterRow) || afterRow < 0) return apiError(c, 400, 'INVALID_PARAMETER', 'after_row 必须为 >= 0 的整数', 'after_row');
    const rows = db.select().from(apiOperationItems).where(and(eq(apiOperationItems.operationId, op.id), gt(apiOperationItems.rowNo, afterRow))).orderBy(asc(apiOperationItems.rowNo)).limit(pageSize + 1).all();
    const hasMore = rows.length > pageSize;
    const page = hasMore ? rows.slice(0, pageSize) : rows;
    return c.json({
      items: page.map((r) => ({ row_no: r.rowNo, sku: r.sku, external_id: r.externalId, status: r.status, product_id: r.productId, message: r.message })),
      page_size: pageSize, has_more: hasMore, next_after_row: hasMore ? page[page.length - 1]!.rowNo : null,
    });
  });

  // 7) 产品全量游标导出（只读，成本字段按归属员工权限脱敏）
  app.get('/api/v1/products:export', (c) => {
    const blocked = guard(c, 'product_export_v1', 'products.view') ?? enforceRate(c, 'export_products');
    if (blocked) return blocked;
    const limitRaw = c.req.query('limit');
    const limit = limitRaw ? Number(limitRaw) : 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return apiError(c, 400, 'INVALID_PARAMETER', 'limit 必须为 1–200 的整数', 'limit');
    let afterId = 0;
    const token = c.req.query('page_token');
    if (token) {
      try {
        const decoded = Buffer.from(token, 'base64url').toString('utf8');
        if (!/^\d+$/.test(decoded)) throw new Error('bad token');
        afterId = Number(decoded);
      } catch {
        return apiError(c, 400, 'INVALID_PAGE_TOKEN', 'page_token 无效，请使用上一页返回的 next_page_token', 'page_token');
      }
    }
    const rows = db.select().from(products).where(gt(products.id, afterId)).orderBy(asc(products.id)).limit(limit + 1).all();
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const ids = pageRows.map((p) => p.id);
    const cats = new Map(db.select().from(productCategories).all().map((cat) => [cat.id, cat]));
    const costVisible = hasPermission(c.get('user'), 'quotes.cost.view') || hasPermission(c.get('user'), 'products.manage');
    const supplierMap = new Map(db.select({ id: suppliers.id, name: suppliers.name }).from(suppliers).all().map((s) => [s.id, s.name]));
    const tiersByProduct = new Map<number, Record<string, unknown>[]>();
    const variantsByProduct = new Map<number, Record<string, unknown>[]>();
    const imagesByProduct = new Map<number, Record<string, unknown>[]>();
    const refsByProduct = new Map<number, Record<string, unknown>[]>();
    if (ids.length > 0) {
      if (costVisible) {
        const tiers = db.select().from(supplierPrices).where(and(inArray(supplierPrices.productId, ids), eq(supplierPrices.active, true))).orderBy(asc(supplierPrices.minQty), desc(supplierPrices.quoteDate)).all();
        for (const t of tiers) {
          const list = tiersByProduct.get(t.productId) ?? [];
          list.push({ id: t.id, supplier_id: t.supplierId, supplier_name: t.supplierId ? (supplierMap.get(t.supplierId) ?? '') : '', currency: t.currency, min_qty: t.minQty, unit_price: t.unitPrice, quote_date: t.quoteDate, remark: t.remark });
          tiersByProduct.set(t.productId, list);
        }
      }
      const variants = db.select().from(productVariants).where(inArray(productVariants.productId, ids)).orderBy(asc(productVariants.id)).all();
      for (const v of variants) {
        const list = variantsByProduct.get(v.productId) ?? [];
        list.push({
          id: v.id,
          sku: v.sku,
          name_zh: v.nameZh,
          name_en: v.nameEn,
          specs: JSON.parse(v.specsJson) as unknown,
          unit: v.unit,
          moq: v.moq,
          default_price: v.defaultPrice,
          default_currency: v.defaultCurrency,
          ...(costVisible ? { unit_cost: v.unitCost } : {}),
          active: v.active,
        });
        variantsByProduct.set(v.productId, list);
      }
      const galleries = db.select({ id: productImages.id, productId: productImages.productId, driveFileId: productImages.driveFileId, caption: productImages.caption, sortOrder: productImages.sortOrder, name: driveFiles.name })
        .from(productImages).innerJoin(driveFiles, eq(productImages.driveFileId, driveFiles.id))
        .where(and(inArray(productImages.productId, ids), eq(driveFiles.space, 'public'), isNull(driveFiles.deletedAt))).orderBy(asc(productImages.sortOrder)).all();
      for (const g of galleries) {
        const list = imagesByProduct.get(g.productId) ?? [];
        list.push({ id: g.id, drive_entry_id: g.driveFileId, asset_ref: 'asset:' + g.driveFileId, name: g.name, caption: g.caption });
        imagesByProduct.set(g.productId, list);
      }
      const refs = db.select().from(productExternalRefs).where(inArray(productExternalRefs.productId, ids)).all();
      for (const r of refs) {
        const list = refsByProduct.get(r.productId) ?? [];
        list.push({ source_system: r.sourceSystem, external_id: r.externalId });
        refsByProduct.set(r.productId, list);
      }
    }
    const items = pageRows.map((p) => {
      const cat = p.categoryId ? cats.get(p.categoryId) : undefined;
      let specs: Record<string, unknown> = {};
      try { specs = JSON.parse(p.specsJson) as Record<string, unknown>; } catch { specs = {}; }
      let packaging: Record<string, unknown> = {};
      try { packaging = JSON.parse(p.packagingJson) as Record<string, unknown>; } catch { packaging = {}; }
      return {
        id: p.id, sku: p.sku, name_zh: p.nameZh, name_en: p.nameEn, desc_zh: p.descZh, desc_en: p.descEn,
        category: cat ? { id: cat.id, name: cat.name, name_en: cat.nameEn, default_packaging_model: cat.defaultPackagingModel } : null,
        unit: p.unit, hs_code: p.hsCode, moq: p.moq, specs,
        packaging_model: p.packagingModel, packaging: p.packagingModel === 'carton_pack' ? specForProduct(p) : packaging,
        packaging_verified: p.packagingVerified, active: p.active,
        images: imagesByProduct.get(p.id) ?? [], variants: variantsByProduct.get(p.id) ?? [],
        external_refs: refsByProduct.get(p.id) ?? [],
        cost_visible: costVisible, cost_tiers: costVisible ? (tiersByProduct.get(p.id) ?? []) : null,
        created_at: p.createdAt, updated_at: p.updatedAt,
      };
    });
    return c.json({
      items,
      count: items.length,
      limit,
      next_page_token: hasMore && pageRows.length > 0 ? Buffer.from(String(pageRows[pageRows.length - 1]!.id)).toString('base64url') : '',
      cost_visible: costVisible,
      generated_at: nowIso(),
    });
  });
}

