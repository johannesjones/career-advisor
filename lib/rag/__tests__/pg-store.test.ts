import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { MATCH_CHUNKS_SQL, searchByVector, toFilterJson, type Queryable } from "@/lib/rag/pg-store";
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

test("VECTOR_STORE defaults to chroma and accepts only chroma or postgres", () => {
  const saved = process.env.VECTOR_STORE;
  try {
    delete process.env.VECTOR_STORE;
    assert.equal(getVectorStore(), "chroma");
    process.env.VECTOR_STORE = " postgres ";
    assert.equal(getVectorStore(), "postgres");
    process.env.VECTOR_STORE = "pgvector";
    assert.throws(() => getVectorStore(), /must be "chroma" or "postgres"/);
  } finally {
    if (saved === undefined) delete process.env.VECTOR_STORE;
    else process.env.VECTOR_STORE = saved;
  }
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
