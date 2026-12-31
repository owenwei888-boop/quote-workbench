import { and, asc, eq } from 'drizzle-orm';
import type { AppDb } from '../../db/index.js';
import { aiEngines, type AiEngineRow } from '../../db/schema.js';
import { writeAudit } from '../audit.js';
import { decryptAiKey } from './crypto.js';
import {
  AiProtocolError,
  chatNonStream,
  chatStream,
  isAbortError,
  transcribe,
  type AiChatChunk,
  type AiMessage,
  type AudioProtocol,
  type TextProtocol,
} from './protocols.js';

export class AiNotConfiguredError extends Error {
  code = 'AI_NOT_CONFIGURED';
  constructor(message = '尚未配置可用的 AI 引擎，请管理员到设置 → AI 引擎完成配置') {
    super(message);
    this.name = 'AiNotConfiguredError';
  }
}

export class AiGatewayError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AiGatewayError';
    this.code = code;
  }
}

const cooldownUntil = new Map<number, number>();
const consecutive5xx = new Map<number, number>();
let cooldownMs = 60_000;

export function resetGatewayState(): void {
  cooldownUntil.clear();
  consecutive5xx.clear();
  cooldownMs = 60_000;
}

export function setGatewayCooldownMs(ms: number): void {
  cooldownMs = ms;
}

function isCooling(engineId: number): boolean {
  const until = cooldownUntil.get(engineId);
  if (!until) return false;
  if (until <= Date.now()) {
    cooldownUntil.delete(engineId);
    return false;
  }
  return true;
}

function engineCandidates(db: AppDb, kind: 'text' | 'audio'): AiEngineRow[] {
  const rows = db
    .select()
    .from(aiEngines)
    .where(and(eq(aiEngines.kind, kind), eq(aiEngines.enabled, true)))
    .orderBy(asc(aiEngines.id))
    .all();
  const available = rows.filter((row) => !isCooling(row.id));
  return [...available.filter((row) => row.isPrimary), ...available.filter((row) => !row.isPrimary)];
}

function recordFailure(engineId: number, info: { failover: boolean; reason: string; cooldown: boolean; fiveXx?: boolean }): void {
  if (info.reason === '429' || info.reason === 'timeout' || info.cooldown) {
    cooldownUntil.set(engineId, Date.now() + cooldownMs);
    consecutive5xx.delete(engineId);
    return;
  }
  if (info.fiveXx) {
    const count = (consecutive5xx.get(engineId) ?? 0) + 1;
    if (count >= 2) {
      cooldownUntil.set(engineId, Date.now() + cooldownMs);
      consecutive5xx.delete(engineId);
    } else {
      consecutive5xx.set(engineId, count);
    }
  }
}

function recordSuccess(engineId: number): void {
  consecutive5xx.delete(engineId);
}

export interface GatewayChatOptions {
  kind: 'text';
  messages: AiMessage[];
  stream: boolean;
  signal?: AbortSignal;
  maxTokens?: number;
  timeoutMs?: number;
  actorId?: number | null;
}

export interface GatewayChatResult {
  engine: AiEngineRow;
  model: string;
  text?: string;
  finishReason?: string;
  iterable?: AsyncIterable<AiChatChunk>;
}

export async function chatViaGateway(db: AppDb, options: GatewayChatOptions): Promise<GatewayChatResult> {
  const candidates = engineCandidates(db, 'text');
  if (candidates.length === 0) {
    const total = db.select({ id: aiEngines.id }).from(aiEngines).where(and(eq(aiEngines.kind, 'text'), eq(aiEngines.enabled, true))).all();
    if (total.length === 0) throw new AiNotConfiguredError();
    throw new AiGatewayError('AI_GATEWAY_FAILED', '所有文本 AI 引擎均在冷却中，请稍后重试');
  }
  const started = Date.now();
  const triedEngineIds: number[] = [];
  let firstReason = '';
  let lastReason = '';
  for (let index = 0; index < candidates.length; index += 1) {
    const engine = candidates[index]!;
    triedEngineIds.push(engine.id);
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const apiKey = engine.apiKeyEnc ? decryptAiKey(db, engine.apiKeyEnc) : '';
      const call = {
        protocol: engine.protocol as TextProtocol,
        baseUrl: engine.baseUrl,
        apiKey,
        model: engine.model,
        messages: options.messages,
        signal: options.signal,
        maxTokens: options.maxTokens,
        timeoutMs: options.timeoutMs,
      };
      if (!options.stream) {
        const result = await chatNonStream(call);
        recordSuccess(engine.id);
        if (index > 0) {
          writeAudit(db, options.actorId ?? null, 'AI_GATEWAY_FAILOVER', 'ai_gateway', 'text', { reason: firstReason, triedEngineIds, latencyMs: Date.now() - started });
        }
        return { engine, model: engine.model, text: result.text, finishReason: result.finishReason };
      }
      const stream = chatStream(call)[Symbol.asyncIterator]();
      let first: IteratorResult<AiChatChunk>;
      try {
        first = await stream.next();
      } catch (error) {
        try { await stream.return?.(undefined); } catch { /* ignore */ }
        throw error;
      }
      recordSuccess(engine.id);
      if (index > 0) {
        writeAudit(db, options.actorId ?? null, 'AI_GATEWAY_FAILOVER', 'ai_gateway', 'text', { reason: firstReason, triedEngineIds, latencyMs: Date.now() - started });
      }
      const iterable: AsyncIterable<AiChatChunk> = {
        async *[Symbol.asyncIterator]() {
          if (!first.done) yield first.value;
          while (true) {
            const next = await stream.next();
            if (next.done) break;
            yield next.value;
          }
        },
      };
      return { engine, model: engine.model, iterable };
    } catch (error) {
      if (options.signal?.aborted || isAbortError(error)) throw error;
      const protocolError = error instanceof AiProtocolError ? error : new AiProtocolError('AI_NETWORK', error instanceof Error ? error.message : 'AI 调用失败', undefined, true);
      const infoRaw = protocolError.status && protocolError.status >= 500
        ? { failover: true, reason: String(protocolError.status), cooldown: false, fiveXx: true }
        : protocolError.status === 429
          ? { failover: true, reason: '429', cooldown: true }
          : protocolError.code === 'AI_TIMEOUT'
            ? { failover: true, reason: 'timeout', cooldown: true }
            : protocolError.code === 'AI_NETWORK'
              ? { failover: true, reason: 'network', cooldown: false }
              : { failover: false, reason: protocolError.code || 'error', cooldown: false };
      lastReason = infoRaw.reason;
      if (!firstReason) firstReason = infoRaw.reason;
      if (!infoRaw.failover) {
        if (index > 0) {
          writeAudit(db, options.actorId ?? null, 'AI_GATEWAY_FAILOVER', 'ai_gateway', 'text', { reason: firstReason, triedEngineIds, latencyMs: Date.now() - started });
        }
        throw new AiGatewayError('AI_GATEWAY_FAILED', 'AI 网关调用失败（' + infoRaw.reason + '）');
      }
      recordFailure(engine.id, infoRaw as any);
    }
  }
  writeAudit(db, options.actorId ?? null, 'AI_GATEWAY_ALL_FAILED', 'ai_gateway', 'text', { reason: lastReason || 'unknown', triedEngineIds, latencyMs: Date.now() - started });
  throw new AiGatewayError('AI_GATEWAY_FAILED', '所有可用的文本 AI 引擎调用失败（' + (lastReason || 'unknown') + '）');
}

export interface GatewayTranscribeResult {
  engine: AiEngineRow;
  text: string;
  lang?: string;
}

export async function transcribeViaGateway(
  db: AppDb,
  options: { file: { bytes: Buffer; filename: string; mimeType: string }; signal?: AbortSignal; actorId?: number | null; timeoutMs?: number },
): Promise<GatewayTranscribeResult> {
  const candidates = engineCandidates(db, 'audio');
  if (candidates.length === 0) {
    const total = db.select({ id: aiEngines.id }).from(aiEngines).where(and(eq(aiEngines.kind, 'audio'), eq(aiEngines.enabled, true))).all();
    if (total.length === 0) throw new AiNotConfiguredError('尚未配置可用的语音转写 AI 引擎，请管理员到设置 → AI 引擎完成配置');
    throw new AiGatewayError('AI_GATEWAY_FAILED', '所有语音转写 AI 引擎均在冷却中，请稍后重试');
  }
  const started = Date.now();
  const triedEngineIds: number[] = [];
  let firstReason = '';
  let lastReason = '';
  for (let index = 0; index < candidates.length; index += 1) {
    const engine = candidates[index]!;
    triedEngineIds.push(engine.id);
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const apiKey = engine.apiKeyEnc ? decryptAiKey(db, engine.apiKeyEnc) : '';
      const result = await transcribe({
        protocol: engine.protocol as AudioProtocol,
        baseUrl: engine.baseUrl,
        apiKey,
        model: engine.model,
        file: options.file,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      });
      recordSuccess(engine.id);
      if (index > 0) {
        writeAudit(db, options.actorId ?? null, 'AI_GATEWAY_FAILOVER', 'ai_gateway', 'audio', { reason: firstReason, triedEngineIds, latencyMs: Date.now() - started });
      }
      return { engine, text: result.text, lang: result.lang };
    } catch (error) {
      if (options.signal?.aborted || isAbortError(error)) throw error;
      const protocolError = error instanceof AiProtocolError ? error : new AiProtocolError('AI_NETWORK', error instanceof Error ? error.message : 'AI 调用失败', undefined, true);
      const info = protocolError.status && protocolError.status >= 500
        ? { failover: true, reason: String(protocolError.status), cooldown: false, fiveXx: true }
        : protocolError.status === 429
          ? { failover: true, reason: '429', cooldown: true }
          : protocolError.code === 'AI_TIMEOUT'
            ? { failover: true, reason: 'timeout', cooldown: true }
            : protocolError.code === 'AI_NETWORK'
              ? { failover: true, reason: 'network', cooldown: false }
              : { failover: false, reason: protocolError.code || 'error', cooldown: false };
      lastReason = info.reason;
      if (!firstReason) firstReason = info.reason;
      if (!info.failover) throw new AiGatewayError('AI_GATEWAY_FAILED', '语音转写调用失败（' + info.reason + '）');
      recordFailure(engine.id, info as any);
    }
  }
  writeAudit(db, options.actorId ?? null, 'AI_GATEWAY_ALL_FAILED', 'ai_gateway', 'audio', { reason: lastReason || 'unknown', triedEngineIds, latencyMs: Date.now() - started });
  throw new AiGatewayError('AI_GATEWAY_FAILED', '所有可用的语音转写 AI 引擎调用失败（' + (lastReason || 'unknown') + '）');
}
