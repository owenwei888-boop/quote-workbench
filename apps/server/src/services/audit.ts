import type { AppDb } from '../db/index.js';
import { auditLogs } from '../db/schema.js';
import { nowIso } from '../lib/http.js';

/** 写入审计日志；失败只打印错误，不影响主业务。detail 不要放密码等敏感信息。 */
export function writeAudit(
  db: AppDb,
  actorId: number | null,
  action: string,
  entity: string,
  entityId: string | number | null,
  detail?: Record<string, unknown>,
): void {
  try {
    db.insert(auditLogs)
      .values({
        actorId,
        action,
        entity,
        entityId: entityId === null ? '' : String(entityId),
        detailJson: JSON.stringify(detail ?? {}),
        createdAt: nowIso(),
      })
      .run();
  } catch (error) {
    console.error('[audit] write failed:', error);
  }
}
