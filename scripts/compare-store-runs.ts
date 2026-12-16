// Compares the "after" retrieval runs on Postgres with the "before" runs on Chroma, by the pass criteria fixed in
// docs/SUPABASE_PLAN.md ("Step 3: pass criteria") before the "after" runs. Free: no embedding or model call.
//   npm run chroma            (the store check queries Chroma with the saved query vectors)
//   npm run eval:compare-stores [-- --out data/eval/results/store-parity/after-vs-before.json]
// Reads data/eval/results/store-parity/{before-chroma,after-postgres}-*.json and after-postgres-single-*.vectors.json.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { compareWithExact, exactRanking, type Ranked } from "@/lib/rag/parity";
import { queryByVectors, readAllChunks, type MetadataFilter, type StoredChunk } from "@/lib/rag/vectorstore";

const DIR = "data/eval/results/store-parity";
const SETS = ["main", "heldout"] as const;
const K = 5;
// Store check on identical query vectors: the step 2 limits.
const TIE = 1e-6;
const POSTGRES_DISTANCE_LIMIT = 1e-6;
const CHROMA_DISTANCE_LIMIT = 2e-6;
// Against the "before" run, with the query embedded again: the measured call-to-call noise (at most 9.0e-4), rounded up.
const EMBEDDING_NOISE = 1e-3;

type Hit = { id: string; page: number; score: number };
type Question = { id: string; question: string; filter?: MetadataFilter; queries?: string[]; hits: Hit[]; metrics?: Record<string, unknown> };
type Run = { run: Record<string, unknown>; averages: Record<string, number>; questions: Question[] };

const load = (file: string): Run => JSON.parse(readFileSync(path.join(DIR, file), "utf8"));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const pages = (q: Question) => q.hits.map((h) => h.page);
const ids = (q: Question) => q.hits.map((h) => h.id);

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

function matchesFilter(c: StoredChunk, filter?: MetadataFilter): boolean {
  return Object.entries(filter ?? {}).every(([k, v]) => v === undefined || c.metadata[k as keyof MetadataFilter] === v);
}

// Single mode, check 1: Postgres's top 5 against Chroma's top 5 for the same vector, both judged against the exact ranking.
async function storeCheck(set: string, after: Run, chunks: StoredChunk[]) {
  const { vectors } = JSON.parse(readFileSync(path.join(DIR, `after-postgres-single-${set}.vectors.json`), "utf8")) as { vectors: Record<string, number[]> };
  for (const q of after.questions) {
    const vector = vectors[q.id];
    if (!vector) {
      fail(`single ${set} ${q.id}: no saved query vector`);
      continue;
    }
    const [chroma] = await queryByVectors([vector], K, q.filter);
    const postgres: Ranked[] = q.hits.map((h) => ({ id: h.id, distance: h.score }));
    const exact = exactRanking(vector, chunks.filter((c) => matchesFilter(c, q.filter)).map((c) => ({ id: c.id, vector: c.embedding })));
    const pg = compareWithExact(postgres, exact, K, { tie: TIE, distance: POSTGRES_DISTANCE_LIMIT });
    const ch = compareWithExact(chroma, exact, K, { tie: TIE, distance: CHROMA_DISTANCE_LIMIT });
    const chromaById = new Map(chroma.map((r) => [r.id, r.distance]));
    const gap = Math.max(0, ...postgres.filter((r) => chromaById.has(r.id)).map((r) => Math.abs(r.distance - chromaById.get(r.id)!)));
    const label = `single ${set} ${q.id} store check`;
    if (pg.verdict === "differs") fail(`${label}: Postgres not exact (${[...pg.problems, ...pg.missing.map((m) => `missed ${m}`)].join("; ")})`);
    if (ch.verdict === "differs") fail(`${label}: Chroma not exact (${[...ch.problems, ...ch.missing.map((m) => `missed ${m}`)].join("; ")})`);
    if (gap > CHROMA_DISTANCE_LIMIT) fail(`${label}: distances differ by ${gap.toExponential(2)}`);
    if (!same(postgres.map((r) => r.id), chroma.map((r) => r.id)) && pg.verdict !== "differs" && ch.verdict !== "differs") note(`${label}: ids differ only among tied distances`);
    console.log(`  ${label}: Postgres ${pg.verdict}, Chroma ${ch.verdict}, largest Postgres-Chroma distance gap ${gap.toExponential(2)}`);
  }
}

// Single mode, check 2: the "after" run against the "before" run (both with freshly embedded questions).
function singleAgainstBefore(set: string, before: Run, after: Run) {
  for (const a of after.questions) {
    const b = before.questions.find((q) => q.id === a.id)!;
    const label = `single ${set} ${a.id}`;
    if (!same(pages(a), pages(b))) fail(`${label}: pages ${pages(b).join(",")} -> ${pages(a).join(",")}`);
    if (!same(a.metrics, b.metrics)) fail(`${label}: metrics ${JSON.stringify(b.metrics)} -> ${JSON.stringify(a.metrics)}`);
    if (same(ids(a), ids(b))) continue;
    // a differing position is allowed if the chunk now there had, in the "before" run, a distance within the noise of
    // the chunk that was there; a chunk new to the top 5 is compared by its "after" distance (its "before" one is unknown)
    const beforeDistance = new Map(b.hits.map((h) => [h.id, h.score]));
    const bad = a.hits.flatMap((h, i) => {
      if (h.id === b.hits[i]?.id) return [];
      const d = beforeDistance.get(h.id) ?? h.score;
      const delta = Math.abs(d - b.hits[i].score);
      return delta > EMBEDDING_NOISE ? [`rank ${i + 1}: ${b.hits[i].id} -> ${h.id}, distance gap ${delta.toExponential(2)}`] : [];
    });
    if (bad.length) fail(`${label}: ids differ beyond the embedding noise: ${bad.join("; ")}`);
    else note(`${label}: ids differ within the embedding noise (${ids(b).join(",")} -> ${ids(a).join(",")})`);
  }
}

// Multi mode: per question only where the generated queries equal those of a "before" run; set averages within spread.
function multi(set: string, befores: Run[], afters: Run[]) {
  const metrics = ["recall", "precision", "hitRate", "mrr"] as const;
  afters.forEach((after, r) => {
    const label = `multi ${set} run ${r + 1}`;
    for (const m of metrics) {
      const values = befores.map((b) => b.averages[m]);
      const v = after.averages[m];
      if (v < Math.min(...values) - 1e-12 || v > Math.max(...values) + 1e-12) fail(`${label}: average ${m} ${v.toFixed(4)} outside the "before" spread ${Math.min(...values).toFixed(4)}-${Math.max(...values).toFixed(4)}`);
    }
    console.log(`  ${label}: averages ${metrics.map((m) => `${m} ${after.averages[m].toFixed(4)}`).join(", ")}`);
    for (const a of after.questions) {
      const matching = befores.map((b) => b.questions.find((q) => q.id === a.id)!).filter((b) => same(b.queries, a.queries));
      if (matching.length === 0) {
        const b = befores.map((x) => x.questions.find((q) => q.id === a.id)!);
        const changed = b.every((q) => same(pages(q), pages(a))) ? "pages as in both before runs" : `pages ${pages(a).join(",")} (before: ${b.map((q) => pages(q).join(",")).join(" | ")})`;
        note(`${label} ${a.id}: new generated queries, not judged; ${changed}; metrics ${JSON.stringify(a.metrics ?? "none")}`);
        continue;
      }
      const pass = matching.some((b) => same(pages(b), pages(a)) && same(b.metrics, a.metrics));
      if (!pass) fail(`${label} ${a.id}: same generated queries as a "before" run, but pages or metrics differ: ${pages(a).join(",")} vs ${matching.map((b) => pages(b).join(",")).join(" | ")}`);
      else if (!matching.some((b) => same(ids(b), ids(a)))) note(`${label} ${a.id}: same queries and pages, different ids (the q04 case, allowed)`);
    }
  });
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  const chunks = await readAllChunks();
  for (const set of SETS) {
    console.log(`\n== ${set}`);
    const singleBefore = load(`before-chroma-single-${set}.json`);
    const singleAfter = load(`after-postgres-single-${set}.json`);
    if (singleAfter.run.store !== "postgres" || singleBefore.run.store !== "chroma") fail(`${set}: unexpected stores ${singleBefore.run.store} -> ${singleAfter.run.store}`);
    await storeCheck(set, singleAfter, chunks);
    singleAgainstBefore(set, singleBefore, singleAfter);
    multi(set, [1, 2].map((n) => load(`before-chroma-multi-${set}-run${n}.json`)), [1, 2].map((n) => load(`after-postgres-multi-${set}-run${n}.json`)));
  }
  console.log(`\n${failures.length === 0 ? "PASS" : `FAIL (${failures.length})`}; ${notes.length} note(s).`);
  if (values.out) writeFileSync(values.out, `${JSON.stringify({ comparedAt: new Date().toISOString(), criteria: "docs/SUPABASE_PLAN.md, Step 3: pass criteria", pass: failures.length === 0, failures, notes }, null, 2)}\n`);
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Failed.");
  process.exit(1);
});
