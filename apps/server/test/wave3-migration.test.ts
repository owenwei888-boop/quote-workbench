import { describe, expect, it } from 'vitest';
import { openDb, runMigrations } from '../src/db/index.js';

describe('T-01 0023_whatsapp 迁移', () => {
  it('messages 新增列无外键、部分唯一索引允许空串共存且非空 wamid 冲突、模板唯一、会话复合索引', () => {
    const opened = openDb(':memory:');
    try {
      runMigrations(opened.db);
      const cols = opened.sqlite.prepare('PRAGMA table_info(messages)').all() as { name: string }[];
      expect(cols.map((c) => c.name)).toEqual(expect.arrayContaining(['external_message_id', 'delivery_status', 'delivery_error']));
      const fks = opened.sqlite.prepare('PRAGMA foreign_key_list(messages)').all() as { table: string; from: string; on_delete: string }[];
      expect(fks).not.toContainEqual(expect.objectContaining({ from: 'external_message_id' }));
      expect(fks).not.toContainEqual(expect.objectContaining({ from: 'delivery_status' }));
      const indexSql = opened.sqlite.prepare("select sql from sqlite_master where type='index' and name='uq_messages_external_id'").get() as { sql: string } | undefined;
      expect(indexSql?.sql).toMatch(/UNIQUE INDEX/i);
      expect(indexSql?.sql).toMatch(/WHERE\s+`?external_message_id`?\s*!=\s*''/i);
      const conversationIndexes = opened.sqlite.prepare('PRAGMA index_list(conversations)').all() as { name: string }[];
      expect(conversationIndexes.some((i) => i.name === 'idx_conversations_channel_external')).toBe(true);
      const templateIndexes = opened.sqlite.prepare('PRAGMA index_list(whatsapp_templates)').all() as { name: string; unique: number }[];
      expect(templateIndexes.some((i) => i.name === 'uq_whatsapp_templates' && i.unique === 1)).toBe(true);

      opened.sqlite.prepare('INSERT INTO conversations (channel,external_id,subject,last_message_at,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('website', 'x', 's', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      opened.sqlite.prepare('INSERT INTO messages (conversation_id,direction,channel,content,created_at) VALUES (?,?,?,?,?)').run(1, 'inbound', 'website', 'a', '2026-01-01T00:00:00.000Z');
      opened.sqlite.prepare('INSERT INTO messages (conversation_id,direction,channel,content,created_at) VALUES (?,?,?,?,?)').run(1, 'inbound', 'website', 'b', '2026-01-01T00:00:00.000Z');
      const insertWamid = opened.sqlite.prepare('INSERT INTO messages (conversation_id,direction,channel,content,external_message_id,created_at) VALUES (?,?,?,?,?,?)');
      insertWamid.run(1, 'inbound', 'whatsapp', 'c', 'wamid.DUP', '2026-01-01T00:00:00.000Z');
      expect(() => insertWamid.run(1, 'inbound', 'whatsapp', 'd', 'wamid.DUP', '2026-01-01T00:00:00.000Z')).toThrow(/UNIQUE/i);

      const insertTpl = opened.sqlite.prepare('INSERT INTO whatsapp_templates (waba_id,name,language,created_at,updated_at) VALUES (?,?,?,?,?)');
      insertTpl.run('waba-1', 'hello', 'en_US', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      expect(() => insertTpl.run('waba-1', 'hello', 'en_US', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')).toThrow(/UNIQUE/i);
    } finally {
      opened.sqlite.close();
    }
  });
});
