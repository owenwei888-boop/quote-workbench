import { count } from 'drizzle-orm';
import { DEFAULT_CONTAINERS } from '@qw/core';
import type { AppDb } from './index.js';
import { containerSpecs } from './schema.js';

/** 首次启动时写入默认柜型（20GP / 40GP / 40HQ / 45HQ）；已有数据则跳过。 */
export function seedContainers(db: AppDb): boolean {
  const existing = db.select({ n: count() }).from(containerSpecs).get();
  if ((existing?.n ?? 0) > 0) return false;

  db.insert(containerSpecs)
    .values(
      DEFAULT_CONTAINERS.map((c) => ({
        code: c.code,
        name: c.name ?? c.code,
        usableVolumeM3: Number(c.usableVolumeM3),
        maxPayloadKg: Number(c.maxPayloadKg),
        note: '默认参考值，请按常用船公司与目的国陆运限重核对后修改',
        active: true,
      })),
    )
    .run();
  return true;
}
