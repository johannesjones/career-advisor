import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { DATABASE_UNREACHABLE_MESSAGE, driverErrorDetails, isUnreachable, MATCH_CHUNKS_SQL, searchByVector, toFilterJson, type Queryable } from "@/lib/rag/pg-store";
import { KNOWLEDGE_BASE_UNREACHABLE } from "@/lib/contract";
import { getVectorStore } from "@/lib/config";
import { asRole, migratedDatabase } from "@/lib/__tests__/helpers/supabase-pglite";

const vec = (...lead: number[]) => [...lead, ...Array(1536 - lead.length).fill(0)];

test("toFilterJson keeps only match_chunks' keys and drops undefined values", () => {
  assert.equal(toFilterJson(), "{}");
  assert.equal(toFilterJson({ profile: "Germany", page: undefined }), '{"profile":"Germany"}');
  assert.equal(toFilterJson({ year: 2025, page: 12 }), '{"year":2025,"page":12}');
  assert.equal(toFilterJson({ extra: "x" } as never), "{}");
});

test("searchByVector sends the vector literal, k and the filter, and maps rows like the Chroma path", async () => {
  const calls: { text: string; params?: unknown[] }[] = [];
  const fake: Queryable = {
    query: async (text, params) => {
      calls.push({ text, params });
      return {
        rows: [
          { chunk_id: "c1", content: "text", source: "f.pdf", report: "R", year: 2025, page: 3, section: "S", subsection: null, profile: null, distance: 0.25 },
        ],
      };
    },
  };
  const [result] = await searchByVector(fake, vec(1, 0.5), 5, { profile: "Germany" });
  assert.equal(calls[0].text, MATCH_CHUNKS_SQL);
  assert.equal((calls[0].params![0] as string).slice(0, 10), "[1,0.5,0,0");
  assert.deepEqual(calls[0].params!.slice(1), [5, '{"profile":"Germany"}']);
  assert.equal(result.document.id, "c1");
  assert.equal(result.document.pageContent, "text");
  assert.deepEqual(result.document.metadata, { source: "f.pdf", report: "R", year: 2025, page: 3, section: "S" });
  assert.equal(result.distance, 0.25);
  await assert.rejects(searchByVector(fake, [1, 2], 5), /1536 dimensions/);
});

test("VECTOR_STORE defaults to postgres and accepts only postgres or chroma", () => {
  const saved = process.env.VECTOR_STORE;
  try {
    delete process.env.VECTOR_STORE;
    assert.equal(getVectorStore(), "postgres");
    process.env.VECTOR_STORE = " chroma ";
    assert.equal(getVectorStore(), "chroma");
    process.env.VECTOR_STORE = "pgvector";
    assert.throws(() => getVectorStore(), /must be "chroma" or "postgres"/);
  } finally {
    if (saved === undefined) delete process.env.VECTOR_STORE;
    else process.env.VECTOR_STORE = saved;
  }
});

test("an unreachable database becomes the knowledge-base message without details and is logged once; our own SQL errors pass through", async () => {
  const throwing = (error: unknown): Queryable => ({ query: async () => Promise.reject(error) });
  // pg's DatabaseError carries a severity next to the SQLSTATE; Node's network and TLS errors carry only a code
  const unreachable = [
    Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:6543"), { code: "ECONNREFUSED" }),
    Object.assign(new Error("getaddrinfo ENOTFOUND aws-0-eu-central-1.pooler.supabase.com"), { code: "ENOTFOUND" }),
    Object.assign(new Error("self-signed certificate in certificate chain"), { code: "SELF_SIGNED_CERT_IN_CHAIN" }),
    new Error("Connection terminated due to connection timeout"),
    Object.assign(new Error('password authentication failed for user "career_app"'), { code: "28P01", severity: "FATAL" }),
    Object.assign(new Error("sorry, too many clients already"), { code: "53300", severity: "FATAL" }),
    Object.assign(new Error("Tenant or user not found"), { code: "XX000", severity: "FATAL" }),
  ];
  const logged = mock.method(console, "error", () => {});
  try {
    for (const error of unreachable) {
      assert.ok(isUnreachable(error));
      const before = logged.mock.callCount();
      await assert.rejects(searchByVector(throwing(error), vec(1), 5), (e: Error) => {
        assert.equal(e.message, DATABASE_UNREACHABLE_MESSAGE);
        assert.ok(e.message.startsWith(KNOWLEDGE_BASE_UNREACHABLE));
        assert.doesNotMatch(e.message, /career_app|pooler|6543|certificate/);
        assert.equal(e.cause, error);
        return true;
      });
      assert.equal(logged.mock.callCount(), before + 1);
      const entry = JSON.parse(logged.mock.calls.at(-1)!.arguments[0] as string);
      const code = (error as { code?: string }).code;
      const sqlstate = (error as { severity?: string }).severity ? code : undefined;
      assert.deepEqual(entry, { event: "knowledge_base_unreachable", store: "postgres", ...(sqlstate ? { sqlstate } : {}), ...(code ? { code } : {}), message: error.message });
    }
    const loggedBefore = logged.mock.callCount();
    for (const code of ["42501", "42883", "22P02", "23505"]) {
      const error = Object.assign(new Error(`sql error ${code}`), { code, severity: "ERROR" });
      assert.ok(!isUnreachable(error));
      await assert.rejects(searchByVector(throwing(error), vec(1), 5), (e: Error) => e === error);
    }
    assert.equal(logged.mock.callCount(), loggedBefore, "our own SQL errors are not logged as unreachable");
  } finally {
    logged.mock.restore();
  }
});

test("the unreachable log line holds no password and no connection string", async () => {
  const password = "s3cr%2Fet-Pa55";
  const url = `postgresql://career_app.ref:${password}@aws-0-eu-central-1.pooler.supabase.com:6543/postgres`;
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  const logged = mock.method(console, "error", () => {});
  try {
    const errors = [
      Object.assign(new Error(`could not connect to ${url}`), { code: "ECONNRESET" }),
      Object.assign(new Error(`bad startup packet near s3cr/et-Pa55 and ${password}`), { code: "08P01", severity: "FATAL" }),
      Object.assign(new AggregateError([new Error("connect ECONNREFUSED 10.0.0.1:6543"), new Error("connect ECONNREFUSED [::1]:6543")], ""), { code: "ECONNREFUSED" }),
    ];
    for (const error of errors) {
      await assert.rejects(searchByVector({ query: async () => Promise.reject(error) }, vec(1), 5), (e: Error) => e.message === DATABASE_UNREACHABLE_MESSAGE);
    }
    const lines = logged.mock.calls.map((c) => c.arguments[0] as string);
    assert.equal(lines.length, 3);
    for (const line of lines) {
      assert.doesNotMatch(line, /s3cr|Pa55|postgresql:\/\//);
      assert.ok(JSON.parse(line).code);
    }
    assert.match(JSON.parse(lines[0]).message, /could not connect to \[url removed\]/);
    assert.equal(JSON.parse(lines[1]).sqlstate, "08P01");
    assert.match(JSON.parse(lines[1]).message, /near \[password removed\] and \[password removed\]/);
    assert.equal(JSON.parse(lines[2]).message, "connect ECONNREFUSED 10.0.0.1:6543; connect ECONNREFUSED [::1]:6543");
  } finally {
    logged.mock.restore();
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  }
  // a password given directly, and an error that is not an Error at all
  assert.deepEqual(driverErrorDetails("plain failure hunter2", ["hunter2"]), { message: "plain failure [password removed]" });
});

// The same function against the real migration in PGlite, as career_app.
let db: PGlite;
before(async () => {
  db = await migratedDatabase();
  const { rows } = await db.query<{ id: number }>(
    "insert into rag.source_documents (source_file, report, year, version, checksum_sha256, embedding_model, embedding_dimensions) values ('f.pdf', 'R', 2025, 1, repeat('a', 64), 'm', 1536) returning id",
  );
  const insert = "insert into rag.chunks (document_id, chunk_id, content, embedding, page, section, profile) values ($1, $2, $3, $4, $5, $6, $7)";
  await db.query(insert, [rows[0].id, "p1-c0", "near", JSON.stringify(vec(1, 0.1)), 1, "Intro", null]);
  await db.query(insert, [rows[0].id, "p2-c0", "far", JSON.stringify(vec(0, 1)), 2, "Profiles", "Germany"]);
  await db.query("select rag.activate_document($1)", [rows[0].id]);
});
after(() => db.close());

test("searchByVector works against rag.match_chunks as career_app", async () => {
  const results = await asRole(db, "career_app", () => searchByVector(db, vec(1, 0), 5));
  assert.deepEqual(results.map((r) => r.document.id), ["p1-c0", "p2-c0"]);
  assert.ok(results[0].distance < results[1].distance);
  assert.deepEqual(results[1].document.metadata, { source: "f.pdf", report: "R", year: 2025, page: 2, section: "Profiles", profile: "Germany" });
  const filtered = await asRole(db, "career_app", () => searchByVector(db, vec(1, 0), 5, { profile: "Germany" }));
  assert.deepEqual(filtered.map((r) => r.document.id), ["p2-c0"]);
});
