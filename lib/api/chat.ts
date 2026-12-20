// Request handling for /api/chat, separate from the route file so it can be tested with the agent mocked.
// POST streams the agent's events as newline-delimited JSON; DELETE resets a conversation.
// Logs contain only event types, timings, tool names and token counts, never message or résumé text.
// The résumé is never part of the message the conversation stores; see composeMessage.
import { z } from "zod";
import { CONVERSATION_STORE_UNREACHABLE, KNOWLEDGE_BASE_UNREACHABLE, type AgentEvent, type ErrorEvent, type TurnResult, type WireEvent } from "@/lib/contract";
import { RateLimitUnavailableError, type RateLimiter } from "@/lib/api/rate-limit";
import { checkInput, REJECTION_MESSAGE } from "@/lib/security/input-guard";

export const MAX_MESSAGE_CHARS = 2000;
export const MAX_RESUME_CHARS = 8000;
const MAX_BODY_CHARS = 20_000;

// Annex A4 of docs/SUPABASE_PLAN.md: the rate limit fails closed. If its database cannot be reached, POST and DELETE
// answer 503 with this text and nothing reaches the model or the conversation store.
export const SERVICE_UNAVAILABLE_MESSAGE = "The service is temporarily unavailable. Please try again in a minute.";

export const chatRequestSchema = z
  .object({
    threadId: z.string().uuid(),
    message: z.string().trim().min(1).max(MAX_MESSAGE_CHARS),
    resumeText: z.string().trim().max(MAX_RESUME_CHARS).optional(),
  })
  .strict();

type StreamTurn = (threadId: string, message: string, agent?: undefined, signal?: AbortSignal, outputGuard?: undefined, attachments?: { resumeText?: string }) => AsyncGenerator<AgentEvent>;

export type ChatDeps = {
  streamTurn: StreamTurn;
  resetThread: (threadId: string) => Promise<void>;
  // runs before every turn: deletes the thread first if it expired (lib/agent/agent.ts)
  beforeTurn?: (threadId: string) => Promise<void>;
  limiter: RateLimiter;
  log?: (entry: Record<string, unknown>) => void;
};

const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const badRequest = (message: string, fields?: string[]) => json({ error: { code: "invalid_request", message, ...(fields ? { fields } : {}) } }, 400);

export function clientKey(request: Request): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0].trim() || request.headers.get("x-real-ip") || "local";
}

// The message the agent sees and the conversation stores. An attached résumé appears only as a placeholder with its
// length; the text itself goes to analyze_resume as run context for this request (decision D1, option d).
export function composeMessage(message: string, resumeText?: string): string {
  if (!resumeText) return message;
  return `${message}\n\n[Résumé attached to this message: ${resumeText.length.toLocaleString("en")} characters]`;
}

// Readable error events; never a stack trace or internal details.
export function describeError(error: unknown): Omit<ErrorEvent, "type"> {
  const e = error as { status?: number; name?: string; message?: string; cause?: unknown };
  const message = typeof e?.message === "string" ? e.message : "";
  // Checked first: a database error can contain ECONNREFUSED or ENOTFOUND, which below would mean the language model.
  if (message.includes(CONVERSATION_STORE_UNREACHABLE)) {
    return { code: "conversation_store_unavailable", message: "The conversation storage is not reachable right now, so the chat cannot continue. Please try again in a minute." };
  }
  if (message.includes(KNOWLEDGE_BASE_UNREACHABLE)) {
    return { code: "knowledge_base_unavailable", message: "The knowledge base is not reachable right now, so the report could not be searched. Please try again in a minute." };
  }
  if (message.includes("Missing environment variable")) return { code: "server_config", message: "The server is not configured correctly (missing API key)." };
  if (e?.name === "AbortError") return { code: "aborted", message: "The request was cancelled." };
  if (typeof e?.status === "number") {
    if (e.status === 401 || e.status === 403) return { code: "llm_auth", message: "The language model service rejected the request (API key). Please check the server configuration." };
    if (e.status === 429) return { code: "llm_rate_limited", message: "The language model service is busy (rate limit). Please wait a moment and try again." };
    if (e.status >= 500) return { code: "llm_unavailable", message: "The language model service is temporarily unavailable. Please try again." };
    return { code: "llm_error", message: `The language model service returned an error (HTTP ${e.status}).` };
  }
  if (e?.name === "APIConnectionError" || e?.name === "APIConnectionTimeoutError" || /fetch failed|ECONNREFUSED|ENOTFOUND/.test(message)) {
    return { code: "llm_unreachable", message: "The language model service could not be reached. Please check the network and try again." };
  }
  return { code: "internal_error", message: "Something went wrong while answering. Please try again." };
}

function usageLog(result: TurnResult) {
  return {
    toolCalls: result.toolCalls.map((t) => `${t.name}:${t.ok ? "ok" : "error"}`),
    modelCalls: result.usage.modelCalls,
    tokens: result.usage.total,
    costUsd: result.usage.costUsd,
  };
}

export function createChatHandlers(deps: ChatDeps) {
  const log = deps.log ?? ((entry) => console.info(JSON.stringify(entry)));

  // Runs first in POST and DELETE: a refused or failed check returns before the body is read, so nothing reaches the
  // model or the conversation store. The IP is passed to the limiter only; it is never logged.
  async function rateLimited(request: Request): Promise<Response | undefined> {
    let result: { allowed: boolean; retryAfterSeconds: number };
    try {
      result = await deps.limiter.check(clientKey(request));
    } catch (error) {
      if (error instanceof RateLimitUnavailableError && error.unreachable) {
        log({ event: "rate_limit_check", status: "error", code: "service_unavailable" });
        return json({ error: { code: "service_unavailable", message: SERVICE_UNAVAILABLE_MESSAGE } }, 503);
      }
      // a failed query (e.g. the migration is missing) or a configuration error: refused as well
      const described = describeError(error);
      log({ event: "rate_limit_check", status: "error", code: described.code });
      return json({ error: described }, 500);
    }
    const { allowed, retryAfterSeconds } = result;
    if (allowed) return undefined;
    log({ event: "rate_limited", retryAfterSeconds });
    return json(
      { error: { code: "rate_limited", message: `Too many requests. Please wait ${retryAfterSeconds} seconds.`, retryAfterSeconds } },
      429,
      { "Retry-After": String(retryAfterSeconds) },
    );
  }

  async function POST(request: Request): Promise<Response> {
    const limited = await rateLimited(request);
    if (limited) return limited;

    const raw = await request.text();
    if (raw.length > MAX_BODY_CHARS) return badRequest("Request body is too large.");
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return badRequest("Request body must be JSON.");
    }
    const parsed = chatRequestSchema.safeParse(body);
    if (!parsed.success) {
      // field names and limits only, never the submitted values
      const fields = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "body"))];
      return badRequest(
        `Invalid request: ${fields.join(", ")}. Expected threadId (UUID), message (1-${MAX_MESSAGE_CHARS} characters) and optional resumeText (max. ${MAX_RESUME_CHARS} characters).`,
        fields,
      );
    }

    // layer 1 of the injection protection: invisible characters removed, high-confidence attack phrases rejected
    const guarded = checkInput({ message: parsed.data.message, resumeText: parsed.data.resumeText });
    if (guarded.rejected) {
      log({ event: "input_rejected", flags: guarded.flags });
      return json({ error: { code: "input_rejected", message: REJECTION_MESSAGE } }, 400);
    }
    const { threadId } = parsed.data;
    const message = guarded.message.trim();
    const resumeText = guarded.resumeText?.trim() || undefined;
    if (!message) return badRequest("Invalid request: message. The message is empty after removing invisible characters.", ["message"]);
    const abort = new AbortController();
    request.signal.addEventListener("abort", () => abort.abort());
    const started = Date.now();
    // inside the event stream, so an error in beforeTurn reaches the client as an error event like any other
    async function* turn(): AsyncGenerator<AgentEvent> {
      await deps.beforeTurn?.(threadId);
      yield* deps.streamTurn(threadId, composeMessage(message, resumeText), undefined, abort.signal, undefined, resumeText ? { resumeText } : {});
    }
    const events = turn();
    const encoder = new TextEncoder();
    const send = (controller: ReadableStreamDefaultController<Uint8Array>, event: WireEvent) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await events.next();
          if (done) {
            controller.close();
            return;
          }
          send(controller, value.type === "answer_replaced" ? { type: "answer_replaced", answer: value.answer, reason: "policy" } : value);
          if (value.type === "answer_replaced") log({ event: "answer_replaced" });
          if (value.type === "done") {
            log({ event: "chat_turn", status: "ok", ms: Date.now() - started, resume: Boolean(resumeText), flags: guarded.flags, ...usageLog(value.result) });
            controller.close();
          }
        } catch (error) {
          const described = describeError(error);
          log({ event: "chat_turn", status: "error", code: described.code, ms: Date.now() - started });
          send(controller, { type: "error", ...described });
          controller.close();
        }
      },
      async cancel() {
        abort.abort();
        await events.return(undefined);
        log({ event: "chat_turn", status: "cancelled", ms: Date.now() - started });
      },
    });

    return new Response(stream, {
      headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  }

  async function DELETE(request: Request): Promise<Response> {
    const limited = await rateLimited(request);
    if (limited) return limited;
    const threadId = new URL(request.url).searchParams.get("threadId");
    if (!z.string().uuid().safeParse(threadId).success) return badRequest("Query parameter threadId must be a UUID.", ["threadId"]);
    try {
      await deps.resetThread(threadId!);
    } catch (error) {
      const described = describeError(error);
      log({ event: "thread_reset", status: "error", code: described.code });
      return json({ error: described }, described.code === "conversation_store_unavailable" ? 503 : 500);
    }
    log({ event: "thread_reset" });
    return json({ ok: true }, 200);
  }

  return { POST, DELETE };
}
