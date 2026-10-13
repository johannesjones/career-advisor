// Shared result shape for all agent tools. Tools never throw: errors become { ok: false, error }.

export type ToolSource = { title: string; url?: string; page?: number; section?: string };

export type ToolResult<T> = {
  ok: boolean;
  data?: T;
  sources?: ToolSource[];
  caveats?: string[];
  error?: string;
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
