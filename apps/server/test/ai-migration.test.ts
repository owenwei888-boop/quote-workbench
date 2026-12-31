import { describe, expect, it } from 'vitest';
import { openDb, runMigrations } from '../src/db/index.js';

describe('T-01 0021_ai_suite 迁移', () => {
  it('全量迁移后新表 FK CASCADE、部分唯一索引与新旧列默认值正确', () => {
    const { db, sqlite } = openDb(':memory:');
    try {
      runMigrations(db);
      const fk = (table: string) => sqlite.prepare('PRAGMA foreign_key_list(' + table + ')').all() as { table: string; from: string; to: string; on_delete: string }[];
      expect(fk('ai_chat_messages').find((row) => row.from === 'conversation_id' && row.table === 'conversations')?.on_delete).toBe('CASCADE');
      expect(fk('inbox_attachments').find((row) => row.from === 'conversation_id' && row.table === 'conversations')?.on_delete).toBe('CASCADE');

      const now = new Date().toISOString();
      const insertEngine = sqlite.prepare('insert into ai_engines (kind, protocol, name, is_primary, created_at, updated_at) values (?,?,?,?,?,?)');
      insertEngine.run('text', 'deepseek', '主文本', 1, now, now);
      expect(() => insertEngine.run('text', 'openai_compat', '重复主文本', 1, now, now)).toThrow(/UNIQUE/i);
      expect(() => insertEngine.run('audio', 'whisper_compat', '主语音', 1, now, now)).not.toThrow();
      expect(() => insertEngine.run('text', 'openai_compat', '文本备选', 0, now, now)).not.toThrow();

      const conv = sqlite.prepare("insert into conversations (channel, external_id, subject, contact_name, company_name, country, email, phone, last_message_preview, status, unread_count, last_message_at, source_meta_json, created_at, updated_at) values ('website','x','s','n','c','US','a@b.com','','','open',0,?,'{}',?,?)").run(now, now, now);
      const convId = Number(conv.lastInsertRowid);
      const c = sqlite.prepare('select internal_note, reply_lang, reply_lang_locked from conversations where id = ?').get(convId) as Record<string, unknown>;
      expect(c).toEqual({ internal_note: '', reply_lang: null, reply_lang_locked: 0 });

      const msg = sqlite.prepare("insert into messages (conversation_id, direction, channel, sender_name, content, created_at) values (?, 'inbound', 'website', 'Buyer', 'hello', ?)").run(convId, now);
      const m = sqlite.prepare('select lang, translation_text, translation_lang, translation_locked from messages where id = ?').get(Number(msg.lastInsertRowid)) as Record<string, unknown>;
      expect(m).toEqual({ lang: null, translation_text: null, translation_lang: null, translation_locked: 0 });
    } finally {
      sqlite.close();
    }
  });
});
