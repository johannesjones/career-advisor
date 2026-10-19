// Browser-side chat state. The event and result types the server streams come from lib/contract.ts.
import type { ToolCallRecord, ToolSource, TurnResult } from "@/lib/contract";

export type ChatMessage =
  | { id: string; role: "user"; text: string; resumeChars?: number }
  | {
      id: string;
      role: "assistant";
      text: string;
      toolCalls: ToolCallRecord[];
      runningTools: { id: string; name: string; progress: string }[];
      sources: ToolSource[];
      usage?: TurnResult["usage"];
      error?: { code: string; message: string };
      done: boolean;
    };
