import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb, runMigrations, type AppDb, type SqliteHandle } from '../src/db/index.js';
import { seedContainers } from '../src/db/seed.js';
import { seedDemoData } from '../src/db/seed-demo.js';
import { seedRbac } from '../src/db/seed-rbac.js';
import { closePdfBrowser } from '../src/documents/pdf.js';

let db: AppDb;
let sqlite: SqliteHandle;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let salesCookie: string;
const createdFileIds: number[] = [];
const BUYER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 BuyerBrowser/126.0';

beforeAll(async () => {
  const opened = openDb(':memory:');
  db = opened.db;
  sqlite = opened.sqlite;
  runMigrations(db);
  seedContainers(db);
  seedDemoData(db);
  seedRbac(db);
  app = createApp(db);
  adminCookie = await login('admin@demo.local', 'admin123');
  salesCookie = await login('sales@demo.local', 'sales123');
});

afterAll(async () => {
  for (const id of createdFileIds) {
    await req(adminCookie, '/api/drive/files/' + id, { method: 'DELETE' });
    await req(adminCookie, '/api/drive/files/' + id + '/purge', { method: 'DELETE' });
  }
  await closePdfBrowser();
  sqlite.close();
});

async function login(email: string, password: string): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

function req(cookie: string | null, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (cookie) headers.Cookie = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
}

async function upload(cookie: string, space: string, name: string, content: string, type = 'text/plain', folderId?: number): Promise<Response> {
  const form = new FormData();
  form.set('space', space);
  if (folderId !== undefined) form.set('folderId', String(folderId));
  form.set('file', new File([content], name, { type }));
  return Promise.resolve(app.request('/api/drive/files', { method: 'POST', headers: { Cookie: cookie }, body: form }));
}

function publicGet(path: string, ua = BUYER_UA, extraHeaders: Record<string, string> = {}): Promise<Response> {
  return Promise.resolve(app.request(path, { headers: { 'User-Agent': ua, ...extraHeaders } }));
}

describe('企业云盘升级（目录 / 回收站 / ZIP / 预览）', () => {
  it('文件夹 CRUD、防环、文件夹回收站（子内容随父恢复与彻底清理）', async () => {
    expect((await req(adminCookie, '/api/drive/config')).status).toBe(200);
    const root = (await (await req(adminCookie, '/api/drive/folders', { method: 'POST', body: { space: 'public', name: '顶层目录' } })).json()) as { folder: { id: number; name: string } };
    expect(root.folder.name).toBe('顶层目录');
    const child = (await (await req(adminCookie, '/api/drive/folders', { method: 'POST', body: { space: 'public', name: '子目录', parentId: root.folder.id } })).json()) as { folder: { id: number } };
    const listRoot = (await (await req(adminCookie, '/api/drive/folders?space=public&parentId=root')).json()) as { folders: { id: number }[] };
    expect(listRoot.folders.some((f) => f.id === root.folder.id)).toBe(true);
    expect(listRoot.folders.some((f) => f.id === child.folder.id)).toBe(false);
    // 防环
    expect((await req(adminCookie, '/api/drive/folders/' + root.folder.id, { method: 'PUT', body: { parentId: root.folder.id } })).status).toBe(409);
    expect((await req(adminCookie, '/api/drive/folders/' + root.folder.id, { method: 'PUT', body: { parentId: child.folder.id } })).status).toBe(409);
    // 重命名
    const renamed = (await (await req(adminCookie, '/api/drive/folders/' + child.folder.id, { method: 'PUT', body: { name: '子目录-改' } })).json()) as { folder: { name: string } };
    expect(renamed.folder.name).toBe('子目录-改');
    // 文件夹内上传文件
    const up = await upload(adminCookie, 'public', '目录内文件.txt', 'inside folder', 'text/plain', child.folder.id);
    expect(up.status).toBe(201);
    const file = (await up.json()) as { file: { id: number; folderId: number } };
    createdFileIds.push(file.file.id);
    expect(file.file.folderId).toBe(child.folder.id);
    // 未进回收站不能彻底删除
    expect((await req(adminCookie, '/api/drive/folders/' + child.folder.id + '/purge', { method: 'DELETE' })).status).toBe(409);
    // 删除含文件的文件夹 → 软删除入回收站，子文件随父隐藏且不可下载/搜索
    expect((await req(adminCookie, '/api/drive/folders/' + child.folder.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/files/' + file.file.id + '/download')).status).toBe(404);
    const searchHidden = (await (await req(adminCookie, '/api/drive/files?space=public&search=' + encodeURIComponent('目录内文件'))).json()) as { files: unknown[] };
    expect(searchHidden.files).toEqual([]);
    const activeFolders = (await (await req(adminCookie, '/api/drive/folders?space=public&all=1')).json()) as { folders: { id: number }[] };
    expect(activeFolders.folders.some((f) => f.id === child.folder.id)).toBe(false);
    const trashFolders = (await (await req(adminCookie, '/api/drive/folders?space=public&trash=1')).json()) as { folders: { id: number }[] };
    expect(trashFolders.folders.some((f) => f.id === child.folder.id)).toBe(true);
    // 恢复后子文件回到原位并可下载
    expect((await req(adminCookie, '/api/drive/folders/' + child.folder.id + '/restore', { method: 'POST' })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/files/' + file.file.id + '/download')).status).toBe(200);
    // 再次删除并彻底删除含文件的文件夹 → 文件记录与磁盘文件一并清理
    expect((await req(adminCookie, '/api/drive/folders/' + child.folder.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/folders/' + child.folder.id + '/purge', { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/files/' + file.file.id + '/download')).status).toBe(404);
    // 清理空 root 文件夹
    expect((await req(adminCookie, '/api/drive/folders/' + root.folder.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/folders/' + root.folder.id + '/purge', { method: 'DELETE' })).status).toBe(200);
    // 销售无 manage
    expect((await req(salesCookie, '/api/drive/folders', { method: 'POST', body: { space: 'public', name: 'x' } })).status).toBe(403);
  });

  it('重命名、移动、软删回收站、恢复、彻底删除', async () => {
    const up = await upload(adminCookie, 'public', '回收测试.txt', 'trash me', 'text/plain');
    const file = (await up.json()) as { file: { id: number } };
    createdFileIds.push(file.file.id);
    expect((await req(adminCookie, '/api/drive/files/' + file.file.id, { method: 'PATCH', body: { name: '回收测试-改.txt' } })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/files/' + file.file.id, { method: 'DELETE' })).status).toBe(200);
    // 正常列表不可见，下载 404
    expect((await req(adminCookie, '/api/drive/files/' + file.file.id + '/download')).status).toBe(404);
    const trashRes = (await (await req(adminCookie, '/api/drive/files?space=public&trash=1')).json()) as { files: { id: number; name: string }[] };
    expect(trashRes.files.some((f) => f.id === file.file.id && f.name === '回收测试-改.txt')).toBe(true);
    // 未进回收站不能 purge
    const up2 = (await (await upload(adminCookie, 'public', '未删除.txt', 'live')).json()) as { file: { id: number } };
    createdFileIds.push(up2.file.id);
    expect((await req(adminCookie, '/api/drive/files/' + up2.file.id + '/purge', { method: 'DELETE' })).status).toBe(409);
    // 恢复
    expect((await req(adminCookie, '/api/drive/files/' + file.file.id + '/restore', { method: 'POST' })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/files/' + file.file.id + '/download')).status).toBe(200);
    // 再删并彻底删除
    expect((await req(adminCookie, '/api/drive/files/' + file.file.id, { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/files/' + file.file.id + '/purge', { method: 'DELETE' })).status).toBe(200);
    expect((await req(adminCookie, '/api/drive/files/' + file.file.id + '/download')).status).toBe(404);
  });

  it('在线预览仅对安全类型 inline；恶意网页/SVG/伪造图片被拒绝', async () => {
    const txt = (await (await upload(adminCookie, 'public', '预览.txt', 'hello preview', 'text/plain')).json()) as { file: { id: number } };
    createdFileIds.push(txt.file.id);
    const res = await req(adminCookie, '/api/drive/files/' + txt.file.id + '/preview');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('inline');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    // 网页 / SVG / 可执行文件 / 伪装类型：直接拒绝
    const html = await upload(adminCookie, 'public', '页面.html', '<script>1</script>', 'text/html');
    expect(html.status).toBe(400);
    expect(((await html.json()) as { error: string }).error).toBe('UNSAFE_FILE');
    const fakeTxtHtml = await upload(adminCookie, 'public', '伪装成文本.txt', '<!doctype html><script>alert(1)</script>', 'text/plain');
    expect(fakeTxtHtml.status).toBe(400);
    const svg = await upload(adminCookie, 'public', '图标.svg', '<svg onload="alert(1)"></svg>', 'image/svg+xml');
    expect(svg.status).toBe(400);
    const fakePng = await upload(adminCookie, 'public', '伪造.png', 'this is not png', 'image/png');
    expect(fakePng.status).toBe(400);
    expect(((await fakePng.json()) as { error: string }).error).toBe('FILE_TYPE_MISMATCH');
    // 未知二进制安全存储为附件，不 inline
    const bin = (await (await upload(adminCookie, 'public', '归档.bin', 'BINARYDATA', 'application/octet-stream')).json()) as { file: { id: number; mimeType: string } };
    createdFileIds.push(bin.file.id);
    expect(bin.file.mimeType).toBe('application/octet-stream');
    const res2 = await req(adminCookie, '/api/drive/files/' + bin.file.id + '/preview');
    expect(res2.status).toBe(200);
    expect(res2.headers.get('content-disposition')).toContain('attachment');
  });

  it('打包下载返回合法 ZIP；销售可下载公共 ZIP 但不能访问私有', async () => {
    const a = (await (await upload(adminCookie, 'public', '打包A.txt', 'AAA')).json()) as { file: { id: number } };
    const b = (await (await upload(adminCookie, 'public', '打包B.txt', 'BBB')).json()) as { file: { id: number } };
    createdFileIds.push(a.file.id, b.file.id);
    const zip = await req(salesCookie, '/api/drive/download-zip?space=public&ids=' + a.file.id + ',' + b.file.id);
    expect(zip.status).toBe(200);
    expect(zip.headers.get('content-type')).toContain('application/zip');
    const buf = Buffer.from(await zip.arrayBuffer());
    expect(buf[0]).toBe(0x50);
    expect(buf[1]).toBe(0x4b);
    expect(buf.includes(Buffer.from('打包A.txt', 'utf8'))).toBe(true);
    expect(buf.includes(Buffer.from('AAA'))).toBe(true);
    expect((await req(salesCookie, '/api/drive/download-zip?space=private')).status).toBe(403);
    expect((await req(adminCookie, '/api/drive/download-zip?space=private&ids=' + a.file.id)).status).toBe(404);
  });
});

describe('安全短链扩展（外部 URL / 云盘资产 / 规格书 / 分组 / 热度 / 二维码数据）', () => {
  it('分组 CRUD 与删除分组后链接变为未分组', async () => {
    const g = (await (await req(adminCookie, '/api/share-groups', { method: 'POST', body: { name: '春季展会', description: '展会客户' } })).json()) as { group: { id: number; name: string } };
    expect(g.group.name).toBe('春季展会');
    expect((await req(adminCookie, '/api/share-groups/' + g.group.id, { method: 'PUT', body: { name: '春季展会-改', description: 'x', sortOrder: 1 } })).status).toBe(200);
    const created = (await (await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'external_url', targetUrl: 'https://example.com/catalog', title: '目录', groupId: g.group.id } })).json()) as { shareLink: { id: number; groupId: number; heat: { level: string } } };
    expect(created.shareLink.groupId).toBe(g.group.id);
    expect(created.shareLink.heat.level).toBe('cold');
    expect((await req(adminCookie, '/api/share-groups/' + g.group.id, { method: 'DELETE' })).status).toBe(200);
    const list = (await (await req(adminCookie, '/api/share-links')).json()) as { shareLinks: { id: number; groupId: number | null }[] };
    expect(list.shareLinks.find((l) => l.id === created.shareLink.id)?.groupId).toBeNull();
    expect((await req(salesCookie, '/api/share-groups', { method: 'POST', body: { name: 'x' } })).status).toBe(403);
  });

  it('外部 URL：校验协议、短链 302 跳转、下载入口 302 并升级热度', async () => {
    expect((await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'external_url', targetUrl: 'javascript:alert(1)' } })).status).toBe(400);
    const created = (await (await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'external_url', targetUrl: 'https://example.com/landing', title: '落地页' } })).json()) as { shareLink: { id: number; token: string } };
    const res = await publicGet('/s/' + created.shareLink.token);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://example.com/landing');
    const dl = await publicGet('/s/' + created.shareLink.token + '/pdf');
    expect(dl.status).toBe(302);
    expect(dl.headers.get('location')).toBe('https://example.com/landing');
  });

  it('云盘公共资产：仅 public 未删除可分享，公开页与下载内容一致，下载受限随开关', async () => {
    const pub = (await (await upload(adminCookie, 'public', '画册.txt', 'PUBLIC BROCHURE', 'text/plain')).json()) as { file: { id: number } };
    const priv = (await (await upload(adminCookie, 'private', '成本.txt', 'TOP SECRET', 'text/plain')).json()) as { file: { id: number } };
    createdFileIds.push(pub.file.id, priv.file.id);
    expect((await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'drive_asset', docId: priv.file.id } })).status).toBe(404);
    const created = (await (await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'drive_asset', docId: pub.file.id, title: '产品画册' } })).json()) as { shareLink: { id: number; token: string } };
    const page = await publicGet('/s/' + created.shareLink.token);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('产品画册');
    expect(html).not.toContain('TOP SECRET');
    const dl = await publicGet('/s/' + created.shareLink.token + '/pdf');
    expect(dl.status).toBe(200);
    expect(await dl.text()).toBe('PUBLIC BROCHURE');
    // 关闭下载
    const noDl = (await (await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'drive_asset', docId: pub.file.id, allowDownload: false } })).json()) as { shareLink: { token: string } };
    expect((await publicGet('/s/' + noDl.shareLink.token + '/pdf')).status).toBe(403);
    // 私有文件不可作为候选
    const candidates = (await (await req(adminCookie, '/api/share-links/candidates')).json()) as { driveAssets: { id: number }[] };
    expect(candidates.driveAssets.some((a) => a.id === pub.file.id)).toBe(true);
    expect(candidates.driveAssets.some((a) => a.id === priv.file.id)).toBe(false);
  });

  it('产品规格书短链：冻结 HTML 不含成本、公开访问与 PDF 输出、热度自动升级', async () => {
    const products = (await (await req(adminCookie, '/api/products')).json()) as { products: { id: number; sku: string; nameZh: string; active: boolean }[] };
    const prod = products.products.find((p) => p.active);
    expect(prod).toBeTruthy();
    expect((await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'datasheet', productIds: [] } })).status).toBe(400);
    const created = (await (await req(adminCookie, '/api/share-links', { method: 'POST', body: { docType: 'datasheet', productIds: [prod!.id], language: 'zh', brand: 'neutral', paper: 'A4', title: '泵类规格书' } })).json()) as { shareLink: { id: number; token: string; heat: { level: string } } };
    expect(created.shareLink.heat.level).toBe('cold');
    const page = await publicGet('/s/' + created.shareLink.token);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('泵类规格书');
    expect(html).toContain(prod!.sku);
    expect(html).not.toContain('采购底价');
    expect(html).not.toContain('unitCost');
    // 3 个不同买家访问 → 热意向
    for (let i = 0; i < 3; i += 1) await publicGet('/s/' + created.shareLink.token, 'Mozilla/5.0 BuyerViewer' + i);
    const list = (await (await req(adminCookie, '/api/share-links')).json()) as { shareLinks: { id: number; heat: { level: string; score: number }; stats: { views: number; uniqueVisitors: number } }[] };
    const row = list.shareLinks.find((l) => l.id === created.shareLink.id)!;
    expect(row.stats.views).toBeGreaterThanOrEqual(3);
    expect(row.stats.uniqueVisitors).toBeGreaterThanOrEqual(3);
    expect(row.heat.level).toBe('hot');
    expect(row.heat.score).toBeGreaterThan(0);
    // PDF
    const pdf = await publicGet('/s/' + created.shareLink.token + '/pdf');
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toContain('application/pdf');
    const buf = Buffer.from(await pdf.arrayBuffer());
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 60_000);
});

