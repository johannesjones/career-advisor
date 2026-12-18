// What the server checks once at start (instrumentation.ts) and refuses to start without:
//   - LangSmith tracing is off (lib/security/tracing.ts);
//   - RATE_LIMIT_SECRET is set: the rate limit stores an HMAC of the client's IP with it, never the IP
//     (lib/api/rate-limit.ts, step 6 of docs/SUPABASE_PLAN.md).
// The messages name the variable, never its value or length.
import { assertTracingOff } from "@/lib/security/tracing";

// 32 characters: `openssl rand -hex 32` gives 64. A short secret would let anyone with the table recover the IPs by trying
// every address.
export const RATE_LIMIT_SECRET_MIN_CHARS = 32;

export function rateLimitSecret(env: Record<string, string | undefined> = process.env): string {
  const secret = env.RATE_LIMIT_SECRET?.trim() ?? "";
  const generate = "Generate one with `openssl rand -hex 32`, put it into .env.local (or the host's environment) and start again.";
  if (!secret) throw new Error(`RATE_LIMIT_SECRET is not set. The rate limit keys each client by an HMAC of its IP address with this secret. ${generate}`);
  if (secret.length < RATE_LIMIT_SECRET_MIN_CHARS) throw new Error(`RATE_LIMIT_SECRET is shorter than ${RATE_LIMIT_SECRET_MIN_CHARS} characters. ${generate}`);
  return secret;
}

export function assertServerConfig(env: Record<string, string | undefined> = process.env): void {
  assertTracingOff(env);
  rateLimitSecret(env);
}
