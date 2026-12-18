import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { assertTracingOff, TRACING_SWITCHES, tracingSwitchesOn } from "@/lib/security/tracing";
import { register } from "@/instrumentation";
import { getChatModel } from "@/lib/llm";

// What the server refuses to start without (instrumentation.ts, lib/security/server-config.ts): tracing off, RATE_LIMIT_SECRET set.
const VARIABLES = [...TRACING_SWITCHES, "RATE_LIMIT_SECRET", "NEXT_RUNTIME"];
const saved = Object.fromEntries(VARIABLES.map((n) => [n, process.env[n]]));
const SECRET = "s".repeat(32);
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("every tracing switch the installed packages read counts, with any value except empty or false", () => {
  assert.deepEqual(tracingSwitchesOn({}), []);
  assert.deepEqual(tracingSwitchesOn({ LANGSMITH_TRACING: "", LANGCHAIN_TRACING_V2: "false", LANGCHAIN_TRACING: " FALSE " }), []);
  for (const name of TRACING_SWITCHES) {
    assert.deepEqual(tracingSwitchesOn({ [name]: "true" }), [name]);
    assert.deepEqual(tracingSwitchesOn({ [name]: "1" }), [name]); // stricter than LangChain, which wants exactly "true"
  }
  assert.throws(() => assertTracingOff({ LANGSMITH_TRACING: "true", LANGCHAIN_TRACING_V2: "true" }), /LANGCHAIN_TRACING_V2, LANGSMITH_TRACING are set\. Tracing would send attached résumés/);
  assert.doesNotThrow(() => assertTracingOff({ LANGSMITH_TRACING: "false" }));
});

test("the server refuses to start and no chat model is created while tracing is on", async (t) => {
  for (const name of TRACING_SWITCHES) delete process.env[name];
  process.env.RATE_LIMIT_SECRET = SECRET;
  await register();
  process.env.LANGSMITH_TRACING = "true";
  // outside the Node.js server runtime (here: the test, or edge) register throws
  await assert.rejects(register(), /LangSmith tracing must stay off, but LANGSMITH_TRACING is set/);
  assert.throws(() => getChatModel(), /LangSmith tracing must stay off/);

  // in the Node.js server runtime it ends the process with exit code 1 and says why
  const exit = t.mock.method(process, "exit", ((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as typeof process.exit);
  const logged = t.mock.method(console, "error", () => {});
  const runtime = process.env.NEXT_RUNTIME;
  process.env.NEXT_RUNTIME = "nodejs";
  try {
    await assert.rejects(register(), /exit 1/);
  } finally {
    if (runtime === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = runtime;
  }
  assert.equal(exit.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0].arguments[0]), /^The server does not start\. LangSmith tracing must stay off/);
});

test("the server refuses to start without RATE_LIMIT_SECRET, and says which variable and how to make one", async (t) => {
  for (const name of TRACING_SWITCHES) delete process.env[name];
  delete process.env.RATE_LIMIT_SECRET;
  await assert.rejects(register(), /RATE_LIMIT_SECRET is not set/);

  const exit = t.mock.method(process, "exit", ((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as typeof process.exit);
  const logged = t.mock.method(console, "error", () => {});
  process.env.NEXT_RUNTIME = "nodejs";
  await assert.rejects(register(), /exit 1/);
  assert.equal(exit.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0].arguments[0]), /^The server does not start\. RATE_LIMIT_SECRET is not set\. .*openssl rand -hex 32/);

  process.env.RATE_LIMIT_SECRET = SECRET;
  await register();
  assert.equal(exit.mock.callCount(), 1, "with the secret it starts");
});
