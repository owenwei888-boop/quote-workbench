import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, openDb, runMigrations } from '../src/db/index.js';

function applySqlFile(sqlite: Database.Database, filename: string): void {
  const raw = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
  for (const statement of raw.split(/-->\s*statement-breakpoint/).map((s) => s.trim()).filter(Boolean)) {
    sqlite.exec(statement);
  }
}

describe('T-01 0022_wave2 迁移', () => {
  it('空库迁移：新表外键 CASCADE、唯一约束、新增列与查询可用', () => {
    const opened = openDb(':memory:');
    try {
      runMigrations(opened.db);
      const sessionsFk = opened.sqlite.prepare('PRAGMA foreign_key_list(user_sessions)').all() as { table: string; from: string; on_delete: string }[];
      expect(sessionsFk).toContainEqual(expect.objectContaining({ table: 'users', from: 'user_id', on_delete: 'CASCADE' }));
      const flagFks = opened.sqlite.prepare('PRAGMA foreign_key_list(conversation_user_flags)').all() as { table: string; from: string; on_delete: string }[];
      expect(flagFks).toEqual(expect.arrayContaining([
        expect.objectContaining({ table: 'users', on_delete: 'CASCADE' }),
        expect.objectContaining({ table: 'conversations', on_delete: 'CASCADE' }),
      ]));
      expect(sessionsFk).toHaveLength(1);
      const siteIndexes = opened.sqlite.prepare('PRAGMA index_list(inquiry_sites)').all() as { name: string; unique: number }[];
      expect(siteIndexes.some((i) => i.name === 'inquiry_sites_token_unique' && i.unique === 1)).toBe(true);
      const flagIndexes = opened.sqlite.prepare('PRAGMA index_list(conversation_user_flags)').all() as { name: string; unique: number }[];
      expect(flagIndexes.some((i) => i.name === 'uq_conversation_user_flags' && i.unique === 1)).toBe(true);
      const userCols = (opened.sqlite.prepare('PRAGMA table_info(users)').all() as { name: string }[]).map((c) => c.name);
      for (const col of ['job_title', 'mobile', 'whatsapp', 'wechat']) expect(userCols).toContain(col);
      const quoteCols = (opened.sqlite.prepare('PRAGMA table_info(quotes)').all() as { name: string }[]).map((c) => c.name);
      expect(quoteCols).toEqual(expect.arrayContaining(['template_code', 'salesperson_json']));
      expect((opened.sqlite.prepare('PRAGMA table_info(quote_templates)').all() as { name: string }[]).map((c) => c.name)).toContain('created_by');
      expect((opened.sqlite.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name)).toContain('attachments_json');
      expect((opened.sqlite.prepare('PRAGMA table_info(drive_files)').all() as { name: string }[]).map((c) => c.name)).toContain('note');
      expect((opened.sqlite.prepare('PRAGMA table_info(company_profiles)').all() as { name: string }[]).map((c) => c.name)).toContain('active');

      opened.sqlite.prepare('INSERT INTO users (name,email,password_hash,role,active,created_at) VALUES (?,?,?,?,?,?)').run('U', 'u@test.local', 'x', 'admin', 1, '2026-01-01T00:00:00.000Z');
      opened.sqlite.prepare('INSERT INTO conversations (channel,external_id,subject,last_message_at,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('website', 'u@test.local', 's', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      const insertFlag = opened.sqlite.prepare('INSERT INTO conversation_user_flags (user_id,conversation_id,updated_at) VALUES (?,?,?)');
      insertFlag.run(1, 1, '2026-01-01T00:00:00.000Z');
      expect(() => insertFlag.run(1, 1, '2026-01-01T00:00:00.000Z')).toThrow(/UNIQUE/i);
    } finally {
      opened.sqlite.close();
    }
  });

  it('旧 inquiry_web_token 自动搬运为唯一默认站点，重复执行不重复', () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.pragma('foreign_keys = ON');
      const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
      const beforeWave2 = files.filter((f) => f < '0022');
      expect(beforeWave2).toHaveLength(22);
      for (const file of beforeWave2) applySqlFile(sqlite, file);
      sqlite.prepare('INSERT INTO app_settings (key,value) VALUES (?,?)').run('inquiry_web_token', 'legacy-token-123456');
      applySqlFile(sqlite, '0022_wave2.sql');
      const rows = sqlite.prepare('SELECT name, token, active, probe_status FROM inquiry_sites').all() as { name: string; token: string; active: number; probe_status: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: '默认站点', token: 'legacy-token-123456', active: 1, probe_status: 'gray' });
      // 重放数据搬运 SQL 本身（幂等保护）
      const raw = fs.readFileSync(path.join(MIGRATIONS_DIR, '0022_wave2.sql'), 'utf8');
      const copy = raw.slice(raw.indexOf('INSERT INTO `inquiry_sites`'));
      sqlite.exec(copy);
      expect((sqlite.prepare('SELECT COUNT(*) AS n FROM inquiry_sites').get() as { n: number }).n).toBe(1);
    } finally {
      sqlite.close();
    }
  });
});
