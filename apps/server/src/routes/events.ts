import { getCookie } from 'hono/cookie';
import { Hono } from 'hono';
import type { AppDb } from '../db/index.js';
import { SESSION_COOKIE } from '../auth/session.js';
import { fail, type AppEnv } from '../lib/http.js';
import { writeAudit } from '../services/audit.js';
import { loadAuthUser } from '../services/rbac.js';
import { resolveSession } from '../services/sessions.js';
import { registerEventClient } from '../services/events.js';

export function registerEventRoutes(app: Hono<AppEnv>, db: AppDb, sessionSecret: string): void {
  app.get('/api/v1/events/stream', (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const session = token ? resolveSession(db, token, sessionSecret) : null;
    const user = session ? loadAuthUser(db, session.uid) : null;
    if (!user) {
      writeAudit(db, null, 'EVENTS_UNAUTH', 'events', 'stream', { reason: token ? 'INVALID_SESSION' : 'NO_COOKIE' });
      return fail(c, 401, 'UNAUTHORIZED', '请先登录');
    }
    const encoder = new TextEncoder();
    let cleanup = () => {};
    let timer: NodeJS.Timeout | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const close = () => { if (closed) return; closed = true; try { controller.close(); } catch { /* ignore */ } };
        const send = (chunk: string) => { if (!closed) controller.enqueue(encoder.encode(chunk)); };
        cleanup = registerEventClient(user.id, send, close);
        send(': connected\n\n');
        timer = setInterval(() => { try { send(': ping\n\n'); } catch { cleanup(); } }, 25_000);
        timer.unref?.();
        const onAbort = () => { cleanup(); if (timer) clearInterval(timer); close(); };
        if (c.req.raw.signal.aborted) onAbort(); else c.req.raw.signal.addEventListener('abort', onAbort, { once: true });
      },
      cancel() { cleanup(); if (timer) clearInterval(timer); },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' } });
  });
}
