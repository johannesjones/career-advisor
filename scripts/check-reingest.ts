// Checks after a re-ingest (docs/SUPABASE_PLAN.md, "Step 4: checks for the re-ingest"). Free: no embedding or model
// call. Reads Chroma (the vectors of version 1, which was copied from it) and Postgres as career_app.
//   npm run chroma
//   npm run db:check-reingest [-- --expect-version 2] [-- --out data/eval/results/store-parity/reingest-check.json]
// 1. Expected: the active version is --expect-version, no other version of the file is left, chunk_count 895, and
//    chunk ids, texts and metadata are identical to Chroma's (= version 1).
// 2. Reported, not judged: per chunk, the cosine distance between the Chroma vector and the stored one (max, median).
// 3. Single mode on the saved step 3 query vectors (after-postgres-single-*.vectors.json): identical pages and metrics
//    per question; ids may differ only where the distances lie within 1e-3 of each other (the measured noise).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createScriptPool } from "@/lib/db";
import { compareChunks, readActiveVersion } from "@/lib/rag/ingest-store";
import { cosineDistance } from "@/lib/rag/parity";
import { searchByVector } from "@/lib/rag/pg-store";
import { readAllChunks, type MetadataFilter } from "@/lib/rag/vectorstore";

const DIR = "data/eval/results/store-parity";
const SOURCE = "WEF_Future_of_Jobs_Report_2025.pdf";
const EXPECTED_CHUNKS = 895;
const K = 5;
// The measured call-to-call embedding noise (step 3: at most 9.0e-4), rounded up.
const EMBEDDING_NOISE = 1e-3;

type Hit = { id: string; page: number; score: number };
type Question = { id: string; filter?: MetadataFilter; expectedPages: number[]; hits: Hit[]; metrics?: { recall: number; precision: number; hit: boolean; firstHitRank: number | null } };

const failures: string[] = [];
const notes: string[] = [];
const fail = (s: string) => {
  failures.push(s);
  console.log(`  FAIL ${s}`);
};
const note = (s: string) => {
  notes.push(s);
  console.log(`  note ${s}`);
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// The same metrics as scripts/eval-retrieval.ts.
function metrics(pages: number[], expected: number[]) {
  const first = pages.findIndex((p) => expected.includes(p));
  return {
    recall: new Set(pages.filter((p) => expected.includes(p))).size / expected.length,
    precision: pages.filter((p) => expected.includes(p)).length / K,
    hit: first !== -1,
    firstHitRank: first === -1 ? null : first + 1,
  };
}

async function main() {
  const { values } = parseArgs({ options: { "expect-version": { type: "string", default: "2" }, out: { type: "string" } } });
  const expectVersion = Number(values["expect-version"]);
  const chroma = await readAllChunks();
  const pool = createScriptPool("DATABASE_URL"); // career_app: read only
  try {
    // 1. Expected state
    console.log("== version and chunks");
    const active = await readActiveVersion(pool, SOURCE);
    if (!active) throw new Error(`No active version of ${SOURCE}.`);
    const versions = (await pool.query<{ version: number; status: string }>("select version, status from rag.source_documents where source_file = $1 order by version", [SOURCE])).rows;
    console.log(`  versions: ${versions.map((v) => `${v.version} ${v.status}`).join(", ")}; active chunk_count ${active.document.chunkCount}`);
    if (active.document.version !== expectVersion) fail(`active version is ${active.document.version}, expected ${expectVersion}`);
    if (versions.length !== 1) fail(`${versions.length} versions of ${SOURCE} exist, expected only the active one`);
    if (active.document.chunkCount !== EXPECTED_CHUNKS || active.chunks.length !== EXPECTED_CHUNKS) fail(`chunk_count ${active.document.chunkCount}, rows ${active.chunks.length}, expected ${EXPECTED_CHUNKS}`);
    const comparison = compareChunks(chroma.map((c) => ({ id: c.id, content: c.content, metadata: c.metadata })), active.chunks);
    console.log(`  against Chroma (version 1): ${comparison.identical} identical, ${comparison.changed.length} changed, ${comparison.missing.length} missing, ${comparison.extra.length} extra`);
    if (comparison.identical !== EXPECTED_CHUNKS) fail(`chunk ids, texts or metadata differ from version 1: ${JSON.stringify({ changed: comparison.changed.slice(0, 5), missing: comparison.missing.slice(0, 5), extra: comparison.extra.slice(0, 5) })}`);

    // 2. Old vector (Chroma) against the stored one
    console.log("== vectors, Chroma against Postgres (reported, not judged)");
    const { rows } = await pool.query<{ chunk_id: string; embedding: string }>(
      "select c.chunk_id, c.embedding::text as embedding from rag.chunks c join rag.source_documents d on d.id = c.document_id and d.status = 'active'",
    );
    const stored = new Map(rows.map((r) => [r.chunk_id, r.embedding.slice(1, -1).split(",").map(Number)]));
    const distances = chroma.filter((c) => stored.has(c.id)).map((c) => ({ id: c.id, distance: cosineDistance(c.embedding, stored.get(c.id)!) })).sort((a, b) => a.distance - b.distance);
    const at = (q: number) => distances[Math.min(distances.length - 1, Math.floor(q * (distances.length - 1)))].distance;
    const vectorReport = {
      chunks: distances.length,
      median: (distances[Math.floor((distances.length - 1) / 2)].distance + distances[Math.ceil((distances.length - 1) / 2)].distance) / 2,
      p90: at(0.9),
      max: distances.at(-1)!.distance,
      maxChunk: distances.at(-1)!.id,
      min: distances[0].distance,
    };
    console.log(`  cosine distance per chunk: median ${vectorReport.median.toExponential(2)}, 90th percentile ${vectorReport.p90.toExponential(2)}, max ${vectorReport.max.toExponential(2)} (${vectorReport.maxChunk}), min ${vectorReport.min.toExponential(2)}`);

    // 3. Single mode on the saved step 3 query vectors
    console.log("== single mode on the saved step 3 query vectors");
    const single = [];
    for (const set of ["main", "heldout"]) {
      const run = JSON.parse(readFileSync(path.join(DIR, `after-postgres-single-${set}.json`), "utf8")) as { questions: Question[] };
      const { vectors } = JSON.parse(readFileSync(path.join(DIR, `after-postgres-single-${set}.vectors.json`), "utf8")) as { vectors: Record<string, number[]> };
      for (const q of run.questions) {
        const label = `single ${set} ${q.id}`;
        const results = await searchByVector(pool, vectors[q.id], K, q.filter);
        const now = results.map((r) => ({ id: r.document.id!, page: r.document.metadata.page, score: r.distance }));
        const pagesBefore = q.hits.map((h) => h.page);
        const pagesNow = now.map((h) => h.page);
        if (!same(pagesNow, pagesBefore)) fail(`${label}: pages ${pagesBefore.join(",")} -> ${pagesNow.join(",")}`);
        if (q.expectedPages.length && !same(metrics(pagesNow, q.expectedPages), q.metrics)) fail(`${label}: metrics ${JSON.stringify(q.metrics)} -> ${JSON.stringify(metrics(pagesNow, q.expectedPages))}`);
        // a position whose id changed is allowed if the chunk there now is within the noise of the chunk that was there
        const swaps = now.flatMap((h, i) => (h.id === q.hits[i]?.id ? [] : [{ rank: i + 1, from: q.hits[i]?.id, to: h.id, gap: Math.abs(h.score - (q.hits[i]?.score ?? Number.NaN)) }]));
        const beyond = swaps.filter((s) => !(s.gap <= EMBEDDING_NOISE));
        if (beyond.length) fail(`${label}: ids differ beyond ${EMBEDDING_NOISE}: ${beyond.map((s) => `rank ${s.rank} ${s.from} -> ${s.to} (gap ${s.gap.toExponential(2)})`).join("; ")}`);
        else if (swaps.length) note(`${label}: ids differ within ${EMBEDDING_NOISE}: ${swaps.map((s) => `rank ${s.rank} ${s.from} -> ${s.to} (gap ${s.gap.toExponential(2)})`).join("; ")}`);
        const maxShift = Math.max(...now.map((h) => {
          const before = q.hits.find((b) => b.id === h.id);
          return before ? Math.abs(h.score - before.score) : 0;
        }));
        single.push({ set, id: q.id, pagesIdentical: same(pagesNow, pagesBefore), idsIdentical: swaps.length === 0, swaps, largestDistanceShiftOfSameChunk: maxShift, ids: now.map((h) => h.id) });
        console.log(`  ${label}: pages ${same(pagesNow, pagesBefore) ? "identical" : "DIFFER"}, ids ${swaps.length ? `${swaps.length} swap(s)` : "identical"}, largest distance shift of the same chunk ${maxShift.toExponential(2)}`);
      }
    }

    console.log(`\n${failures.length === 0 ? "PASS" : `FAIL (${failures.length})`}; ${notes.length} note(s).`);
    if (values.out) {
      const report = { checkedAt: new Date().toISOString(), criteria: "docs/SUPABASE_PLAN.md, Step 4: checks for the re-ingest", expectVersion, pass: failures.length === 0, failures, notes, versions, document: active.document, vectors: vectorReport, single };
      writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
      console.log(`Saved to ${values.out}`);
    }
  } finally {
    await pool.end();
  }
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Failed.");
  process.exit(1);
});
