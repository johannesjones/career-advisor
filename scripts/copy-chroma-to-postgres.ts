// Copies the stored chunks and their vectors from Chroma into rag.* (docs/SUPABASE_PLAN.md, section 4 and step 2).
// No embedding call, no cost: the vectors are copied as they are.
//   npm run chroma                          (exactly one server, collection already ingested)
//   npm run db:copy-chroma -- --dry-run     reads and checks Chroma only, writes nothing
//   npm run db:copy-chroma                  copies once, as role postgres (INGEST_DATABASE_URL)
// Everything is written in one transaction: a document row, its chunks, then rag.activate_document. A failure leaves
// nothing behind. It refuses if the source file already has a row, so it cannot copy twice. After the commit it reads
// every vector back and compares it value by value with Chroma's.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { config } from "@/lib/config";
import { createScriptPool, EMBEDDING_DIMENSIONS, toVectorLiteral } from "@/lib/db";
import { readAllChunks, type StoredChunk } from "@/lib/rag/vectorstore";
import { norm } from "@/lib/rag/parity";

const EXPECTED_CHUNKS = 895;
const RAW_DIR = "data/raw";
const BATCH = 50;
const CHUNK_ID = /^wef-fojr-2025-p\d+-c\d+$/;

function fail(message: string): never {
  throw new Error(`${message} Nothing was written.`);
}

// Stops on anything the plan does not expect: count, dimensions, values, ids, one source file.
function check(chunks: StoredChunk[]) {
  if (chunks.length !== EXPECTED_CHUNKS) fail(`Chroma holds ${chunks.length} chunks, expected ${EXPECTED_CHUNKS}.`);
  if (new Set(chunks.map((c) => c.id)).size !== chunks.length) fail("Chroma returned duplicate ids.");
  const badId = chunks.find((c) => !CHUNK_ID.test(c.id));
  if (badId) fail(`Unexpected chunk id ${badId.id}.`);
  const badDims = chunks.filter((c) => c.embedding?.length !== EMBEDDING_DIMENSIONS);
  if (badDims.length) fail(`${badDims.length} chunks do not have ${EMBEDDING_DIMENSIONS} dimensions (first: ${badDims[0].id}, ${badDims[0].embedding?.length}).`);
  if (chunks.some((c) => !c.embedding.every(Number.isFinite))) fail("A vector holds a value that is not a finite number.");
  if (chunks.some((c) => !c.content.trim())) fail("A chunk has no text.");
  if (chunks.some((c) => !Number.isInteger(c.metadata.page) || c.metadata.page < 1)) fail("A chunk has no valid page.");
  const docs = new Set(chunks.map((c) => JSON.stringify([c.metadata.source, c.metadata.report, c.metadata.year])));
  if (docs.size !== 1) fail(`Expected one source document, found ${docs.size}: ${[...docs].join(", ")}.`);
  const known = new Set(["source", "report", "year", "page", "section", "subsection", "profile"]);
  const unknown = new Set(chunks.flatMap((c) => Object.keys(c.metadata).filter((k) => !known.has(k))));
  if (unknown.size) fail(`Unknown metadata keys: ${[...unknown].join(", ")}.`);
}

function describe(chunks: StoredChunk[]) {
  const norms = chunks.map((c) => norm(c.embedding));
  // Chroma keeps float32 and sends it as short decimal text, so the numbers arrive as doubles near a float32 value;
  // pgvector stores float4, i.e. Math.fround of the same number. The read-back below compares at float32.
  let maxRel = 0;
  for (const c of chunks) for (const x of c.embedding) if (x !== 0) maxRel = Math.max(maxRel, Math.abs(Math.fround(x) - x) / Math.abs(x));
  const count = (key: "section" | "subsection" | "profile") => chunks.filter((c) => c.metadata[key] !== undefined).length;
  console.log(`Chroma: ${chunks.length} chunks, ${EMBEDDING_DIMENSIONS} dimensions, largest relative change when rounded to float32 ${maxRel.toExponential(1)}`);
  console.log(`  norms: min ${Math.min(...norms).toFixed(7)}, max ${Math.max(...norms).toFixed(7)}, mean ${(norms.reduce((a, b) => a + b, 0) / norms.length).toFixed(7)}`);
  console.log(`  metadata: section on ${count("section")}, subsection on ${count("subsection")}, profile on ${count("profile")} (${new Set(chunks.map((c) => c.metadata.profile).filter(Boolean)).size} profiles)`);
  console.log(`  pages ${Math.min(...chunks.map((c) => c.metadata.page))}-${Math.max(...chunks.map((c) => c.metadata.page))}`);
}

function parseVector(text: string): number[] {
  return text.slice(1, -1).split(",").map(Number);
}

async function main() {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean", default: false } } });
  const chunks = await readAllChunks();
  check(chunks);
  describe(chunks);

  const { source, report, year } = chunks[0].metadata;
  const checksum = createHash("sha256").update(readFileSync(path.join(RAW_DIR, source))).digest("hex");
  console.log(`Source: ${source}, "${report}" ${year}, SHA-256 ${checksum}`);
  if (values["dry-run"]) {
    console.log("Dry run: nothing written.");
    return;
  }

  const pool = createScriptPool("INGEST_DATABASE_URL");
  const client = await pool.connect();
  let documentId: number;
  try {
    await client.query("begin");
    const existing = await client.query("select id, version, status from rag.source_documents where source_file = $1", [source]);
    if (existing.rows.length) fail(`rag.source_documents already has ${existing.rows.length} row(s) for ${source}: ${JSON.stringify(existing.rows)}.`);
    const inserted = await client.query<{ id: string }>(
      `insert into rag.source_documents (source_file, report, year, version, checksum_sha256, embedding_model, embedding_dimensions, note)
       values ($1, $2, $3, 1, $4, $5, $6, $7) returning id`,
      [source, report, year, checksum, config.embeddingModel, EMBEDDING_DIMENSIONS, `copied from Chroma collection ${config.collectionName}`],
    );
    documentId = Number(inserted.rows[0].id);
    for (let start = 0; start < chunks.length; start += BATCH) {
      const batch = chunks.slice(start, start + BATCH);
      const params: unknown[] = [];
      const rows = batch.map((c) => {
        params.push(documentId, c.id, c.content, toVectorLiteral(c.embedding), c.metadata.page, c.metadata.section ?? null, c.metadata.subsection ?? null, c.metadata.profile ?? null);
        const n = params.length - 8;
        return `($${n + 1}, $${n + 2}, $${n + 3}, $${n + 4}, $${n + 5}, $${n + 6}, $${n + 7}, $${n + 8})`;
      });
      await client.query(`insert into rag.chunks (document_id, chunk_id, content, embedding, page, section, subsection, profile) values ${rows.join(", ")}`, params);
      process.stdout.write(`\r  inserted ${Math.min(start + BATCH, chunks.length)}/${chunks.length}`);
    }
    process.stdout.write("\n");
    await client.query("select rag.activate_document($1)", [documentId]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  // Read back after the commit: every row, value by value against Chroma.
  try {
    const doc = (await pool.query("select id, version, status, chunk_count, activated_at from rag.source_documents where id = $1", [documentId])).rows[0];
    console.log(`Document row: ${JSON.stringify(doc)}`);
    const { rows } = await pool.query<{ chunk_id: string; content: string; embedding: string; page: number; section: string | null; subsection: string | null; profile: string | null }>(
      "select chunk_id, content, embedding::text as embedding, page, section, subsection, profile from rag.chunks where document_id = $1",
      [documentId],
    );
    const byId = new Map(rows.map((r) => [r.chunk_id, r]));
    let vectorMismatches = 0;
    let fieldMismatches = 0;
    for (const c of chunks) {
      const row = byId.get(c.id);
      if (!row) {
        fieldMismatches++;
        continue;
      }
      const v = parseVector(row.embedding);
      if (v.length !== c.embedding.length || v.some((x, i) => Math.fround(x) !== Math.fround(c.embedding[i]))) vectorMismatches++;
      const m = c.metadata;
      if (row.content !== c.content || row.page !== m.page || row.section !== (m.section ?? null) || row.subsection !== (m.subsection ?? null) || row.profile !== (m.profile ?? null)) fieldMismatches++;
    }
    console.log(`Read back: ${rows.length} rows; vectors differing from Chroma: ${vectorMismatches}; text or metadata differing: ${fieldMismatches}`);
    if (rows.length !== chunks.length || vectorMismatches || fieldMismatches) throw new Error("The read-back check failed (see above).");
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Failed.");
  process.exit(1);
});
