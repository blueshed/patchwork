export interface RateLimiter {
  isLimited(key: string): boolean;
  recordFailure(key: string): void;
}

/** Simple sliding-window failure limiter (optional module). */
export function createRateLimiter(
  maxFailuresPerWindow: number,
  windowMs = 60_000,
): RateLimiter {
  const failures = new Map<string, { count: number; resetAt: number }>();

  return {
    isLimited(key: string): boolean {
      const now = Date.now();
      const entry = failures.get(key);
      if (!entry || now >= entry.resetAt) return false;
      return entry.count >= maxFailuresPerWindow;
    },
    recordFailure(key: string): void {
      const now = Date.now();
      const entry = failures.get(key);
      if (!entry || now >= entry.resetAt) {
        failures.set(key, { count: 1, resetAt: now + windowMs });
      } else {
        entry.count++;
      }
    },
  };
}
