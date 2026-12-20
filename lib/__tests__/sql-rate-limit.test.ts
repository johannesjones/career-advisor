// supabase/migrations/…_rate_limit.sql in PGlite: the limit, the sliding window, parallel requests from one key, who may
// do what, and the cleanup. The app's Postgres limiter (lib/api/rate-limit.ts) runs against it as career_app.
// No server, no network.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { PGlite } from "@electric-sql/pglite";
import { asRole, isCronMigration, migrationFiles, migratedDatabase, pgliteAsPool } from "@/lib/__tests__/helpers/supabase-pglite";
import { createPostgresRateLimiter, rateLimitKey } from "@/lib/api/rate-limit";
import { CAREER_APP_RATE_LIMIT_FUNCTIONS, RATE_LIMIT_FUNCTIONS, RATE_LIMIT_PURGE_JOB } from "@/lib/api/rate-limit-access";
import { API_ROLES, TABLE_PRIVILEGES } from "@/lib/agent/agent-state-access";

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const SECRET = "s".repeat(32);
const IP = "203.0.113.7";

let db: PGlite;
before(async () => {
  db = await migratedDatabase();
});
after(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec("delete from app.rate_limit_hits");
});

type Answer = { allowed: boolean; retry_after_seconds: number };
const check = async (key: string, limit = 20, window = "60 seconds", role = "career_app"): Promise<Answer> =>
  (await asRole(db, role, () => db.query<Answer>("select * from app.check_rate_limit($1, $2, $3::interval)", [key, limit, window]))).rows[0];

const hits = async (key?: string) =>
  (await db.query<{ n: number }>(`select count(*)::int as n from app.rate_limit_hits${key ? " where key_hash = $1" : ""}`, key ? [key] : [])).rows[0].n;

// Hits recorded `secondsAgo` before now, written as postgres (the table owner).
const hitsAgo = async (key: string, secondsAgo: number, count = 1) =>
  db.query("insert into app.rate_limit_hits (key_hash, hit_at) select $1, clock_timestamp() - make_interval(secs => $2) from generate_series(1, $3)", [key, secondsAgo, count]);

test("20 requests within the window are allowed, the 21st is refused with the seconds until a slot frees; refused requests are not recorded", async () => {
  for (let i = 0; i < 20; i++) assert.deepEqual(await check(KEY_A), { allowed: true, retry_after_seconds: 0 }, `request ${i + 1}`);
  const refused = await check(KEY_A);
  assert.equal(refused.allowed, false);
  assert.ok(refused.retry_after_seconds >= 59 && refused.retry_after_seconds <= 60, String(refused.retry_after_seconds));
  assert.equal((await check(KEY_A)).allowed, false);
  assert.equal(await hits(KEY_A), 20);
  assert.deepEqual(await check(KEY_B), { allowed: true, retry_after_seconds: 0 }, "another client is not affected");
});

test("the window slides: older hits no longer count and are deleted, and retry-after counts from the oldest hit in the window", async () => {
  await hitsAgo(KEY_A, 45, 20);
  assert.deepEqual(await check(KEY_A), { allowed: false, retry_after_seconds: 15 });
  await db.query("update app.rate_limit_hits set hit_at = hit_at - interval '20 seconds' where key_hash = $1", [KEY_A]);
  assert.deepEqual(await check(KEY_A), { allowed: true, retry_after_seconds: 0 }, "65 seconds ago is outside the window");
  assert.equal(await hits(KEY_A), 1, "the 20 old hits were deleted, the new one recorded");

  // a mix: 19 within the window, so exactly one more is allowed; the window is a parameter
  await db.exec("delete from app.rate_limit_hits");
  await hitsAgo(KEY_A, 70, 5);
  await hitsAgo(KEY_A, 5, 19);
  assert.equal((await check(KEY_A)).allowed, true);
  assert.equal((await check(KEY_A)).allowed, false);
  assert.deepEqual(await check(KEY_A, 20, "4 seconds"), { allowed: true, retry_after_seconds: 0 }, "with a 4-second window the 19 no longer count");
});

test("parallel requests from one key cannot both take the last slot: the function holds an advisory lock on the key until commit", async () => {
  // Through the app's limiter, as career_app: 12 requests at once with a limit of 5.
  const limiter = createPostgresRateLimiter(pgliteAsPool(db, "career_app"), { secret: SECRET, limit: 5 });
  const results = await Promise.all(Array.from({ length: 12 }, () => limiter.check(IP)));
  assert.equal(results.filter((r) => r.allowed).length, 5);
  assert.equal(results.filter((r) => !r.allowed && r.retryAfterSeconds >= 1).length, 7);
  const { rows } = await db.query<{ key_hash: string; n: number }>("select key_hash, count(*)::int as n from app.rate_limit_hits group by key_hash");
  assert.deepEqual(rows, [{ key_hash: rateLimitKey(IP, SECRET), n: 5 }], "only the HMAC is stored, never the IP");

  // PGlite has one connection, so the calls above run one after another. Two connections on the project are kept
  // apart by the lock: it is taken on the key's hash and held to the end of the transaction, so the second request
  // counts only after the first has committed its hit.
  const lockOf = (tx: Pick<PGlite, "query">) =>
    tx.query<{ n: number }>(
      `select count(*)::int as n from pg_locks l, (select hashtextextended($1, 0) as k) h
        where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.objsubid = 1
          and l.classid::bigint = (h.k >> 32) & 4294967295 and l.objid::bigint = h.k & 4294967295`,
      [KEY_A],
    );
  await db.transaction(async (tx) => {
    await tx.exec("set local role career_app");
    assert.equal((await lockOf(tx)).rows[0].n, 0);
    await tx.query("select * from app.check_rate_limit($1, 20, '60 seconds')", [KEY_A]);
    assert.equal((await lockOf(tx)).rows[0].n, 1, "held after the function returned");
  });
  assert.equal((await lockOf(db)).rows[0].n, 0, "released at commit");
});

test("the function refuses a key that is not a hex HMAC, and limits or windows out of range; the table refuses plain values", async () => {
  await assert.rejects(check(IP), (e: Error) => /the key must be a hex HMAC-SHA256/.test(e.message) && !e.message.includes(IP));
  await assert.rejects(check(KEY_A.toUpperCase()), /hex HMAC-SHA256/);
  await assert.rejects(check(KEY_A, 0), /the limit must be between 1 and 1000/);
  await assert.rejects(check(KEY_A, 20, "0 seconds"), /the window must be/);
  await assert.rejects(check(KEY_A, 20, "2 hours"), /the window must be/);
  await assert.rejects(db.query("insert into app.rate_limit_hits (key_hash) values ($1)", [IP]), /violates check constraint/);
  assert.equal(await hits(), 0);
});

const tablePrivileges = async (role: string) => {
  const held: string[] = [];
  for (const privilege of TABLE_PRIVILEGES) {
    if ((await db.query<{ ok: boolean }>("select has_table_privilege($1, 'app.rate_limit_hits', $2) as ok", [role, privilege])).rows[0].ok) held.push(privilege);
  }
  return held;
};
const functionExecute = async (role: string) => {
  const held: string[] = [];
  for (const fn of RATE_LIMIT_FUNCTIONS) if ((await db.query<{ ok: boolean }>("select has_function_privilege($1, $2, 'EXECUTE') as ok", [role, fn])).rows[0].ok) held.push(fn);
  return held;
};
const schemaPrivileges = async (role: string) =>
  (await db.query<{ usage: boolean; create: boolean }>("select has_schema_privilege($1, 'app', 'USAGE') as usage, has_schema_privilege($1, 'app', 'CREATE') as create", [role])).rows[0];

test("career_app may only execute check_rate_limit: no privilege on the table, no cleanup, no create", async () => {
  assert.deepEqual(await tablePrivileges("career_app"), []);
  assert.deepEqual(await functionExecute("career_app"), [...CAREER_APP_RATE_LIMIT_FUNCTIONS]);
  assert.deepEqual(await schemaPrivileges("career_app"), { usage: true, create: false });
  const { rows } = await db.query<{ rls: boolean; policies: number }>(
    "select c.relrowsecurity as rls, (select count(*)::int from pg_policies where schemaname = 'app') as policies from pg_class c where c.oid = 'app.rate_limit_hits'::regclass",
  );
  assert.deepEqual(rows, [{ rls: true, policies: 0 }]);

  const denied = async (sql: string) => assert.rejects(asRole(db, "career_app", () => db.query(sql)), /permission denied/, sql);
  await denied("select * from app.rate_limit_hits");
  await denied(`insert into app.rate_limit_hits (key_hash) values ('${KEY_A}')`);
  await denied("delete from app.rate_limit_hits");
  await denied("select app.purge_old_rate_limit_hits()");
  await denied("create table app.extra (x int)");
});

test("anon, authenticated and service_role have no access to app", async () => {
  for (const role of API_ROLES) {
    assert.deepEqual(await schemaPrivileges(role), { usage: false, create: false }, role);
    assert.deepEqual(await tablePrivileges(role), [], role);
    assert.deepEqual(await functionExecute(role), [], role);
    await assert.rejects(asRole(db, role, () => db.query("select * from app.rate_limit_hits")), /permission denied/, role);
    await assert.rejects(check(KEY_A, 20, "60 seconds", role), /permission denied/, role);
  }
});

test("the cleanup deletes every key's hits older than an hour and nothing newer", async () => {
  await hitsAgo(KEY_A, 61 * 60, 3);
  await hitsAgo(KEY_B, 2 * 60 * 60, 2);
  await hitsAgo(KEY_A, 59 * 60);
  await hitsAgo(KEY_B, 1);
  const { rows } = await db.query<{ deleted: number }>("select app.purge_old_rate_limit_hits() as deleted");
  assert.deepEqual(rows, [{ deleted: 5 }]);
  assert.equal(await hits(KEY_A), 1);
  assert.equal(await hits(KEY_B), 1);
});

test("pg_cron runs the cleanup every 15 minutes, in its own new migration that PGlite skips", () => {
  const all = readdirSync("supabase/migrations").filter((f) => f.endsWith(".sql"));
  const cron = all.filter((f) => isCronMigration(f) && f.endsWith("_rate_limit_cron.sql"));
  assert.deepEqual(cron, ["20261218130100_rate_limit_cron.sql"]);
  assert.ok(!migrationFiles().includes(cron[0]));
  const sql = readFileSync(`supabase/migrations/${cron[0]}`, "utf8");
  assert.match(sql, /create extension if not exists pg_cron;/);
  const { name, schedule, command } = RATE_LIMIT_PURGE_JOB;
  assert.ok(sql.includes(`select cron.schedule('${name}', '${schedule}', $$${command}$$);`));
  // after the migration that creates the function, and both after every migration already applied on the project
  assert.ok(all.indexOf(cron[0]) > all.indexOf("20261218130000_rate_limit.sql"));
  assert.deepEqual(all.slice(-2), ["20261218130000_rate_limit.sql", "20261218130100_rate_limit_cron.sql"]);
});
