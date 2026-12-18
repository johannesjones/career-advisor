// Career advisor agent: createAgent (LangChain v1) with the six tools, in-memory checkpointer per thread_id,
// trimmed model input, hard limits on model and tool calls, and conversations that expire 24 hours after the last message.
import { z } from "zod";
import { createAgent, createMiddleware, modelCallLimitMiddleware, toolCallLimitMiddleware, countTokensApproximately } from "langchain";
import { GraphRecursionError, MemorySaver } from "@langchain/langgraph";
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, trimMessages, type BaseMessage } from "@langchain/core/messages";
import { CostTracker } from "@/lib/agent/cost";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { getChatModel } from "@/lib/llm";
import { REPEATABLE_PHRASES, SYSTEM_PROMPT } from "@/lib/agent/prompts";
import { createOutputGuard, REPLACED_ANSWER, type OutputGuard } from "@/lib/security/output-guard";
import { presentationOf, tools } from "@/lib/tools";
import type { AgentEvent, ToolCallRecord, ToolSource, TokenUsage, TurnResult } from "@/lib/contract";

export const LIMITS = {
  historyTokens: 6000, // approximate token budget for the conversation sent to the model (system prompt excluded)
  modelCallsPerTurn: 6,
  toolCallsPerTurn: 6,
  recursionLimit: 60, // graph steps per turn (one model + tool round is ~5 steps incl. middleware), a last safety net
};

// Sends only the most recent messages within the token budget, starting at a user message so no
// tool result is cut off from its tool call. The checkpointer still keeps the full thread.
const trimHistory = createMiddleware({
  name: "TrimHistory",
  wrapModelCall: async (request, handler) => {
    const messages = await trimMessages(request.messages, {
      maxTokens: LIMITS.historyTokens,
      strategy: "last",
      tokenCounter: countTokensApproximately,
      startOn: "human",
      includeSystem: false,
    });
    return handler({ ...request, messages });
  },
});

type AgentDeps = { model?: BaseChatModel; tools?: StructuredToolInterface[]; checkpointer?: MemorySaver };

// Per-run values that must not be stored with the conversation: the résumé attached to this request (decision D1,
// option d). LangGraph keeps runtime context out of the checkpoint and out of the tracing metadata; `configurable`
// would put string values into the tracing metadata of every callback.
const contextSchema = z.object({ resumeText: z.string().optional() });
export type TurnAttachments = z.infer<typeof contextSchema>;

// Dependencies are injectable for tests (fake model and tools); the defaults are the real ones.
export function createCareerAgent(deps: AgentDeps = {}) {
  return createAgent({
    model: deps.model ?? getChatModel(),
    tools: deps.tools ?? tools,
    systemPrompt: SYSTEM_PROMPT,
    contextSchema,
    checkpointer: deps.checkpointer ?? new MemorySaver(),
    middleware: [
      trimHistory,
      modelCallLimitMiddleware({ runLimit: LIMITS.modelCallsPerTurn, exitBehavior: "end" }),
      toolCallLimitMiddleware({ runLimit: LIMITS.toolCallsPerTurn, exitBehavior: "continue" }),
    ],
  });
}

export type CareerAgent = ReturnType<typeof createCareerAgent>;

// The checkpointer (conversation state) lives on globalThis so Next.js dev reloads do not drop conversations; the agent
// itself is rebuilt per module load so code changes take effect. Threads are kept until reset, expiry or process end.
const shared = globalThis as typeof globalThis & { __careerCheckpointer?: MemorySaver; __careerThreadExpiry?: ThreadExpiry };
const checkpointer = (shared.__careerCheckpointer ??= new MemorySaver());

export const THREAD_TTL_MS = 24 * 60 * 60 * 1000; // decision D2: 24 hours after the last message
export const SWEEP_INTERVAL_MS = 15 * 60 * 1000; // annex A3: the app-side sweep runs at most every 15 minutes

export type ThreadExpiry = { beforeTurn: (threadId: string) => Promise<void>; forget: (threadId: string) => void };

// Expiry for the in-memory store (decision D7, annex A3), in front of every turn: a thread whose last message is older
// than the TTL is deleted before the new message is added, so it is never continued; at most every sweepMs, every
// expired thread is deleted too. Step 5b replaces this with the threads table, purge_expired_threads and pg_cron.
export function createThreadExpiry(options: { deleteThread: (threadId: string) => Promise<void>; ttlMs?: number; sweepMs?: number; now?: () => number }): ThreadExpiry {
  const { deleteThread, ttlMs = THREAD_TTL_MS, sweepMs = SWEEP_INTERVAL_MS, now = Date.now } = options;
  const lastMessage = new Map<string, number>();
  let lastSweep = Number.NEGATIVE_INFINITY;
  const expired = (at: number, t: number) => t - at >= ttlMs;
  return {
    async beforeTurn(threadId) {
      const t = now();
      if (t - lastSweep >= sweepMs) {
        lastSweep = t;
        for (const [id, at] of [...lastMessage]) {
          if (!expired(at, t)) continue;
          await deleteThread(id);
          lastMessage.delete(id);
        }
      }
      const at = lastMessage.get(threadId);
      if (at !== undefined && expired(at, t)) await deleteThread(threadId);
      lastMessage.set(threadId, t);
    },
    forget(threadId) {
      lastMessage.delete(threadId);
    },
  };
}

const threadExpiry = (shared.__careerThreadExpiry ??= createThreadExpiry({ deleteThread: (id) => checkpointer.deleteThread(id) }));

// Called by the API before every turn of the shared agent.
export function beforeTurn(threadId: string): Promise<void> {
  return threadExpiry.beforeTurn(threadId);
}

let agent: CareerAgent | undefined;

export function getAgent(): CareerAgent {
  agent ??= createCareerAgent({ checkpointer });
  return agent;
}

// Removes a conversation, with its résumé analysis, from memory ("New conversation").
export async function resetThread(threadId: string): Promise<void> {
  await checkpointer.deleteThread(threadId);
  threadExpiry.forget(threadId);
}

let defaultGuard: OutputGuard | undefined;

// Layer 2 of the injection protection, built from the system prompt and the tool descriptions.
function getOutputGuard(): OutputGuard {
  defaultGuard ??= createOutputGuard([SYSTEM_PROMPT, ...tools.map((t) => t.description)], REPEATABLE_PHRASES, [process.env.OPENROUTER_API_KEY]);
  return defaultGuard;
}

export const LIMIT_REACHED_ANSWER =
  "I could not complete this request within the step limit. Please ask a more specific question. / Ich konnte die Anfrage nicht innerhalb des Schrittlimits abschließen. Bitte stelle eine konkretere Frage.";

// Each tool defines how its calls are shown (lib/tools/<tool>.ts, presentation), e.g. the résumé tool records only the résumé's length.
export function redactArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  return presentationOf(name)?.redactArgs?.(args) ?? args;
}

type ParsedToolResult = { ok?: boolean; data?: Record<string, unknown>; sources?: ToolSource[]; caveats?: string[]; error?: string };

// The parts of a tool result the UI shows in its tool card.
export function toolDetails(name: string, result: ParsedToolResult): Record<string, unknown> | undefined {
  if (!result.ok || !result.data) return undefined;
  return presentationOf(name)?.details?.(result.data);
}

function parseToolContent(content: unknown): ParsedToolResult {
  try {
    return JSON.parse(typeof content === "string" ? content : JSON.stringify(content));
  } catch {
    return { ok: false, error: typeof content === "string" ? content.slice(0, 300) : "unreadable tool result" };
  }
}

// One-line summary of a tool result for the UI.
export function summarizeToolResult(name: string, result: ParsedToolResult): string {
  if (!result.ok) return `error: ${result.error ?? "unknown error"}`;
  return presentationOf(name)?.summarize(result.data ?? {}) ?? "ok";
}

function addUsage(target: TokenUsage, message: { usage_metadata?: { input_tokens?: number; output_tokens?: number } }) {
  target.inputTokens += message.usage_metadata?.input_tokens ?? 0;
  target.outputTokens += message.usage_metadata?.output_tokens ?? 0;
}

function sourceKey(s: ToolSource) {
  return `${s.title}|${s.page ?? s.url ?? ""}`;
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (typeof part === "string" ? part : part?.type === "text" ? part.text : "")).join("")
      : "";

// Runs one user turn and yields progress events; the last event carries the full result. attachments.resumeText reaches
// analyze_resume for this run only; the message itself should carry only a placeholder for it (lib/api/chat.ts).
export async function* streamTurn(
  threadId: string,
  userMessage: string,
  careerAgent: CareerAgent = getAgent(),
  signal?: AbortSignal,
  outputGuard: OutputGuard = getOutputGuard(),
  attachments: TurnAttachments = {},
): AsyncGenerator<AgentEvent> {
  const message = userMessage.trim();
  if (!message) throw new Error("Message must not be empty.");

  const costTracker = new CostTracker();
  const agentUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  const pending = new Map<string, { name: string; args: Record<string, unknown> }>();
  const finished = new Set<string>(); // middleware nodes repeat messages in their updates
  const toolTexts: string[] = []; // raw tool results of this turn: the answer may quote them
  const toolCalls: ToolCallRecord[] = [];
  const sources = new Map<string, ToolSource>();
  let answer = "";
  let modelCalls = 0;

  const stream = await careerAgent.stream(
    { messages: [new HumanMessage(message)] },
    {
      configurable: { thread_id: threadId },
      context: attachments,
      recursionLimit: LIMITS.recursionLimit,
      streamMode: ["updates", "messages"],
      callbacks: [costTracker],
      signal,
    },
  );

  try {
    for await (const [mode, chunk] of stream as AsyncIterable<[string, unknown]>) {
      if (mode === "messages") {
        // Answer tokens of the agent's own model node only (tools make their own LLM calls).
        const [part, metadata] = chunk as [BaseMessage, { langgraph_node?: string }];
        if (metadata?.langgraph_node === "model_request" && AIMessageChunk.isInstance(part)) {
          const text = textOf(part.content);
          if (text) yield { type: "token", text };
        }
        continue;
      }

      for (const [node, update] of Object.entries(chunk as Record<string, { messages?: BaseMessage[] } | undefined>)) {
        for (const m of update?.messages ?? []) {
          if (AIMessage.isInstance(m) && node === "model_request") {
            modelCalls++;
            addUsage(agentUsage, m);
            for (const call of m.tool_calls ?? []) {
              const id = call.id ?? `${call.name}-${pending.size}`;
              const args = redactArgs(call.name, call.args);
              pending.set(id, { name: call.name, args });
              const shown = presentationOf(call.name);
              yield { type: "tool_start", id, name: call.name, label: shown?.label ?? call.name, progress: shown?.progress ?? "Working…", args };
            }
            if (!m.tool_calls?.length) answer = textOf(m.content);
          } else if (ToolMessage.isInstance(m) && node === "tools" && !finished.has(m.tool_call_id)) {
            const id = m.tool_call_id;
            finished.add(id);
            const started = pending.get(id) ?? { name: m.name ?? "unknown", args: {} };
            toolTexts.push(typeof m.content === "string" ? m.content : JSON.stringify(m.content));
            const parsed = parseToolContent(m.content);
            const record: ToolCallRecord = {
              id,
              name: started.name,
              label: presentationOf(started.name)?.label ?? started.name,
              args: started.args,
              ok: parsed.ok === true,
              summary: summarizeToolResult(started.name, parsed),
              ...(parsed.ok ? {} : { error: parsed.error ?? "unknown error" }),
              ...(parsed.caveats?.length ? { caveats: parsed.caveats } : {}),
              ...(toolDetails(started.name, parsed) ? { details: toolDetails(started.name, parsed) } : {}),
            };
            for (const s of parsed.sources ?? []) sources.set(sourceKey(s), s);
            toolCalls.push(record);
            yield { type: "tool_end", call: record };
          }
        }
      }
    }
  } catch (error) {
    // The recursion limit is the last safety net; report it like the call limits instead of failing the turn.
    if (!(error instanceof GraphRecursionError)) throw error;
    answer = "";
  }

  // A call limit can end the run before the model writes a final answer.
  if (!answer.trim()) answer = LIMIT_REACHED_ANSWER;

  const check = outputGuard(answer, { allowedTexts: [message, ...toolTexts] });
  if (!check.ok) {
    answer = REPLACED_ANSWER;
    yield { type: "answer_replaced", answer, reason: check.reason };
  }

  yield {
    type: "done",
    result: {
      threadId,
      answer,
      toolCalls,
      sources: [...sources.values()],
      usage: { agent: agentUsage, total: costTracker.usage, costUsd: costTracker.costUsd, costSource: costTracker.costSource, modelCalls },
    },
  };
}

// Convenience wrapper for callers that do not need progress events.
export async function runTurn(threadId: string, userMessage: string, careerAgent?: CareerAgent, outputGuard?: OutputGuard, attachments?: TurnAttachments): Promise<TurnResult> {
  for await (const event of streamTurn(threadId, userMessage, careerAgent, undefined, outputGuard, attachments)) {
    if (event.type === "done") return event.result;
  }
  throw new Error("Agent run ended without a result.");
}
