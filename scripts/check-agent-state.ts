// Free checks of agent_state on the Supabase project after `db push` (docs/SUPABASE_PLAN.md, step 5b, part 2).
// No model calls. Nothing persists: every statement that would write runs inside a transaction that is rolled back.
//   npm run db:check-agent-state [-- --require-cron-run]
// As postgres (INGEST_DATABASE_URL): migration history, RLS and policies, the privilege matrix for career_app and the
//   Data API roles (the same expected matrix as the PGlite test, lib/agent/agent-state-access.ts), what the API roles
//   can actually do, the pg_cron job and its runs, and the checkpointer tables against the installed package's own
//   migration list (built in PGlite from that list and compared column by column).
// As career_app (DATABASE_URL, pooler in transaction mode): the same matrix seen from the role itself, and what it can and
//   cannot do. Prints no connection string and no password.
import { readdirSync } from "node:fs";
import { parseArgs } from "node:util";
import type { Pool, PoolClient } from "pg";
import { PGlite } from "@electric-sql/pglite";
import { createScriptPool } from "@/lib/db";
import {
  AGENT_STATE_FUNCTIONS,
  AGENT_STATE_TABLES,
  API_ROLES,
  CAREER_APP_TABLE_PRIVILEGES,
  CHECKPOINTER_TABLES,
  NO_TABLE_PRIVILEGES,
  packageMigrationStatements,
  PURGE_JOB,
  TABLE_PRIVILEGES,
  TABLE_SHAPE_SQL,
} from "@/lib/agent/agent-state-access";

// The project's history must list exactly the migration files in the repo (five since step 6).
const EXPECTED_MIGRATIONS = readdirSync("supabase/migrations").filter((f) => f.endsWith(".sql")).sort().map((f) => f.slice(0, 14));
const TEST_THREAD = "00000000-0000-4000-8000-00000000c0de"; // used only inside rolled-back transactions

let failures = 0;
const ok = (label: string, pass: boolean, detail = "") => {
  if (!pass) failures++;
  console.log(`${pass ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
};
const info = (label: string, detail: string) => console.log(`info ${label}: ${detail}`);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type Q = { query: PoolClient["query"] };

async function tablePrivileges(db: Q, role: string): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {};
  for (const table of AGENT_STATE_TABLES) {
    const held: string[] = [];
    for (const privilege of TABLE_PRIVILEGES) {
      const { rows } = await db.query("select has_table_privilege($1, $2, $3) as ok", [role, `agent_state.${table}`, privilege]);
      if (rows[0].ok) held.push(privilege);
    }
    result[table] = held;
  }
  return result;
}

async function functionExecute(db: Q, role: string): Promise<string[]> {
  const held: string[] = [];
  for (const fn of AGENT_STATE_FUNCTIONS) {
    if ((await db.query("select has_function_privilege($1, $2, 'EXECUTE') as ok", [role, fn])).rows[0].ok) held.push(fn);
  }
  return held;
}

async function schemaPrivileges(db: Q, role: string) {
  const { rows } = await db.query("select has_schema_privilege($1, 'agent_state', 'USAGE') as usage, has_schema_privilege($1, 'agent_state', 'CREATE') as create", [role]);
  return { usage: rows[0].usage as boolean, create: rows[0].create as boolean };
}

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

async function asPostgres(pool: Pool, requireCronRun: boolean) {
  console.log("\n== as postgres (INGEST_DATABASE_URL, session pooler) ==");
  const client = await pool.connect();
  try {
    const { rows: migrations } = await client.query("select version, name from supabase_migrations.schema_migrations order by version");
    ok("migration history", same(migrations.map((m) => m.version), EXPECTED_MIGRATIONS), migrations.map((m) => `${m.version}_${m.name}`).join(", "));

    const { rows: rls } = await client.query(
      "select c.relname as name, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'agent_state' and c.relkind = 'r' order by 1",
    );
    ok("RLS on every agent_state table", rls.length === AGENT_STATE_TABLES.length && rls.every((r) => r.rls), rls.map((r) => `${r.name}=${r.rls}`).join(", "));
    const { rows: policies } = await client.query("select tablename, policyname, roles::text[] as roles, cmd from pg_policies where schemaname = 'agent_state' order by 1");
    ok(
      "policies: one for career_app on each of the three state tables, none elsewhere",
      same(
        policies.map((p) => `${p.tablename}:${p.roles.join(",")}:${p.cmd}`),
        ["checkpoint_blobs:career_app:ALL", "checkpoint_writes:career_app:ALL", "checkpoints:career_app:ALL"],
      ),
      policies.map((p) => `${p.tablename} ${p.policyname} (${p.roles.join(",")}, ${p.cmd})`).join("; "),
    );
    const { rows: fks } = await client.query(
      "select conrelid::regclass::text as tbl, confdeltype from pg_constraint where contype = 'f' and connamespace = 'agent_state'::regnamespace order by 1",
    );
    ok(
      "foreign keys to threads with on delete cascade",
      same(fks.map((f) => `${f.tbl}:${f.confdeltype}`), ["agent_state.checkpoint_blobs:c", "agent_state.checkpoint_writes:c", "agent_state.checkpoints:c"]),
    );

    ok("career_app table privileges (as seen by postgres)", same(await tablePrivileges(client, "career_app"), CAREER_APP_TABLE_PRIVILEGES), JSON.stringify(await tablePrivileges(client, "career_app")));
    for (const role of API_ROLES) {
      const tables = await tablePrivileges(client, role);
      const fns = await functionExecute(client, role);
      const schema = await schemaPrivileges(client, role);
      ok(`${role}: no table privilege, no function, no schema usage`, same(tables, NO_TABLE_PRIVILEGES) && fns.length === 0 && !schema.usage && !schema.create, `functions ${JSON.stringify(fns)}, schema ${JSON.stringify(schema)}`);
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
        const read = await attempt(client, "select count(*) from agent_state.checkpoints");
        const purge = await attempt(client, "select agent_state.purge_expired_threads()");
        await client.query("reset role");
        ok(`${role}: reading checkpoints and calling the purge are refused`, /permission denied/.test(read) && /permission denied/.test(purge), `${read} | ${purge}`);
      }
    } finally {
      await client.query("rollback");
    }

    const { rows: jobs } = await client.query("select jobid, jobname, schedule, command, active, username from cron.job where jobname = $1", [PURGE_JOB.name]);
    const job = jobs[0];
    ok(
      "pg_cron job: name, every 15 minutes, the purge, active",
      jobs.length === 1 && job.schedule === PURGE_JOB.schedule && job.command === PURGE_JOB.command && job.active === true,
      job ? `schedule "${job.schedule}", command "${job.command}", active ${job.active}, runs as ${job.username}` : "missing",
    );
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

    // The checkpointer tables against the installed package's own migration list, built in PGlite.
    const statements = packageMigrationStatements();
    const pglite = await PGlite.create();
    try {
      await pglite.exec("create schema agent_state");
      for (const s of statements) await pglite.exec(s);
      const expected = (await pglite.query(TABLE_SHAPE_SQL, [CHECKPOINTER_TABLES])).rows;
      const actual = (await client.query(TABLE_SHAPE_SQL, [CHECKPOINTER_TABLES])).rows;
      const diff = expected
        .map((e, i) => (same(e, actual[i]) ? undefined : `${JSON.stringify(e)} vs ${JSON.stringify(actual[i])}`))
        .filter(Boolean);
      ok(
        `checkpointer tables match the package's ${statements.length} migration statements (columns, types, nullability, defaults, primary keys)`,
        expected.length === actual.length && diff.length === 0,
        `${actual.length} columns compared${diff.length ? `; differences: ${diff.join("; ")}` : ""}`,
      );
    } finally {
      await pglite.close();
    }
    const { rows: applied } = await client.query("select v from agent_state.checkpoint_migrations order by v");
    ok("checkpoint_migrations records the package's statements as applied", same(applied.map((r) => r.v), statements.map((_, i) => i)), applied.map((r) => r.v).join(","));

    const { rows: counts } = await client.query(
      `select (select count(*) from agent_state.threads)::int as threads, (select count(*) from agent_state.checkpoints)::int as checkpoints,
              (select count(*) from agent_state.checkpoint_blobs)::int as blobs, (select count(*) from agent_state.checkpoint_writes)::int as writes`,
    );
    info("rows now", JSON.stringify(counts[0]));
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
    ok("table privileges, as the role sees them", same(await tablePrivileges(client, "career_app"), CAREER_APP_TABLE_PRIVILEGES));
    ok("executes exactly the three functions", same(await functionExecute(client, "career_app"), [...AGENT_STATE_FUNCTIONS]));
    ok("schema: usage, no create", same(await schemaPrivileges(client, "career_app"), { usage: true, create: false }));

    await client.query("begin");
    try {
      ok("begin_turn works (rolled back)", (await attempt(client, "select agent_state.begin_turn($1)", [TEST_THREAD])) === "allowed");
      ok("purge_expired_threads works (rolled back)", (await attempt(client, "select agent_state.purge_expired_threads()")) === "allowed");
      ok("delete_thread works (rolled back)", (await attempt(client, "select agent_state.delete_thread($1)", [TEST_THREAD])) === "allowed");
      ok("reading checkpoints works", (await attempt(client, "select count(*) from agent_state.checkpoints")) === "allowed");
      for (const sql of [
        "select * from agent_state.threads",
        "update agent_state.threads set expires_at = now() + interval '1 year'",
        "delete from agent_state.checkpoints",
        "select * from agent_state.checkpoint_migrations",
        "create table agent_state.extra (x int)",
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

async function main() {
  const { values } = parseArgs({ options: { "require-cron-run": { type: "boolean", default: false } } });
  const ingest = createScriptPool("INGEST_DATABASE_URL");
  const app = createScriptPool("DATABASE_URL");
  try {
    await asPostgres(ingest, values["require-cron-run"]);
    await asCareerApp(app);
  } finally {
    await Promise.all([ingest.end(), app.end()]);
  }
  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
