// npm test  (Node's built-in test runner via tsx)
import { test } from "node:test";
import assert from "node:assert/strict";
import { Document } from "@langchain/core/documents";
import { multiQueryRetrieve, QUERY_TRANSLATION_CAVEAT, rrf } from "@/lib/rag/query-translation";
import type { ChunkMetadata } from "@/lib/rag/vectorstore";

test("rrf fuses three ranked lists with k = 60 (hand-computed)", () => {
  // Ranks (1-based) per list:
  //   A: a=1, b=2, c=3
  //   B: b=1, a=2, d=3
  //   C: c=1, b=2, e=3
  // b: 1/62 + 1/61 + 1/62 = 0.048651   (in all three lists)
  // a: 1/61 + 1/62        = 0.032522
  // c: 1/63 + 1/61        = 0.032266
  // d: 1/63               = 0.015873   tie with e; d is seen first (list B), so it stays ahead
  // e: 1/63               = 0.015873
  const fused = rrf([
    ["a", "b", "c"],
    ["b", "a", "d"],
    ["c", "b", "e"],
  ]);

  assert.deepEqual(
    fused.map((f) => f.id),
    ["b", "a", "c", "d", "e"],
  );
  const expected = [0.048651, 0.032522, 0.032266, 0.015873, 0.015873];
  fused.forEach((f, i) => assert.ok(Math.abs(f.score - expected[i]) < 1e-6, `${f.id}: ${f.score} vs ${expected[i]}`));
  assert.equal(fused[3].score, fused[4].score);
});

test("rrf: a document in several lists beats a single first place", () => {
  const fused = rrf([["x", "y"], ["z", "y"]]);
  // y: 2/62 = 0.032258 > x, z: 1/61 = 0.016393
  assert.deepEqual(
    fused.map((f) => f.id),
    ["y", "x", "z"],
  );
});

test("rrf uses the k parameter and handles empty input", () => {
  assert.deepEqual(rrf([["x"]], 0), [{ id: "x", score: 1 }]);
  assert.deepEqual(rrf([]), []);
  assert.deepEqual(rrf([[], []]), []);
});

// Offline search: every query returns the same two chunks; the queries it was called with are recorded.
function fakeSearch(seen: string[]) {
  return async (query: string) => {
    seen.push(query);
    return ["p6", "p7"].map((id, i) => ({ document: new Document<ChunkMetadata>({ id, pageContent: id, metadata: { page: 6 + i } as ChunkMetadata }), distance: 0.1 * (i + 1) }));
  };
}

test("multiQueryRetrieve: if query generation fails, it searches with the original question only and adds a caveat", async () => {
  const seen: string[] = [];
  const result = await multiQueryRetrieve(" Which skills grow fastest? ", {}, {
    generate: async () => {
      throw new Error("OpenRouter timed out");
    },
    search: fakeSearch(seen),
  });
  assert.deepEqual(seen, ["Which skills grow fastest?"]);
  assert.deepEqual(result.queries, ["Which skills grow fastest?"]);
  assert.equal(result.caveat, QUERY_TRANSLATION_CAVEAT);
  assert.deepEqual(result.results.map((r) => r.document.id), ["p6", "p7"]);
});

test("multiQueryRetrieve: malformed generator output falls back the same way; a failed HyDE passage is skipped", async () => {
  const seen: string[] = [];
  const result = await multiQueryRetrieve("Q", { hyde: true }, {
    generate: async () => [{ text: "not a string" }] as unknown as string[],
    hydePassage: async () => {
      throw new Error("bad JSON");
    },
    search: fakeSearch(seen),
  });
  assert.deepEqual(seen, ["Q"]);
  assert.equal(result.hydeIndex, undefined);
  assert.equal(result.caveat, QUERY_TRANSLATION_CAVEAT);
});

test("multiQueryRetrieve: with working query generation there is no caveat", async () => {
  const seen: string[] = [];
  const result = await multiQueryRetrieve("Q", {}, { generate: async () => ["Q", "Q2", "Q3"], search: fakeSearch(seen) });
  assert.deepEqual(seen, ["Q", "Q2", "Q3"]);
  assert.equal(result.caveat, undefined);
});
