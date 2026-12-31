import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { zipSync } from 'fflate';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { customers, driveFiles, driveFolders, users, type DriveFileRow, type DriveFolderRow } from '../db/schema.js';
import { fail, nowIso, parseBody, parseId, requirePermission, type AppContext, type AppEnv } from '../lib/http.js';
import { writeAudit } from '../services/audit.js';
import { canAccessOwner } from '../services/rbac.js';

const UPLOAD_DIR = process.env.QW_UPLOAD_DIR?.trim()
  ? path.resolve(process.env.QW_UPLOAD_DIR.trim())
  : fileURLToPath(new URL('../../../../data/uploads', import.meta.url));
const MAX_UPLOAD_MB = Math.max(1, Math.min(1024, Number(process.env.QW_MAX_UPLOAD_MB ?? 200) || 200));
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
type Space = 'public' | 'private' | 'customer';

const folderSchema = z.object({
  space: z.enum(['public', 'private', 'customer']).optional().default('public'),
  customerId: z.number().int().positive().nullable().optional(),
  parentId: z.number().int().positive().nullable().optional(),
  name: z.string().trim().min(1, '文件夹名称必填').max(120),
});
const renameFileSchema = z.object({
  name: z.string().trim().min(1).max(180).optional(),
  folderId: z.number().int().positive().nullable().optional(),
});

function fileToJson(row: DriveFileRow, uploaderName: string) {
  return {
    id: row.id, space: row.space, customerId: row.customerId, folderId: row.folderId,
    name: row.name, mimeType: row.mimeType, sizeBytes: row.sizeBytes,
    uploadedByName: uploaderName, createdAt: row.createdAt, deletedAt: row.deletedAt,
  };
}
function folderToJson(row: DriveFolderRow) {
  return {
    id: row.id, space: row.space, customerId: row.customerId, parentId: row.parentId, name: row.name,
    createdAt: row.createdAt, deletedAt: row.deletedAt, deletedBy: row.deletedBy,
  };
}
function parseSpace(raw: string | undefined): Space | null {
  return raw === 'public' || raw === 'private' || raw === 'customer' ? raw : null;
}
function spacePerm(space: string): string {
  return space === 'public' ? 'drive.public' : 'drive.private';
}
function checkSpaceAccess(c: AppContext, db: AppDb, space: Space, customerId: number | null): Response | null {
  const perm = requirePermission(c, spacePerm(space));
  if (perm) return perm;
  if (space === 'customer') {
    if (customerId === null) return fail(c, 400, 'INVALID_ID', '客户专属文档需要指定 customerId');
    const customer = db.select({ ownerId: customers.ownerId }).from(customers).where(eq(customers.id, customerId)).get();
    if (!customer || !canAccessOwner(db, c.get('user'), customer.ownerId)) return fail(c, 404, 'NOT_FOUND', '客户不存在');
  }
  return null;
}
function rowSpaceAccess(c: AppContext, db: AppDb, row: DriveFileRow | DriveFolderRow): Response | null {
  return checkSpaceAccess(c, db, row.space, row.customerId);
}
function safeFolder(c: AppContext, db: AppDb, folderId: number | null, space: Space, customerId: number | null): { folder?: DriveFolderRow; response?: Response } {
  if (folderId === null) return {};
  const folder = db.select().from(driveFolders).where(eq(driveFolders.id, folderId)).get();
  if (!folder || folder.deletedAt || folder.space !== space || folder.customerId !== customerId) return { response: fail(c, 404, 'FOLDER_NOT_FOUND', '目标文件夹不存在') };
  return { folder };
}

/** 上传文件真实类型嗅探：拦截网页 / 脚本 / SVG / 可执行文件，并校验图片、PDF、视频、压缩包的 magic bytes。 */
export function sniffUploadMime(buf: Buffer, declaredRaw: string, filename: string): { mime: string } | { error: string; message: string } {
  const declared = (declaredRaw || '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (/\.(svg|shtml?|x?html?|mjs|cjs|js|php\d?|phtml|jsp|aspx?|exe|dll|com|bat|cmd|scr|ps1|vbs|vbe|sh|bash)$/i.test(filename)) {
    return { error: 'UNSAFE_FILE', message: '不支持上传网页、脚本、SVG 或可执行文件' };
  }
  if (
    declared === 'image/svg+xml' || declared === 'text/html' || declared === 'application/xhtml+xml' ||
    /javascript|ecmascript|x-msdownload|x-executable|x-sh|application\/x-httpd/i.test(declared)
  ) {
    return { error: 'UNSAFE_FILE', message: '不支持上传网页、脚本、SVG 或可执行文件' };
  }
  const b = buf;
  const at = (offset: number, text: string) => b.length >= offset + text.length && b.subarray(offset, offset + text.length).toString('latin1') === text;
  let detected = '';
  if (b.length >= 8 && b[0] === 0x89 && at(1, 'PNG\r\n\x1a\n')) detected = 'image/png';
  else if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) detected = 'image/jpeg';
  else if (at(0, 'GIF87a') || at(0, 'GIF89a')) detected = 'image/gif';
  else if (at(0, 'RIFF') && at(8, 'WEBP')) detected = 'image/webp';
  else if (at(0, '%PDF-')) detected = 'application/pdf';
  else if (at(0, 'PK\x03\x04') || at(0, 'PK\x05\x06')) detected = 'application/zip';
  else if (b.length >= 12 && at(4, 'ftyp')) detected = 'video/mp4';
  else if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) detected = 'video/webm';
  else if (at(0, 'MZ') || (b.length >= 4 && b[0] === 0x7f && at(1, 'ELF')) || (b.length >= 4 && (at(0, '\xfe\xed\xfa\xce') || at(0, '\xcf\xfa\xed\xfe')))) {
    return { error: 'UNSAFE_FILE', message: '不支持上传可执行程序' };
  }
  const head = b.subarray(0, Math.min(b.length, 4096)).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (/^(<!doctype html|<html|<svg|<script|<\?php|<%|#!)|<script[\s>]|<svg[\s>]/i.test(head)) {
    return { error: 'UNSAFE_FILE', message: '文件内容疑似网页、脚本或 SVG，已拒绝上传' };
  }
  const familyOf = (mime: string): string => {
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime === 'application/pdf') return 'pdf';
    if (mime === 'application/zip') return 'zip';
    return '';
  };
  const declaredFamily = familyOf(declared);
  const detectedFamily = familyOf(detected);
  if (declaredFamily && detectedFamily !== declaredFamily) {
    return { error: 'FILE_TYPE_MISMATCH', message: '文件内容与声明的类型不一致，请检查文件是否损坏或改过后缀' };
  }
  if (detected) return { mime: detected };
  if (declaredFamily) return { mime: declared };
  if (!b.includes(0) && (declared === '' || declared === 'text/plain' || declared === 'text/csv' || declared === 'application/json')) {
    return { mime: declared === '' ? 'text/plain' : declared };
  }
  if (/^(application\/(zip|msword|vnd\.|octet-stream)|audio\/|video\/)/.test(declared)) return { mime: declared };
  return { mime: 'application/octet-stream' };
}

function folderTree(db: AppDb): DriveFolderRow[] {
  return db.select().from(driveFolders).all();
}

function activeFolderIds(db: AppDb, space: Space, customerId: number | null): Set<number> {
  const rows = folderTree(db).filter((f) => f.space === space && f.customerId === customerId);
  const map = new Map(rows.map((f) => [f.id, f]));
  const cache = new Map<number, boolean>();
  const active = (id: number, guard = 0): boolean => {
    if (cache.has(id)) return cache.get(id)!;
    const row = map.get(id);
    let ok = false;
    if (row && !row.deletedAt && guard < 1000) ok = row.parentId === null ? true : active(row.parentId, guard + 1);
    cache.set(id, ok);
    return ok;
  };
  const ids = new Set<number>();
  for (const row of rows) if (active(row.id)) ids.add(row.id);
  return ids;
}
function isDescendantFolder(db: AppDb, folderId: number, possibleAncestorId: number): boolean {
  const all = db.select({ id: driveFolders.id, parentId: driveFolders.parentId }).from(driveFolders).all();
  const map = new Map(all.map((f) => [f.id, f.parentId]));
  let cur: number | null | undefined = folderId;
  let guard = 0;
  while (cur !== null && cur !== undefined && guard < 1000) {
    if (cur === possibleAncestorId) return true;
    cur = map.get(cur) ?? null;
    guard += 1;
  }
  return false;
}

export function registerDriveRoutes(app: Hono<AppEnv>, db: AppDb): void {
  app.get('/api/drive/config', (c) => c.json({ maxUploadMB: MAX_UPLOAD_MB }));

  app.get('/api/drive/folders', (c) => {
    const space = parseSpace(c.req.query('space') ?? 'public');
    if (!space) return fail(c, 400, 'INVALID_SPACE', '空间类型不合法');
    const customerId = c.req.query('customerId') ? parseId(c.req.query('customerId')!) : null;
    const access = checkSpaceAccess(c, db, space, customerId);
    if (access) return access;
    const parentRaw = c.req.query('parentId');
    const spaceWhere = and(
      eq(driveFolders.space, space),
      customerId === null ? isNull(driveFolders.customerId) : eq(driveFolders.customerId, customerId),
    );
    if (c.req.query('trash') === '1') {
      const trashRows = db.select().from(driveFolders)
        .where(and(spaceWhere, isNotNull(driveFolders.deletedAt)))
        .orderBy(desc(driveFolders.deletedAt), desc(driveFolders.id)).all();
      return c.json({ folders: trashRows.map(folderToJson) });
    }
    if (c.req.query('all') === '1') {
      const allRows = db.select().from(driveFolders)
        .where(and(spaceWhere, isNull(driveFolders.deletedAt)))
        .orderBy(asc(driveFolders.name), asc(driveFolders.id)).all();
      return c.json({ folders: allRows.map(folderToJson) });
    }
    const parentId = !parentRaw || parentRaw === 'root' ? null : parseId(parentRaw);
    if (parentRaw && parentRaw !== 'root' && parentId === null) return fail(c, 400, 'INVALID_ID', '文件夹 ID 不合法');
    const rows = db.select().from(driveFolders)
      .where(and(
        spaceWhere,
        isNull(driveFolders.deletedAt),
        parentId === null ? isNull(driveFolders.parentId) : eq(driveFolders.parentId, parentId),
      ))
      .orderBy(asc(driveFolders.name), asc(driveFolders.id)).all();
    return c.json({ folders: rows.map(folderToJson) });
  });

  app.post('/api/drive/folders', async (c) => {
    const parsed = await parseBody(c, folderSchema);
    if (!parsed.ok) return parsed.response;
    const data = parsed.data;
    const access = checkSpaceAccess(c, db, data.space, data.customerId ?? null);
    if (access) return access;
    if (requirePermission(c, 'drive.manage')) return fail(c, 403, 'FORBIDDEN', '没有执行该操作的权限（drive.manage）');
    const folderCheck = safeFolder(c, db, data.parentId ?? null, data.space, data.customerId ?? null);
    if (folderCheck.response) return folderCheck.response;
    const now = nowIso();
    const row = db.insert(driveFolders).values({
      space: data.space, customerId: data.customerId ?? null, parentId: data.parentId ?? null, name: data.name,
      createdBy: c.get('user').id, createdAt: now, updatedAt: now,
    }).returning().get();
    writeAudit(db, c.get('user').id, 'DRIVE_FOLDER_CREATE', 'drive_folder', row.id, { name: row.name, space: row.space, parentId: row.parentId });
    return c.json({ folder: folderToJson(row) }, 201);
  });

  app.put('/api/drive/folders/:id', async (c) => {
    const forbidden = requirePermission(c, 'drive.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '文件夹 ID 不合法');
    const existing = db.select().from(driveFolders).where(eq(driveFolders.id, id)).get();
    if (!existing || existing.deletedAt) return fail(c, 404, 'NOT_FOUND', '文件夹不存在');
    const access = rowSpaceAccess(c, db, existing);
    if (access) return access;
    const parsed = await parseBody(c, z.object({ name: z.string().trim().min(1).max(120).optional(), parentId: z.number().int().positive().nullable().optional() }));
    if (!parsed.ok) return parsed.response;
    const nextParent = parsed.data.parentId !== undefined ? parsed.data.parentId : existing.parentId;
    if (nextParent === id) return fail(c, 409, 'FOLDER_CYCLE', '不能把文件夹移动到自身下');
    if (nextParent !== null) {
      const check = safeFolder(c, db, nextParent, existing.space, existing.customerId);
      if (check.response) return check.response;
      if (isDescendantFolder(db, nextParent, id)) return fail(c, 409, 'FOLDER_CYCLE', '不能把文件夹移动到自己的子文件夹下');
    }
    const updated = db.update(driveFolders).set({ name: parsed.data.name ?? existing.name, parentId: nextParent, updatedAt: nowIso() }).where(eq(driveFolders.id, id)).returning().get();
    writeAudit(db, c.get('user').id, 'DRIVE_FOLDER_UPDATE', 'drive_folder', id, { name: updated.name, parentId: updated.parentId });
    return c.json({ folder: folderToJson(updated) });
  });

  app.delete('/api/drive/folders/:id', (c) => {
    const forbidden = requirePermission(c, 'drive.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '文件夹 ID 不合法');
    const existing = db.select().from(driveFolders).where(eq(driveFolders.id, id)).get();
    if (!existing || existing.deletedAt) return fail(c, 404, 'NOT_FOUND', '文件夹不存在');
    const access = rowSpaceAccess(c, db, existing);
    if (access) return access;
    // 软删除：整棵子树随父文件夹隐藏，恢复父文件夹即可还原内部结构；彻底删除时再物理清理。
    db.update(driveFolders).set({ deletedAt: nowIso(), deletedBy: c.get('user').id, updatedAt: nowIso() }).where(eq(driveFolders.id, id)).run();
    writeAudit(db, c.get('user').id, 'DRIVE_FOLDER_DELETE', 'drive_folder', id, { name: existing.name, space: existing.space });
    return c.json({ ok: true, trashed: true });
  });

  app.post('/api/drive/folders/:id/restore', (c) => {
    const forbidden = requirePermission(c, 'drive.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '文件夹 ID 不合法');
    const existing = db.select().from(driveFolders).where(eq(driveFolders.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '文件夹不存在');
    const access = rowSpaceAccess(c, db, existing);
    if (access) return access;
    if (!existing.deletedAt) return fail(c, 409, 'NOT_DELETED', '文件夹不在回收站');
    let parentId = existing.parentId;
    if (parentId !== null) {
      const parent = db.select().from(driveFolders).where(eq(driveFolders.id, parentId)).get();
      if (!parent || parent.deletedAt) parentId = null;
    }
    const updated = db.update(driveFolders)
      .set({ parentId, deletedAt: null, deletedBy: null, updatedAt: nowIso() })
      .where(eq(driveFolders.id, id)).returning().get();
    writeAudit(db, c.get('user').id, 'DRIVE_FOLDER_RESTORE', 'drive_folder', id, { name: existing.name, parentId });
    return c.json({ folder: folderToJson(updated) });
  });

  app.delete('/api/drive/folders/:id/purge', (c) => {
    const forbidden = requirePermission(c, 'drive.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '文件夹 ID 不合法');
    const existing = db.select().from(driveFolders).where(eq(driveFolders.id, id)).get();
    if (!existing) return fail(c, 404, 'NOT_FOUND', '文件夹不存在');
    const access = rowSpaceAccess(c, db, existing);
    if (access) return access;
    if (!existing.deletedAt) return fail(c, 409, 'NOT_DELETED', '请先将文件夹移入回收站再彻底删除');
    const allFolders = db.select({ id: driveFolders.id, parentId: driveFolders.parentId }).from(driveFolders).all();
    const subtree = new Set<number>([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of allFolders) {
        if (f.parentId !== null && subtree.has(f.parentId) && !subtree.has(f.id)) {
          subtree.add(f.id);
          grew = true;
        }
      }
    }
    const ids = [...subtree];
    const files = db.select().from(driveFiles).where(inArray(driveFiles.folderId, ids)).all();
    db.transaction((tx) => {
      tx.delete(driveFiles).where(inArray(driveFiles.folderId, ids)).run();
      tx.delete(driveFolders).where(inArray(driveFolders.id, ids)).run();
    });
    for (const file of files) {
      try { fs.unlinkSync(path.join(UPLOAD_DIR, file.storedName)); } catch { /* ignore */ }
    }
    writeAudit(db, c.get('user').id, 'DRIVE_FOLDER_PURGE', 'drive_folder', id, { name: existing.name, folderCount: ids.length, fileCount: files.length });
    return c.json({ ok: true, deletedFiles: files.length });
  });

  app.get('/api/drive/files', (c) => {
    const space = parseSpace(c.req.query('space') ?? 'public');
    if (!space) return fail(c, 400, 'INVALID_SPACE', '空间类型不合法');
    const customerId = c.req.query('customerId') ? parseId(c.req.query('customerId')!) : null;
    const access = checkSpaceAccess(c, db, space, customerId);
    if (access) return access;
    const trash = c.req.query('trash') === '1';
    const folderRaw = c.req.query('folderId');
    const folderId = !folderRaw || folderRaw === 'root' ? null : parseId(folderRaw);
    if (folderRaw && folderRaw !== 'root' && folderId === null) return fail(c, 400, 'INVALID_ID', '文件夹 ID 不合法');
    if (!trash && folderId !== null) {
      const folderCheck = safeFolder(c, db, folderId, space, customerId);
      if (folderCheck.response) return folderCheck.response;
    }
    const keyword = (c.req.query('search') ?? '').trim().toLowerCase();
    const activeFolders = activeFolderIds(db, space, customerId);
    const rows = db.select().from(driveFiles).where(eq(driveFiles.space, space)).orderBy(desc(driveFiles.createdAt), desc(driveFiles.id)).all().filter((row) => {
      if (space === 'customer' && row.customerId !== customerId) return false;
      if (trash ? !row.deletedAt : Boolean(row.deletedAt)) return false;
      if (!trash && row.folderId !== null && !activeFolders.has(row.folderId)) return false;
      if (!trash && folderRaw && (row.folderId ?? null) !== folderId) return false;
      if (keyword && !row.name.toLowerCase().includes(keyword)) return false;
      return true;
    });
    const userRows = db.select({ id: users.id, name: users.name }).from(users).all();
    const nameMap = new Map(userRows.map((u) => [u.id, u.name]));
    return c.json({ files: rows.map((row) => fileToJson(row, row.uploadedBy !== null ? (nameMap.get(row.uploadedBy) ?? '未知用户') : '系统')), maxUploadMB: MAX_UPLOAD_MB });
  });

  app.post('/api/drive/files', async (c) => {
    const forbidden = requirePermission(c, 'drive.manage');
    if (forbidden) return forbidden;
    let body: Record<string, unknown>;
    try { body = await c.req.parseBody(); } catch { return fail(c, 400, 'INVALID_FORM', '上传表单解析失败'); }
    const space = parseSpace(String(body.space ?? 'public'));
    if (!space) return fail(c, 400, 'INVALID_SPACE', '空间类型不合法');
    const customerId = space === 'customer' ? parseId(String(body.customerId ?? '')) : null;
    const access = checkSpaceAccess(c, db, space, customerId);
    if (access) return access;
    const rawFile = body.file;
    if (!rawFile || typeof rawFile === 'string' || Array.isArray(rawFile) || typeof (rawFile as { arrayBuffer?: unknown }).arrayBuffer !== 'function') return fail(c, 400, 'NO_FILE', '请选择要上传的文件');
    const file = rawFile as File;
    if (file.size <= 0) return fail(c, 400, 'EMPTY_FILE', '不能上传空文件');
    if (file.size > MAX_UPLOAD_BYTES) return fail(c, 400, 'FILE_TOO_LARGE', '单个文件不能超过 ' + MAX_UPLOAD_MB + 'MB');
    const folderRaw = body.folderId === undefined || body.folderId === '' || body.folderId === 'root' ? null : parseId(String(body.folderId));
    const folderCheck = safeFolder(c, db, folderRaw, space, customerId);
    if (folderCheck.response) return folderCheck.response;
    const originalName = (file.name || 'file').replace(/[\\/:*?"<>|]/g, '_').slice(0, 180);
    const buffer = Buffer.from(await file.arrayBuffer());
    const sniffed = sniffUploadMime(buffer, file.type, originalName);
    if ('error' in sniffed) return fail(c, 400, sniffed.error, sniffed.message);
    const ext = path.extname(originalName).replace(/[^A-Za-z0-9.]/g, '').slice(0, 12);
    const storedName = randomUUID() + ext;
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    fs.writeFileSync(path.join(UPLOAD_DIR, storedName), buffer);
    const user = c.get('user');
    const inserted = db.insert(driveFiles).values({
      space, customerId, folderId: folderRaw, name: originalName, storedName, mimeType: sniffed.mime,
      sizeBytes: file.size, uploadedBy: user.id, createdAt: nowIso(),
    }).returning().get();
    writeAudit(db, user.id, 'DRIVE_UPLOAD', 'drive_file', inserted.id, { name: inserted.name, space, customerId, folderId: folderRaw, sizeBytes: inserted.sizeBytes });
    return c.json({ file: fileToJson(inserted, user.name) }, 201);
  });

  app.patch('/api/drive/files/:id', async (c) => {
    const forbidden = requirePermission(c, 'drive.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '文件 ID 不合法');
    const row = db.select().from(driveFiles).where(eq(driveFiles.id, id)).get();
    if (!row || row.deletedAt) return fail(c, 404, 'NOT_FOUND', '文件不存在');
    if (row.folderId !== null && !activeFolderIds(db, row.space, row.customerId).has(row.folderId)) return fail(c, 404, 'NOT_FOUND', '文件不存在');
    const access = rowSpaceAccess(c, db, row);
    if (access) return access;
    const parsed = await parseBody(c, renameFileSchema);
    if (!parsed.ok) return parsed.response;
    const nextFolder = parsed.data.folderId !== undefined ? parsed.data.folderId : row.folderId;
    const folderCheck = safeFolder(c, db, nextFolder, row.space, row.customerId);
    if (folderCheck.response) return folderCheck.response;
    const updated = db.update(driveFiles).set({ name: parsed.data.name ?? row.name, folderId: nextFolder }).where(eq(driveFiles.id, id)).returning().get();
    writeAudit(db, c.get('user').id, 'DRIVE_FILE_UPDATE', 'drive_file', id, { name: updated.name, folderId: updated.folderId });
    return c.json({ file: fileToJson(updated, c.get('user').name) });
  });

  function serveFile(c: AppContext, inline: boolean) {
    const id = parseId(c.req.param('id') ?? '');
    if (id === null) return fail(c, 400, 'INVALID_ID', '文件 ID 不合法');
    const row = db.select().from(driveFiles).where(eq(driveFiles.id, id)).get();
    if (!row || row.deletedAt) return fail(c, 404, 'NOT_FOUND', '文件不存在');
    if (row.folderId !== null && !activeFolderIds(db, row.space, row.customerId).has(row.folderId)) return fail(c, 404, 'NOT_FOUND', '文件不存在');
    const access = rowSpaceAccess(c, db, row);
    if (access) return access;
    const filePath = path.join(UPLOAD_DIR, row.storedName);
    if (!fs.existsSync(filePath)) return fail(c, 404, 'FILE_MISSING', '文件已不在存储中');
    const safeInline = inline && /^(image\/(png|jpeg|webp|gif)|video\/(mp4|webm)|application\/pdf|text\/plain)$/i.test(row.mimeType);
    const asciiName = 'file-' + row.id + (path.extname(row.storedName) || '');
    c.header('Content-Type', row.mimeType || 'application/octet-stream');
    c.header('Content-Disposition', (safeInline ? 'inline' : 'attachment') + '; filename="' + asciiName + '"; filename*=UTF-8\'\'' + encodeURIComponent(row.name));
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'no-store');
    return c.body(new Uint8Array(fs.readFileSync(filePath)), 200);
  }
  app.get('/api/drive/files/:id/download', (c) => serveFile(c, false));
  app.get('/api/drive/files/:id/preview', (c) => serveFile(c, true));

  app.delete('/api/drive/files/:id', (c) => {
    const forbidden = requirePermission(c, 'drive.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '文件 ID 不合法');
    const row = db.select().from(driveFiles).where(eq(driveFiles.id, id)).get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '文件不存在');
    if (!row.deletedAt && row.folderId !== null && !activeFolderIds(db, row.space, row.customerId).has(row.folderId)) return fail(c, 404, 'NOT_FOUND', '文件不存在');
    const access = rowSpaceAccess(c, db, row);
    if (access) return access;
    if (row.deletedAt) return fail(c, 409, 'ALREADY_DELETED', '文件已在回收站');
    db.update(driveFiles).set({ deletedAt: nowIso(), deletedBy: c.get('user').id }).where(eq(driveFiles.id, id)).run();
    writeAudit(db, c.get('user').id, 'DRIVE_DELETE', 'drive_file', id, { name: row.name, space: row.space });
    return c.json({ ok: true, trashed: true });
  });

  app.post('/api/drive/files/:id/restore', (c) => {
    const forbidden = requirePermission(c, 'drive.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '文件 ID 不合法');
    const row = db.select().from(driveFiles).where(eq(driveFiles.id, id)).get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '文件不存在');
    const access = rowSpaceAccess(c, db, row);
    if (access) return access;
    if (!row.deletedAt) return fail(c, 409, 'NOT_DELETED', '文件不在回收站');
    let folderId = row.folderId;
    if (folderId !== null) {
      const folder = db.select({ id: driveFolders.id, deletedAt: driveFolders.deletedAt }).from(driveFolders).where(eq(driveFolders.id, folderId)).get();
      if (!folder || folder.deletedAt) folderId = null;
    }
    const updated = db.update(driveFiles).set({ deletedAt: null, deletedBy: null, folderId }).where(eq(driveFiles.id, id)).returning().get();
    writeAudit(db, c.get('user').id, 'DRIVE_RESTORE', 'drive_file', id, { name: row.name });
    return c.json({ file: fileToJson(updated, c.get('user').name) });
  });

  app.delete('/api/drive/files/:id/purge', (c) => {
    const forbidden = requirePermission(c, 'drive.manage');
    if (forbidden) return forbidden;
    const id = parseId(c.req.param('id'));
    if (id === null) return fail(c, 400, 'INVALID_ID', '文件 ID 不合法');
    const row = db.select().from(driveFiles).where(eq(driveFiles.id, id)).get();
    if (!row) return fail(c, 404, 'NOT_FOUND', '文件不存在');
    const access = rowSpaceAccess(c, db, row);
    if (access) return access;
    if (!row.deletedAt) return fail(c, 409, 'NOT_DELETED', '请先将文件移入回收站再彻底删除');
    db.delete(driveFiles).where(eq(driveFiles.id, id)).run();
    try { fs.unlinkSync(path.join(UPLOAD_DIR, row.storedName)); } catch { /* ignore */ }
    writeAudit(db, c.get('user').id, 'DRIVE_PURGE', 'drive_file', id, { name: row.name, space: row.space });
    return c.json({ ok: true });
  });

  app.get('/api/drive/download-zip', (c) => {
    const space = parseSpace(c.req.query('space') ?? 'public');
    if (!space) return fail(c, 400, 'INVALID_SPACE', '空间类型不合法');
    const customerId = space === 'customer' ? parseId(c.req.query('customerId') ?? '') : null;
    const access = checkSpaceAccess(c, db, space, customerId);
    if (access) return access;
    const idsParam = (c.req.query('ids') ?? '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
    const folderRaw = c.req.query('folderId');
    const activeFolders = activeFolderIds(db, space, customerId);
    let rows: DriveFileRow[];
    if (idsParam.length > 0) {
      rows = db.select().from(driveFiles).where(inArray(driveFiles.id, idsParam)).all().filter((row) =>
        row.space === space && !row.deletedAt && (space !== 'customer' || row.customerId === customerId) &&
        (row.folderId === null || activeFolders.has(row.folderId)),
      );
    } else {
      const folderId = !folderRaw || folderRaw === 'root' ? null : parseId(folderRaw);
      if (folderRaw && folderRaw !== 'root' && folderId === null) return fail(c, 400, 'INVALID_ID', '文件夹 ID 不合法');
      if (folderId !== null) {
        const folderCheck = safeFolder(c, db, folderId, space, customerId);
        if (folderCheck.response) return folderCheck.response;
      }
      rows = db.select().from(driveFiles).where(and(eq(driveFiles.space, space), isNull(driveFiles.deletedAt))).orderBy(asc(driveFiles.id)).all().filter((row) => {
        if (space === 'customer' && row.customerId !== customerId) return false;
        if ((row.folderId ?? null) !== folderId) return false;
        if (row.folderId !== null && !activeFolders.has(row.folderId)) return false;
        return true;
      });
    }
    if (rows.length === 0) return fail(c, 404, 'NO_FILES', '没有可打包的文件');
    const entries: Record<string, Uint8Array> = {};
    for (const row of rows) {
      const filePath = path.join(UPLOAD_DIR, row.storedName);
      if (!fs.existsSync(filePath)) continue;
      let name = row.name.replace(/[\\/:*?"<>|]/g, '_') || ('file-' + row.id);
      if (entries[name]) name = row.id + '_' + name;
      entries[name] = new Uint8Array(fs.readFileSync(filePath));
    }
    if (Object.keys(entries).length === 0) return fail(c, 404, 'FILE_MISSING', '文件已不在存储中');
    const zip = zipSync(entries, { level: 0 });
    c.header('Content-Type', 'application/zip');
    c.header('Content-Disposition', 'attachment; filename="drive-' + new Date().toISOString().slice(0, 10) + '.zip"');
    c.header('Cache-Control', 'no-store');
    return c.body(new Uint8Array(zip), 200);
  });
}

