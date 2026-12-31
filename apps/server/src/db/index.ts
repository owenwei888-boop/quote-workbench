import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema.js';

export type AppDb = BetterSQLite3Database<typeof schema>;
export type SqliteHandle = Database.Database;

/** 默认库文件：quote-workbench/data/app.db（可用 QW_DB_PATH 覆盖）。 */
export const DEFAULT_DB_PATH = fileURLToPath(new URL('../../../../data/app.db', import.meta.url));
/** drizzle-kit generate 生成的迁移目录：apps/server/drizzle。 */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../drizzle', import.meta.url));

export function getDbPath(): string {
  const fromEnv = process.env.QW_DB_PATH?.trim();
  return fromEnv ? path.resolve(fromEnv) : DEFAULT_DB_PATH;
}

export function openDb(dbPath: string = getDbPath()): { db: AppDb; sqlite: SqliteHandle; path: string } {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  const db = drizzle(sqlite, { schema });
  return { db, sqlite, path: dbPath };
}

export function runMigrations(db: AppDb): void {
  migrate(db, { migrationsFolder: MIGRATIONS_DIR });
}
