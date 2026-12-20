import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { compareChunks, readActiveVersion, writeVersion, type DocumentInfo, type PlannedChunk, type StoredChunkRow } from "@/lib/rag/ingest-store";
import type { Queryable } from "@/lib/rag/pg-store";
import { asRole, migratedDatabase } from "@/lib/__tests__/helpers/supabase-pglite";

const vec = (...lead: number[]) => [...lead, ...Array(1536 - lead.length).fill(0)];

const INFO: DocumentInfo = { sourceFile: "report.pdf", report: "Test Report", year: 2025, checksumSha256: "b".repeat(64), embeddingModel: "openai/text-embedding-3-small" };

const chunk = (id: string, page: number, extra: Partial<PlannedChunk["metadata"]> = {}, content = `text of ${id}`): PlannedChunk => ({
  id,
  content,
  metadata: { source: "report.pdf", report: "Test Report", year: 2025, page, ...extra },
});

const row = (c: PlannedChunk): StoredChunkRow => ({
  chunk_id: c.id,
  content: c.content,
  page: c.metadata.page,
  section: c.metadata.section ?? null,
  subsection: c.metadata.subsection ?? null,
  profile: c.metadata.profile ?? null,
});

test("compareChunks finds identical, changed, new and dropped chunks", () => {
  const planned = [chunk("p1-c0", 1, { section: "Intro" }), chunk("p2-c0", 2, { profile: "Germany" }), chunk("p3-c0", 3)];
  const stored = [row(planned[0]), { ...row(planned[1]), content: "old text", profile: null }, row(chunk("p4-c0", 4))];
  assert.deepEqual(compareChunks(planned, stored), {
    identical: 1,
    missing: ["p3-c0"],
    extra: ["p4-c0"],
    changed: [{ id: "p2-c0", fields: ["content", "profile"] }],
  });
  assert.deepEqual(compareChunks(planned, planned.map(row)), { identical: 3, missing: [], extra: [], changed: [] });
});

// A fake client that records every statement and can fail on one of them.
function recorder(options: { existing?: { id: number; version: number; status: string }[]; failOn?: RegExp } = {}) {
  const statements: string[] = [];
  const client: Queryable = {
    query: async (text) => {
      statements.push(text.trim().split(/\s+/).slice(0, 3).join(" "));
      if (options.failOn?.test(text)) throw new Error("insert failed");
      if (text.startsWith("select id, version, status")) return { rows: options.existing ?? [] };
      if (text.includes("insert into rag.source_documents")) return { rows: [{ id: "7" }] };
      if (text.startsWith("delete")) return { rows: [{ id: "6" }] };
      return { rows: [] };
    },
  };
  return { client, statements };
}

test("writeVersion runs in one transaction: lock, new row, chunk batches, activate, delete retired, commit", async () => {
  const chunks = [chunk("p1-c0", 1), chunk("p1-c1", 1), chunk("p2-c0", 2)];
  const { client, statements } = recorder({ existing: [{ id: 6, version: 1, status: "active" }] });
  const progress: number[] = [];
  const result = await writeVersion(client, INFO, chunks, chunks.map((_, i) => vec(i + 1)), { batchSize: 2, onProgress: (done) => progress.push(done) });
  assert.deepEqual(statements, [
    "begin",
    "select id, version,",
    "insert into rag.source_documents",
    "insert into rag.chunks",
    "insert into rag.chunks",
    "select rag.activate_document($1)",
    "delete from rag.source_documents",
    "commit",
  ]);
  assert.deepEqual(progress, [2, 3]);
  assert.deepEqual(result, { documentId: 7, version: 2, previousVersion: 1, deletedDocumentIds: [6] });
});

test("writeVersion rolls back on a failed insert and refuses an unfinished version", async () => {
  const chunks = [chunk("p1-c0", 1)];
  const failing = recorder({ failOn: /insert into rag\.chunks/ });
  await assert.rejects(writeVersion(failing.client, INFO, chunks, [vec(1)]), /insert failed/);
  assert.deepEqual(failing.statements.slice(-2), ["insert into rag.chunks", "rollback"]);
  assert.ok(!failing.statements.includes("commit"));

  const unfinished = recorder({ existing: [{ id: 5, version: 3, status: "loading" }] });
  await assert.rejects(writeVersion(unfinished.client, INFO, chunks, [vec(1)]), /unfinished version \(id 5/);
  assert.deepEqual(unfinished.statements, ["begin", "select id, version,", "rollback"]);
});

test("writeVersion checks its input before opening a transaction", async () => {
  const cases: [PlannedChunk[], number[][], RegExp, DocumentInfo?][] = [
    [[], [], /No chunks/],
    [[chunk("a", 1)], [], /0 vectors for 1 chunks/],
    [[chunk("a", 1), chunk("a", 2)], [vec(1), vec(1)], /not unique/],
    [[chunk("a", 1, { source: "other.pdf" })], [vec(1)], /belongs to another document/],
    [[chunk("a", 1)], [[1, 2, 3]], /1536 dimensions/],
    [[chunk("a", 1)], [vec(Number.NaN)], /finite/],
    [[chunk("a", 1)], [vec(1)], /SHA-256/, { ...INFO, checksumSha256: "XYZ" }],
  ];
  for (const [chunks, vectors, message, info] of cases) {
    const { client, statements } = recorder();
    await assert.rejects(writeVersion(client, info ?? INFO, chunks, vectors), message);
    assert.deepEqual(statements, []);
  }
});

// Against the real migration in PGlite: a first ingest, a re-ingest that replaces it, and a failed one that changes nothing.
let db: PGlite;
before(async () => {
  db = await migratedDatabase();
});
after(() => db.close());

const search = async (lead: number[], k = 5) =>
  (await db.query<{ chunk_id: string; content: string }>("select chunk_id, content from rag.match_chunks($1, $2, '{}')", [JSON.stringify(vec(...lead)), k])).rows;

test("writeVersion against the migration: version 1, then version 2 replaces it at once, then a failure leaves version 2", async () => {
  const v1 = [chunk("p1-c0", 1, { section: "Intro" }, "first version"), chunk("p2-c0", 2, { profile: "Germany" })];
  const r1 = await writeVersion(db, INFO, v1, [vec(1), vec(0, 1)]);
  assert.equal(r1.version, 1);
  assert.equal(r1.previousVersion, undefined);
  assert.deepEqual(r1.deletedDocumentIds, []);
  assert.deepEqual((await search([1])).map((r) => r.content), ["first version", "text of p2-c0"]);

  const v2 = [chunk("p1-c0", 1, { section: "Intro" }, "second version"), chunk("p2-c0", 2, { profile: "Germany" }), chunk("p3-c0", 3)];
  const r2 = await writeVersion(db, INFO, v2, [vec(1), vec(0, 1), vec(0, 0, 1)]);
  assert.deepEqual({ version: r2.version, previousVersion: r2.previousVersion, deleted: r2.deletedDocumentIds }, { version: 2, previousVersion: 1, deleted: [r1.documentId] });
  const docs = (await db.query<{ version: number; status: string; chunk_count: number }>("select version, status, chunk_count from rag.source_documents order by version")).rows;
  assert.deepEqual(docs, [{ version: 2, status: "active", chunk_count: 3 }]);
  assert.equal((await db.query<{ n: number }>("select count(*)::int as n from rag.chunks")).rows[0].n, 3, "the old version's chunks are gone");
  assert.deepEqual((await search([1], 1)).map((r) => r.content), ["second version"]);

  // A chunk id the table refuses ('' fails its check) makes the third version fail inside the transaction.
  await assert.rejects(writeVersion(db, INFO, [chunk("p1-c0", 1), chunk("", 2)], [vec(1), vec(0, 1)]), /check constraint/);
  const after = (await db.query<{ version: number; status: string }>("select version, status from rag.source_documents")).rows;
  assert.deepEqual(after, [{ version: 2, status: "active" }], "no loading row is left behind");
  assert.equal((await db.query<{ n: number }>("select count(*)::int as n from rag.chunks")).rows[0].n, 3);
});

test("readActiveVersion works as career_app, which can only read, so the dry run cannot write", async () => {
  const active = await asRole(db, "career_app", () => readActiveVersion(db, "report.pdf"));
  assert.ok(active);
  assert.equal(active.document.version, 2);
  assert.equal(active.document.chunkCount, 3);
  assert.equal(active.document.checksumSha256, "b".repeat(64));
  assert.deepEqual(active.chunks.map((c) => c.chunk_id), ["p1-c0", "p2-c0", "p3-c0"]);
  assert.deepEqual(active.chunks[1], { chunk_id: "p2-c0", content: "text of p2-c0", page: 2, section: null, subsection: null, profile: "Germany" });
  assert.equal(await asRole(db, "career_app", () => readActiveVersion(db, "missing.pdf")), undefined);
  await assert.rejects(
    asRole(db, "career_app", () => writeVersion(db, INFO, [chunk("p9-c0", 9)], [vec(1)])),
    /permission denied/,
  );
});
