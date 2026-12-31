import type { ContainerSpec } from './loading.js';

/**
 * 默认柜型参考值（可编辑）。
 * 20GP/40GP 为行业常用估算值；40HQ 的 68m³ / 26.5t 与截图一致。
 * 实际可用容积与限重随船公司、箱型新旧与目的国陆运限重变化，上线前请按业务核对。
 */
export const DEFAULT_CONTAINERS: ContainerSpec[] = [
  { code: '20GP', name: '20GP', usableVolumeM3: 28, maxPayloadKg: 21800 },
  { code: '40GP', name: '40GP', usableVolumeM3: 58, maxPayloadKg: 26500 },
  { code: '40HQ', name: '40HQ', usableVolumeM3: 68, maxPayloadKg: 26500 },
  { code: '45HQ', name: '45HQ', usableVolumeM3: 76, maxPayloadKg: 26500 },
];
