// Shared result shape for all agent tools. Tools never throw: errors become { ok: false, error }.
import type { ToolSource } from "@/lib/contract";

export type ToolResult<T> = {
  ok: boolean;
  data?: T;
  sources?: ToolSource[];
  caveats?: string[];
  error?: string;
};

// How a call of the tool is shown: label and progress text for the browser, a one-line summary and a UI-safe
// subset of the result for the tool card, and optional redaction of the arguments that are recorded.
export type ToolPresentation = {
  label: string;
  progress: string;
  summarize: (data: Record<string, unknown>) => string;
  details?: (data: Record<string, unknown>) => Record<string, unknown>;
  redactArgs?: (args: Record<string, unknown>) => Record<string, unknown>;
};

export const ok = <T>(data: T, extra: Pick<ToolResult<T>, "sources" | "caveats"> = {}): ToolResult<T> => ({ ok: true, data, ...extra });

export const fail = (error: string, caveats?: string[]): ToolResult<never> => ({ ok: false, error, ...(caveats ? { caveats } : {}) });

// Runs a tool body and serializes the result; unexpected exceptions are reported, not rethrown.
export async function runTool<T>(name: string, body: () => Promise<ToolResult<T>>): Promise<string> {
  try {
    return JSON.stringify(await body());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return JSON.stringify(fail(`${name} failed: ${message}`));
  }
}
