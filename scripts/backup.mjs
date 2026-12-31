#!/usr/bin/env node
/**
 * 定时备份报价工作台：SQLite 在线一致性备份 + uploads 打包，保留最近 N 份。
 * 环境变量：QW_DB_PATH、QW_UPLOAD_DIR、QW_BACKUP_DIR、QW_BACKUP_KEEP（默认 14）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const DB_PATH = path.resolve(process.env.QW_DB_PATH || '/srv/quote-workbench/data/app.db');
const UPLOAD_DIR = path.resolve(process.env.QW_UPLOAD_DIR || '/srv/quote-workbench/data/uploads');
const BACKUP_DIR = path.resolve(process.env.QW_BACKUP_DIR || '/srv/backups/quote-workbench');
const KEEP = Math.max(1, Math.min(365, Number(process.env.QW_BACKUP_KEEP || 14) || 14));
const TIMEZONE = process.env.QW_TIMEZONE?.trim() || 'Asia/Shanghai';

function stampNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
  return get('year') + get('month') + get('day') + '-' + get('hour') + get('minute') + get('second');
}

async function main() {
  if (!fs.existsSync(DB_PATH)) throw new Error('数据库文件不存在：' + DB_PATH);
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = stampNow();
  const tmpDir = path.join(BACKUP_DIR, '.tmp-' + stamp);
  const finalDir = path.join(BACKUP_DIR, 'backup-' + stamp);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const existingBackups = fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^backup-\d{8}-\d{6}$/.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse();
    const prevUploads = existingBackups.length > 0 ? path.join(BACKUP_DIR, existingBackups[0], 'uploads') : null;
    const dbDest = path.join(tmpDir, 'app.db');
    const db = new Database(DB_PATH);
    try {
      await db.backup(dbDest);
      const check = db.prepare('PRAGMA integrity_check').get();
      if (!check || check.integrity_check !== 'ok') throw new Error('数据库完整性检查失败');
    } finally {
      db.close();
    }
    // 上传文件采用硬链接增量快照：未变化文件与上一份备份共享 inode，不重复占用磁盘。
    const uploadsDest = path.join(tmpDir, 'uploads');
    fs.mkdirSync(uploadsDest, { recursive: true });
    let uploadsFiles = 0;
    let uploadsBytes = 0;
    let uploadsHardlinked = 0;
    let uploadsNewBytes = 0;
    const walk = (relDir) => {
      const srcDir = path.join(UPLOAD_DIR, relDir);
      const dstDir = path.join(uploadsDest, relDir);
      fs.mkdirSync(dstDir, { recursive: true });
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        const rel = path.join(relDir, entry.name);
        const src = path.join(UPLOAD_DIR, rel);
        const dst = path.join(uploadsDest, rel);
        if (entry.isDirectory()) { walk(rel); continue; }
        if (!entry.isFile()) continue;
        const srcStat = fs.statSync(src);
        uploadsFiles += 1;
        uploadsBytes += srcStat.size;
        let linked = false;
        if (prevUploads && fs.existsSync(prevUploads)) {
          const prev = path.join(prevUploads, rel);
          try {
            const prevStat = fs.statSync(prev);
            if (prevStat.isFile() && prevStat.size === srcStat.size && Math.abs(prevStat.mtimeMs - srcStat.mtimeMs) < 2000) {
              fs.linkSync(prev, dst);
              linked = true;
              uploadsHardlinked += 1;
            }
          } catch { /* 上一份不存在或跨设备时回退为复制 */ }
        }
        if (!linked) {
          fs.copyFileSync(src, dst);
          try { fs.chmodSync(dst, srcStat.mode); fs.utimesSync(dst, srcStat.atime, srcStat.mtime); } catch { /* 忽略时间戳保留失败 */ }
          uploadsNewBytes += srcStat.size;
        }
      }
    };
    if (fs.existsSync(UPLOAD_DIR)) walk('');
    const manifest = {
      created_at: new Date().toISOString(),
      timezone: TIMEZONE,
      stamp,
      db_path: DB_PATH,
      upload_dir: UPLOAD_DIR,
      files: {
        'app.db': fs.statSync(dbDest).size,
        uploads_files: uploadsFiles,
        uploads_bytes: uploadsBytes,
        uploads_hardlinked: uploadsHardlinked,
        uploads_new_bytes: uploadsNewBytes,
      },
      keep: KEEP,
    };
    fs.writeFileSync(path.join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    fs.renameSync(tmpDir, finalDir);
    const dirs = fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^backup-\d{8}-\d{6}$/.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const old of dirs.slice(KEEP)) {
      fs.rmSync(path.join(BACKUP_DIR, old), { recursive: true, force: true });
    }
    console.log('[backup] OK ' + finalDir + ' db=' + manifest.files['app.db'] + 'B uploads=' + uploadsBytes + 'B (' + uploadsFiles + ' files, ' + uploadsHardlinked + ' linked, ' + uploadsNewBytes + 'B new) kept=' + Math.min(dirs.length, KEEP));
  } catch (error) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
}

main().catch((error) => {
  console.error('[backup] FAILED:', error instanceof Error ? error.stack || error.message : error);
  process.exit(1);
});

