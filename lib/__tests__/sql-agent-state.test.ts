// supabase/migrations/…_agent_state.sql in PGlite, with the real checkpointer (@langchain/langgraph-checkpoint-postgres)
// running as career_app: what a turn with a résumé leaves in the tables, expiry on load and by the sweep, and who may do
// what. No server, no network, no model (a fake model and a fake résumé extractor).
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { PGlite } from "@electric-sql/pglite";
import { FakeToolCallingModel } from "langchain";
import { asRole, isCronMigration, migratedDatabase, migrationFiles, pgliteAsPool } from "@/lib/__tests__/helpers/supabase-pglite";
import { createPostgresCheckpointer, createPostgresThreadStore } from "@/lib/agent/thread-store";
import { createCareerAgent, runTurn } from "@/lib/agent/agent";
import { composeMessage } from "@/lib/api/chat";
import { createAnalyzeResumeTool } from "@/lib/tools/analyze-resume";
import { ngrams } from "@/lib/security/output-guard";

const API_ROLES = ["anon", "authenticated", "service_role"];
const TABLES = ["checkpoint_migrations", "checkpoints", "checkpoint_blobs", "checkpoint_writes", "threads"];
const STATE_TABLES = ["checkpoints", "checkpoint_blobs", "checkpoint_writes"];
const FUNCTIONS = ["agent_state.begin_turn(text)", "agent_state.delete_thread(text)", "agent_state.purge_expired_threads()"];
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const allowAll = () => ({ ok: true as const });

let db: PGlite;
before(async () => {
  db = await migratedDatabase();
});
after(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec("delete from agent_state.threads");
});

const T1 = "6f1c1f3e-8d6a-4f55-9a43-0d6b1f1e2a10";
const T2 = "0b9e4c55-3c2f-4a8e-9d61-5f0e7a2c9b31";

function setup() {
  const pool = pgliteAsPool(db, "career_app");
  return { pool, checkpointer: createPostgresCheckpointer(pool), threads: createPostgresThreadStore(pool) };
}

const count = async (table: string, threadId?: string) =>
  (await db.query<{ n: number }>(`select count(*)::int as n from agent_state.${table}${threadId ? " where thread_id = $1" : ""}`, threadId ? [threadId] : [])).rows[0].n;

// Every string the tables hold for a thread: text columns, jsonb leaves, and bytea decoded (and parsed, if JSON).
async function storedStrings(threadId: string): Promise<string[]> {
  const out: string[] = [];
  const decoder = new TextDecoder();
  const visit = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (value instanceof Uint8Array) {
      const text = decoder.decode(value);
      out.push(text);
      try {
        visit(JSON.parse(text));
      } catch {
        // not JSON: the raw text above is enough
      }
    } else if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (typeof value === "object") Object.values(value).forEach(visit);
    else out.push(String(value));
  };
  for (const table of [...STATE_TABLES, "threads"]) {
    for (const row of (await db.query(`select * from agent_state.${table} where thread_id = $1`, [threadId])).rows) visit(row);
  }
  for (const row of (await db.query("select * from agent_state.checkpoint_migrations")).rows) visit(row);
  return out;
}

test("a turn with a résumé leaves no 8-word run of it in any agent_state table, except inside the evidence quote the tool returns", async () => {
  const MARKER = "zebrafinch";
  const quote = "planned weekly shift rotas for twelve nurses and kept the ward running"; // 12 words, as the tool allows
  const resumeText =
    `Ward assistant at a municipal hospital from 2019 to 2024. I ${quote} during the night service. ` +
    `Hobby: ${MARKER} breeding and long distance running on weekends with friends from the local club.`;
  const extracted: string[] = [];
  const analyze = createAnalyzeResumeTool(async (text) => {
    extracted.push(text);
    return { skills: [{ skill: "Leadership and social influence", evidence: quote }] };
  });
  const { checkpointer, threads } = setup();
  const agent = createCareerAgent({
    model: new FakeToolCallingModel({ toolCalls: [[{ name: "analyze_resume", args: { targetRole: "Nurse" }, id: "r1" }], []] }),
    tools: [analyze],
    checkpointer,
  });

  await threads.beforeTurn(T1);
  const result = await runTurn(T1, composeMessage("Please check my résumé.", resumeText), agent, allowAll, { resumeText });
  assert.equal(result.toolCalls[0].ok, true);
  assert.deepEqual(extracted, [resumeText]);

  for (const table of STATE_TABLES) assert.ok((await count(table, T1)) > 0, `${table} holds the turn`);
  const stored = await storedStrings(T1);
  const joined = stored.join("\n");
  assert.ok(joined.includes("[Résumé attached to this message:"), "the placeholder is stored");
  assert.ok(joined.includes(quote), "the evidence quote is stored with the analysis (decision D1)");
  assert.ok(!joined.includes(MARKER), "nothing outside the quote");

  const quoteRuns = ngrams(quote);
  const forbidden = [...ngrams(resumeText)].filter((g) => !quoteRuns.has(g));
  const found = forbidden.filter((g) => stored.some((s) => ngrams(s).has(g)));
  assert.deepEqual(found, []);
});

test("an expired thread is deleted on load: begin_turn removes it with all its state and the next turn starts fresh", async () => {
  const { checkpointer, threads } = setup();
  const agent = createCareerAgent({ model: new FakeToolCallingModel({ toolCalls: [] }), tools: [], checkpointer });
  await threads.beforeTurn(T1);
  await runTurn(T1, "Ich heiße Robin.", agent, allowAll);
  await threads.beforeTurn(T1);
  assert.match((await runTurn(T1, "Wie heiße ich?", agent, allowAll)).answer, /Robin/); // the fake model echoes what it gets

  const { rows: fresh } = await db.query<{ ok: boolean }>(
    "select expires_at between now() + interval '24 hours' - interval '1 minute' and now() + interval '24 hours' as ok from agent_state.threads where thread_id = $1",
    [T1],
  );
  assert.deepEqual(fresh, [{ ok: true }]);

  await db.query("update agent_state.threads set expires_at = now() - interval '1 second' where thread_id = $1", [T1]);
  const { rows } = await asRole(db, "career_app", () => db.query<{ expired: boolean }>("select agent_state.begin_turn($1) as expired", [T1]));
  assert.deepEqual(rows, [{ expired: true }]);
  for (const table of STATE_TABLES) assert.equal(await count(table, T1), 0, table);
  assert.equal(await count("threads", T1), 1); // begun again, with a new expiry

  assert.doesNotMatch((await runTurn(T1, "Wie heiße ich?", agent, allowAll)).answer, /Robin/);
  const { rows: again } = await asRole(db, "career_app", () => db.query<{ expired: boolean }>("select agent_state.begin_turn($1) as expired", [T1]));
  assert.deepEqual(again, [{ expired: false }]);
});

test("the sweep deletes every expired thread with its state and nothing else; reset deletes one thread", async () => {
  const { checkpointer, threads } = setup();
  const agent = createCareerAgent({ model: new FakeToolCallingModel({ toolCalls: [] }), tools: [], checkpointer });
  for (const id of [T1, T2]) {
    await threads.beforeTurn(id);
    await runTurn(id, "Hallo", agent, allowAll);
  }
  await db.query("update agent_state.threads set expires_at = now() - interval '1 second' where thread_id = $1", [T1]);

  const { rows } = await asRole(db, "career_app", () => db.query<{ deleted: number }>("select agent_state.purge_expired_threads() as deleted"));
  assert.deepEqual(rows, [{ deleted: 1 }]);
  for (const table of [...STATE_TABLES, "threads"]) {
    assert.equal(await count(table, T1), 0, `${table}: expired thread gone`);
    assert.ok((await count(table, T2)) > 0, `${table}: active thread kept`);
  }

  await threads.reset(T2);
  for (const table of TABLES.filter((t) => t !== "checkpoint_migrations")) assert.equal(await count(table), 0, table);
  assert.equal(await count("checkpoint_migrations"), 5);
});

test("no conversation state can be written for a thread that has no expiry (begin_turn first)", async () => {
  const { pool, checkpointer } = setup();
  const agent = createCareerAgent({ model: new FakeToolCallingModel({ toolCalls: [] }), tools: [], checkpointer });
  await assert.rejects(runTurn(T1, "Hallo", agent, allowAll), /foreign key/);
  await pool.idle();
  for (const table of STATE_TABLES) assert.equal(await count(table), 0, table);
  await assert.rejects(asRole(db, "career_app", () => db.query("select agent_state.begin_turn('not-a-uuid')")), /check constraint/);
});

async function tablePrivileges(role: string): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {};
  for (const table of TABLES) {
    const held: string[] = [];
    for (const privilege of PRIVILEGES) {
      const { rows } = await db.query<{ ok: boolean }>("select has_table_privilege($1, $2, $3) as ok", [role, `agent_state.${table}`, privilege]);
      if (rows[0].ok) held.push(privilege);
    }
    result[table] = held;
  }
  return result;
}

const functionExecute = async (role: string) => {
  const held: string[] = [];
  for (const fn of FUNCTIONS) if ((await db.query<{ ok: boolean }>("select has_function_privilege($1, $2, 'EXECUTE') as ok", [role, fn])).rows[0].ok) held.push(fn);
  return held;
};

const schemaPrivileges = async (role: string) =>
  (await db.query<{ usage: boolean; create: boolean }>("select has_schema_privilege($1, 'agent_state', 'USAGE') as usage, has_schema_privilege($1, 'agent_state', 'CREATE') as create", [role])).rows[0];

test("career_app can do exactly what the app needs in agent_state, and nothing more", async () => {
  assert.deepEqual(await tablePrivileges("career_app"), {
    checkpoint_migrations: [],
    checkpoints: ["SELECT", "INSERT", "UPDATE"],
    checkpoint_blobs: ["SELECT", "INSERT"],
    checkpoint_writes: ["SELECT", "INSERT", "UPDATE"],
    threads: [],
  });
  assert.deepEqual(await functionExecute("career_app"), FUNCTIONS);
  assert.deepEqual(await schemaPrivileges("career_app"), { usage: true, create: false });

  const denied = async (sql: string) => assert.rejects(asRole(db, "career_app", () => db.query(sql)), /permission denied/, sql);
  await denied("select * from agent_state.threads");
  await denied("update agent_state.threads set expires_at = now() + interval '1 year'");
  await denied("delete from agent_state.checkpoints");
  await denied("select * from agent_state.checkpoint_migrations");
  await denied("create table agent_state.extra (x int)");
});

test("anon, authenticated and service_role have no access to agent_state", async () => {
  for (const role of API_ROLES) {
    assert.deepEqual(await schemaPrivileges(role), { usage: false, create: false }, role);
    assert.deepEqual(await tablePrivileges(role), Object.fromEntries(TABLES.map((t) => [t, []])), role);
    assert.deepEqual(await functionExecute(role), [], role);
    await assert.rejects(asRole(db, role, () => db.query("select * from agent_state.checkpoints")), /permission denied/, role);
    await assert.rejects(asRole(db, role, () => db.query("select agent_state.purge_expired_threads()")), /permission denied/, role);
  }
});

test("the checkpointer tables are the package's own migration list, recorded as applied", async () => {
  // The five statements of the installed package's getMigrations, with the schema filled in, must appear verbatim.
  const source = readFileSync("node_modules/@langchain/langgraph-checkpoint-postgres/dist/migrations.js", "utf8");
  const statements = [...source.matchAll(/`([^`]+)`/g)].map((m) => m[1].replace(/\$\{SCHEMA_TABLES\.(\w+)\}/g, '"agent_state".$1'));
  assert.equal(statements.length, 5);
  const migration = readFileSync(`supabase/migrations/${migrationFiles().find((f) => f.endsWith("_agent_state.sql"))}`, "utf8");
  for (const statement of statements) assert.ok(migration.includes(statement), statement.slice(0, 60));
  const { rows } = await db.query<{ v: number }>("select v from agent_state.checkpoint_migrations order by v");
  assert.deepEqual(rows.map((r) => r.v), [0, 1, 2, 3, 4]);
});

test("pg_cron runs the purge every 15 minutes, in its own migration that PGlite skips", () => {
  const all = readdirSync("supabase/migrations").filter((f) => f.endsWith(".sql"));
  const cron = all.filter(isCronMigration);
  assert.deepEqual(cron, ["20261218120100_agent_state_cron.sql"]);
  assert.ok(!migrationFiles().includes(cron[0]));
  const sql = readFileSync(`supabase/migrations/${cron[0]}`, "utf8");
  assert.match(sql, /create extension if not exists pg_cron;/);
  assert.match(sql, /select cron\.schedule\('agent-state-purge-expired-threads', '\*\/15 \* \* \* \*', \$\$select agent_state\.purge_expired_threads\(\)\$\$\);/);
  // it runs after the migration that creates the function
  assert.ok(all.indexOf(cron[0]) > all.findIndex((f) => f.endsWith("_agent_state.sql")));
});
