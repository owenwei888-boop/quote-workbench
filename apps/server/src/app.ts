import { Hono, type Context, type Next } from 'hono';
import { cors } from 'hono/cors';
import { getCookie } from 'hono/cookie';
import { and, eq } from 'drizzle-orm';
import { getSessionSecret, SESSION_COOKIE } from './auth/session.js';
import type { AppDb } from './db/index.js';
import { inquirySites } from './db/schema.js';
import { fail, type AppEnv } from './lib/http.js';
import { createLoginHandler, registerAuthRoutes } from './routes/auth.js';
import { registerApprovalRoutes } from './routes/approvals.js';
import { registerApiKeyRoutes } from './routes/apiKeys.js';
import { registerCustomerRoutes } from './routes/customers.js';
import { registerCatalogRoutes } from './routes/catalog.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerDocumentRoutes } from './routes/documents.js';
import { registerEmailRoutes } from './routes/email.js';
import { registerDriveRoutes } from './routes/drive.js';
import { registerEventRoutes } from './routes/events.js';
import { registerHeartbeatRoutes } from './routes/heartbeat.js';
import { registerIntegrationRoutes } from './routes/integrations.js';
import { registerInboxRoutes } from './routes/inbox.js';
import { registerInboxAiRoutes } from './routes/inboxAi.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerOpenApiRoutes } from './routes/openApi.js';
import { registerProductRoutes } from './routes/products.js';
import { registerQuoteRoutes } from './routes/quotes.js';
import { registerRbacRoutes } from './routes/rbac.js';
import { registerShareRoutes } from './routes/share.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerSiteRoutes } from './routes/sites.js';
import { registerStagingRoutes } from './routes/staging.js';
import { registerSupplierRoutes } from './routes/suppliers.js';
import { registerUserRoutes } from './routes/users.js';
import { registerWebhookRoutes } from './routes/webhooks.js';
import { registerWhatsappRoutes } from './routes/whatsapp.js';
import { loadAuthUser } from './services/rbac.js';
import { resolveSession } from './services/sessions.js';

const DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

/** 应用工厂：注入 db，便于测试与后续复用。 */
export function createApp(db: AppDb): Hono<AppEnv> {
  const sessionSecret = getSessionSecret(db);
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    await next();
    const res = c.res;
    if (!res.headers.has('X-Content-Type-Options') || !res.headers.has('Referrer-Policy')) {
      const headers = new Headers(res.headers);
      if (!headers.has('X-Content-Type-Options')) headers.set('X-Content-Type-Options', 'nosniff');
      if (!headers.has('Referrer-Policy')) headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
      c.res = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }
  });

  app.use('/api/*', cors({
    origin: (origin, c) => {
      const path = c.req.path;
      if (path.startsWith('/api/public/inquiries/')) {
        const token = decodeURIComponent(path.split('/')[4] ?? '');
        const site = db.select({ domainsJson: inquirySites.domainsJson }).from(inquirySites).where(and(eq(inquirySites.token, token), eq(inquirySites.active, true))).get();
        let domains: string[] = [];
        if (site) {
          try {
            const parsed = JSON.parse(site.domainsJson) as unknown;
            if (Array.isArray(parsed)) domains = parsed.filter((item): item is string => typeof item === 'string').map((item) => item.trim().toLowerCase()).filter(Boolean);
          } catch { domains = []; }
        }
        if (!site || domains.length === 0) return origin || '*';
        if (!origin) return null;
        try {
          const url = new URL(origin);
          const hostWithPort = url.hostname.toLowerCase() + (url.port ? ':' + url.port : '');
          const allowed = domains.includes(hostWithPort) || domains.includes(url.hostname.toLowerCase());
          return allowed ? origin : null;
        } catch {
          return null;
        }
      }
      return DEV_ORIGINS.includes(origin) ? origin : null;
    },
    credentials: true,
  }));

  app.get('/api/health', (c) =>
    c.json({
      ok: true,
      name: 'quote-workbench-api',
      version: '0.25.1',
      time: new Date().toISOString(),
    }),
  );

  // 公开接口：登录（无需会话）
  app.post('/api/auth/login', createLoginHandler(db, sessionSecret));

  // 其余 /api/* 一律要求已登录：校验 HttpOnly 会话 Cookie，并在服务端注入当前用户
  const requireAuth = async (c: Context<AppEnv>, next: Next): Promise<Response | void> => {
    const path = c.req.path;
    if (path.startsWith('/api/v1/')) {
      await next();
      return;
    }
    if (path.startsWith('/api/public/inquiries/')) {
      await next();
      return;
    }
    if (path.startsWith('/api/webhooks/whatsapp')) {
      await next();
      return;
    }
    if (path === '/api/auth/login' || path === '/api/auth/me' || path === '/api/health') {
      await next();
      return;
    }
    const token = getCookie(c, SESSION_COOKIE);
    if (!token) return fail(c, 401, 'UNAUTHORIZED', '请先登录');
    const session = resolveSession(db, token, sessionSecret);
    if (!session) return fail(c, 401, 'UNAUTHORIZED', '登录已失效，请重新登录');
    const authUser = loadAuthUser(db, session.uid);
    if (!authUser) return fail(c, 401, 'UNAUTHORIZED', '账号不存在或已停用');
    c.set('user', authUser);
    await next();
  };
  app.use('/api/*', requireAuth);

  registerAuthRoutes(app, db, sessionSecret);
  registerDashboardRoutes(app, db);
  registerSettingsRoutes(app, db);
  registerProductRoutes(app, db);
  registerCatalogRoutes(app, db);
  registerCustomerRoutes(app, db);
  registerQuoteRoutes(app, db);
  registerApprovalRoutes(app, db);
  registerDocumentRoutes(app, db);
  registerShareRoutes(app, db, sessionSecret);
  registerStagingRoutes(app, db);
  registerSupplierRoutes(app, db);
  registerDriveRoutes(app, db);
  registerSiteRoutes(app, db);
  registerEventRoutes(app, db, sessionSecret);
  registerHeartbeatRoutes(app, db);
  registerWhatsappRoutes(app, db);
  registerWebhookRoutes(app, db);
  registerIntegrationRoutes(app, db);
  registerApiKeyRoutes(app, db);
  registerOpenApiRoutes(app, db);
  registerEmailRoutes(app, db);
  registerAiRoutes(app, db);
  registerInboxRoutes(app, db, sessionSecret);
  registerInboxAiRoutes(app, db);
  registerUserRoutes(app, db);
  registerRbacRoutes(app, db);

  app.notFound((c) => c.json({ error: 'NOT_FOUND', message: '接口不存在' }, 404));
  app.onError((err, c) => {
    console.error('[qw-server] unhandled error:', err);
    return c.json({ error: 'INTERNAL', message: '服务器内部错误' }, 500);
  });

  return app;
}
