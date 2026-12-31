export interface WhatsappWindowState {
  state: 'open' | 'expiring' | 'expired';
  expiresAt: string | null;
  remainingMs: number;
  remainingHours: number;
}

const WINDOW_MS = 24 * 60 * 60 * 1000;
const EXPIRING_MS = 4 * 60 * 60 * 1000;

/** 24 小时免费服务窗口唯一判定口径：lastInboundAt + 24h；≤4h 为 expiring，≤0 为 expired。 */
export function whatsappWindowState(row: { lastInboundAt?: string | null }, now: Date = new Date()): WhatsappWindowState {
  if (!row.lastInboundAt) return { state: 'expired', expiresAt: null, remainingMs: 0, remainingHours: 0 };
  const inboundMs = new Date(row.lastInboundAt).getTime();
  if (!Number.isFinite(inboundMs)) return { state: 'expired', expiresAt: null, remainingMs: 0, remainingHours: 0 };
  const expiresMs = inboundMs + WINDOW_MS;
  const remainingMs = expiresMs - now.getTime();
  const state: WhatsappWindowState['state'] = remainingMs <= 0 ? 'expired' : remainingMs <= EXPIRING_MS ? 'expiring' : 'open';
  return {
    state,
    expiresAt: new Date(expiresMs).toISOString(),
    remainingMs: Math.max(0, remainingMs),
    remainingHours: Math.max(0, Math.round((remainingMs / 3_600_000) * 100) / 100),
  };
}
