// Page-level retrieval evaluation, following the retrieval-evaluation lab (recall@k / precision@k).
//   npm run chroma            (exactly one server, collection already ingested)
//   npm run eval:retrieval
import { readFile } from "node:fs/promises";
import { similaritySearch, type MetadataFilter } from "@/lib/rag/vectorstore";

const K = 5;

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
  distances: number[];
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

async function main() {
  const questions: EvalQuestion[] = JSON.parse(await readFile("data/eval/retrieval_questions.json", "utf8"));
  const rows: Row[] = [];

  for (const q of questions) {
    const results = await similaritySearch(q.question, K, q.filter);
    const pages = results.map((r) => r.document.metadata.page);
    const distances = results.map((r) => r.distance);

    if (q.expectedPages.length === 0) {
      console.log(`\n${q.id} [${q.type}] "${q.question}" -> no ground truth, top-${K}:`);
      results.forEach((r, i) =>
        console.log(`  ${i + 1}. p${r.document.metadata.page} d=${r.distance.toFixed(3)} ${r.document.pageContent.split("\n")[1]?.slice(0, 90) ?? ""}`),
      );
      continue;
    }

    const firstHit = pages.findIndex((p) => q.expectedPages.includes(p));
    rows.push({
      id: q.id,
      type: q.type,
      pages,
      expected: q.expectedPages,
      recall: recallAtK(pages, q.expectedPages),
      precision: precisionAtK(pages, q.expectedPages),
      hit: firstHit !== -1,
      firstHitRank: firstHit === -1 ? null : firstHit + 1,
      distances,
    });
  }

  console.log(`\n${"id".padEnd(4)} ${"type".padEnd(20)} ${"top-5 pages".padEnd(24)} ${"expected".padEnd(24)} R@5  P@5  hit 1st  dist(top1)`);
  for (const r of rows) {
    console.log(
      `${r.id.padEnd(4)} ${r.type.padEnd(20)} ${r.pages.join(",").padEnd(24)} ${r.expected.join(",").padEnd(24)} ${pct(r.recall)} ${pct(r.precision)} ${r.hit ? "yes" : "no "} ${String(r.firstHitRank ?? "-").padStart(3)}  ${r.distances[0].toFixed(3)}`,
    );
  }

  const avg = (f: (r: Row) => number) => rows.reduce((s, r) => s + f(r), 0) / rows.length;
  const hitRanks = rows.flatMap((r) => (r.firstHitRank ? [r.firstHitRank] : []));
  console.log(
    `\nAverages over ${rows.length} answerable questions: recall@${K} ${pct(avg((r) => r.recall))}, precision@${K} ${pct(avg((r) => r.precision))}, ` +
      `hit rate ${pct(avg((r) => (r.hit ? 1 : 0)))}, mean first-hit rank ${(hitRanks.reduce((a, b) => a + b, 0) / hitRanks.length).toFixed(2)} (hits only), ` +
      `MRR ${avg((r) => (r.firstHitRank ? 1 / r.firstHitRank : 0)).toFixed(2)}`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
