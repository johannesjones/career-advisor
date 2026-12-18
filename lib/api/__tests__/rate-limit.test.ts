// The rate limiters without a database: the in-memory sliding log, the HMAC key, and the Postgres adapter against a fake
// client (what it sends, how it reads the answer, and how it fails closed). The SQL itself: lib/__tests__/sql-rate-limit.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  CHECK_RATE_LIMIT_SQL,
  createPostgresRateLimiter,
  createRateLimiter,
  RATE_LIMIT,
  rateLimitKey,
  RateLimitUnavailableError,
} from "@/lib/api/rate-limit";
import { RATE_LIMIT_SECRET_MIN_CHARS, assertServerConfig, rateLimitSecret } from "@/lib/security/server-config";

const SECRET = "s".repeat(RATE_LIMIT_SECRET_MIN_CHARS);
const IP = "203.0.113.7";

test("the in-memory limiter allows `limit` requests per window and names the seconds until the next slot", async () => {
  let t = 1_000_000;
  const limiter = createRateLimiter({ limit: 2, windowMs: 60_000, now: () => t });
  assert.deepEqual(await limiter.check(IP), { allowed: true, retryAfterSeconds: 0 });
  t += 10_000;
  assert.deepEqual(await limiter.check(IP), { allowed: true, retryAfterSeconds: 0 });
  assert.deepEqual(await limiter.check(IP), { allowed: false, retryAfterSeconds: 50 });
  assert.deepEqual(await limiter.check("198.51.100.1"), { allowed: true, retryAfterSeconds: 0 }, "another client");
  t += 50_000; // the first hit leaves the window
  assert.deepEqual(await limiter.check(IP), { allowed: true, retryAfterSeconds: 0 });
});

test("the key is an HMAC-SHA256 of the IP with the secret, in hex: it does not contain the IP and depends on the secret", () => {
  const key = rateLimitKey(IP, SECRET);
  assert.equal(key, createHmac("sha256", SECRET).update(IP).digest("hex"));
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.ok(!key.includes("203") && !key.includes(IP));
  assert.notEqual(rateLimitKey(IP, `${SECRET}x`), key);
  assert.notEqual(rateLimitKey("203.0.113.8", SECRET), key);
});

type Call = { text: string; params?: unknown[] };
const fakeDb = (answer: (call: Call) => Promise<{ rows: unknown[] }>) => {
  const calls: Call[] = [];
  return {
    calls,
    query: (text: string, params?: unknown[]) => {
      calls.push({ text, params });
      return answer({ text, params });
    },
  };
};

test("the Postgres limiter sends the HMAC, the limit and the window, never the IP, and reads the function's answer", async () => {
  const db = fakeDb(async () => ({ rows: [{ allowed: false, retry_after_seconds: 37 }] }));
  const limiter = createPostgresRateLimiter(db, { secret: SECRET });
  assert.deepEqual(await limiter.check(IP), { allowed: false, retryAfterSeconds: 37 });
  assert.deepEqual(db.calls, [{ text: CHECK_RATE_LIMIT_SQL, params: [rateLimitKey(IP, SECRET), RATE_LIMIT.limit, `${RATE_LIMIT.windowMs} milliseconds`] }]);
  assert.ok(!JSON.stringify(db.calls).includes(IP));
  assert.deepEqual(RATE_LIMIT, { limit: 20, windowMs: 60_000 }, "the limit the app had before step 6");
  assert.throws(() => createPostgresRateLimiter(db, { secret: "" }), /RATE_LIMIT_SECRET/);
});

test("the Postgres limiter fails closed: unreachable or too slow means unavailable, a failed query means failed; the log names no IP", async () => {
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const reasons = async (db: ReturnType<typeof fakeDb>, timeoutMs = 1_000) =>
    createPostgresRateLimiter(db, { secret: SECRET, timeoutMs, log })
      .check(IP)
      .then(
        () => "allowed",
        (error: unknown) => (error instanceof RateLimitUnavailableError ? (error.unreachable ? "unreachable" : "failed") : "other"),
      );

  const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6543"), { code: "ECONNREFUSED" });
  assert.equal(await reasons(fakeDb(() => Promise.reject(refused))), "unreachable");
  const tooMany = Object.assign(new Error("too many connections"), { code: "53300", severity: "FATAL" });
  assert.equal(await reasons(fakeDb(() => Promise.reject(tooMany))), "unreachable");
  const started = Date.now();
  assert.equal(await reasons(fakeDb(() => new Promise(() => {})), 50), "unreachable", "no answer within the timeout");
  assert.ok(Date.now() - started < 1_000);
  const missing = Object.assign(new Error("function app.check_rate_limit(unknown, integer, interval) does not exist"), { code: "42883", severity: "ERROR" });
  assert.equal(await reasons(fakeDb(() => Promise.reject(missing))), "failed");
  assert.equal(await reasons(fakeDb(async () => ({ rows: [] }))), "failed");

  assert.deepEqual(
    lines.map((l) => JSON.parse(l).event),
    ["rate_limit_unreachable", "rate_limit_unreachable", "rate_limit_unreachable", "rate_limit_failed"],
  );
  assert.equal(JSON.parse(lines[3]).sqlstate, "42883");
  assert.ok(!lines.join("\n").includes(IP) && !lines.join("\n").includes(rateLimitKey(IP, SECRET)));
});

test("the server needs RATE_LIMIT_SECRET of at least 32 characters; the message never shows the value", () => {
  assert.throws(() => rateLimitSecret({}), /RATE_LIMIT_SECRET is not set\. .*openssl rand -hex 32/);
  assert.throws(() => rateLimitSecret({ RATE_LIMIT_SECRET: "   " }), /is not set/);
  const short = "tooshort-but-secret";
  assert.throws(
    () => rateLimitSecret({ RATE_LIMIT_SECRET: short }),
    (error: Error) => /shorter than 32 characters/.test(error.message) && !error.message.includes(short),
  );
  assert.equal(rateLimitSecret({ RATE_LIMIT_SECRET: ` ${SECRET} ` }), SECRET);
  assert.doesNotThrow(() => assertServerConfig({ RATE_LIMIT_SECRET: SECRET }));
  assert.throws(() => assertServerConfig({ RATE_LIMIT_SECRET: SECRET, LANGSMITH_TRACING: "true" }), /LangSmith tracing must stay off/);
});
