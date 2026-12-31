export interface RateDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

/** 进程内滑动窗口限流器；限制 Map 规模并定期回收过期键。 */
export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>();
  private lastPrune = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 5000,
  ) {}

  private prune(now: number): void {
    if (now - this.lastPrune < Math.min(this.windowMs, 60_000) && this.hits.size <= this.maxKeys) return;
    this.lastPrune = now;
    const cutoff = now - this.windowMs;
    for (const [key, stamps] of this.hits) {
      const alive = stamps.filter((ts) => ts > cutoff);
      if (alive.length === 0) this.hits.delete(key);
      else this.hits.set(key, alive);
    }
    while (this.hits.size > this.maxKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
  }

  check(key: string, now = Date.now()): RateDecision {
    this.prune(now);
    const cutoff = now - this.windowMs;
    const stamps = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (stamps.length === 0) this.hits.delete(key);
    else this.hits.set(key, stamps);
    const remaining = Math.max(0, this.limit - stamps.length);
    const retryAfterSec = !stamps.length ? 0 : Math.max(1, Math.ceil((stamps[0]! + this.windowMs - now) / 1000));
    return { allowed: stamps.length < this.limit, remaining, retryAfterSec };
  }

  hit(key: string, now = Date.now()): RateDecision {
    this.prune(now);
    const cutoff = now - this.windowMs;
    const stamps = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (stamps.length >= this.limit) {
      this.hits.set(key, stamps);
      return { allowed: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil((stamps[0]! + this.windowMs - now) / 1000)) };
    }
    stamps.push(now);
    this.hits.set(key, stamps);
    return { allowed: true, remaining: Math.max(0, this.limit - stamps.length), retryAfterSec: 0 };
  }

  reset(key: string): void {
    this.hits.delete(key);
  }

  clear(): void {
    this.hits.clear();
  }
}
