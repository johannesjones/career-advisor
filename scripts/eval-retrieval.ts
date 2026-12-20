// Page-level retrieval evaluation, following the retrieval-evaluation lab (recall@k / precision@k).
//   search uses Postgres (rag.match_chunks as career_app, DATABASE_URL in .env.local)
//   npm run eval:retrieval                                   (single-query baseline, Phase 1 questions)
//   npm run eval:retrieval -- --mode multi                   (Multi-Query + RRF)
//   npm run eval:retrieval -- --mode multi --angles --hyde   (Phase 2a experiments: angle prompt, HyDE passage; off by default)
//   npm run eval:retrieval -- --mode multi --set heldout     (held-out questions)
//   add --verbose to print the generated queries and which query found each chunk
//   add --out <file.json> to save the run: settings, store, models, and per question the generated queries, the hits
//   with their ids, pages and scores (and in multi mode which query found them at which rank), and the metrics
//   add --vectors-out <file.json> (single mode) to save each question's query vector, so a later check can search with
//   exactly the same vectors without a new embedding call (scripts/check-reingest.ts)
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { config } from "@/lib/config";
import { getEmbeddings } from "@/lib/llm";
import { searchByQueryVector, type MetadataFilter } from "@/lib/rag/vectorstore";
import { multiQueryRetrieve, type QueryStyle } from "@/lib/rag/query-translation";

const K = 5;
const PER_QUERY = 10;
const QUESTION_SETS = { main: "data/eval/retrieval_questions.json", heldout: "data/eval/retrieval_questions_heldout.json" };

type Mode = "single" | "multi";

// One retrieved chunk, independent of the mode. score = distance (single) or fused RRF score (multi).
type Hit = { id: string; page: number; score: number; firstLine: string; matches?: { query: number; rank: number; distance: number }[] };
type Retrieval = { hits: Hit[]; llmCalls: number; embeddingCalls: number; ms: number; queries?: string[]; caveat?: string; queryVector?: number[] };

type EvalQuestion = {
  id: string;
  type: string;
  question: string;
  expectedPages: number[];
  filter?: MetadataFilter;
  reference: string;
  note?: string;
};

type Row = {
  id: string;
  type: string;
  pages: number[];
  expected: number[];
  recall: number;
  precision: number;
  hit: boolean;
  firstHitRank: number | null;
  topScore: number;
  llmCalls: number;
  embeddingCalls: number;
  ms: number;
};

// recall@k: share of expected pages that appear among the pages of the top-k chunks.
function recallAtK(retrievedPages: number[], expected: number[]): number {
  const found = new Set(retrievedPages.filter((p) => expected.includes(p)));
  return found.size / expected.length;
}

// precision@k: share of the top-k chunks whose page is in the expected set.
function precisionAtK(retrievedPages: number[], expected: number[], k = K): number {
  return retrievedPages.filter((p) => expected.includes(p)).length / k;
}

const pct = (x: number) => `${Math.round(x * 100)}%`.padStart(4);

const firstLine = (text: string) => text.split("\n")[1]?.slice(0, 80) ?? "";

// Call counts follow from the code path: single = 1 query embedding; multi = 1 chat call (+1 with HyDE) + 1 embedding per query.
async function retrieve(q: EvalQuestion, mode: Mode, style: QueryStyle, hyde: boolean, verbose: boolean): Promise<Retrieval> {
  const start = performance.now();
  if (mode === "single") {
    // the same steps as similaritySearch, with the query vector kept for --vectors-out
    const queryVector = await getEmbeddings().embedQuery(q.question);
    const results = await searchByQueryVector(queryVector, K, q.filter);
    const ms = performance.now() - start;
    const hits = results.map((r) => ({ id: r.document.id!, page: r.document.metadata.page, score: r.distance, firstLine: firstLine(r.document.pageContent) }));
    return { hits, llmCalls: 0, embeddingCalls: 1, ms, queryVector };
  }

  const { queries, hydeIndex, llmCalls, results, caveat } = await multiQueryRetrieve(q.question, { topK: K, perQuery: PER_QUERY, style, hyde, filter: q.filter });
  const ms = performance.now() - start;
  if (verbose) {
    console.log(`\n${q.id} "${q.question}"`);
    queries.forEach((query, i) => console.log(`  Q${i}${i === 0 ? " (original)" : i === hydeIndex ? " (HyDE)" : ""}: ${query}`));
    results.forEach((r, i) => {
      // "new" = not in the original question's top-5, i.e. single-query retrieval would have missed it
      const original = r.matches.find((m) => m.query === 0);
      const isNew = !original || original.rank > K;
      const found = r.matches.map((m) => `Q${m.query}#${m.rank}`).join(" ");
      console.log(
        `  ${i + 1}. p${String(r.document.metadata.page).padEnd(3)} rrf=${r.score.toFixed(4)} ${isNew ? "NEW" : "   "} [${found}] ${r.document.id}  ${firstLine(r.document.pageContent)}`,
      );
    });
  }
  const hits = results.map((r) => ({ id: r.document.id!, page: r.document.metadata.page, score: r.score, firstLine: firstLine(r.document.pageContent), matches: r.matches }));
  return { hits, llmCalls, embeddingCalls: queries.length, ms, queries, caveat };
}

async function main() {
  const { values } = parseArgs({
    options: { mode: { type: "string", default: "single" }, set: { type: "string", default: "main" }, verbose: { type: "boolean", default: false }, hyde: { type: "boolean", default: false }, angles: { type: "boolean", default: false }, out: { type: "string" }, "vectors-out": { type: "string" } },
  });
  const mode = values.mode as Mode;
  if (mode !== "single" && mode !== "multi") throw new Error(`--mode must be single or multi, got "${values.mode}"`);
  if ((values.hyde || values.angles) && mode !== "multi") throw new Error("--hyde and --angles only work with --mode multi");
  if (values["vectors-out"] && mode !== "single") throw new Error("--vectors-out only works with --mode single");
  const style: QueryStyle = values.angles ? "angles" : "paraphrase";
  const file = QUESTION_SETS[values.set as keyof typeof QUESTION_SETS];
  if (!file) throw new Error(`--set must be one of ${Object.keys(QUESTION_SETS).join(", ")}, got "${values.set}"`);

  const questions: EvalQuestion[] = JSON.parse(await readFile(file, "utf8"));
  const store = "postgres"; // recorded in the result file; Chroma runs before step 7 say "chroma"
  console.log(`store: ${store}, mode: ${mode}${mode === "multi" ? ` (${style} prompt)` : ""}${values.hyde ? " + HyDE" : ""}, set: ${values.set} (${file}), k = ${K}${mode === "multi" ? `, ${PER_QUERY} chunks per query, RRF k = 60` : ""}`);
  const rows: Row[] = [];
  const saved: Record<string, unknown>[] = [];
  const vectors: Record<string, number[]> = {};

  for (const q of questions) {
    const { hits, llmCalls, embeddingCalls, ms, queries, caveat, queryVector } = await retrieve(q, mode, style, values.hyde, values.verbose);
    if (queryVector) vectors[q.id] = queryVector;
    const pages = hits.map((h) => h.page);
    saved.push({ id: q.id, type: q.type, question: q.question, filter: q.filter, expectedPages: q.expectedPages, queries, caveat, hits, llmCalls, embeddingCalls, ms: Math.round(ms) });

    if (q.expectedPages.length === 0) {
      console.log(`\n${q.id} [${q.type}] "${q.question}" -> no ground truth, top-${K} (${mode === "single" ? "distance" : "RRF score"}):`);
      hits.forEach((h, i) => console.log(`  ${i + 1}. p${h.page} ${mode === "single" ? "d" : "rrf"}=${h.score.toFixed(mode === "single" ? 3 : 4)} ${h.firstLine}`));
      continue;
    }

    const firstHit = pages.findIndex((p) => q.expectedPages.includes(p));
    const row: Row = {
      id: q.id,
      type: q.type,
      pages,
      expected: q.expectedPages,
      recall: recallAtK(pages, q.expectedPages),
      precision: precisionAtK(pages, q.expectedPages),
      hit: firstHit !== -1,
      firstHitRank: firstHit === -1 ? null : firstHit + 1,
      topScore: hits[0]?.score ?? Number.NaN,
      llmCalls,
      embeddingCalls,
      ms,
    };
    rows.push(row);
    Object.assign(saved[saved.length - 1], { metrics: { recall: row.recall, precision: row.precision, hit: row.hit, firstHitRank: row.firstHitRank } });
  }

  const scoreLabel = mode === "single" ? "dist(top1)" : "rrf(top1)";
  console.log(
    `\n${"id".padEnd(4)} ${"type".padEnd(20)} ${"top-5 pages".padEnd(24)} ${"expected".padEnd(24)} R@5  P@5  hit 1st  ${scoreLabel}  LLM emb    ms`,
  );
  for (const r of rows) {
    console.log(
      `${r.id.padEnd(4)} ${r.type.padEnd(20)} ${r.pages.join(",").padEnd(24)} ${r.expected.join(",").padEnd(24)} ${pct(r.recall)} ${pct(r.precision)} ${r.hit ? "yes" : "no "} ${String(r.firstHitRank ?? "-").padStart(3)}  ${r.topScore.toFixed(mode === "single" ? 3 : 4).padStart(scoreLabel.length)}  ${String(r.llmCalls).padStart(3)} ${String(r.embeddingCalls).padStart(3)} ${Math.round(r.ms).toString().padStart(5)}`,
    );
  }

  const avg = (f: (r: Row) => number) => rows.reduce((s, r) => s + f(r), 0) / rows.length;
  const hitRanks = rows.flatMap((r) => (r.firstHitRank ? [r.firstHitRank] : []));
  console.log(
    `\nAverages over ${rows.length} answerable questions: recall@${K} ${pct(avg((r) => r.recall))}, precision@${K} ${pct(avg((r) => r.precision))}, ` +
      `hit rate ${pct(avg((r) => (r.hit ? 1 : 0)))}, mean first-hit rank ${(hitRanks.reduce((a, b) => a + b, 0) / hitRanks.length).toFixed(2)} (hits only), ` +
      `MRR ${avg((r) => (r.firstHitRank ? 1 / r.firstHitRank : 0)).toFixed(2)}`,
  );
  if (values.out) {
    const averages = {
      recall: avg((r) => r.recall),
      precision: avg((r) => r.precision),
      hitRate: avg((r) => (r.hit ? 1 : 0)),
      mrr: avg((r) => (r.firstHitRank ? 1 / r.firstHitRank : 0)),
      answerable: rows.length,
    };
    const run = { runAt: new Date().toISOString(), store, mode, style: mode === "multi" ? style : undefined, hyde: values.hyde, set: values.set, file, k: K, perQuery: mode === "multi" ? PER_QUERY : undefined, embeddingModel: config.embeddingModel, chatModel: mode === "multi" ? config.chatModel : undefined };
    await mkdir(path.dirname(values.out), { recursive: true });
    await writeFile(values.out, `${JSON.stringify({ run, averages, questions: saved }, null, 2)}\n`);
    console.log(`Saved to ${values.out}`);
  }
  if (values["vectors-out"]) {
    await mkdir(path.dirname(values["vectors-out"]), { recursive: true });
    await writeFile(values["vectors-out"], `${JSON.stringify({ embeddingModel: config.embeddingModel, set: values.set, vectors })}\n`);
    console.log(`Saved query vectors to ${values["vectors-out"]}`);
  }
  console.log(
    `Cost per question: ${avg((r) => r.llmCalls).toFixed(0)} LLM call(s), ${avg((r) => r.embeddingCalls).toFixed(0)} embedding call(s), ` +
      `wall-clock mean ${Math.round(avg((r) => r.ms))} ms, max ${Math.round(Math.max(...rows.map((r) => r.ms)))} ms`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
