// Store-level parity check, free and exact (docs/SUPABASE_PLAN.md, section 4, check 1). No embedding or model call.
//   npm run chroma            (exactly one server)
//   npm run db:parity [-- --out data/eval/results/store-parity/store-level.json]
// Every stored vector is used as a query, top 10, against Chroma and against Postgres (rag.match_chunks as career_app
// through DATABASE_URL, the app's path). Then once more for every chunk that has a profile, filtered to its profile.
// Both stores are judged against an exact ranking computed here in float64 over the same vectors:
// - Postgres searches exactly (no index), so it must match the exact ranking up to swaps among equal distances.
// - Chroma searches an approximate HNSW index, so a missed neighbour there is reported as HNSW, not as a failure.
// - Reported distances must be within the limits below of the exact ones (Postgres 1e-6, Chroma 2e-6).
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Pool } from "pg";
import { requireEnv } from "@/lib/config";
import { poolConfig } from "@/lib/db";
import { searchByVector } from "@/lib/rag/pg-store";
import { queryByVectors, readAllChunks, type MetadataFilter, type StoredChunk } from "@/lib/rag/vectorstore";
import { compareWithExact, exactRanking, sameIds, type Comparison, type Ranked } from "@/lib/rag/parity";

const K = 10;
// Two chunks are tied when their exact float64 distances to the query differ by at most this; any order among tied
// chunks is accepted, for both stores.
const TIE = 1e-6;
// How far a store's reported distance may be from the exact float64 value. Both stores compute cosine distance in
// float32 arithmetic. Postgres stays within 1e-6 (measured 3.7e-7). Chroma's distances run up to 1.43e-6 off, with a
// constant upward offset of about 7e-7 (a vector's distance to itself is 7.15e-7, not 0), so its limit is 2e-6.
// No id or order depends on this: rankings are judged with TIE, and the app uses no distance threshold.
// Amendment of 2026-12-16 in docs/SUPABASE_PLAN.md; the plan's first 1e-6 for both was an estimate made before measuring.
const POSTGRES_DISTANCE_LIMIT = 1e-6;
const CHROMA_DISTANCE_LIMIT = 2e-6;
const CHROMA_BATCH = 25;
const PG_CONCURRENCY = 4;

type Case = { query: string; filter?: MetadataFilter; candidates: StoredChunk[] };
type Outcome = { query: string; filter?: MetadataFilter; chroma: Comparison; postgres: Comparison; storesAgree: boolean; metadataProblems: string[] };

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

async function run(label: string, cases: Case[], byId: Map<string, StoredChunk>, pool: Pool): Promise<Outcome[]> {
  const started = performance.now();
  const chroma: Ranked[][] = [];
  for (let i = 0; i < cases.length; i += CHROMA_BATCH) {
    const batch = cases.slice(i, i + CHROMA_BATCH);
    // one Chroma call per filter value; in the unfiltered run all share the same (no) filter
    const groups = new Map<string, Case[]>();
    batch.forEach((c) => groups.set(JSON.stringify(c.filter ?? {}), [...(groups.get(JSON.stringify(c.filter ?? {})) ?? []), c]));
    const results = new Map<string, Ranked[]>();
    for (const group of groups.values()) {
      const lists = await queryByVectors(group.map((c) => byId.get(c.query)!.embedding), K, group[0].filter);
      group.forEach((c, j) => results.set(c.query, lists[j]));
    }
    batch.forEach((c) => chroma.push(results.get(c.query)!));
  }
  const chromaMs = performance.now() - started;

  const pgStarted = performance.now();
  const metadataProblems: string[][] = cases.map(() => []);
  const postgres = await mapLimited(cases.map((c, i) => ({ c, i })), PG_CONCURRENCY, async ({ c, i }) => {
    const results = await searchByVector(pool, byId.get(c.query)!.embedding, K, c.filter);
    for (const r of results) {
      const stored = byId.get(r.document.id!);
      if (!stored) metadataProblems[i].push(`${r.document.id} not in Chroma`);
      else if (r.document.pageContent !== stored.content || JSON.stringify(sortKeys(r.document.metadata)) !== JSON.stringify(sortKeys(stored.metadata))) {
        metadataProblems[i].push(`${r.document.id}: text or metadata differ`);
      }
    }
    return results.map((r) => ({ id: r.document.id!, distance: r.distance }));
  });
  const pgMs = performance.now() - pgStarted;

  const outcomes = cases.map((c, i) => {
    const exact = exactRanking(byId.get(c.query)!.embedding, c.candidates.map((x) => ({ id: x.id, vector: x.embedding })));
    return {
      query: c.query,
      filter: c.filter,
      chroma: compareWithExact(chroma[i], exact, K, { tie: TIE, distance: CHROMA_DISTANCE_LIMIT }),
      postgres: compareWithExact(postgres[i], exact, K, { tie: TIE, distance: POSTGRES_DISTANCE_LIMIT }),
      storesAgree: sameIds(chroma[i], postgres[i]),
      metadataProblems: metadataProblems[i],
    };
  });
  console.log(`\n${label}: ${cases.length} queries (Chroma ${Math.round(chromaMs / 1000)} s, Postgres ${Math.round(pgMs / 1000)} s)`);
  summarize(outcomes);
  return outcomes;
}

// The stores may return different lists only through a swap among equal distances (either side) or a neighbour that
// Chroma's HNSW missed; Postgres itself must always be exact up to ties.
const hnswMiss = (c: Comparison) => c.missing.length > 0 || c.extra.length > 0;
const explainedDisagreement = (o: Outcome) => o.postgres.verdict !== "differs" && (o.postgres.verdict === "tie-equivalent" || o.chroma.verdict === "tie-equivalent" || hnswMiss(o.chroma));

const sortKeys = (o: object) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

function summarize(outcomes: Outcome[]) {
  for (const store of ["postgres", "chroma"] as const) {
    const counts = { identical: 0, "tie-equivalent": 0, differs: 0 };
    outcomes.forEach((o) => counts[o[store].verdict]++);
    const maxErr = Math.max(...outcomes.map((o) => o[store].maxDistanceError));
    const missed = outcomes.reduce((s, o) => s + o[store].missing.length, 0);
    const distanceOnly = outcomes.filter((o) => o[store].verdict === "differs" && !hnswMiss(o[store]) && o[store].problems.every((p) => p.startsWith("distance error"))).length;
    console.log(
      `  ${store.padEnd(8)} vs exact: identical ${counts.identical}, tie-equivalent ${counts["tie-equivalent"]}, differs ${counts.differs} (${distanceOnly} by distance only); ` +
        `exact top-${K} chunks missed ${missed}; max distance error ${maxErr.toExponential(2)}`,
    );
  }
  const agree = outcomes.filter((o) => o.storesAgree).length;
  const explained = outcomes.filter((o) => !o.storesAgree && explainedDisagreement(o)).length;
  console.log(`  Chroma vs Postgres: same ids in same order ${agree}; different, explained by ties or HNSW ${explained}; unexplained ${outcomes.length - agree - explained}`);
  const meta = outcomes.reduce((s, o) => s + o.metadataProblems.length, 0);
  console.log(`  returned text and metadata differing from Chroma's: ${meta}`);
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  const chunks = await readAllChunks();
  const byId = new Map(chunks.map((c) => [c.id, c]));
  console.log(`${chunks.length} chunks from Chroma; top ${K}; ties within ${TIE}; distance limits Postgres ${POSTGRES_DISTANCE_LIMIT}, Chroma ${CHROMA_DISTANCE_LIMIT}`);

  const pool = new Pool(poolConfig(requireEnv("DATABASE_URL"), { max: PG_CONCURRENCY, caCertPath: process.env.DATABASE_CA_CERT?.trim() || undefined }));
  let all: Outcome[] = [];
  try {
    const unfiltered = await run("No filter, every chunk as query", chunks.map((c) => ({ query: c.id, candidates: chunks })), byId, pool);
    const profiles = chunks.filter((c) => c.metadata.profile);
    const filtered = await run(
      `Profile filter, every chunk with a profile as query, filtered to its own profile (${new Set(profiles.map((c) => c.metadata.profile)).size} profiles)`,
      profiles.map((c) => ({ query: c.id, filter: { profile: c.metadata.profile }, candidates: chunks.filter((x) => x.metadata.profile === c.metadata.profile) })),
      byId,
      pool,
    );
    all = [...unfiltered, ...filtered];
  } finally {
    await pool.end();
  }

  // Failures: Postgres not exact (up to ties), any distance outside the tolerance, stores disagreeing without a tie or
  // HNSW explanation, or Postgres returning text or metadata that differ from Chroma's.
  const failures = all.filter(
    (o) =>
      o.postgres.verdict === "differs" ||
      o.chroma.maxDistanceError > CHROMA_DISTANCE_LIMIT ||
      o.metadataProblems.length > 0 ||
      (!o.storesAgree && !explainedDisagreement(o)),
  );
  const notable = all.filter((o) => o.postgres.verdict !== "identical" || o.chroma.verdict !== "identical" || !o.storesAgree || o.metadataProblems.length);
  if (values.out) {
    mkdirSync(path.dirname(values.out), { recursive: true });
    writeFileSync(
      values.out,
      `${JSON.stringify({ checkedAt: new Date().toISOString(), chunks: chunks.length, k: K, tie: TIE, distanceLimits: { postgres: POSTGRES_DISTANCE_LIMIT, chroma: CHROMA_DISTANCE_LIMIT }, queries: all.length, failures: failures.length, notCompletelyIdentical: notable }, null, 2)}\n`,
    );
    console.log(`\nWrote ${values.out} (${notable.length} queries that are not identical everywhere)`);
  }
  console.log(failures.length === 0 ? "\nParity: PASS (no difference beyond ties and Chroma's HNSW)." : `\nParity: FAIL in ${failures.length} queries.`);
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Failed.");
  process.exit(1);
});
