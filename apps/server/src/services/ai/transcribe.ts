import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import type { AppDb } from '../../db/index.js';
import { inboxAttachments } from '../../db/schema.js';
import { nowIso } from '../../lib/http.js';
import { transcribeViaGateway } from './gateway.js';
import { publishConversationEvent } from '../events.js';

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const SYNC_AUDIO_BYTES = 10 * 1024 * 1024;

export function audioUploadDir(): string {
  const base = process.env.QW_UPLOAD_DIR?.trim()
    ? path.resolve(process.env.QW_UPLOAD_DIR.trim())
    : fileURLToPath(new URL('../../../../../data/uploads', import.meta.url));
  return path.join(base, 'inbox-audio');
}

/** 兼容旧版本少一层 ../ 时落到的 apps/data/uploads/inbox-audio；仅未自定义 QW_UPLOAD_DIR 时回退。 */
export function legacyAudioUploadDir(): string | null {
  if (process.env.QW_UPLOAD_DIR?.trim()) return null;
  return path.join(fileURLToPath(new URL('../../../../data/uploads', import.meta.url)), 'inbox-audio');
}

export function detectAudio(buffer: Buffer): { mimeType: string; ext: string } | null {
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'OggS') return { mimeType: 'audio/ogg', ext: '.ogg' };
  if (buffer.length >= 3 && (buffer.subarray(0, 3).toString('ascii') === 'ID3' || (buffer[0] === 0xff && (buffer[1]! & 0xe0) === 0xe0))) return { mimeType: 'audio/mpeg', ext: '.mp3' };
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') return { mimeType: 'audio/mp4', ext: '.m4a' };
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WAVE') return { mimeType: 'audio/wav', ext: '.wav' };
  if (buffer.length >= 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return { mimeType: 'audio/webm', ext: '.webm' };
  return null;
}

/** D9：异步转写完成/失败均用 op_id+status+locked 条件更新，绝不覆盖更新任务或人工锁定文本。 */
export async function runTranscriptionTask(
  db: AppDb,
  attachmentId: number,
  operationId: number,
  file: { bytes: Buffer; filename: string; mimeType: string },
  actorId: number | null,
): Promise<void> {
  try {
    const result = await transcribeViaGateway(db, { file, actorId });
    const updated = db.update(inboxAttachments)
      .set({ transcriptStatus: 'done', transcriptText: result.text, transcriptLang: result.lang ?? null, transcriptedAt: nowIso() })
      .where(and(eq(inboxAttachments.id, attachmentId), eq(inboxAttachments.transcriptOpId, operationId), eq(inboxAttachments.transcriptStatus, 'pending'), eq(inboxAttachments.transcriptLocked, false)))
      .run();
    if (updated.changes > 0) {
      const row = db.select({ conversationId: inboxAttachments.conversationId }).from(inboxAttachments).where(eq(inboxAttachments.id, attachmentId)).get();
      if (row) publishConversationEvent(db, row.conversationId, 'transcript_done', { attachmentId, conversationId: row.conversationId });
    }
  } catch (error) {
    db.update(inboxAttachments)
      .set({ transcriptStatus: 'failed' })
      .where(and(eq(inboxAttachments.id, attachmentId), eq(inboxAttachments.transcriptOpId, operationId), eq(inboxAttachments.transcriptStatus, 'pending'), eq(inboxAttachments.transcriptLocked, false)))
      .run();
    console.warn('[ai] async transcription failed:', error instanceof Error ? error.message : String(error));
  }
}
