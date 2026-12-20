import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "@/lib/config";

const OVERRIDES = ["CHAT_MODEL", "EMBEDDING_MODEL"].filter((n) => process.env[n]?.trim());

// npm test does not load .env.local, so the overrides are normally unset (as in CI)
test("without overrides the configured defaults are used", { skip: OVERRIDES.length ? `set: ${OVERRIDES.join(", ")}` : false }, () => {
  assert.equal(config.chatModel, "openai/gpt-4o-mini");
  assert.equal(config.embeddingModel, "openai/text-embedding-3-small");
});
