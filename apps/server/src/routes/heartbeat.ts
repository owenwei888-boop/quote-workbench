import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDb } from '../db/index.js';
import { fail, parseBody, requirePermission, type AppEnv } from '../lib/http.js';
import { getHeartbeatConfig, getHeartbeatStatus, runHeartbeat, saveHeartbeatConfig, type HeartbeatDeps } from '../services/heartbeat.js';

const configSchema = z.object({
  enabled: z.boolean().optional(),
  intervalMinutes: z.union([z.literal(15), z.literal(30), z.literal(60)]).optional(),
  emails: z.array(z.string().trim().max(200)).max(5, '最多配置 5 个告警邮箱').optional(),
});

export function registerHeartbeatRoutes(app: Hono<AppEnv>, db: AppDb, deps: HeartbeatDeps = {}): void {
  app.get('/api/heartbeat/config', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const config = getHeartbeatConfig(db);
    return c.json({ config, ...config });
  });

  app.put('/api/heartbeat/config', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const parsed = await parseBody(c, configSchema);
    if (!parsed.ok) return parsed.response;
    try {
      const config = saveHeartbeatConfig(db, parsed.data);
      return c.json({ config, ...config });
    } catch (error) {
      return fail(c, 400, 'INVALID_HEARTBEAT_CONFIG', error instanceof Error ? error.message : '心跳巡检配置不正确');
    }
  });

  app.post('/api/heartbeat/run-now', async (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const status = await runHeartbeat(db, deps);
    return c.json({ ok: true, status, ...status });
  });

  app.get('/api/heartbeat/status', (c) => {
    const forbidden = requirePermission(c, 'settings.manage');
    if (forbidden) return forbidden;
    const status = getHeartbeatStatus(db);
    return c.json({ status, config: getHeartbeatConfig(db), ...status });
  });
}
