// The migrations in supabase/migrations/, run in PGlite (in-process Postgres with pgvector): schema, search, the
// atomic version switch and who may do what. No server, no network.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { asRole, migratedDatabase } from "@/lib/__tests__/helpers/supabase-pglite";
import { EMBEDDING_DIMENSIONS, toVectorLiteral } from "@/lib/db";

const OUR_SCHEMAS = ["rag", "agent_state", "app"];
const API_ROLES = ["anon", "authenticated", "service_role"];

let db: PGlite;
before(async () => {
  db = await migratedDatabase();
});
after(async () => {
  await db.close();
});

// A 1536-dimensional vector with the given leading values and zeros after them.
const vec = (...lead: number[]) => toVectorLiteral([...lead, ...Array(EMBEDDING_DIMENSIONS - lead.length).fill(0)]);

const cosineDistance = (a: number[], b: number[]) => {
  const dot = a.reduce((s, x, i) => s + x * b[i], 0);
  const norm = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return 1 - dot / (norm(a) * norm(b));
};

type Chunk = { id: string; lead: number[]; page: number; section?: string; subsection?: string; profile?: string };

async function addDocument(opts: { file?: string; version: number; year?: number; chunks: Chunk[]; activate?: boolean }): Promise<number> {
  const { file = "report.pdf", version, year = 2025, chunks, activate = true } = opts;
  const { rows } = await db.query<{ id: number }>(
    `insert into rag.source_documents (source_file, report, year, version, checksum_sha256, embedding_model, embedding_dimensions)
     values ($1, 'Test Report', $2, $3, $4, 'openai/text-embedding-3-small', 1536) returning id`,
    [file, year, version, "a".repeat(64)],
  );
  const id = rows[0].id;
  for (const c of chunks) {
    await db.query(
      "insert into rag.chunks (document_id, chunk_id, content, embedding, page, section, subsection, profile) values ($1, $2, $3, $4, $5, $6, $7, $8)",
      [id, c.id, `text of ${c.id} v${version}`, vec(...c.lead), c.page, c.section ?? null, c.subsection ?? null, c.profile ?? null],
    );
  }
  if (activate) await db.query("select rag.activate_document($1)", [id]);
  return id;
}

type Match = { chunk_id: string; content: string; source: string; year: number; page: number; profile: string | null; distance: number };

const match = async (lead: number[], k = 5, filter: Record<string, unknown> = {}) =>
  (await db.query<Match>("select * from rag.match_chunks($1, $2, $3)", [vec(...lead), k, JSON.stringify(filter)])).rows;

const reset = () => db.exec("delete from rag.source_documents");

test("pgvector is installed in the extensions schema", async () => {
  const { rows } = await db.query<{ schema: string }>("select extnamespace::regnamespace::text as schema from pg_extension where extname = 'vector'");
  assert.deepEqual(rows, [{ schema: "extensions" }]);
});

test("every table in our schemas has row level security enabled", async () => {
  const { rows } = await db.query<{ name: string; rls: boolean }>(
    "select n.nspname || '.' || c.relname as name, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p') and n.nspname = any($1)",
    [OUR_SCHEMAS],
  );
  assert.ok(rows.length >= 2, "expected at least the two rag tables");
  assert.deepEqual(rows.filter((r) => !r.rls), []);
});

// Problems with the functions in our schemas: no explicit search_path, or EXECUTE for PUBLIC or an API role. PUBLIC has
// EXECUTE on every new function unless it is revoked explicitly (a per-schema default privilege cannot remove it).
async function functionProblems(database: PGlite): Promise<string[]> {
  const { rows } = await database.query<{ name: string; config: string[] | null }>(
    "select p.oid::regprocedure::text as name, p.proconfig as config from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = any($1)",
    [OUR_SCHEMAS],
  );
  const problems: string[] = [];
  for (const r of rows) {
    if (!r.config?.some((c) => c.startsWith("search_path="))) problems.push(`${r.name} has no explicit search_path`);
    const { rows: acl } = await database.query<{ grantee: string }>(
      "select coalesce(g.rolname, 'PUBLIC') as grantee from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a left join pg_roles g on g.oid = a.grantee where p.oid = $1::regprocedure and a.privilege_type = 'EXECUTE'",
      [r.name],
    );
    const grantees = acl.map((a) => a.grantee);
    for (const role of ["PUBLIC", ...API_ROLES]) if (grantees.includes(role)) problems.push(`${r.name} is executable by ${role}`);
  }
  return problems;
}

// Runs over every migration in supabase/migrations/, so a later migration that adds a function without the revoke fails here.
test("every function in our schemas sets search_path and is not executable by PUBLIC or the API roles", async () => {
  const { rows } = await db.query<{ n: number }>(
    "select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = any($1)",
    [OUR_SCHEMAS],
  );
  assert.ok(rows[0].n >= 2, "expected at least match_chunks and activate_document");
  assert.deepEqual(await functionProblems(db), []);
});

test("the function check catches a function added without an explicit revoke or search_path", async () => {
  await db.exec("create function agent_state.added_later() returns int language sql as 'select 1'");
  await db.exec("create function app.added_later_with_revoke() returns int language sql set search_path = '' as 'select 1'");
  await db.exec("revoke execute on function app.added_later_with_revoke() from public");
  try {
    assert.deepEqual((await functionProblems(db)).filter((p) => p.includes("added_later")).sort(), [
      "agent_state.added_later() has no explicit search_path",
      "agent_state.added_later() is executable by PUBLIC",
    ]);
  } finally {
    await db.exec("drop function agent_state.added_later(); drop function app.added_later_with_revoke()");
  }
});

test("match_chunks orders by cosine distance, breaks ties by chunk id and clamps the count", async () => {
  await reset();
  await addDocument({
    version: 1,
    chunks: [
      { id: "c-near", lead: [1, 0.1], page: 1 },
      { id: "c-far", lead: [0, 1], page: 2 },
      { id: "c-mid", lead: [1, 1], page: 3 },
      { id: "c-tie-b", lead: [0, 0, 1], page: 4 },
      { id: "c-tie-a", lead: [0, 0, 2], page: 5 }, // same direction, same cosine distance
    ],
  });
  const rows = await match([1, 0], 10);
  assert.deepEqual(
    rows.map((r) => r.chunk_id),
    ["c-near", "c-mid", "c-far", "c-tie-a", "c-tie-b"],
  );
  assert.ok(Math.abs(rows[0].distance - cosineDistance([1, 0], [1, 0.1])) < 1e-6);
  assert.ok(Math.abs(rows[1].distance - cosineDistance([1, 0], [1, 1])) < 1e-6);
  assert.equal(rows[0].source, "report.pdf");
  assert.equal(rows[0].year, 2025);
  assert.equal((await match([1, 0], 2)).length, 2);
  assert.equal((await match([1, 0], 1000)).length, 5); // capped at 100, there are only 5
  assert.equal((await match([1, 0], -1)).length, 0);
});

test("match_chunks applies every metadata filter", async () => {
  await reset();
  await addDocument({
    version: 1,
    chunks: [
      { id: "de-1", lead: [1, 0], page: 140, section: "5 Region", subsection: "5.1 Region and economy insights", profile: "Germany" },
      { id: "at-1", lead: [1, 0.2], page: 120, section: "5 Region", subsection: "5.1 Region and economy insights", profile: "Austria" },
      { id: "intro", lead: [1, 0.1], page: 8, section: "Introduction" },
    ],
  });
  await addDocument({ file: "other.pdf", version: 1, year: 2023, chunks: [{ id: "old-1", lead: [1, 0], page: 140, profile: "Germany" }] });
  const ids = async (filter: Record<string, unknown>) => (await match([1, 0], 10, filter)).map((r) => r.chunk_id).sort();
  assert.deepEqual(await ids({ profile: "Germany" }), ["de-1", "old-1"]);
  assert.deepEqual(await ids({ profile: "Germany", source: "report.pdf" }), ["de-1"]);
  assert.deepEqual(await ids({ year: 2023 }), ["old-1"]);
  assert.deepEqual(await ids({ page: 140, year: 2025 }), ["de-1"]);
  assert.deepEqual(await ids({ section: "Introduction" }), ["intro"]);
  assert.deepEqual(await ids({ subsection: "5.1 Region and economy insights" }), ["at-1", "de-1"]);
  assert.deepEqual(await ids({ profile: "France" }), []);
  assert.equal((await ids({})).length, 4);
});

test("activate_document switches versions at once and search never sees a loading version", async () => {
  await reset();
  await addDocument({ version: 1, chunks: [{ id: "p1-c0", lead: [1, 0], page: 1 }, { id: "p2-c0", lead: [0, 1], page: 2 }] });
  const v2 = await addDocument({ version: 2, activate: false, chunks: [{ id: "p1-c0", lead: [1, 0], page: 1 }] });

  let rows = await match([1, 0], 10);
  assert.deepEqual(rows.map((r) => r.content), ["text of p1-c0 v1", "text of p2-c0 v1"]);

  await db.query("select rag.activate_document($1)", [v2]);
  rows = await match([1, 0], 10);
  assert.deepEqual(rows.map((r) => r.content), ["text of p1-c0 v2"]);

  const { rows: docs } = await db.query<{ version: number; status: string; chunk_count: number }>(
    "select version, status, chunk_count from rag.source_documents order by version",
  );
  assert.deepEqual(docs, [
    { version: 1, status: "retired", chunk_count: 2 },
    { version: 2, status: "active", chunk_count: 1 },
  ]);

  // The retired version is deleted afterwards, with its chunks; search is unaffected.
  await db.query("delete from rag.source_documents where status = 'retired'");
  assert.equal((await db.query<{ n: number }>("select count(*)::int as n from rag.chunks")).rows[0].n, 1);
  assert.equal((await match([1, 0], 10)).length, 1);
});

test("activate_document refuses empty, unknown and already active versions", async () => {
  await reset();
  const empty = await addDocument({ version: 1, activate: false, chunks: [] });
  await assert.rejects(db.query("select rag.activate_document($1)", [empty]), /has no chunks/);
  await assert.rejects(db.query("select rag.activate_document($1)", [999_999]), /does not exist or is not loading/);
  const active = await addDocument({ version: 2, chunks: [{ id: "a", lead: [1], page: 1 }] });
  await assert.rejects(db.query("select rag.activate_document($1)", [active]), /is not loading/);
});

test("at most one active version per file, and the constraints hold", async () => {
  await reset();
  await addDocument({ version: 1, chunks: [{ id: "a", lead: [1], page: 1 }] });
  const v2 = await addDocument({ version: 2, activate: false, chunks: [{ id: "a", lead: [1], page: 1 }] });
  await assert.rejects(
    db.query("update rag.source_documents set status = 'active', activated_at = now(), chunk_count = 1 where id = $1", [v2]),
    /source_documents_one_active/,
  );
  await assert.rejects(
    db.query(
      "insert into rag.source_documents (source_file, report, year, version, checksum_sha256, embedding_model, embedding_dimensions) values ('x.pdf', 'R', 2025, 1, 'not-a-checksum', 'm', 1536)",
    ),
    /checksum_sha256/,
  );
  await assert.rejects(
    db.query(
      "insert into rag.source_documents (source_file, report, year, version, checksum_sha256, embedding_model, embedding_dimensions) values ('x.pdf', 'R', 2025, 1, $1, 'm', 3072)",
      ["b".repeat(64)],
    ),
    /embedding_dimensions/,
  );
  await assert.rejects(db.query("insert into rag.chunks (document_id, chunk_id, content, embedding, page) values ($1, 'b', 't', '[1,2,3]', 1)", [v2]), /dimensions/);
});

test("career_app can search and read, but not write or switch versions", async () => {
  await reset();
  const id = await addDocument({ version: 1, chunks: [{ id: "a", lead: [1], page: 1 }] });
  await asRole(db, "career_app", async () => {
    assert.equal((await match([1], 5)).length, 1);
    assert.equal((await db.query("select * from rag.chunks")).rows.length, 1);
    assert.equal((await db.query("select * from rag.source_documents")).rows.length, 1);
    await assert.rejects(db.query("insert into rag.chunks (document_id, chunk_id, content, embedding, page) values ($1, 'x', 't', $2, 1)", [id, vec(1)]), /permission denied for table chunks/);
    await assert.rejects(db.query("update rag.chunks set content = 'x'"), /permission denied for table chunks/);
    await assert.rejects(db.query("delete from rag.source_documents"), /permission denied for table source_documents/);
    await assert.rejects(db.query("select rag.activate_document($1)", [id]), /permission denied for function activate_document/);
  });
});

test("career_app is a login role without BYPASSRLS and owns nothing", async () => {
  const { rows } = await db.query<{ rolcanlogin: boolean; rolbypassrls: boolean; rolsuper: boolean; rolcreaterole: boolean; owned: number }>(
    `select rolcanlogin, rolbypassrls, rolsuper, rolcreaterole,
       (select count(*)::int from pg_class c where c.relowner = r.oid) as owned
     from pg_roles r where rolname = 'career_app'`,
  );
  assert.deepEqual(rows, [{ rolcanlogin: true, rolbypassrls: false, rolsuper: false, rolcreaterole: false, owned: 0 }]);
});

test("the Data API roles cannot reach the schemas, tables or functions", async () => {
  await reset();
  await addDocument({ version: 1, chunks: [{ id: "a", lead: [1], page: 1 }] });
  for (const role of API_ROLES) {
    await asRole(db, role, async () => {
      await assert.rejects(db.query("select * from rag.chunks"), /permission denied for schema rag/, `${role} read rag.chunks`);
      await assert.rejects(db.query("select * from rag.source_documents"), /permission denied for schema rag/, `${role} read rag.source_documents`);
      await assert.rejects(match([1], 5), /permission denied for schema rag/, `${role} called match_chunks`);
    });
  }
  const { rows } = await db.query<{ role: string; schema: string; usage: boolean }>(
    "select r as role, s as schema, has_schema_privilege(r, s, 'usage') as usage from unnest($1::text[]) r, unnest($2::text[]) s",
    [API_ROLES, OUR_SCHEMAS],
  );
  assert.deepEqual(rows.filter((r) => r.usage), []);
});
