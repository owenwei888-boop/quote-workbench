import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { closePdfBrowser } from '../src/documents/pdf.js';
import { resetOpenApiRateLimits } from '../src/routes/openApi.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let importKey = '';
let exportKey = '';
let salesExportKey = '';
let folderId = 0;
let uploadedDriveFileId = 0;
const createdFileIds: number[] = [];
const createdProductIds: number[] = [];
const createdKeyIds: number[] = [];

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  resetOpenApiRateLimits();
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
});

afterAll(async () => {
  for (const id of createdProductIds) await req(adminCookie, '/api/products/' + id, { method: 'DELETE' });
  for (const id of createdFileIds) {
    await req(adminCookie, '/api/drive/files/' + id, { method: 'DELETE' });
    await req(adminCookie, '/api/drive/files/' + id + '/purge', { method: 'DELETE' });
  }
  await closePdfBrowser();
  sqlite.close();
});

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
function req(cookie: string | null, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(app.request(path, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
}
function openReq(key: string, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
  const headers: Record<string, string> = { Authorization: 'Bearer ' + key, ...(init.headers ?? {}) };
  let body: BodyInit | undefined;
  if (init.body instanceof FormData) body = init.body;
  else if (init.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(init.body); }
  return Promise.resolve(app.request('/api/v1' + path, { method: init.method ?? 'GET', headers, ...(body !== undefined ? { body } : {}) }));
}
async function createKey(name: string, profile: 'product_import_v1' | 'product_export_v1', ownerId?: number): Promise<{ id: number; plaintext: string }> {
  const res = await req(adminCookie, '/api/api-keys', { method: 'POST', body: { name, profile, ...(ownerId ? { ownerId } : {}) } });
  expect(res.status).toBe(201);
  const data = (await res.json()) as { apiKey: { id: number }; plaintext: string };
  createdKeyIds.push(data.apiKey.id);
  return { id: data.apiKey.id, plaintext: data.plaintext };
}

describe('第二批：API Key 与开放接口', () => {
  it('API Key 管理：创建 / 列表 / 轮换 / 吊销 / 权限拒绝', async () => {
    const salesCookie = await login('sales@demo.local', 'sales123');
    expect((await req(salesCookie, '/api/api-keys')).status).toBe(403);
    expect((await req(salesCookie, '/api/api-keys', { method: 'POST', body: { name: 'x', profile: 'product_import_v1' } })).status).toBe(403);

    const listed = (await (await req(adminCookie, '/api/api-keys')).json()) as { owners: { id: number; email: string }[] };
    const salesOwner = listed.owners.find((o) => o.email === 'sales@demo.local')!;
    expect(salesOwner).toBeTruthy();

    const imp = await createKey('测试导入 Key', 'product_import_v1');
    expect(imp.plaintext.startsWith('qw_live_')).toBe(true);
    const listAfter = (await (await req(adminCookie, '/api/api-keys')).json()) as { keys: { id: number; keyPrefix: string; ownerName: string; active: boolean }[] };
    const keyRow = listAfter.keys.find((k) => k.id === imp.id)!;
    expect(keyRow.active).toBe(true);
    expect(imp.plaintext.startsWith(keyRow.keyPrefix)).toBe(true);
    expect(JSON.stringify(listAfter)).not.toContain(imp.plaintext);

    // 轮换后旧 key 立即 401，新 key 可用
    expect((await openReq(imp.plaintext, '/products:import-references')).status).toBe(200);
    const rotated = await req(adminCookie, '/api/api-keys/' + imp.id + '/rotate', { method: 'POST' });
    expect(rotated.status).toBe(200);
    const newPlain = ((await rotated.json()) as { plaintext: string }).plaintext;
    expect(newPlain).not.toBe(imp.plaintext);
    expect((await openReq(imp.plaintext, '/products:import-references')).status).toBe(401);
    expect((await openReq(newPlain, '/products:import-references')).status).toBe(200);
    importKey = newPlain;

    // 吊销
    const temp = await createKey('待吊销 Key', 'product_import_v1');
    expect((await openReq(temp.plaintext, '/products:import-references')).status).toBe(200);
    expect((await req(adminCookie, '/api/api-keys/' + temp.id + '/revoke', { method: 'POST' })).status).toBe(200);
    expect((await openReq(temp.plaintext, '/products:import-references')).status).toBe(401);
    expect((await req(adminCookie, '/api/api-keys/' + temp.id + '/rotate', { method: 'POST' })).status).toBe(409);

    // 归属 sales 的导入 Key 因缺少 products.manage 被拒绝；导出 Key（若有 products.view）成本脱敏
    const salesImport = await createKey('销售导入 Key', 'product_import_v1', salesOwner.id);
    const denied = await openReq(salesImport.plaintext, '/products:import-references');
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    exportKey = (await createKey('测试导出 Key', 'product_export_v1')).plaintext;
    salesExportKey = (await createKey('销售导出 Key', 'product_export_v1', salesOwner.id)).plaintext;
  });

  it('Bearer 鉴权、拒绝 Cookie、Profile 隔离、上传目录与参考数据', async () => {
    // 仅 Cookie 不能调用开放接口
    const cookieOnly = await req(adminCookie, '/api/v1/products:export');
    expect(cookieOnly.status).toBe(401);
    const noBearer = await app.request('/api/v1/products:export', { headers: { Cookie: adminCookie } });
    expect(noBearer.status).toBe(401);
    expect(((await noBearer.json()) as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');

    // Profile 隔离
    expect((await openReq(importKey, '/products:export')).status).toBe(403);
    expect((await openReq(exportKey, '/products:import-references')).status).toBe(403);

    // 创建公共目录供上传
    const folderRes = await req(adminCookie, '/api/drive/folders', { method: 'POST', body: { space: 'public', name: 'API 产品图' } });
    expect(folderRes.status).toBe(201);
    folderId = ((await folderRes.json()) as { folder: { id: number } }).folder.id;
    const targets = (await (await openReq(importKey, '/drive-entries:upload-targets')).json()) as { entries: { id: number; path: string; parent_id: number | null }[] };
    const entry = targets.entries.find((e) => e.id === folderId);
    expect(entry?.path).toBe('/API 产品图');
    expect(entry?.parent_id).toBeNull();
    const children = (await (await openReq(importKey, '/drive-entries:upload-targets?parent_id=' + folderId)).json()) as { entries: unknown[] };
    expect(children.entries).toEqual([]);
    expect((await openReq(importKey, '/drive-entries:upload-targets?parent_id=abc')).status).toBe(400);

    const cat = await req(adminCookie, '/api/product-categories', { method: 'POST', body: { name: 'API测试品类', nameEn: 'API Category', defaultPackagingModel: 'carton_pack', specFields: [{ key: 'head', label: '扬程', unit: 'm' }] } });
    expect([200, 201]).toContain(cat.status);
    const refs = (await (await openReq(importKey, '/products:import-references')).json()) as { categories: { spec_fields: unknown[] }[]; suppliers: Record<string, unknown>[] };
    expect(refs.categories.length).toBeGreaterThan(0);
    expect(Array.isArray(refs.categories[0]?.spec_fields)).toBe(true);
    expect(refs.suppliers.length).toBeGreaterThan(0);
    expect(JSON.stringify(refs.suppliers[0])).not.toContain('contact');
  });

  it('上传图片：Idempotency-Key 重放 / 冲突 / 大小与类型校验', async () => {
    const magic = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('open-api-image')]);
    const makeForm = (bytes: Buffer, name = 'main.png') => { const f = new FormData(); f.set('file', new File([new Uint8Array(bytes)], name, { type: 'image/png' })); f.set('parent_id', String(folderId)); return f; };
    expect((await openReq(importKey, '/products:upload-image', { method: 'POST', body: makeForm(magic) })).status).toBe(400);
    const first = await openReq(importKey, '/products:upload-image', { method: 'POST', body: makeForm(magic), headers: { 'Idempotency-Key': 'upload-key-1' } });
    expect(first.status).toBe(201);
    const body1 = (await first.json()) as { asset_ref: string; drive_entry_id: number; operation_id: string; request_id?: string };
    expect(body1.asset_ref).toBe('asset:' + body1.drive_entry_id);
    expect(body1.operation_id.startsWith('op_')).toBe(true);
    uploadedDriveFileId = body1.drive_entry_id;
    createdFileIds.push(uploadedDriveFileId);
    // 重放：同一 key + 同载荷返回同一结果，不产生第二个文件
    const replay = await openReq(importKey, '/products:upload-image', { method: 'POST', body: makeForm(magic), headers: { 'Idempotency-Key': 'upload-key-1' } });
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(body1);
    const driveList = (await (await req(adminCookie, '/api/drive/files?space=public&folderId=' + folderId)).json()) as { files: unknown[] };
    expect(driveList.files).toHaveLength(1);
    // 同 key 不同载荷 → 409
    const other = Buffer.concat([magic, Buffer.from('changed')]);
    const conflict = await openReq(importKey, '/products:upload-image', { method: 'POST', body: makeForm(other), headers: { 'Idempotency-Key': 'upload-key-1' } });
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: { code: string } }).error.code).toBe('IDEMPOTENCY_CONFLICT');
    // 非图片内容 → 422
    const bad = await openReq(importKey, '/products:upload-image', { method: 'POST', body: makeForm(Buffer.from('not an image'), 'fake.png'), headers: { 'Idempotency-Key': 'upload-key-bad' } });
    expect(bad.status).toBe(422);
    // 未知字段 → 422
    const unknownForm = makeForm(magic); unknownForm.set('path', '/etc/passwd');
    expect((await openReq(importKey, '/products:upload-image', { method: 'POST', body: unknownForm, headers: { 'Idempotency-Key': 'upload-key-unknown' } })).status).toBe(422);
  });

  it('批量导入：dry_run 预检、部分成功、幂等重放、upsert 与任务查询分页', async () => {
    const items = [
      { external_id: 'ERP-001', sku: 'API-B2-001', name: { zh: 'API 导入产品', en: 'API Imported Product' }, specs: { head: '66m' }, packaging_model: 'carton_pack', carton_l_cm: 30, carton_w_cm: 20, carton_h_cm: 10, pcs_per_carton: 4, gross_weight_kg: 5, images: ['asset:' + uploadedDriveFileId] },
      { sku: 'API-B2-BAD', name_en: 'no chinese name' },
    ];
    const payload = { mode: 'create_only', dry_run: true, source_system: 'erp_main', items };
    const dry = await openReq(importKey, '/products:batch-import', { method: 'POST', body: payload, headers: { 'Idempotency-Key': 'batch-dry-1' } });
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as { status: string; dry_run: boolean; validated: number; created: number; failed: number; operation_id: string; batch_id: string };
    expect(dryBody.dry_run).toBe(true);
    expect(dryBody.validated).toBe(1);
    expect(dryBody.created).toBe(0);
    expect(dryBody.failed).toBe(1);
    expect(dryBody.status).toBe('partial_success');
    const prodBefore = (await (await req(adminCookie, '/api/products')).json()) as { products: { sku: string }[] };
    expect(prodBefore.products.some((p) => p.sku === 'API-B2-001')).toBe(false);

    const realPayload = { ...payload, dry_run: false };
    const real = await openReq(importKey, '/products:batch-import', { method: 'POST', body: realPayload, headers: { 'Idempotency-Key': 'batch-real-1' } });
    expect(real.status).toBe(200);
    const realBody = (await real.json()) as { status: string; created: number; failed: number; operation_id: string; batch_id: string; items: { row_no: number; status: string; product_id: number | null; sku: string }[] };
    expect(realBody.status).toBe('partial_success');
    expect(realBody.created).toBe(1);
    expect(realBody.failed).toBe(1);
    const createdItem = realBody.items.find((i) => i.sku === 'API-B2-001')!;
    expect(createdItem.status).toBe('succeeded');
    expect(createdItem.product_id).toBeGreaterThan(0);
    createdProductIds.push(createdItem.product_id!);
    // 幂等重放
    const replay = await openReq(importKey, '/products:batch-import', { method: 'POST', body: realPayload, headers: { 'Idempotency-Key': 'batch-real-1' } });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(realBody);
    const prodAfter = (await (await req(adminCookie, '/api/products')).json()) as { products: { id: number; sku: string; nameZh: string; specs: Record<string, string> }[] };
    const imported = prodAfter.products.filter((p) => p.sku === 'API-B2-001');
    expect(imported).toHaveLength(1);
    expect(imported[0]!.specs.head).toBe('66m');
    // 图库已关联
    const gallery = (await (await req(adminCookie, '/api/products/' + createdItem.product_id + '/images')).json()) as { images: { driveFileId: number }[] };
    expect(gallery.images.some((i) => i.driveFileId === uploadedDriveFileId)).toBe(true);

    // 任务查询与明细分页
    const op = await openReq(importKey, '/operations/' + realBody.operation_id);
    expect(op.status).toBe(200);
    const opBody = (await op.json()) as { status: string; summary: { created: number; failed: number } };
    expect(opBody.status).toBe('partial_success');
    expect(opBody.summary.created).toBe(1);
    const page1 = (await (await openReq(importKey, '/operations/' + realBody.operation_id + '/items?page_size=1&after_row=0')).json()) as { items: { row_no: number; sku: string }[]; has_more: boolean; next_after_row: number | null };
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]?.sku).toBe('API-B2-001');
    expect(page1.has_more).toBe(true);
    expect(page1.next_after_row).toBe(1);
    const page2 = (await (await openReq(importKey, '/operations/' + realBody.operation_id + '/items?page_size=1&after_row=1')).json()) as { items: { row_no: number }[]; has_more: boolean };
    expect(page2.items[0]?.row_no).toBe(2);
    expect(page2.has_more).toBe(false);
    // 其他 Key 无法读取该任务
    const otherImport = await createKey('另一个导入 Key', 'product_import_v1');
    expect((await openReq(otherImport.plaintext, '/operations/' + realBody.operation_id)).status).toBe(404);

    // upsert 按 external_id 更新
    const upsertPayload = { mode: 'upsert', source_system: 'erp_main', items: [{ external_id: 'ERP-001', sku: 'API-B2-001', name: { zh: 'API 导入产品-已更新', en: 'API Imported Product v2' }, packaging_model: 'carton_pack', carton_l_cm: 30, carton_w_cm: 20, carton_h_cm: 10, pcs_per_carton: 4, gross_weight_kg: 5 }] };
    const up = await openReq(importKey, '/products:batch-import', { method: 'POST', body: upsertPayload, headers: { 'Idempotency-Key': 'batch-upsert-1' } });
    expect(up.status).toBe(200);
    const upBody = (await up.json()) as { updated: number; created: number; operation_id: string; status: string };
    expect(upBody.updated).toBe(1);
    expect(upBody.created).toBe(0);
    expect(upBody.status).toBe('succeeded');
    const prodAfter2 = (await (await req(adminCookie, '/api/products')).json()) as { products: { id: number; nameZh: string }[] };
    expect(prodAfter2.products.find((p) => p.id === createdItem.product_id)?.nameZh).toBe('API 导入产品-已更新');
    // create_only 对已存在 SKU 报错
    const createAgain = await openReq(importKey, '/products:batch-import', { method: 'POST', body: { mode: 'create_only', items: [{ sku: 'API-B2-001', name_zh: '重复 SKU' }] }, headers: { 'Idempotency-Key': 'batch-create-again' } });
    const againBody = (await createAgain.json()) as { status: string; failed: number; items: { code: string }[] };
    expect(againBody.status).toBe('failed');
    expect(againBody.items[0]?.code).toBe('SKU_EXISTS');
  });

  it('全量导出：游标分页、成本脱敏、Profile 隔离与参数校验', async () => {
    const p1 = await openReq(exportKey, '/products:export?limit=2');
    expect(p1.status).toBe(200);
    const b1 = (await p1.json()) as { items: { id: number; sku: string; cost_visible: boolean; cost_tiers: unknown; external_refs: unknown[]; variants: unknown[]; images: unknown[] }[]; next_page_token: string; cost_visible: boolean };
    expect(b1.items).toHaveLength(2);
    expect(b1.next_page_token).not.toBe('');
    expect(b1.cost_visible).toBe(true);
    expect(Array.isArray(b1.items[0]?.cost_tiers)).toBe(true);
    const p2 = await openReq(exportKey, '/products:export?limit=2&page_token=' + encodeURIComponent(b1.next_page_token));
    expect(p2.status).toBe(200);
    const b2 = (await p2.json()) as { items: { id: number }[]; next_page_token: string };
    expect(b2.items.every((i) => i.id > b1.items[1]!.id)).toBe(true);
    // 拉完剩余页，同时找到导入的产品包含图库 / 外部编号 / 空变体
    const all = [...b1.items, ...b2.items];
    let token = b2.next_page_token;
    while (token) {
      const next = (await (await openReq(exportKey, '/products:export?limit=2&page_token=' + encodeURIComponent(token))).json()) as { items: (typeof b1.items)[number][]; next_page_token: string };
      all.push(...next.items);
      token = next.next_page_token;
    }
    const imported = all.find((p) => p.sku === 'API-B2-001')!;
    expect(imported).toBeTruthy();
    expect(imported.external_refs.length).toBe(1);
    expect(imported.images.length).toBe(1);
    expect(Array.isArray(imported.variants)).toBe(true);
    // 参数校验
    expect((await openReq(exportKey, '/products:export?limit=0')).status).toBe(400);
    expect((await openReq(exportKey, '/products:export?page_token=bad-token')).status).toBe(400);

    // 归属销售（无采购底价权限）→ 成本字段为 null；若销售无 products.view 则被 403 拒绝
    const salesRes = await openReq(salesExportKey, '/products:export?limit=5');
    if (salesRes.status === 200) {
      const sb = (await salesRes.json()) as { cost_visible: boolean; items: { cost_tiers: unknown }[] };
      if (!sb.cost_visible) expect(sb.items.every((i) => i.cost_tiers === null)).toBe(true);
    } else {
      expect(salesRes.status).toBe(403);
    }
  });

  it('限流：batch-import 每分钟 10 次，第 11 次返回 429 与限流响应头', async () => {
    const rlKey = await createKey('限流测试 Key', 'product_import_v1');
    let last: Response | null = null;
    for (let i = 0; i < 11; i += 1) {
      last = await openReq(rlKey.plaintext, '/products:batch-import', { method: 'POST', body: { items: [] }, headers: { 'Idempotency-Key': 'rl-' + i } });
      if (i === 0) {
        expect(last.headers.get('x-ratelimit-limit')).toBe('10');
        expect(last.headers.get('x-request-id')).toMatch(/^req_/);
      }
    }
    expect(last!.status).toBe(429);
    expect(last!.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(((await last!.json()) as { error: { code: string; request_id: string } }).error.code).toBe('RATE_LIMITED');
  });
});

