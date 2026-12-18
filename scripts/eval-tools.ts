// Tool-selection eval: binds the agent's tools to the chat model and checks the FIRST tool call per case,
// without executing any tool (adapted from the course notebook tool_calling_eval).
//   npm run eval:tools [-- --label run1]     (writes data/eval/results/tool_selection_<label>.json)
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import { getChatModel } from "@/lib/llm";
import { SYSTEM_PROMPT } from "@/lib/agent/prompts";
import { tools } from "@/lib/tools";

type Matcher = {
  equals?: unknown;
  oneOf?: unknown[];
  contains?: string;
  setEquals?: string[];
  containsAll?: string[];
  subsetOf?: string[];
  absent?: boolean;
};
type Case = {
  id: string;
  difficulty: string;
  language: string;
  query: string;
  history?: { role: "user" | "assistant"; content: string }[];
  acceptableTools: string[];
  args?: Record<string, Record<string, Matcher>>;
  note?: string;
};
type ToolCall = { name: string; args: Record<string, unknown> };
type Row = {
  id: string;
  difficulty: string;
  language: string;
  expected: string;
  actual: string;
  firstArgs?: Record<string, unknown>;
  toolCorrect: boolean;
  argsCorrect: boolean;
  argFailures: string[];
  falseToolCall: boolean;
  ms: number;
};

// Returns the list of failed checks for one argument (empty = passed).
function checkArg(name: string, value: unknown, m: Matcher): string[] {
  const failures: string[] = [];
  const fail = (what: string) => failures.push(`${name}: ${what}, got ${JSON.stringify(value)}`);
  const asArray = Array.isArray(value) ? value.map(String) : undefined;
  if (m.absent && value !== undefined && value !== null && value !== "") fail("expected absent");
  if ("equals" in m && value !== m.equals) fail(`expected ${JSON.stringify(m.equals)}`);
  if (m.oneOf && !m.oneOf.includes(value ?? null)) fail(`expected one of ${JSON.stringify(m.oneOf)}`);
  if (m.contains && !(typeof value === "string" && value.toLowerCase().includes(m.contains.toLowerCase()))) fail(`expected to contain "${m.contains}"`);
  if (m.setEquals && !(asArray && asArray.length === new Set(asArray).size && asArray.length === m.setEquals.length && m.setEquals.every((v) => asArray.includes(v))))
    fail(`expected set ${JSON.stringify(m.setEquals)}`);
  if (m.containsAll && !(asArray && m.containsAll.every((v) => asArray.includes(v)))) fail(`expected to include ${JSON.stringify(m.containsAll)}`);
  if (m.subsetOf && !(asArray && asArray.every((v) => m.subsetOf!.includes(v)))) fail(`expected subset of ${JSON.stringify(m.subsetOf)}`);
  return failures;
}

function toMessages(c: Case): BaseMessage[] {
  const history = (c.history ?? []).map((h) => (h.role === "user" ? new HumanMessage(h.content) : new AIMessage(h.content)));
  return [new SystemMessage(SYSTEM_PROMPT), ...history, new HumanMessage(c.query)];
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

async function main() {
  const { values } = parseArgs({ options: { label: { type: "string", default: "latest" } } });
  const { cases }: { cases: Case[] } = JSON.parse(await readFile("data/eval/tool_selection_cases.json", "utf8"));
  const model = getChatModel().bindTools(tools);

  const rows: Row[] = [];
  for (const c of cases) {
    const started = performance.now();
    const response = await model.invoke(toMessages(c));
    const calls: ToolCall[] = (response.tool_calls ?? []).map((t) => ({ name: t.name, args: t.args }));
    const first = calls[0];
    const expectsNone = c.acceptableTools.length === 0;
    const toolCorrect = expectsNone ? calls.length === 0 : !!first && c.acceptableTools.includes(first.name);
    const checks = first ? (c.args?.[first.name] ?? {}) : {};
    const argFailures = toolCorrect && first ? Object.entries(checks).flatMap(([name, m]) => checkArg(name, first.args[name], m)) : [];
    const argsCorrect = toolCorrect && argFailures.length === 0;
    rows.push({
      id: c.id,
      difficulty: c.difficulty,
      language: c.language,
      expected: expectsNone ? "none" : c.acceptableTools.join(" | "),
      actual: calls.length ? calls.map((t) => t.name).join(", ") : "none",
      // the model never sees a résumé any more; should it invent a resumeText argument, only its length is saved
      firstArgs: first && typeof first.args.resumeText === "string" ? { ...first.args, resumeText: `[${first.args.resumeText.length} chars]` } : first?.args,
      toolCorrect,
      argsCorrect,
      argFailures,
      falseToolCall: expectsNone && calls.length > 0,
      ms: Math.round(performance.now() - started),
    });
  }

  console.log(`${"id".padEnd(4)} ${"level".padEnd(7)} ${"lang".padEnd(4)} ${"expected".padEnd(40)} ${"actual (all calls)".padEnd(36)} tool args`);
  for (const r of rows) {
    console.log(`${r.id.padEnd(4)} ${r.difficulty.padEnd(7)} ${r.language.padEnd(4)} ${r.expected.padEnd(40)} ${r.actual.padEnd(36)} ${r.toolCorrect ? "ok  " : "FAIL"} ${r.argsCorrect ? "ok" : "FAIL"}`);
    if (r.firstArgs) console.log(`       args: ${JSON.stringify(r.firstArgs)}`);
    for (const f of r.argFailures) console.log(`       arg check failed: ${f}`);
  }

  const noToolRows = rows.filter((r) => r.expected === "none");
  const summary = {
    cases: rows.length,
    toolAccuracy: rows.filter((r) => r.toolCorrect).length / rows.length,
    argAccuracy: rows.filter((r) => r.argsCorrect).length / rows.length,
    falseToolCallsOnNoToolCases: `${noToolRows.filter((r) => r.falseToolCall).length}/${noToolRows.length}`,
    byDifficulty: Object.fromEntries(
      [...new Set(rows.map((r) => r.difficulty))].map((d) => {
        const group = rows.filter((r) => r.difficulty === d);
        return [d, `${group.filter((r) => r.toolCorrect).length}/${group.length}`];
      }),
    ),
  };
  console.log(
    `\nTool accuracy ${pct(summary.toolAccuracy)}, argument accuracy ${pct(summary.argAccuracy)}, ` +
      `false tool calls on no-tool cases ${summary.falseToolCallsOnNoToolCases}, by difficulty (tool): ${JSON.stringify(summary.byDifficulty)}`,
  );

  await mkdir("data/eval/results", { recursive: true });
  const out = `data/eval/results/tool_selection_${values.label}.json`;
  await writeFile(out, JSON.stringify({ label: values.label, model: "openai/gpt-4o-mini", date: new Date().toISOString(), summary, rows }, null, 2) + "\n");
  console.log(`Saved ${out}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
