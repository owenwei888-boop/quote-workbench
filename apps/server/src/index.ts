import { serve } from '@hono/node-server';
import { count } from 'drizzle-orm';
import { createApp } from './app.js';
import { hashPassword } from './auth/password.js';
import { openDb, runMigrations } from './db/index.js';
import { users } from './db/schema.js';
import { seedContainers } from './db/seed.js';
import { seedDemoData } from './db/seed-demo.js';
import { seedRbac } from './db/seed-rbac.js';
import { isDemoEnabled } from './routes/auth.js';
import { runDueFollowupReminders } from './services/feishu.js';
import { startHeartbeatTimer } from './services/heartbeat.js';
import { startWhatsappRelayTimer } from './services/whatsapp/webhook.js';

const { db, path: dbPath } = openDb();
runMigrations(db);
seedContainers(db);
const demoEnabled = isDemoEnabled();
const demoSeeded = demoEnabled ? seedDemoData(db) : false;
let adminBootstrapped = false;
if (!demoEnabled) {
  const userCount = db.select({ n: count() }).from(users).get()?.n ?? 0;
  if (userCount === 0) {
    const email = process.env.QW_ADMIN_EMAIL?.trim().toLowerCase() ?? '';
    const password = process.env.QW_ADMIN_PASSWORD ?? '';
    if (!email || password.length < 8) {
      console.error('[qw-server] 首次生产启动需要设置 QW_ADMIN_EMAIL 与至少 8 位的 QW_ADMIN_PASSWORD（或设置 QW_SEED_DEMO=1 使用演示数据）');
      process.exit(1);
    }
    db.insert(users).values({
      name: process.env.QW_ADMIN_NAME?.trim() || '管理员',
      email,
      passwordHash: hashPassword(password),
      role: 'admin',
      active: true,
    }).run();
    adminBootstrapped = true;
  }
}
seedRbac(db);

const app = createApp(db);
const port = Number(process.env.PORT ?? 3001);
const hostname = process.env.QW_HOST?.trim() || '127.0.0.1';

serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`[qw-server] API 已启动：http://${hostname}:${info.port}`);
  console.log(`[qw-server] SQLite：${dbPath}`);
  if (demoSeeded) console.log('[qw-server] 已写入演示数据（admin@demo.local / admin123，sales@demo.local / sales123）');
  if (adminBootstrapped) console.log('[qw-server] 已创建初始管理员账号：' + (process.env.QW_ADMIN_EMAIL ?? ''));
});

// 每 10 分钟检查一次到期的客户跟进并发送飞书提醒（未配置飞书时直接跳过）。
async function reminderTick(): Promise<void> {
  try {
    const result = await runDueFollowupReminders(db);
    if (!result.skipped && result.sent > 0) console.log('[qw-server] 飞书客户跟进提醒已发送：' + result.sent + ' 条');
  } catch (error) {
    console.warn('[qw-server] followup reminder tick failed:', error);
  }
}
const reminderTimer = setInterval(() => void reminderTick(), 10 * 60 * 1000);
reminderTimer.unref?.();
const bootTimer = setTimeout(() => void reminderTick(), 3000);
bootTimer.unref?.();

// v0.24 单一 60s 心跳巡检定时器：内部读取 KV 判断开关/到期，动态改配置无需重启。
startHeartbeatTimer(db);
// WhatsApp relay_pull 中继拉取：单进程动态间隔；仅 enabled && relay_pull 时发网络请求。
startWhatsappRelayTimer(db);
