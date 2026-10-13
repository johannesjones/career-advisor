// Simple in-memory sliding-window rate limit per key (e.g. client IP). One process only; resets on restart.
export type RateLimitResult = { allowed: boolean; retryAfterSeconds: number };

export type RateLimiter = { check: (key: string) => RateLimitResult };

export function createRateLimiter({ limit, windowMs, now = Date.now }: { limit: number; windowMs: number; now?: () => number }): RateLimiter {
  const hits = new Map<string, number[]>();
  return {
    check(key) {
      const t = now();
      const recent = (hits.get(key) ?? []).filter((ts) => ts > t - windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((recent[0] + windowMs - t) / 1000)) };
      }
      recent.push(t);
      hits.set(key, recent);
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.every((ts) => ts <= t - windowMs)) hits.delete(k); // keep memory bounded
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}
