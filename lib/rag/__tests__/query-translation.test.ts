// npm test  (Node's built-in test runner via tsx)
import { test } from "node:test";
import assert from "node:assert/strict";
import { rrf } from "@/lib/rag/query-translation";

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
