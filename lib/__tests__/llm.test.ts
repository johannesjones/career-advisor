import { test } from "node:test";
import assert from "node:assert/strict";
import { getChatModel, getEmbeddings, LLM_MAX_RETRIES, LLM_TIMEOUT_MS } from "@/lib/llm";

test("chat model and embeddings have a 30 s timeout and 2 retries", () => {
  const saved = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "sk-or-test-not-a-real-key";
  try {
    assert.equal(LLM_TIMEOUT_MS, 30_000);
    assert.equal(LLM_MAX_RETRIES, 2);
    for (const client of [getChatModel(), getEmbeddings()]) {
      assert.equal(client.timeout, LLM_TIMEOUT_MS);
      assert.equal(Reflect.get(client.caller, "maxRetries"), LLM_MAX_RETRIES); // LangChain's retry wrapper, default 6
    }
  } finally {
    if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = saved;
  }
});
