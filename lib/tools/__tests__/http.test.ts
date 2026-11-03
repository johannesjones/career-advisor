import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchWithRetry, isRetryable, jitteredDelayMs } from "@/lib/tools/http";

// Answers with the given statuses in turn and records each call's signal.
function sequenceFetch(statuses: number[]) {
  const signals: (AbortSignal | null | undefined)[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    signals.push(init?.signal);
    return new Response(`status ${statuses[signals.length - 1]}`, { status: statuses[signals.length - 1] });
  }) as typeof fetch;
  return { fetchImpl, signals };
}

const noWait = { delayMs: () => 0 };

test("429 and 5xx are retried once; the second answer is returned", async () => {
  for (const status of [429, 500, 503]) {
    const { fetchImpl, signals } = sequenceFetch([status, 200]);
    const response = await fetchWithRetry(fetchImpl, "https://api.example/x", () => ({ signal: AbortSignal.timeout(1000) }), noWait);
    assert.equal(response.status, 200);
    assert.equal(signals.length, 2);
    assert.notEqual(signals[0], signals[1], "each attempt gets a fresh timeout signal");
  }
});

test("a second failure is returned as it is, after exactly one retry", async () => {
  const { fetchImpl, signals } = sequenceFetch([503, 502, 200]);
  const response = await fetchWithRetry(fetchImpl, "https://api.example/x", () => ({}), noWait);
  assert.equal(response.status, 502);
  assert.equal(signals.length, 2);
});

test("other errors are not retried", async () => {
  for (const status of [400, 403, 404]) {
    const { fetchImpl, signals } = sequenceFetch([status, 200]);
    assert.equal((await fetchWithRetry(fetchImpl, "https://api.example/x", () => ({}), noWait)).status, status);
    assert.equal(signals.length, 1);
  }
  assert.deepEqual([429, 500, 599, 400, 404, 200].map(isRetryable), [true, true, true, false, false, false]);
});

test("the jittered delay stays within 50-150% of the backoff step", () => {
  for (let i = 0; i < 200; i++) {
    const first = jitteredDelayMs(0);
    assert.ok(first >= 250 && first < 750, String(first));
    const second = jitteredDelayMs(1);
    assert.ok(second >= 500 && second < 1500, String(second));
  }
});
