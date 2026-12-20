// Rate limit per client IP: a sliding log, at most RATE_LIMIT.limit allowed requests within RATE_LIMIT.windowMs.
//   Postgres (the server, step 6 of docs/SUPABASE_PLAN.md): app.check_rate_limit, shared by every instance and kept
//     across restarts. The key is an HMAC of the IP with RATE_LIMIT_SECRET; the IP itself is never stored or logged.
//     If the database cannot be used, check() rejects and the request is refused (annex A4: fail closed).
//   Memory (tests, eval-injection): the same rule in a Map, one process only, lost on restart.
import { createHmac } from "node:crypto";
import { driverErrorDetails, isUnreachable, logUnreachable, type Queryable } from "@/lib/rag/pg-store";

export type RateLimitResult = { allowed: boolean; retryAfterSeconds: number };

export type RateLimiter = { check: (key: string) => Promise<RateLimitResult> };

export const RATE_LIMIT = { limit: 20, windowMs: 60_000 } as const;

export function createRateLimiter({ limit, windowMs, now = Date.now }: { limit: number; windowMs: number; now?: () => number }): RateLimiter {
  const hits = new Map<string, number[]>();
  return {
    async check(key) {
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

// What the database stores instead of the IP: HMAC-SHA256 with the server's secret, hex. Without the secret the IP
// cannot be recovered by trying all addresses.
export function rateLimitKey(ip: string, secret: string): string {
  return createHmac("sha256", secret).update(ip, "utf8").digest("hex");
}

// The limiter could not decide, so the request is refused. `unreachable`: the database did not answer or timed out
// (503 service_unavailable, annex A4). Otherwise the query itself failed, e.g. the migration is missing (500).
export class RateLimitUnavailableError extends Error {
  constructor(
    readonly unreachable: boolean,
    options?: ErrorOptions,
  ) {
    super(unreachable ? "The rate limit store did not answer." : "The rate limit check failed.", options);
    this.name = "RateLimitUnavailableError";
  }
}

export const CHECK_RATE_LIMIT_SQL = "select allowed, retry_after_seconds from app.check_rate_limit($1, $2, $3::interval)";
export const RATE_LIMIT_TIMEOUT_MS = 5_000;

type CheckRow = { allowed: boolean; retry_after_seconds: number };

export function createPostgresRateLimiter(
  db: Queryable,
  options: { secret: string; limit?: number; windowMs?: number; timeoutMs?: number; log?: (line: string) => void },
): RateLimiter {
  const { secret, limit = RATE_LIMIT.limit, windowMs = RATE_LIMIT.windowMs, timeoutMs = RATE_LIMIT_TIMEOUT_MS, log = (line) => console.error(line) } = options;
  if (!secret) throw new Error("createPostgresRateLimiter needs the RATE_LIMIT_SECRET.");
  return {
    async check(ip) {
      const params = [rateLimitKey(ip, secret), limit, `${windowMs} milliseconds`];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`No answer within ${timeoutMs} ms.`), { code: "ETIMEDOUT" })), timeoutMs);
      });
      let rows: unknown[];
      try {
        ({ rows } = await Promise.race([db.query(CHECK_RATE_LIMIT_SQL, params), timeout]));
      } catch (error) {
        const unreachable = isUnreachable(error);
        // The driver's code and message, without URLs or passwords; the query parameters (key, IP) are never part of it.
        if (unreachable) logUnreachable(error, log, "rate_limit_unreachable");
        else log(JSON.stringify({ event: "rate_limit_failed", store: "postgres", ...driverErrorDetails(error) }));
        throw new RateLimitUnavailableError(unreachable, { cause: error });
      } finally {
        clearTimeout(timer);
      }
      const [row] = rows as CheckRow[];
      if (!row) throw new RateLimitUnavailableError(false);
      return { allowed: row.allowed, retryAfterSeconds: Number(row.retry_after_seconds) };
    },
  };
}
