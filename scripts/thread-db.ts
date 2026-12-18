// Looks at and changes conversation rows on the project, as postgres (INGEST_DATABASE_URL), for the step 5b checks
// (docs/SUPABASE_PLAN.md). No model calls. Prints row counts and timestamps, never message text.
//   npm run db:thread -- list                                   threads with their timestamps and rows per table
//   npm run db:thread -- rows --thread <uuid>                   rows of one thread in every agent_state table
//   npm run db:thread -- expire --thread <uuid>                 sets its expires_at one second into the past
//   npm run db:thread -- delete --thread <uuid>                 agent_state.delete_thread (the thread and all its state)
//   npm run db:thread -- resume-check --thread <uuid> --resume <file>
//       every string stored for the thread (text, jsonb, bytea decoded and JSON parsed) must hold no 8-word run of the
//       résumé (the output guard's tokenizer) except runs inside the evidence quotes of the stored analysis (decision D1)
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { PoolClient } from "pg";
import { createScriptPool } from "@/lib/db";
import { ngrams } from "@/lib/security/output-guard";

const STATE_TABLES = ["checkpoints", "checkpoint_blobs", "checkpoint_writes"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function rowCounts(client: PoolClient, threadId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of ["threads", ...STATE_TABLES]) {
    counts[table] = (await client.query(`select count(*)::int as n from agent_state.${table} where thread_id = $1`, [threadId])).rows[0].n;
  }
  return counts;
}

// Every string stored for the thread, and the evidence quotes found anywhere in it.
async function storedStrings(client: PoolClient, threadId: string): Promise<{ strings: string[]; evidence: string[] }> {
  const strings: string[] = [];
  const evidence: string[] = [];
  const decoder = new TextDecoder();
  const visit = (value: unknown, key?: string): void => {
    if (value === null || value === undefined) return;
    if (value instanceof Uint8Array) return visit(decoder.decode(value), key);
    if (typeof value === "string") {
      strings.push(value);
      if (key === "evidence") evidence.push(value);
      const t = value.trim();
      if (t.startsWith("{") || t.startsWith("[")) {
        try {
          visit(JSON.parse(t));
        } catch {
          // not JSON
        }
      }
      return;
    }
    if (Array.isArray(value)) return value.forEach((v) => visit(v));
    if (typeof value === "object") return Object.entries(value).forEach(([k, v]) => visit(v, k));
    strings.push(String(value));
  };
  for (const table of ["threads", ...STATE_TABLES]) {
    for (const row of (await client.query(`select * from agent_state.${table} where thread_id = $1`, [threadId])).rows) visit(row);
  }
  return { strings, evidence };
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { thread: { type: "string" }, resume: { type: "string" } } });
  const command = positionals[0];
  const threadId = values.thread;
  if (command !== "list" && !(threadId && UUID.test(threadId))) throw new Error("--thread <uuid> is required.");
  const pool = createScriptPool("INGEST_DATABASE_URL");
  const client = await pool.connect();
  try {
    if (command === "list") {
      const { rows } = await client.query("select thread_id, created_at, last_active_at, expires_at from agent_state.threads order by created_at");
      for (const r of rows) {
        console.log(`${r.thread_id} created ${r.created_at.toISOString()} last ${r.last_active_at.toISOString()} expires ${r.expires_at.toISOString()} ${JSON.stringify(await rowCounts(client, r.thread_id))}`);
      }
      console.log(`${rows.length} thread(s)`);
    } else if (command === "rows") {
      console.log(JSON.stringify(await rowCounts(client, threadId!)));
    } else if (command === "expire") {
      const { rowCount } = await client.query("update agent_state.threads set expires_at = now() - interval '1 second' where thread_id = $1", [threadId]);
      console.log(`expired ${rowCount} thread row(s)`);
    } else if (command === "delete") {
      await client.query("select agent_state.delete_thread($1)", [threadId]);
      console.log(JSON.stringify(await rowCounts(client, threadId!)));
    } else if (command === "resume-check") {
      if (!values.resume) throw new Error("--resume <file> is required.");
      const resume = readFileSync(values.resume, "utf8");
      const { strings, evidence } = await storedStrings(client, threadId!);
      const quoteRuns = new Set(evidence.flatMap((q) => [...ngrams(q)]));
      const resumeRuns = [...ngrams(resume)];
      const stored = new Set(strings.flatMap((s) => [...ngrams(s)]));
      const inQuotes = resumeRuns.filter((g) => quoteRuns.has(g) && stored.has(g));
      const outside = resumeRuns.filter((g) => !quoteRuns.has(g) && stored.has(g));
      console.log(JSON.stringify({ rows: await rowCounts(client, threadId!), storedStrings: strings.length, resumeRuns: resumeRuns.length, evidenceQuotes: evidence.length, runsInsideQuotes: inQuotes.length, runsOutsideQuotes: outside.length }));
      console.log(outside.length === 0 ? "PASS: no 8-word run of the résumé is stored outside the evidence quotes" : "FAIL: runs of the résumé stored outside the evidence quotes (not printed)");
      if (outside.length) process.exitCode = 1;
    } else {
      throw new Error("Command: list | rows | expire | delete | resume-check");
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
