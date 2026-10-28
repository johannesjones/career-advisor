import { test } from "node:test";
import assert from "node:assert/strict";
import { formatUsd, runningCost, usageLine } from "@/app/lib/format";
import type { ChatMessage } from "@/app/lib/types";
import type { TurnResult } from "@/lib/contract";

const usage = (costUsd: number, costSource: TurnResult["usage"]["costSource"] = "openrouter"): TurnResult["usage"] => ({
  agent: { inputTokens: 1000, outputTokens: 100 },
  total: { inputTokens: 1234, outputTokens: 56 },
  costUsd,
  costSource,
  modelCalls: 2,
});
const assistant = (id: string, costUsd?: number): ChatMessage => ({
  id,
  role: "assistant",
  text: "",
  toolCalls: [],
  runningTools: [],
  sources: [],
  done: true,
  ...(costUsd === undefined ? {} : { usage: usage(costUsd) }),
});

test("formatUsd shows small amounts with four decimals", () => {
  assert.equal(formatUsd(0), "$0");
  assert.equal(formatUsd(0.00123), "$0.0012");
  assert.equal(formatUsd(0.25), "$0.25");
});

test("runningCost sums the turns up to a message, and usageLine shows tokens and costs", () => {
  const messages: ChatMessage[] = [
    { id: "u1", role: "user", text: "a" },
    assistant("a1", 0.001),
    { id: "u2", role: "user", text: "b" },
    assistant("a2", 0.002),
    assistant("a3"),
  ];
  assert.equal(runningCost(messages, "a1"), 0.001);
  assert.ok(Math.abs(runningCost(messages, "a2") - 0.003) < 1e-12);
  assert.equal(
    usageLine(usage(0.002), 0.003),
    "Tokens: 1,234 in / 56 out (incl. LLM calls inside tools) · cost $0.0020 · conversation total $0.0030",
  );
  assert.match(usageLine(usage(0.002, "mixed")), /cost \$0\.0020 \(partly estimated\)$/);
});
