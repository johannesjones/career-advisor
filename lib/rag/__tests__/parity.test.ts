import { test } from "node:test";
import assert from "node:assert/strict";
import { compareWithExact, cosineDistance, exactRanking, norm, sameIds } from "@/lib/rag/parity";

test("cosineDistance is 0 for the same direction, 1 for orthogonal and 2 for opposite vectors", () => {
  assert.equal(cosineDistance([1, 0], [3, 0]), 0);
  assert.equal(cosineDistance([1, 0], [0, 2]), 1);
  assert.equal(cosineDistance([1, 0], [-1, 0]), 2);
  assert.ok(Math.abs(cosineDistance([1, 1], [1, 0]) - (1 - Math.SQRT1_2)) < 1e-15);
  assert.equal(norm([3, 4]), 5);
});

const candidates = [
  { id: "a", vector: [1, 0] },
  { id: "b", vector: [1, 0.1] },
  { id: "c", vector: [1, 1] },
  { id: "d", vector: [2, 2] }, // same direction as c: a tie
  { id: "e", vector: [0, 1] },
];
const exact = exactRanking([1, 0], candidates);

test("exactRanking sorts by distance and breaks ties by id", () => {
  assert.deepEqual(exact.map((r) => r.id), ["a", "b", "c", "d", "e"]);
});

const take = (...ids: string[]) => ids.map((id) => ({ id, distance: exact.find((r) => r.id === id)!.distance }));

test("compareWithExact: identical, a swap among equal distances, a tie at the cut-off", () => {
  assert.equal(compareWithExact(take("a", "b", "c"), exact, 3).verdict, "identical");
  assert.equal(compareWithExact(take("a", "b", "d", "c"), exact, 4).verdict, "tie-equivalent");
  const cutoff = compareWithExact(take("a", "b", "d"), exact, 3); // d instead of c at rank 3, same distance
  assert.equal(cutoff.verdict, "tie-equivalent");
  assert.deepEqual([cutoff.extra, cutoff.missing], [["d"], ["c"]]);
});

test("compareWithExact: a missed neighbour, a wrong count, a duplicate or a wrong distance is a difference", () => {
  assert.equal(compareWithExact(take("a", "c", "b"), exact, 3).verdict, "differs"); // b and c are not tied
  assert.equal(compareWithExact(take("a", "b", "e"), exact, 3).verdict, "differs");
  assert.equal(compareWithExact(take("a", "b"), exact, 3).verdict, "differs");
  assert.equal(compareWithExact(take("a", "a", "b"), exact, 3).verdict, "differs");
  const off = take("a", "b", "c");
  off[1] = { ...off[1], distance: off[1].distance + 1e-4 };
  const result = compareWithExact(off, exact, 3);
  assert.equal(result.verdict, "differs");
  assert.match(result.problems.join(), /distance error/);
  // within tolerance (float32 rounding in a store) it is still identical
  off[1] = { ...off[1], distance: off[1].distance - 1e-4 + 1e-7 };
  assert.equal(compareWithExact(off, exact, 3).verdict, "identical");
  // a per-store distance limit: 1.5e-6 off fails at 1e-6 and passes at 2e-6, while ties are still judged at 1e-6
  off[1] = { ...off[1], distance: off[1].distance - 1e-7 + 1.5e-6 };
  assert.equal(compareWithExact(off, exact, 3).verdict, "differs");
  assert.equal(compareWithExact(off, exact, 3, { tie: 1e-6, distance: 2e-6 }).verdict, "identical");
  assert.equal(compareWithExact(take("a", "c", "b"), exact, 3, { tie: 1e-6, distance: 2e-6 }).verdict, "differs");
});

test("compareWithExact: fewer candidates than k (e.g. a filter) expects all of them", () => {
  const two = exactRanking([1, 0], candidates.slice(0, 2));
  assert.equal(compareWithExact(two, two, 10).verdict, "identical");
  assert.ok(sameIds(two, two));
  assert.ok(!sameIds(two, two.slice(0, 1)));
});
