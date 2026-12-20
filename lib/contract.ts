// The /api/chat wire contract: the events the server streams and the result of a turn.
// Shared by the server (agent, API handler) and the browser (app/), so this file has no imports: types, plus one marker
// string that both sides match on.

// Every error that means "the report search could not reach its store" starts with this text, whether it reaches the
// browser as a tool error or as a turn error. The UI and lib/api/chat.ts recognise it by this marker only.
export const KNOWLEDGE_BASE_UNREACHABLE = "Cannot reach the knowledge base";

// The same for the conversation store (agent_state in Postgres): without it no turn can start or be saved.
export const CONVERSATION_STORE_UNREACHABLE = "Cannot reach the conversation store";

export type ToolSource = { title: string; url?: string; page?: number; section?: string };

export type TokenUsage = { inputTokens: number; outputTokens: number };
export type CostSource = "openrouter" | "estimated" | "mixed" | "none";

export type ToolCallRecord = {
  id: string;
  name: string;
  label: string; // display name for the tool card
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  error?: string;
  caveats?: string[];
  details?: Record<string, unknown>; // UI-safe subset of the tool result (no report text)
};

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
  | { type: "tool_start"; id: string; name: string; label: string; progress: string; args: Record<string, unknown> } // progress: status line while the tool runs
  | { type: "tool_end"; call: ToolCallRecord }
  | { type: "token"; text: string }
  | { type: "answer_replaced"; answer: string; reason: string } // layer 2: the streamed answer failed the output check
  | { type: "done"; result: TurnResult };

export type ErrorEvent = { type: "error"; code: string; message: string };

// Everything a client can read from the /api/chat stream.
export type WireEvent = AgentEvent | ErrorEvent;
