import { getDbPath, openDb, runMigrations } from './index.js';
import { seedContainers } from './seed.js';
import { seedDemoData } from './seed-demo.js';
import { seedRbac } from './seed-rbac.js';

const { db, sqlite } = openDb();
try {
  runMigrations(db);
  const seeded = seedContainers(db);
  const demoEnabled = process.env.QW_SEED_DEMO !== '0' && process.env.QW_SEED_DEMO !== 'false';
  const demoSeeded = demoEnabled ? seedDemoData(db) : false;
  seedRbac(db);
  console.log(
    `[db] migrations applied → ${getDbPath()}${seeded ? '（已写入默认柜型）' : ''}${demoSeeded ? '（已写入演示数据）' : '（已跳过演示数据）'}`,
  );
} finally {
  sqlite.close();
}
