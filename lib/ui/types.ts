// Client-side view of the events streamed by /api/chat (mirrors lib/agent/agent.ts and lib/api/chat.ts without importing server code).
export type Source = { title: string; url?: string; page?: number; section?: string };

export type ToolCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  error?: string;
  caveats?: string[];
  details?: Record<string, unknown>;
};

export type TurnResult = {
  answer: string;
  toolCalls: ToolCall[];
  sources: Source[];
  usage: {
    agent: { inputTokens: number; outputTokens: number };
    total: { inputTokens: number; outputTokens: number };
    costUsd: number;
    costSource: "openrouter" | "estimated" | "mixed" | "none";
    modelCalls: number;
  };
};

export type StreamEvent =
  | { type: "tool_start"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_end"; call: ToolCall }
  | { type: "token"; text: string }
  | { type: "answer_replaced"; answer: string; reason: string }
  | { type: "done"; result: TurnResult }
  | { type: "error"; code: string; message: string };

export type ChatMessage =
  | { id: string; role: "user"; text: string; resumeChars?: number }
  | {
      id: string;
      role: "assistant";
      text: string;
      toolCalls: ToolCall[];
      runningTools: { id: string; name: string }[];
      sources: Source[];
      usage?: TurnResult["usage"];
      error?: { code: string; message: string };
      done: boolean;
    };
