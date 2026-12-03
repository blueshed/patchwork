export interface RateLimiter {
  isLimited(key: string): boolean;
  recordFailure(key: string): void;
  prune(now?: number): number;
  size(): number;
}

export const DEFAULT_MAX_RATE_LIMIT_ENTRIES = 10_000;

/** Bounded sliding-window failure limiter with lazy TTL eviction. */
export function createRateLimiter(
  maxFailuresPerWindow: number,
  windowMs = 60_000,
  maxEntries = DEFAULT_MAX_RATE_LIMIT_ENTRIES,
): RateLimiter {
  const failures = new Map<string, { count: number; resetAt: number }>();
  const cap = Math.max(1, maxEntries);

  function prune(now = Date.now()): number {
    let removed = 0;
    for (const [k, entry] of failures) {
      if (now >= entry.resetAt) {
        failures.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  return {
    isLimited(key: string): boolean {
      const now = Date.now();
      const entry = failures.get(key);
      if (!entry) return false;
      if (now >= entry.resetAt) {
        failures.delete(key);
        return false;
      }
      return entry.count >= maxFailuresPerWindow;
    },

    recordFailure(key: string): void {
      const now = Date.now();
      const entry = failures.get(key);
      if (entry && now < entry.resetAt) {
        entry.count += 1;
        return;
      }
      if (entry) failures.delete(key);

      if (failures.size >= cap) {
        prune(now);
        while (failures.size >= cap) {
          const oldest = failures.keys().next().value;
          if (oldest === undefined) break;
          failures.delete(oldest);
        }
      }
      failures.set(key, { count: 1, resetAt: now + windowMs });
    },

    prune,
    size: () => failures.size,
  };
}
