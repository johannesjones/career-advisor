import { test } from "node:test";
import assert from "node:assert/strict";
import { config, envPort } from "@/lib/config";

const OVERRIDES = ["CHAT_MODEL", "EMBEDDING_MODEL", "CHROMA_HOST", "CHROMA_PORT"].filter((n) => process.env[n]?.trim());

// npm test does not load .env.local, so the overrides are normally unset (as in CI)
test("without overrides the configured defaults are used", { skip: OVERRIDES.length ? `set: ${OVERRIDES.join(", ")}` : false }, () => {
  assert.equal(config.chatModel, "openai/gpt-4o-mini");
  assert.equal(config.embeddingModel, "openai/text-embedding-3-small");
  assert.deepEqual(config.chroma, { host: "localhost", port: 8000 });
});

test("envPort reads a port, falls back when unset or empty, and rejects anything else", () => {
  const name = "CAREER_ADVISOR_TEST_PORT";
  try {
    delete process.env[name];
    assert.equal(envPort(name, 8000), 8000);
    process.env[name] = " ";
    assert.equal(envPort(name, 8000), 8000);
    process.env[name] = "8123";
    assert.equal(envPort(name, 8000), 8123);
    for (const bad of ["abc", "0", "70000", "80.5"]) {
      process.env[name] = bad;
      assert.throws(() => envPort(name, 8000), /must be a port number/);
    }
  } finally {
    delete process.env[name];
  }
});
