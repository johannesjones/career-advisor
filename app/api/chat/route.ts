// POST /api/chat streams the career advisor's events as newline-delimited JSON; DELETE /api/chat?threadId=... resets a conversation.
// Runs in the Node.js runtime, which the Postgres driver (pg) and the agent need. Node.js is the default; an explicit
// `export const runtime = "nodejs"` is rejected while cacheComponents is enabled (next.config.ts).
import { beforeTurn, resetThread, streamTurn } from "@/lib/agent/agent";
import { createChatHandlers } from "@/lib/api/chat";
import { createRateLimiter } from "@/lib/api/rate-limit";

const handlers = createChatHandlers({
  streamTurn,
  resetThread,
  beforeTurn,
  limiter: createRateLimiter({ limit: 20, windowMs: 60_000 }),
});

export const POST = handlers.POST;
export const DELETE = handlers.DELETE;
