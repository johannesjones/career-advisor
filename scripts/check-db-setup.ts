// Free checks of the Supabase project after `db push` (docs/SUPABASE_PLAN.md, step 1, half B). No model calls, no writes.
//   npm run db:check
// As postgres (INGEST_DATABASE_URL): versions, applied migrations, RLS, functions, the career_app role, which schemas the
// Data API exposes, and a privilege matrix for career_app, anon, authenticated and service_role.
// As career_app (DATABASE_URL, pooler in transaction mode): login, TLS certificate, and what it can and cannot do.
// Prints no connection string and no password.
import type { TLSSocket } from "node:tls";
import type { Pool, PoolClient } from "pg";
import { createScriptPool } from "@/lib/db";

const OUR_SCHEMAS = ["rag", "agent_state", "app"];
const ROLES = ["career_app", "anon", "authenticated", "service_role"];
const ZERO_VECTOR = `[${Array(1536).fill(0).join(",")}]`;

let failures = 0;
const ok = (label: string, pass: boolean, detail = "") => {
  if (!pass) failures++;
  console.log(`${pass ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
};
const info = (label: string, detail: string) => console.log(`info ${label}: ${detail}`);

function peerCertificate(client: PoolClient): string {
  const socket = (client as unknown as { connection?: { stream?: TLSSocket } }).connection?.stream;
  if (!socket || typeof socket.getPeerCertificate !== "function") return "no TLS socket";
  const cert = socket.getPeerCertificate(true);
  const chain: string[] = [];
  let c: typeof cert | undefined = cert;
  const seen = new Set<string>();
  while (c && c.subject && !seen.has(c.fingerprint256)) {
    seen.add(c.fingerprint256);
    chain.push(`${c.subject.CN ?? "?"} (issued by ${c.issuer?.CN ?? "?"}${c.issuer?.O ? `, ${c.issuer.O}` : ""})`);
    c = c.issuerCertificate as typeof cert | undefined;
  }
  return `${socket.getProtocol?.() ?? "?"}, authorized=${socket.authorized}, valid until ${cert.valid_to}; chain: ${chain.join(" <- ")}`;
}

async function asPostgres(pool: Pool) {
  console.log("\n== as postgres (INGEST_DATABASE_URL, session pooler) ==");
  const client = await pool.connect();
  try {
    info("TLS", peerCertificate(client));
    const v = (await client.query("select current_setting('server_version') as pg, (select extversion from pg_extension where extname = 'vector') as vector, (select extnamespace::regnamespace::text from pg_extension where extname = 'vector') as vector_schema")).rows[0];
    info("Postgres", v.pg);
    ok("pgvector installed in schema extensions", v.vector_schema === "extensions", `version ${v.vector ?? "missing"}`);
    const [major, minor] = String(v.vector ?? "0.0").split(".").map(Number);
    info("pgvector >= 0.8 (iterative index scans, relevant only if an HNSW index is added later)", String(major > 0 || minor >= 8));

    const migrations = (await client.query("select version from supabase_migrations.schema_migrations order by version")).rows.map((r) => r.version);
    ok("migration 20261212120000 recorded", migrations.includes("20261212120000"), migrations.join(", "));

    const schemas = (await client.query("select nspname from pg_namespace where nspname = any($1) order by 1", [OUR_SCHEMAS])).rows.map((r) => r.nspname);
    ok("schemas rag, agent_state, app exist", schemas.length === 3, schemas.join(", "));

    const tables = (await client.query("select n.nspname || '.' || c.relname as name, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p') and n.nspname = any($1) order by 1", [OUR_SCHEMAS])).rows;
    ok("RLS enabled on every table in our schemas", tables.length > 0 && tables.every((t) => t.rls), tables.map((t) => `${t.name}=${t.rls}`).join(", "));

    const fns = (await client.query(
      `select p.oid::regprocedure::text as name, p.proconfig as config,
         array(select coalesce(g.rolname::text, 'PUBLIC') from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a left join pg_roles g on g.oid = a.grantee where a.privilege_type = 'EXECUTE')::text[] as executors
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = any($1) order by 1`,
      [OUR_SCHEMAS],
    )).rows as { name: string; config: string[] | null; executors: string[] }[];
    for (const f of fns) {
      ok(`${f.name} sets search_path`, Boolean(f.config?.some((c) => c.startsWith("search_path="))));
      const outsiders = f.executors.filter((e) => ["PUBLIC", "anon", "authenticated", "service_role"].includes(e));
      ok(`${f.name} not executable by PUBLIC or API roles`, outsiders.length === 0, `executable by ${f.executors.join(", ")}`);
    }

    const role = (await client.query("select rolcanlogin, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolconnlimit from pg_roles where rolname = 'career_app'")).rows[0];
    ok("career_app: LOGIN, no BYPASSRLS/SUPERUSER/CREATEROLE/CREATEDB", role && role.rolcanlogin && !role.rolbypassrls && !role.rolsuper && !role.rolcreaterole && !role.rolcreatedb, JSON.stringify(role));

    // On hosted Supabase the exposed schemas are a project setting (API settings), not visible from SQL; a value is only
    // found here if pgrst.db_schemas was set on the authenticator role. The privilege matrix below is what protects the data.
    const exposed = (await client.query("select (select split_part(c, '=', 2) from pg_roles, unnest(rolconfig) c where rolname = 'authenticator' and c like 'pgrst.db_schemas=%') as schemas")).rows[0].schemas as string | null;
    if (exposed) ok("Data API does not expose rag, agent_state or app", !OUR_SCHEMAS.some((s) => exposed.split(",").map((x) => x.trim()).includes(s)), `exposed: ${exposed}`);
    else info("Data API exposed schemas", "not visible from SQL (a dashboard setting); the API roles' privileges are checked below");

    console.log("\nprivilege matrix (true = allowed):");
    const checks: [string, string][] = [
      ["usage on schema rag", "has_schema_privilege(r, 'rag', 'usage')"],
      ["usage on schema agent_state", "has_schema_privilege(r, 'agent_state', 'usage')"],
      ["usage on schema app", "has_schema_privilege(r, 'app', 'usage')"],
      ["usage on schema extensions", "has_schema_privilege(r, 'extensions', 'usage')"],
      ["select rag.chunks", "has_table_privilege(r, 'rag.chunks', 'select')"],
      ["insert rag.chunks", "has_table_privilege(r, 'rag.chunks', 'insert')"],
      ["update rag.chunks", "has_table_privilege(r, 'rag.chunks', 'update')"],
      ["delete rag.chunks", "has_table_privilege(r, 'rag.chunks', 'delete')"],
      ["select rag.source_documents", "has_table_privilege(r, 'rag.source_documents', 'select')"],
      ["insert rag.source_documents", "has_table_privilege(r, 'rag.source_documents', 'insert')"],
      ["execute rag.match_chunks", "has_function_privilege(r, 'rag.match_chunks(extensions.vector, integer, jsonb)', 'execute')"],
      ["execute rag.activate_document", "has_function_privilege(r, 'rag.activate_document(bigint)', 'execute')"],
    ];
    const expected: Record<string, boolean[]> = {
      // career_app, anon, authenticated, service_role
      "usage on schema rag": [true, false, false, false],
      "usage on schema agent_state": [false, false, false, false],
      "usage on schema app": [false, false, false, false],
      "select rag.chunks": [true, false, false, false],
      "select rag.source_documents": [true, false, false, false],
      "execute rag.match_chunks": [true, false, false, false],
    };
    console.log(`  ${"".padEnd(32)}${ROLES.map((r) => r.padEnd(15)).join("")}`);
    for (const [label, expr] of checks) {
      const row = (await client.query(`select array_agg(${expr} order by ord) as v from unnest($1::text[]) with ordinality as t(r, ord)`, [ROLES])).rows[0].v as boolean[];
      const want = expected[label] ?? (label.includes("extensions") ? undefined : [false, false, false, false]);
      const pass = !want || want.every((w, i) => w === row[i]);
      if (!pass) failures++;
      console.log(`  ${pass ? " " : "!"} ${label.padEnd(30)}${row.map((b) => String(b).padEnd(15)).join("")}`);
    }
  } finally {
    client.release();
  }
}

async function asCareerApp(pool: Pool) {
  console.log("\n== as career_app (DATABASE_URL, transaction pooler) ==");
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    ok("login as career_app through the pooler", false, error instanceof Error ? error.message : "failed");
    return;
  }
  try {
    ok("login as career_app through the pooler", true);
    info("TLS", peerCertificate(client));
    const who = (await client.query("select current_user as user, current_setting('server_version') as pg")).rows[0];
    ok("connected as career_app", who.user === "career_app", `${who.user}, Postgres ${who.pg}`);
    const search = await client.query("select count(*)::int as n from rag.match_chunks($1, 5, '{}')", [ZERO_VECTOR]);
    ok("can run rag.match_chunks", true, `${search.rows[0].n} rows (table is empty before the copy)`);
    const read = await client.query("select (select count(*) from rag.chunks)::int as chunks, (select count(*) from rag.source_documents)::int as docs");
    ok("can read rag tables", true, `${read.rows[0].docs} documents, ${read.rows[0].chunks} chunks`);
    for (const [label, sql] of [
      ["cannot insert into rag.source_documents", "insert into rag.source_documents (source_file, report, year, version, checksum_sha256, embedding_model, embedding_dimensions) values ('x.pdf', 'x', 2025, 1, repeat('a', 64), 'x', 1536)"],
      ["cannot delete from rag.chunks", "delete from rag.chunks"],
      ["cannot call rag.activate_document", "select rag.activate_document(1)"],
      ["cannot create a table in rag", "create table rag.probe (id int)"],
      ["cannot read auth.users", "select count(*) from auth.users"],
    ] as const) {
      await client.query("begin");
      try {
        await client.query(sql);
        ok(label, false, "the statement succeeded");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ok(label, /permission denied/.test(message), message);
      } finally {
        await client.query("rollback");
      }
    }
  } finally {
    client.release();
  }
}

async function main() {
  const admin = createScriptPool("INGEST_DATABASE_URL");
  try {
    await asPostgres(admin);
  } finally {
    await admin.end();
  }
  if (process.env.DATABASE_URL?.trim()) {
    const app = createScriptPool("DATABASE_URL");
    try {
      await asCareerApp(app);
    } finally {
      await app.end();
    }
  } else {
    console.log("\nDATABASE_URL is not set: career_app checks skipped.");
  }
  console.log(`\n${failures === 0 ? "All checks passed." : `${failures} check(s) failed.`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Failed.");
  process.exit(1);
});
