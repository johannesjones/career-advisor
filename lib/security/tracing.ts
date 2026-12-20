// LangSmith tracing must stay off: a trace would send to the tracing service what callbacks receive, and an attached
// résumé reaches the agent model's start event (as the run's call options) and the extraction model's prompt
// (docs/SUPABASE_PLAN.md, step 5a). The server refuses to start (instrumentation.ts) and no chat model is created
// (lib/llm.ts) while any switch is on.
//
// The switches, as the installed packages read them: @langchain/core 1.2.17 (dist/utils/callbacks.js, isTracingEnabled)
// turns tracing on when any of these four is "true"; langsmith 0.10.10 (isEnvTracingEnabled) reads TRACING_V2 and
// TRACING under both prefixes. This check is stricter than both: any value except empty or "false" counts as on.
export const TRACING_SWITCHES = ["LANGSMITH_TRACING_V2", "LANGCHAIN_TRACING_V2", "LANGSMITH_TRACING", "LANGCHAIN_TRACING"] as const;

export function tracingSwitchesOn(env: Record<string, string | undefined> = process.env): string[] {
  return TRACING_SWITCHES.filter((name) => {
    const value = env[name]?.trim().toLowerCase();
    return value !== undefined && value !== "" && value !== "false";
  });
}

export function assertTracingOff(env: Record<string, string | undefined> = process.env): void {
  const on = tracingSwitchesOn(env);
  if (on.length === 0) return;
  throw new Error(
    `LangSmith tracing must stay off, but ${on.join(", ")} ${on.length === 1 ? "is" : "are"} set. Tracing would send ` +
      `attached résumés and conversations to the tracing service. Remove ${on.length === 1 ? "this variable" : "these variables"} ` +
      `(or set ${on.length === 1 ? "it" : "them"} to "false") and start again.`,
  );
}
