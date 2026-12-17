// Multi-mode store check on identical vectors (docs/SUPABASE_PLAN.md, "Step 3 addendum"), the counterpart of the
// single-mode store check in compare-store-runs.ts. Replays the generated queries saved in the eight multi-run files
// through the eval's own multi-mode path (multiQueryRetrieve: same filters, 10 chunks per query, RRF k = 60, top 5),
// with query generation replaced by the saved queries, once against Postgres (as career_app) and once against Chroma,
// with the same query vectors. Each distinct query text is embedded once.
//   npm run chroma
//   npm run eval:replay-multi -- --embed      (paid: embeds the distinct query texts and saves the vectors)
//   npm run eval:replay-multi                 (free: reuses the saved vectors)
// Pass: identical fused ids in identical order for every question in every run; per-query lists may differ only by
// ties within the step 2 limits.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { config } from "@/lib/config";
import { createScriptPool } from "@/lib/db";
import { getEmbeddings } from "@/lib/llm";
import { compareWithExact, exactRanking, type Comparison, type Ranked } from "@/lib/rag/parity";
import { searchByVector } from "@/lib/rag/pg-store";
import { multiQueryRetrieve } from "@/lib/rag/query-translation";
import { readAllChunks, searchChroma, type MetadataFilter, type SearchResult, type StoredChunk } from "@/lib/rag/vectorstore";

const DIR = "data/eval/results/store-parity";
const RUN_FILES = ["before-chroma", "after-postgres"].flatMap((p) => ["main", "heldout"].flatMap((s) => [1, 2].map((n) => `${p}-multi-${s}-run${n}.json`)));
const VECTORS_FILE = path.join(DIR, "multi-replay.vectors.json");
const OUT_FILE = path.join(DIR, "multi-replay.json");
// The eval's multi-mode settings (scripts/eval-retrieval.ts); checked against each run file below.
const K = 5;
const PER_QUERY = 10;
// The step 2 limits (docs/SUPABASE_PLAN.md, "Amendment: parity distance limits").
const TIE = 1e-6;
const POSTGRES_DISTANCE_LIMIT = 1e-6;
const CHROMA_DISTANCE_LIMIT = 2e-6;
// The chunk that q05's runs lost (docs/SUPABASE_PLAN.md, "Step 3: results").
const Q05_CHUNK = "wef-fojr-2025-p37-c0";

type Hit = { id: string; page: number; score: number };
type Question = { id: string; question: string; filter?: MetadataFilter; queries?: string[]; caveat?: string; hits: Hit[] };
type Run = { run: { mode: string; style?: string; hyde?: boolean; k: number; perQuery?: number; embeddingModel: string }; questions: Question[] };
type Store = "postgres" | "chroma";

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
const rankOf = (ids: string[], id: string) => (ids.includes(id) ? ids.indexOf(id) + 1 : null);

function matchesFilter(c: StoredChunk, filter?: MetadataFilter): boolean {
  return Object.entries(filter ?? {}).every(([k, v]) => v === undefined || c.metadata[k as keyof MetadataFilter] === v);
}

async function loadOrEmbedVectors(texts: string[], embed: boolean): Promise<Record<string, number[]>> {
  const saved = existsSync(VECTORS_FILE) ? (JSON.parse(readFileSync(VECTORS_FILE, "utf8")) as { embeddingModel: string; vectors: Record<string, number[]> }) : undefined;
  if (saved && texts.every((t) => saved.vectors[t])) {
    if (saved.embeddingModel !== config.embeddingModel) throw new Error(`Saved vectors are from ${saved.embeddingModel}, the config uses ${config.embeddingModel}.`);
    console.log(`Reusing ${texts.length} saved query vectors from ${VECTORS_FILE} (no embedding call).`);
    return saved.vectors;
  }
  if (!embed) throw new Error(`No saved vectors for all ${texts.length} query texts in ${VECTORS_FILE}. Run with --embed (paid embedding calls).`);
  console.log(`Embedding ${texts.length} distinct query texts with ${config.embeddingModel} …`);
  const embedded = await getEmbeddings().embedDocuments(texts);
  const vectors = Object.fromEntries(texts.map((t, i) => [t, embedded[i]]));
  writeFileSync(VECTORS_FILE, `${JSON.stringify({ embeddingModel: config.embeddingModel, embeddedAt: new Date().toISOString(), vectors })}\n`);
  console.log(`Saved the query vectors to ${VECTORS_FILE}`);
  return vectors;
}

async function main() {
  const { values } = parseArgs({ options: { embed: { type: "boolean", default: false }, out: { type: "string", default: OUT_FILE } } });
  const runs = RUN_FILES.map((file) => ({ file, data: JSON.parse(readFileSync(path.join(DIR, file), "utf8")) as Run }));
  for (const { file, data } of runs) {
    const r = data.run;
    if (r.mode !== "multi" || r.style !== "paraphrase" || r.hyde || r.k !== K || r.perQuery !== PER_QUERY || r.embeddingModel !== config.embeddingModel) {
      throw new Error(`${file}: settings differ from the eval's multi mode (${JSON.stringify(r)}).`);
    }
    for (const q of data.questions) if (!q.queries?.length || q.caveat) throw new Error(`${file} ${q.id}: no generated queries saved.`);
  }
  const texts = [...new Set(runs.flatMap(({ data }) => data.questions.flatMap((q) => q.queries!)))];
  const vectors = await loadOrEmbedVectors(texts, values.embed);

  const chunks = await readAllChunks();
  const pool = createScriptPool("DATABASE_URL"); // career_app, as the app searches
  const searchIn = (store: Store, lists: Map<string, SearchResult[]>) => async (text: string, k = PER_QUERY, filter?: MetadataFilter) => {
    const vector = vectors[text];
    if (!vector) throw new Error(`No vector for a saved query text.`);
    const results = store === "postgres" ? await searchByVector(pool, vector, k, filter) : await searchChroma(vector, k, filter);
    lists.set(text, results);
    return results;
  };
  const exactCache = new Map<string, Ranked[]>();
  const exactFor = (text: string, filter?: MetadataFilter) => {
    const key = `${JSON.stringify(filter ?? {})}|${text}`;
    if (!exactCache.has(key)) exactCache.set(key, exactRanking(vectors[text], chunks.filter((c) => matchesFilter(c, filter)).map((c) => ({ id: c.id, vector: c.embedding }))));
    return exactCache.get(key)!;
  };
  const problems = (c: Comparison) => [...c.problems, ...c.missing.map((m) => `missed ${m}`)].join("; ");

  let largestGap = 0;
  let queryLists = 0;
  let tieOnlyLists = 0;
  const report = [];
  try {
    for (const { file, data } of runs) {
      console.log(`\n== ${file}`);
      const questions = [];
      for (const q of data.questions) {
        const label = `${file} ${q.id}`;
        const lists: Record<Store, Map<string, SearchResult[]>> = { postgres: new Map(), chroma: new Map() };
        const replay = (store: Store) =>
          multiQueryRetrieve(q.question, { topK: K, perQuery: PER_QUERY, style: "paraphrase", hyde: false, filter: q.filter }, { generate: async () => q.queries!, search: searchIn(store, lists[store]) });
        const pg = await replay("postgres");
        const ch = await replay("chroma");
        if (!same(pg.queries, q.queries) || !same(ch.queries, q.queries)) fail(`${label}: the replay did not use the saved queries`);

        const perQuery = q.queries!.map((text, i) => {
          const p = lists.postgres.get(text)!.map((r) => ({ id: r.document.id!, distance: r.distance }));
          const c = lists.chroma.get(text)!.map((r) => ({ id: r.document.id!, distance: r.distance }));
          const exact = exactFor(text, q.filter);
          const pgCmp = compareWithExact(p, exact, PER_QUERY, { tie: TIE, distance: POSTGRES_DISTANCE_LIMIT });
          const chCmp = compareWithExact(c, exact, PER_QUERY, { tie: TIE, distance: CHROMA_DISTANCE_LIMIT });
          const chromaById = new Map(c.map((r) => [r.id, r.distance]));
          const gap = Math.max(0, ...p.filter((r) => chromaById.has(r.id)).map((r) => Math.abs(r.distance - chromaById.get(r.id)!)));
          const identical = same(p.map((r) => r.id), c.map((r) => r.id));
          queryLists++;
          largestGap = Math.max(largestGap, gap);
          if (pgCmp.verdict === "differs") fail(`${label} Q${i}: Postgres not exact (${problems(pgCmp)})`);
          if (chCmp.verdict === "differs") fail(`${label} Q${i}: Chroma not exact (${problems(chCmp)})`);
          if (gap > CHROMA_DISTANCE_LIMIT) fail(`${label} Q${i}: Postgres and Chroma distances differ by ${gap.toExponential(2)}`);
          if (!identical && pgCmp.verdict !== "differs" && chCmp.verdict !== "differs") {
            tieOnlyLists++;
            note(`${label} Q${i}: top-${PER_QUERY} lists differ only among distances tied within ${TIE}`);
          }
          return { query: i, identical, postgres: pgCmp.verdict, chroma: chCmp.verdict, maxGap: gap, [`rank_${Q05_CHUNK}`]: q.id === "q05" ? { postgres: rankOf(p.map((r) => r.id), Q05_CHUNK), chroma: rankOf(c.map((r) => r.id), Q05_CHUNK) } : undefined };
        });

        const pgIds = pg.results.map((r) => r.document.id!);
        const chIds = ch.results.map((r) => r.document.id!);
        const scoreGap = Math.max(...pg.results.map((r, i) => Math.abs(r.score - (ch.results[i]?.score ?? Number.NaN))));
        if (!same(pgIds, chIds)) {
          const tieOnly = perQuery.every((x) => x.identical || (x.postgres !== "differs" && x.chroma !== "differs"));
          if (tieOnly) note(`${label}: fused ids differ, explained by ties within ${TIE}: ${pgIds.join(",")} vs ${chIds.join(",")}`);
          else fail(`${label}: fused ids differ: Postgres ${pgIds.join(",")} vs Chroma ${chIds.join(",")}`);
        }
        // Information, not a criterion: the replay against the ids the run saved (that run embedded the queries itself).
        const asSaved = same(pgIds, q.hits.map((h) => h.id));
        console.log(`  ${q.id}: fused ${same(pgIds, chIds) ? "identical" : "DIFFER"} (${pgIds.join(",")}), lists identical ${perQuery.filter((x) => x.identical).length}/${perQuery.length}, ${asSaved ? "as saved" : "saved run differs"}`);
        questions.push({ id: q.id, fusedIdentical: same(pgIds, chIds), fused: { postgres: pgIds, chroma: chIds }, rrfScoreGap: scoreGap, sameIdsAsSavedRun: asSaved, savedRunIds: asSaved ? undefined : q.hits.map((h) => h.id), perQuery });
      }
      report.push({ file, questions });
    }
  } finally {
    await pool.end();
  }

  const q05 = report.filter((r) => r.file.includes("-main-")).map((r) => {
    const q = r.questions.find((x) => x.id === "q05")!;
    return { file: r.file, fusedRank: { postgres: rankOf(q.fused.postgres, Q05_CHUNK), chroma: rankOf(q.fused.chroma, Q05_CHUNK) }, perQueryRank: q.perQuery.map((x) => x[`rank_${Q05_CHUNK}`]) };
  });
  console.log(`\nq05, rank of ${Q05_CHUNK} (fused; per query Postgres/Chroma):`);
  for (const r of q05) console.log(`  ${r.file}: fused ${r.fusedRank.postgres ?? "-"}/${r.fusedRank.chroma ?? "-"}; ${r.perQueryRank.map((x, i) => `Q${i} ${x?.postgres ?? "-"}/${x?.chroma ?? "-"}`).join(", ")}`);

  const questionCount = report.reduce((s, r) => s + r.questions.length, 0);
  const identicalCount = report.reduce((s, r) => s + r.questions.filter((q) => q.fusedIdentical).length, 0);
  console.log(`\n${identicalCount}/${questionCount} questions with identical fused ids; ${queryLists} query lists, ${tieOnlyLists} differing only by ties; largest Postgres-Chroma distance gap ${largestGap.toExponential(2)}.`);
  console.log(`${failures.length === 0 ? "PASS" : `FAIL (${failures.length})`}; ${notes.length} note(s).`);
  const summary = { questions: questionCount, fusedIdentical: identicalCount, distinctQueryTexts: texts.length, queryLists, tieOnlyLists, largestDistanceGap: largestGap };
  const limits = { tie: TIE, postgresDistance: POSTGRES_DISTANCE_LIMIT, chromaDistance: CHROMA_DISTANCE_LIMIT, k: K, perQuery: PER_QUERY, rrfK: 60 };
  writeFileSync(values.out, `${JSON.stringify({ checkedAt: new Date().toISOString(), criteria: "docs/SUPABASE_PLAN.md, Step 3 addendum", embeddingModel: config.embeddingModel, limits, pass: failures.length === 0, summary, failures, notes, q05, runs: report }, null, 2)}\n`);
  console.log(`Saved to ${values.out}`);
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Failed.");
  process.exit(1);
});
