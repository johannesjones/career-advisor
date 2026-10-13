// Career advisor agent: createAgent (LangChain v1) with the four tools, in-memory checkpointer per thread_id,
// trimmed model input and hard limits on model and tool calls.
import { createAgent, createMiddleware, modelCallLimitMiddleware, toolCallLimitMiddleware, countTokensApproximately } from "langchain";
import { GraphRecursionError, MemorySaver } from "@langchain/langgraph";
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, trimMessages, type BaseMessage } from "@langchain/core/messages";
import { CostTracker, type CostSource, type TokenUsage } from "@/lib/agent/cost";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { getChatModel } from "@/lib/llm";
import { REPEATABLE_PHRASES, SYSTEM_PROMPT } from "@/lib/agent/prompts";
import { createOutputGuard, REPLACED_ANSWER, type OutputGuard } from "@/lib/security/output-guard";
import { tools } from "@/lib/tools";
import type { ToolSource } from "@/lib/tools/result";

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

// Dependencies are injectable for tests (fake model and tools); the defaults are the real ones.
export function createCareerAgent(deps: AgentDeps = {}) {
  return createAgent({
    model: deps.model ?? getChatModel(),
    tools: deps.tools ?? tools,
    systemPrompt: SYSTEM_PROMPT,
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
// itself is rebuilt per module load so code changes take effect. Threads are kept until reset or process end.
const shared = globalThis as typeof globalThis & { __careerCheckpointer?: MemorySaver };
const checkpointer = (shared.__careerCheckpointer ??= new MemorySaver());

let agent: CareerAgent | undefined;

export function getAgent(): CareerAgent {
  agent ??= createCareerAgent({ checkpointer });
  return agent;
}

// Removes a conversation (and any résumé pasted in it) from memory.
export async function resetThread(threadId: string): Promise<void> {
  await checkpointer.deleteThread(threadId);
}

export type ToolCallRecord = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  error?: string;
  caveats?: string[];
  details?: Record<string, unknown>; // UI-safe subset of the tool result (no report text)
};

export type { TokenUsage } from "@/lib/agent/cost";

export type TurnResult = {
  threadId: string;
  answer: string;
  toolCalls: ToolCallRecord[];
  sources: ToolSource[];
  usage: {
    agent: TokenUsage; // the agent's own model calls
    total: TokenUsage; // including LLM calls inside tools (query generation, résumé extraction); embeddings not included
    costUsd: number; // all chat-model calls of the turn, incl. tools; embeddings not included
    costSource: CostSource; // "openrouter" = reported by OpenRouter, "estimated" = tokens x MODEL_PRICES
    modelCalls: number;
  };
};

export type AgentEvent =
  | { type: "tool_start"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_end"; call: ToolCallRecord }
  | { type: "token"; text: string }
  | { type: "answer_replaced"; answer: string; reason: string } // layer 2: the streamed answer failed the output check
  | { type: "done"; result: TurnResult };

let defaultGuard: OutputGuard | undefined;

// Layer 2 of the injection protection, built from the system prompt and the tool descriptions.
function getOutputGuard(): OutputGuard {
  defaultGuard ??= createOutputGuard([SYSTEM_PROMPT, ...tools.map((t) => t.description)], REPEATABLE_PHRASES, [process.env.OPENROUTER_API_KEY]);
  return defaultGuard;
}

export const LIMIT_REACHED_ANSWER =
  "I could not complete this request within the step limit. Please ask a more specific question. / Ich konnte die Anfrage nicht innerhalb des Schrittlimits abschließen. Bitte stelle eine konkretere Frage.";

// The résumé is user data: tool-call records show only its length.
export function redactArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== "analyze_resume" || typeof args.resumeText !== "string") return args;
  return { ...args, resumeText: `[résumé, ${args.resumeText.length} characters]` };
}

type ParsedToolResult = { ok?: boolean; data?: Record<string, unknown>; sources?: ToolSource[]; caveats?: string[]; error?: string };

// The parts of a tool result the UI shows in its tool card. Report passages are left out (sources cover them).
export function toolDetails(name: string, result: ParsedToolResult): Record<string, unknown> | undefined {
  const d = result.data;
  if (!result.ok || !d) return undefined;
  switch (name) {
    case "search_knowledge_base": {
      const chunks = (d.chunks as { page: number; section?: string; subsection?: string; economy?: string }[] | undefined) ?? [];
      return { filter: d.filter ?? null, passages: chunks.map(({ page, section, subsection, economy }) => ({ page, section: subsection ?? section, economy })) };
    }
    case "search_jobs":
      return { totalFound: d.totalFound, jobs: d.jobs };
    case "compare_earnings":
      return { year: d.year, unit: d.unit, earnings: d.earnings };
    case "get_skills_outlook":
      return { rankBy: d.rankBy, only: d.only, skills: d.skills };
    case "get_jobs_outlook":
      return { list: d.list, title: d.title, entries: d.entries };
    case "analyze_resume": {
      type Finding = { skill: string; netIncrease2025_2030: number; evidence?: string; citations?: { page: number }[] };
      const slim = (key: string) =>
        ((d[key] as Finding[] | undefined) ?? []).map((f) => ({
          skill: f.skill,
          netIncrease: f.netIncrease2025_2030,
          evidence: f.evidence,
          pages: [...new Set((f.citations ?? []).map((c) => c.page))].sort((a, b) => a - b),
        }));
      return {
        skillsOnTheRisePresent: slim("skillsOnTheRisePresent"),
        skillsOnTheRiseMissing: slim("skillsOnTheRiseMissing"),
        presentWithNetDecline: slim("presentWithNetDecline"),
        otherMatchedSkills: slim("otherMatchedSkills"),
      };
    }
    default:
      return undefined;
  }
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
  const d = result.data ?? {};
  switch (name) {
    case "search_knowledge_base": {
      const chunks = (d.chunks as { page: number }[] | undefined) ?? [];
      return `${chunks.length} passages, pages ${[...new Set(chunks.map((c) => c.page))].join(", ")}`;
    }
    case "search_jobs": {
      const jobs = (d.jobs as unknown[] | undefined) ?? [];
      return `${jobs.length} of ${d.totalFound ?? jobs.length} jobs`;
    }
    case "compare_earnings": {
      const rows = (d.earnings as { occupationGroup: string; country: string; hourlyEarningsEur: number | null }[] | undefined) ?? [];
      const groups = [...new Set(rows.map((r) => r.occupationGroup))];
      return `${groups
        .map((g) => `${g}: ${rows.filter((r) => r.occupationGroup === g).map((r) => `${r.country} ${r.hourlyEarningsEur ?? "n/a"} EUR/h`).join(", ")}`)
        .join("; ")} (2022)`;
    }
    case "analyze_resume": {
      const count = (key: string) => ((d[key] as unknown[] | undefined) ?? []).length;
      return `rising present ${count("skillsOnTheRisePresent")}, rising missing ${count("skillsOnTheRiseMissing")}, net decline ${count("presentWithNetDecline")}, other ${count("otherMatchedSkills")}`;
    }
    case "get_jobs_outlook": {
      const entries = (d.entries as { list: string }[] | undefined) ?? [];
      return entries.length ? `${entries.length} jobs from ${[...new Set(entries.map((e) => e.list))].join(", ")}` : "job not in the report's top-15 rankings";
    }
    case "get_skills_outlook": {
      const skills = (d.skills as { skill: string }[] | undefined) ?? [];
      return `${skills.length} skills ranked by ${d.rankBy === "coreShare2025" ? "core share 2025" : "net increase 2025-2030"}${d.only && d.only !== "all" ? ` (${d.only})` : ""}`;
    }
    default:
      return "ok";
  }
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

// Runs one user turn and yields progress events; the last event carries the full result.
export async function* streamTurn(
  threadId: string,
  userMessage: string,
  careerAgent: CareerAgent = getAgent(),
  signal?: AbortSignal,
  outputGuard: OutputGuard = getOutputGuard(),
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
              yield { type: "tool_start", id, name: call.name, args };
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
export async function runTurn(threadId: string, userMessage: string, careerAgent?: CareerAgent, outputGuard?: OutputGuard): Promise<TurnResult> {
  for await (const event of streamTurn(threadId, userMessage, careerAgent, undefined, outputGuard)) {
    if (event.type === "done") return event.result;
  }
  throw new Error("Agent run ended without a result.");
}
