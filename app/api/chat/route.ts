// POST /api/chat streams the career advisor's events as newline-delimited JSON; DELETE /api/chat?threadId=... resets a conversation.
// Runs in the Node.js runtime, which the Postgres driver (pg) and the agent need. Node.js is the default; an explicit
// `export const runtime = "nodejs"` is rejected while cacheComponents is enabled (next.config.ts).
import { beforeTurn, resetThread, streamTurn } from "@/lib/agent/agent";
import { createChatHandlers } from "@/lib/api/chat";
import { createPostgresRateLimiter, RATE_LIMIT, type RateLimiter } from "@/lib/api/rate-limit";
import { getPool } from "@/lib/db";
import { rateLimitSecret } from "@/lib/security/server-config";

// The rate limit in Postgres (app.check_rate_limit), created on the first request so that building the app needs no
// database URL or secret. The server does not start without RATE_LIMIT_SECRET (instrumentation.ts).
let pgLimiter: RateLimiter | undefined;
const limiter: RateLimiter = {
  check: async (ip) => {
    pgLimiter ??= createPostgresRateLimiter(getPool(), { secret: rateLimitSecret(), ...RATE_LIMIT });
    return pgLimiter.check(ip);
  },
};

const handlers = createChatHandlers({ streamTurn, resetThread, beforeTurn, limiter });

export const POST = handlers.POST;
export const DELETE = handlers.DELETE;
