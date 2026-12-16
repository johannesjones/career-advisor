// Store-level parity (docs/SUPABASE_PLAN.md, section 4): compares a store's top-k against an exact ranking computed here
// in float64 over the same stored vectors. Pure functions, used by scripts/check-store-parity.ts and its tests.

export type Ranked = { id: string; distance: number };

// Cosine distance as pgvector computes it: 1 - dot / sqrt(|a|² |b|²), in double precision, similarity clamped to [-1, 1].
export function cosineDistance(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const similarity = dot / Math.sqrt(na * nb);
  return 1 - Math.min(1, Math.max(-1, similarity));
}

export function norm(v: readonly number[]): number {
  return Math.sqrt(v.reduce((s, x) => s + x * x, 0));
}

// The full exact ranking of the candidates, by distance, then by id (a tie-break only; ties are judged by distance).
export function exactRanking(query: readonly number[], candidates: { id: string; vector: readonly number[] }[]): Ranked[] {
  return candidates
    .map((c) => ({ id: c.id, distance: cosineDistance(query, c.vector) }))
    .sort((x, y) => x.distance - y.distance || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}

export type Verdict =
  | "identical" // same ids in the same order as the exact top-k
  | "tie-equivalent" // different ids or order, but every position has the exact k-th-best distance (swaps among equal distances)
  | "differs"; // a returned chunk is not among the exact best at its position

export type Comparison = {
  verdict: Verdict;
  // largest |reported distance - exact distance| over the returned ids
  maxDistanceError: number;
  // ids the store returned that are not in the exact top-k, and exact top-k ids it missed
  extra: string[];
  missing: string[];
  problems: string[];
};

// A result list is correct if it has the expected length, no duplicates, and at every position i the exact distance of
// the returned chunk equals the exact i-th smallest distance within `tie`. That allows any order among equal distances,
// including at the cut-off, and nothing else. Separately, every distance the store reports must be within `distance`
// of the exact float64 value; stores compute in float32, so that limit can be set per store.
export function compareWithExact(returned: Ranked[], exact: Ranked[], k: number, limits: { tie?: number; distance?: number } = {}): Comparison {
  const { tie = 1e-6, distance: distanceLimit = tie } = limits;
  const exactById = new Map(exact.map((r) => [r.id, r.distance]));
  const want = exact.slice(0, k);
  const problems: string[] = [];
  if (returned.length !== want.length) problems.push(`returned ${returned.length} results, expected ${want.length}`);
  if (new Set(returned.map((r) => r.id)).size !== returned.length) problems.push("duplicate ids");

  let maxDistanceError = 0;
  let consistent = problems.length === 0;
  returned.forEach((r, i) => {
    const exactDistance = exactById.get(r.id);
    if (exactDistance === undefined) {
      problems.push(`unknown id ${r.id}`);
      consistent = false;
      return;
    }
    maxDistanceError = Math.max(maxDistanceError, Math.abs(r.distance - exactDistance));
    if (i < want.length && Math.abs(exactDistance - want[i].distance) > tie) consistent = false;
  });
  if (maxDistanceError > distanceLimit) problems.push(`distance error ${maxDistanceError.toExponential(2)} > ${distanceLimit}`);

  const returnedIds = new Set(returned.map((r) => r.id));
  const wantIds = new Set(want.map((r) => r.id));
  const identical = problems.length === 0 && returned.length === want.length && returned.every((r, i) => r.id === want[i].id);
  return {
    verdict: identical ? "identical" : consistent && problems.length === 0 ? "tie-equivalent" : "differs",
    maxDistanceError,
    extra: returned.filter((r) => !wantIds.has(r.id)).map((r) => r.id),
    missing: want.filter((r) => !returnedIds.has(r.id)).map((r) => r.id),
    problems,
  };
}

export const sameIds = (a: Ranked[], b: Ranked[]) => a.length === b.length && a.every((r, i) => r.id === b[i].id);
