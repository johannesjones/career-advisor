import { test } from "node:test";
import assert from "node:assert/strict";
import type { LLMResult } from "@langchain/core/outputs";
import type { HandleLLMNewTokenCallbackFields } from "@langchain/core/callbacks/base";
import { CostTracker, estimateCostUsd } from "@/lib/agent/cost";

// Values from a real OpenRouter response for openai/gpt-4o-mini (2026-10-13): 9 input + 2 output tokens = $0.00000255.
const usage = (cost?: number, finish = "stop") => ({
  usage_metadata: { input_tokens: 9, output_tokens: 2 },
  response_metadata: { model_name: "openai/gpt-4o-mini", finish_reason: finish, usage: cost === undefined ? undefined : { cost } },
});
const result = (message: object) => ({ generations: [[{ text: "", message }]] }) as unknown as LLMResult;
const chunk = (cost: number) => ({ chunk: { message: { response_metadata: { usage: { cost } } } } }) as unknown as HandleLLMNewTokenCallbackFields;
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} vs ${b}`);

test("estimateCostUsd uses the configured gpt-4o-mini prices", () => {
  close(estimateCostUsd("openai/gpt-4o-mini", 9, 2)!, 0.00000255);
  close(estimateCostUsd("openai/gpt-4o-mini", 1_000_000, 1_000_000)!, 0.75);
  assert.equal(estimateCostUsd("unknown/model", 10, 10), undefined);
});

test("a non-streamed call uses the cost OpenRouter reports", async () => {
  const t = new CostTracker();
  await t.handleLLMEnd(result(usage(0.000003)), "run-1");
  close(t.costUsd, 0.000003);
  assert.equal(t.costSource, "openrouter");
  assert.deepEqual(t.usage, { inputTokens: 9, outputTokens: 2 });
});

test("a streamed call counts the chunk cost once, not the doubled merged value", async () => {
  const t = new CostTracker();
  // OpenRouter's last two stream chunks both carry the full usage; LangChain's merge doubles it
  await t.handleLLMNewToken("", { prompt: 0, completion: 0 }, "run-2", undefined, undefined, chunk(0.00000255));
  await t.handleLLMNewToken("", { prompt: 0, completion: 0 }, "run-2", undefined, undefined, chunk(0.00000255));
  await t.handleLLMEnd(result(usage(0.0000051, "stopstop")), "run-2");
  close(t.costUsd, 0.00000255);
  assert.equal(t.costSource, "openrouter");
});

test("without a reported cost the tracker estimates, and mixing is flagged", async () => {
  const t = new CostTracker();
  await t.handleLLMEnd(result(usage(undefined)), "run-3"); // no usage.cost
  await t.handleLLMEnd(result(usage(0.0000051, "stopstop")), "run-4"); // merged stream without chunk data: doubled, not trusted
  close(t.costUsd, 2 * 0.00000255);
  assert.equal(t.costSource, "estimated");
  await t.handleLLMEnd(result(usage(0.000001)), "run-5");
  assert.equal(t.costSource, "mixed");
  assert.equal(t.calls, 3);
  assert.deepEqual(t.usage, { inputTokens: 27, outputTokens: 6 });
});
