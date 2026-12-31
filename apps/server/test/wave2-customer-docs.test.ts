import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { roles, users } from '../src/db/schema.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { CUSTOMER_DOC_MAX_BYTES } from '../src/lib/upload-magic.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;
let outsiderCookie: string;
let tempDir = '';
const oldUploadDir = process.env.QW_UPLOAD_DIR;

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}
function req(cookie: string | null, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined && !(init.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const body = init.body instanceof FormData ? init.body : (init.body !== undefined ? JSON.stringify(init.body) : undefined);
  return Promise.resolve(app.request(path, { method: init.method ?? 'GET', headers, ...(body !== undefined ? { body } : {}) }));
}
async function json<T>(res: Response): Promise<T> { return (await res.json()) as T; }

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-customer-docs-'));
  process.env.QW_UPLOAD_DIR = tempDir;
  const opened = openDb(':memory:');
  db = opened.db; sqlite = opened.sqlite;
  runMigrations(db); seedContainers(db); seedDemoData(db); seedRbac(db);
  const now = new Date().toISOString();
  const selfRole = db.insert(roles).values({
    code: 'wave2_self_crm', name: '仅本人客户', description: 'test', dataScope: 'self',
    permissionsJson: JSON.stringify(['customers.view', 'customers.edit']), isSystem: false, createdAt: now, updatedAt: now,
  }).returning().get();
  db.insert(users).values({
    name: '范围外销售', email: 'outsider@test.local', passwordHash: hashPassword('outsider123'), role: 'sales', roleId: selfRole.id, departmentId: 1, active: true,
  }).run();
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
  outsiderCookie = await login('outsider@test.local', 'outsider123');
});
afterAll(() => {
  sqlite.close();
  if (oldUploadDir === undefined) delete process.env.QW_UPLOAD_DIR; else process.env.QW_UPLOAD_DIR = oldUploadDir;
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

describe('T-05 B1 客户专属私密文档', () => {
  it('授权 sales（无 drive.manage）可上传/列表/下载/改名/删除；响应零存储路径', async () => {
    const form = new FormData();
    form.append('file', new File([pngBytes], 'drawing.png', { type: 'image/png' }));
    form.append('note', '客户图纸 v1');
    const upload = await req(salesCookie, '/api/customers/1/private-docs', { method: 'POST', body: form });
    expect(upload.status, await upload.clone().text()).toBe(201);
    const uploadText = await upload.clone().text();
    expect(uploadText).not.toContain('storedName');
    const doc = (await json<{ document: { id: number; name: string; note: string; uploadedByName: string } }>(upload)).document;
    expect(doc).toMatchObject({ name: 'drawing.png', note: '客户图纸 v1' });
    expect(doc.uploadedByName).toBeTruthy();

    const list = await json<{ documents: Record<string, unknown>[] }>(await req(salesCookie, '/api/customers/1/private-docs'));
    expect(list.documents.find((d) => d.id === doc.id)).toMatchObject({ id: doc.id, name: 'drawing.png', note: '客户图纸 v1', mimeType: 'image/png' });
    expect(Object.keys(list.documents[0]!)).not.toContain('storedName');

    const download = await req(salesCookie, '/api/customers/1/private-docs/' + doc.id + '/download');
    expect(download.status).toBe(200);
    expect(download.headers.get('cache-control')).toContain('private');
    expect(download.headers.get('cache-control')).toContain('no-store');
    expect(download.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await download.arrayBuffer()).equals(pngBytes)).toBe(true);

    const rename = await req(salesCookie, '/api/customers/1/private-docs/' + doc.id, { method: 'PUT', body: { name: 'drawing-final.png', note: '已回签' } });
    expect(rename.status).toBe(200);
    const renamed = (await json<{ document: { name: string; note: string; uploadedByName: string } }>(rename)).document;
    expect(renamed).toMatchObject({ name: 'drawing-final.png', note: '已回签' });

    // 公开短链创建分支只接受 public 空间，customer 文件必须 404
    const share = await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'drive_asset', docId: doc.id } });
    expect([404, 400]).toContain(share.status);

    const del = await req(salesCookie, '/api/customers/1/private-docs/' + doc.id, { method: 'DELETE' });
    expect(del.status).toBe(200);
    const after = await json<{ documents: { id: number }[] }>(await req(salesCookie, '/api/customers/1/private-docs'));
    expect(after.documents.some((d) => d.id === doc.id)).toBe(false);
    expect((await req(salesCookie, '/api/customers/1/private-docs/' + doc.id + '/download')).status).toBe(404);
  });

  it('未登录 401、范围外 self-scope sales 403；伪造 MIME 与超 50MB 拒收', async () => {
    expect((await req(null, '/api/customers/1/private-docs')).status).toBe(401);
    expect((await req(outsiderCookie, '/api/customers/1/private-docs')).status).toBe(403);
    const outsiderForm = new FormData();
    outsiderForm.append('file', new File([pngBytes], 'x.png', { type: 'image/png' }));
    expect((await req(outsiderCookie, '/api/customers/1/private-docs', { method: 'POST', body: outsiderForm })).status).toBe(403);

    const fake = new FormData();
    fake.append('file', new File([Buffer.from('<script>alert(1)</script>')], 'fake.png', { type: 'image/png' }));
    const fakeRes = await req(salesCookie, '/api/customers/1/private-docs', { method: 'POST', body: fake });
    expect(fakeRes.status).toBe(400);

    const big = new FormData();
    big.append('file', new File([Buffer.alloc(CUSTOMER_DOC_MAX_BYTES + 1)], 'huge.pdf', { type: 'application/pdf' }));
    const bigRes = await req(salesCookie, '/api/customers/1/private-docs', { method: 'POST', body: big });
    expect(bigRes.status).toBe(400);
  });
});
