// Free checks of the rate limit on the Supabase project after `db push` (docs/SUPABASE_PLAN.md, step 6, part 2).
// No model calls. Nothing persists unless --delete-key is given: statements that would write run in a transaction that
// is rolled back.
//   npm run db:check-rate-limit [-- --require-cron-run]   the checks below
//   npm run db:check-rate-limit -- --hits                  only the rows in app.rate_limit_hits: counts per key
//   npm run db:check-rate-limit -- --delete-key <prefix>   as postgres, delete the hits of the one key starting with prefix
// As postgres (INGEST_DATABASE_URL): migration history, RLS and policies, what career_app and the Data API roles hold on
//   every table, sequence and function in schema app (the same expected lists as the PGlite test,
//   lib/api/rate-limit-access.ts), what the API roles can actually do, the functions' search_path and EXECUTE grants,
//   the pg_cron job and its runs.
// As career_app (DATABASE_URL, pooler in transaction mode): the same seen from the role itself, and what it can and
//   cannot do. Prints no connection string, no password, no IP and at most the first 8 characters of a key.
import { readdirSync } from "node:fs";
import { parseArgs } from "node:util";
import type { Pool, PoolClient } from "pg";
import { createScriptPool } from "@/lib/db";
import { API_ROLES, TABLE_PRIVILEGES } from "@/lib/agent/agent-state-access";
import { CAREER_APP_RATE_LIMIT_FUNCTIONS, RATE_LIMIT_FUNCTIONS, RATE_LIMIT_PURGE_JOB } from "@/lib/api/rate-limit-access";

const EXPECTED_MIGRATIONS = readdirSync("supabase/migrations").filter((f) => f.endsWith(".sql")).sort().map((f) => f.slice(0, 14));
const TEST_KEY = "0".repeat(64); // used only inside rolled-back transactions

let failures = 0;
const ok = (label: string, pass: boolean, detail = "") => {
  if (!pass) failures++;
  console.log(`${pass ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
};
const info = (label: string, detail: string) => console.log(`info ${label}: ${detail}`);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type Q = { query: PoolClient["query"] };

// Every privilege `role` holds on anything in schema app: tables (all seven privileges), sequences, functions, the schema.
async function appPrivileges(db: Q, role: string): Promise<string[]> {
  const held: string[] = [];
  const { rows: relations } = await db.query(
    "select c.oid::regclass::text as name, c.relkind as kind from pg_class c where c.relnamespace = 'app'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'S') order by 1",
  );
  for (const r of relations) {
    const privileges = r.kind === "S" ? ["USAGE", "SELECT", "UPDATE"] : TABLE_PRIVILEGES;
    for (const p of privileges) {
      const sql = r.kind === "S" ? "select has_sequence_privilege($1, $2, $3) as ok" : "select has_table_privilege($1, $2, $3) as ok";
      if ((await db.query(sql, [role, r.name, p])).rows[0].ok) held.push(`${p} on ${r.name}`);
    }
  }
  const { rows: functions } = await db.query("select p.oid::regprocedure::text as name from pg_proc p where p.pronamespace = 'app'::regnamespace order by 1");
  for (const f of functions) if ((await db.query("select has_function_privilege($1, $2, 'EXECUTE') as ok", [role, f.name])).rows[0].ok) held.push(`EXECUTE on ${f.name}`);
  const { rows: schema } = await db.query("select has_schema_privilege($1, 'app', 'USAGE') as usage, has_schema_privilege($1, 'app', 'CREATE') as create", [role]);
  if (schema[0].usage) held.push("USAGE on schema app");
  if (schema[0].create) held.push("CREATE on schema app");
  return held;
}

const CAREER_APP_EXPECTED = [...CAREER_APP_RATE_LIMIT_FUNCTIONS.map((f) => `EXECUTE on ${f}`), "USAGE on schema app"];

// Runs sql in a savepoint and returns the error message, or "allowed" (and undoes it either way).
async function attempt(client: PoolClient, sql: string, params: unknown[] = []): Promise<string> {
  await client.query("savepoint s");
  try {
    await client.query(sql, params);
    return "allowed";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    await client.query("rollback to savepoint s");
  }
}

async function hits(db: Q): Promise<{ key: string; n: number; first: string; last: string }[]> {
  const { rows } = await db.query(
    "select left(key_hash, 8) as key, count(*)::int as n, min(hit_at) as first, max(hit_at) as last from app.rate_limit_hits group by key_hash order by 1",
  );
  return rows.map((r) => ({ key: r.key, n: r.n, first: new Date(r.first).toISOString(), last: new Date(r.last).toISOString() }));
}

async function asPostgres(pool: Pool, requireCronRun: boolean) {
  console.log("\n== as postgres (INGEST_DATABASE_URL, session pooler) ==");
  const client = await pool.connect();
  try {
    const { rows: migrations } = await client.query("select version, name from supabase_migrations.schema_migrations order by version");
    ok(`migration history lists the ${EXPECTED_MIGRATIONS.length} migration files`, same(migrations.map((m) => m.version), EXPECTED_MIGRATIONS), migrations.map((m) => `${m.version}_${m.name}`).join(", "));

    const { rows: tables } = await client.query(
      "select c.relname as name, c.relrowsecurity as rls from pg_class c where c.relnamespace = 'app'::regnamespace and c.relkind in ('r', 'p') order by 1",
    );
    ok("app has one table, app.rate_limit_hits, with RLS on", same(tables, [{ name: "rate_limit_hits", rls: true }]), JSON.stringify(tables));
    const { rows: policies } = await client.query("select count(*)::int as n from pg_policies where schemaname = 'app'");
    ok("no policy in app (only the functions' owner reads or writes)", policies[0].n === 0, `${policies[0].n} policies`);
    const { rows: check } = await client.query(
      "select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'app.rate_limit_hits'::regclass and contype = 'c'",
    );
    ok("key_hash may only hold 64 hex characters", check.length === 1 && check[0].def.includes("^[0-9a-f]{64}$"), check.map((c) => c.def).join("; "));

    const { rows: functions } = await client.query(
      `select p.oid::regprocedure::text as name, p.prosecdef as definer, pg_get_userbyid(p.proowner) as owner, p.proconfig as config,
              array(select coalesce(g.rolname::text, 'PUBLIC') from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      left join pg_roles g on g.oid = a.grantee where a.privilege_type = 'EXECUTE' order by 1)::text[] as execute
         from pg_proc p where p.pronamespace = 'app'::regnamespace order by 1`,
    );
    ok("app holds exactly the two functions", same(functions.map((f) => f.name).sort(), [...RATE_LIMIT_FUNCTIONS].sort()), functions.map((f) => f.name).join(", "));
    for (const f of functions) {
      const execute = (f.execute as string[]).filter((r) => r !== f.owner);
      const expected = (CAREER_APP_RATE_LIMIT_FUNCTIONS as readonly string[]).includes(f.name) ? ["career_app"] : [];
      ok(
        `${f.name}: search_path set, EXECUTE only for ${expected.length ? "career_app" : "its owner"}`,
        Boolean(f.config?.some((c: string) => c.startsWith("search_path="))) && same(execute, expected),
        `owner ${f.owner}, security ${f.definer ? "definer" : "invoker"}, ${JSON.stringify(f.config)}, execute ${JSON.stringify(f.execute)}`,
      );
    }

    const careerApp = await appPrivileges(client, "career_app");
    ok("career_app in app: EXECUTE on check_rate_limit and USAGE on the schema, nothing else (as seen by postgres)", same(careerApp, CAREER_APP_EXPECTED), JSON.stringify(careerApp));
    for (const role of API_ROLES) {
      const held = await appPrivileges(client, role);
      ok(`${role}: nothing in app`, held.length === 0, JSON.stringify(held));
    }

    // What the API roles can actually do, by switching to them inside a transaction that is rolled back.
    await client.query("begin");
    try {
      for (const role of API_ROLES) {
        const set = await attempt(client, `set local role ${role}`);
        if (set !== "allowed") {
          info(`${role}: behaviour not tried`, `postgres cannot switch to it (${set})`);
          continue;
        }
        await client.query(`set local role ${role}`);
        const read = await attempt(client, "select count(*) from app.rate_limit_hits");
        const call = await attempt(client, "select * from app.check_rate_limit($1, 20, '60 seconds')", [TEST_KEY]);
        await client.query("reset role");
        ok(`${role}: reading the table and calling check_rate_limit are refused`, /permission denied/.test(read) && /permission denied/.test(call), `${read} | ${call}`);
      }
    } finally {
      await client.query("rollback");
    }

    const { rows: jobs } = await client.query("select jobid, jobname, schedule, command, active, username from cron.job where jobname = $1", [RATE_LIMIT_PURGE_JOB.name]);
    const job = jobs[0];
    ok(
      "pg_cron job: name, every 15 minutes, the cleanup, active",
      jobs.length === 1 && job.schedule === RATE_LIMIT_PURGE_JOB.schedule && job.command === RATE_LIMIT_PURGE_JOB.command && job.active === true,
      job ? `schedule "${job.schedule}", command "${job.command}", active ${job.active}, runs as ${job.username}` : "missing",
    );
    const { rows: allJobs } = await client.query("select jobname, active from cron.job order by jobname");
    info("all cron jobs", allJobs.map((j) => `${j.jobname} (active ${j.active})`).join(", "));
    if (job) {
      const { rows: runs } = await client.query(
        "select status, start_time, end_time, return_message from cron.job_run_details where jobid = $1 order by start_time desc limit 5",
        [job.jobid],
      );
      for (const r of runs) info("cron run", `${r.status}, ${new Date(r.start_time).toISOString()} → ${r.end_time ? new Date(r.end_time).toISOString() : "?"}, "${r.return_message}"`);
      const succeeded = runs.some((r) => r.status === "succeeded");
      if (requireCronRun || runs.length > 0) ok("pg_cron: a successful run", succeeded && runs.every((r) => r.status === "succeeded"), `${runs.length} run(s) listed`);
      else info("pg_cron runs", "none yet; run again after the next quarter hour with --require-cron-run");
    }

    info("hits now (key prefix, count, first, last)", JSON.stringify(await hits(client)));
  } finally {
    client.release();
  }
}

async function asCareerApp(pool: Pool) {
  console.log("\n== as career_app (DATABASE_URL, transaction pooler) ==");
  const client = await pool.connect();
  try {
    const { rows } = await client.query("select current_user as role");
    ok("connected as career_app", rows[0].role === "career_app", rows[0].role);
    const held = await appPrivileges(client, "career_app");
    ok("privileges in app, as the role sees them", same(held, CAREER_APP_EXPECTED), JSON.stringify(held));

    await client.query("begin");
    try {
      const { rows: answer } = await client.query("select * from app.check_rate_limit($1, 20, '60 seconds')", [TEST_KEY]);
      ok("check_rate_limit works (rolled back)", same(answer, [{ allowed: true, retry_after_seconds: 0 }]), JSON.stringify(answer));
      for (const sql of [
        "select count(*) from app.rate_limit_hits",
        `insert into app.rate_limit_hits (key_hash) values ('${TEST_KEY}')`,
        "delete from app.rate_limit_hits",
        "select app.purge_old_rate_limit_hits()",
        "create table app.extra (x int)",
      ]) {
        const result = await attempt(client, sql);
        ok(`refused: ${sql}`, /permission denied/.test(result), result);
      }
    } finally {
      await client.query("rollback");
    }
  } finally {
    client.release();
  }
}

async function deleteKey(pool: Pool, prefix: string) {
  if (!/^[0-9a-f]{8}$/.test(prefix)) throw new Error("--delete-key needs the key's first 8 hex characters, as --hits prints them.");
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query("select count(distinct key_hash)::int as keys from app.rate_limit_hits where left(key_hash, 8) = $1", [prefix]);
    if (rows[0].keys !== 1) {
      await client.query("rollback");
      throw new Error(`Expected exactly one key starting with ${prefix}, found ${rows[0].keys}. Nothing deleted.`);
    }
    const { rowCount } = await client.query("delete from app.rate_limit_hits where left(key_hash, 8) = $1", [prefix]);
    await client.query("commit");
    console.log(`deleted ${rowCount} hit(s) of key ${prefix}…`);
    console.log(`hits now: ${JSON.stringify(await hits(client))}`);
  } finally {
    client.release();
  }
}

async function main() {
  const { values } = parseArgs({
    options: { "require-cron-run": { type: "boolean", default: false }, hits: { type: "boolean", default: false }, "delete-key": { type: "string" } },
  });
  const ingest = createScriptPool("INGEST_DATABASE_URL");
  try {
    if (values.hits) {
      console.log(JSON.stringify({ at: new Date().toISOString(), hits: await hits(ingest) }));
      return;
    }
    if (values["delete-key"]) {
      await deleteKey(ingest, values["delete-key"]);
      return;
    }
    const app = createScriptPool("DATABASE_URL");
    try {
      await asPostgres(ingest, values["require-cron-run"]);
      await asCareerApp(app);
    } finally {
      await app.end();
    }
    console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
    if (failures) process.exitCode = 1;
  } finally {
    await ingest.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
