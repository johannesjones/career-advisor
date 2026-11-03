import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compareEarnings, compareEarningsSchema, earningsUrl, resetEarningsCache } from "@/lib/tools/compare-earnings";

// Real response for earningsUrl(), recorded on 2026-10-12.
const fixture = readFileSync("lib/tools/fixtures/eurostat-earn_ses22_14.json", "utf8");

// statuses: one per call in turn, the last one repeats (e.g. [503, 200] = fails once, then works).
function countingFetch(status: number | number[] = 200, body = fixture) {
  const calls: string[] = [];
  const statuses = Array.isArray(status) ? status : [status];
  const fetchImpl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    const current = statuses[Math.min(calls.length - 1, statuses.length - 1)];
    return new Response(current === 200 ? body : "unavailable", { status: current });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const noWait = { delayMs: () => 0 };

beforeEach(() => resetEarningsCache());

test("compare_earnings reads values from the recorded Eurostat response", async () => {
  const { fetchImpl, calls } = countingFetch();
  const result = await compareEarnings({ occupationGroups: ["Professionals"], countries: ["DE", "FR", "EU27_2020"] }, fetchImpl);

  assert.equal(calls[0], earningsUrl());
  assert.equal(result.ok, true);
  assert.deepEqual(result.data!.occupationGroups, [{ label: "Professionals", iscoCode: "OC2" }]);
  assert.equal(result.data!.year, 2022);
  // same values as a separate verification request (sizeclas=GE10): DE 32.37, FR 26.97, EU 24.4; all occupations DE 22.23
  assert.deepEqual(
    result.data!.earnings.map((e) => [e.country, e.hourlyEarningsEur, e.allOccupationsEur]),
    [
      ["DE", 32.37, 22.23],
      ["FR", 26.97, 20.13],
      ["EU27_2020", 24.4, 17.69],
    ],
  );
  assert.equal(result.data!.earnings[0].countryName, "Germany");
  assert.match(result.caveats![0], /not role-, employer- or city-level salaries/);
});

test("compare_earnings caches the dataset in memory", async () => {
  const { fetchImpl, calls } = countingFetch();
  await compareEarnings({ occupationGroups: ["Managers"], countries: ["DE"] }, fetchImpl);
  await compareEarnings({ occupationGroups: ["Elementary occupations"], countries: ["PL", "ES"] }, fetchImpl);
  assert.equal(calls.length, 1);
});

test("compare_earnings flags confidential cells as missing", async () => {
  // In the recorded response Iceland / OC6 is the cell with status "|C" (confidential) and no value.
  const { fetchImpl } = countingFetch();
  const result = await compareEarnings({ occupationGroups: ["Skilled agricultural, forestry and fishery workers"], countries: ["IS", "DE"] }, fetchImpl);
  assert.equal(result.ok, true);
  assert.equal(result.data!.earnings[0].hourlyEarningsEur, null);
  assert.notEqual(result.data!.earnings[0].allOccupationsEur, null);
  assert.notEqual(result.data!.earnings[1].hourlyEarningsEur, null);
  assert.match(result.caveats![1], /No published value for Iceland \(Skilled agricultural/);
  assert.equal(result.data!.earnings[0].summary, "ISCO group 'Skilled agricultural, forestry and fishery workers', Iceland, 2022: no published value (confidential or not available).");
});

test("compare_earnings validates inputs and does not cache failures", async () => {
  assert.equal(compareEarningsSchema.safeParse({ occupationGroups: ["Nurses"], countries: ["DE"] }).success, false);
  assert.equal(compareEarningsSchema.safeParse({ occupationGroups: [], countries: ["DE"] }).success, false);
  assert.equal(compareEarningsSchema.safeParse({ occupationGroups: ["Professionals", "Managers", "Clerical support workers"], countries: ["DE"] }).success, false);
  assert.equal(compareEarningsSchema.safeParse({ occupationGroups: ["Professionals"], countries: [] }).success, false);
  assert.equal(compareEarningsSchema.safeParse({ occupationGroups: ["Professionals"], countries: ["DE", "FR", "ES", "IT", "PL", "NL"] }).success, false);
  assert.equal(compareEarningsSchema.safeParse({ occupationGroups: ["Professionals"], countries: ["US"] }).success, false);

  const failing = countingFetch(503);
  const result = await compareEarnings({ occupationGroups: ["Professionals"], countries: ["DE"] }, failing.fetchImpl, noWait);
  assert.equal(result.ok, false);
  assert.match(result.error!, /HTTP 503/);
  assert.equal(failing.calls.length, 2, "one retry, then the error");

  const working = countingFetch();
  const retry = await compareEarnings({ occupationGroups: ["Professionals"], countries: ["DE"] }, working.fetchImpl);
  assert.equal(retry.ok, true);
  assert.equal(working.calls.length, 1);
});

test("compare_earnings answers two groups in one call with summary sentences that start with the group", async () => {
  const { fetchImpl } = countingFetch();
  const result = await compareEarnings(
    { occupationGroups: ["Professionals", "Technicians and associate professionals"], countries: ["DE", "NL"] },
    fetchImpl,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.data!.occupationGroups.map((g) => g.iscoCode), ["OC2", "OC3"]);
  assert.deepEqual(
    result.data!.earnings.map((e) => [e.occupationGroup, e.country]),
    [
      ["Professionals", "DE"],
      ["Professionals", "NL"],
      ["Technicians and associate professionals", "DE"],
      ["Technicians and associate professionals", "NL"],
    ],
  );
  assert.equal(
    result.data!.earnings[0].summary,
    "ISCO group 'Professionals', Germany, 2022: mean gross hourly earnings €32.37 (all occupations: €22.23). This is a group average, not the pay for a specific job.",
  );
  assert.ok(result.data!.earnings.every((e) => e.summary.startsWith(`ISCO group '${e.occupationGroup}'`)));
});

test("compare_earnings retries once after a 429 or 5xx and then answers normally", async () => {
  for (const status of [429, 502]) {
    resetEarningsCache();
    const flaky = countingFetch([status, 200]);
    const result = await compareEarnings({ occupationGroups: ["Professionals"], countries: ["DE"] }, flaky.fetchImpl, noWait);
    assert.equal(result.ok, true, String(status));
    assert.equal(flaky.calls.length, 2);
  }
  resetEarningsCache();
  const badRequest = countingFetch([400, 200]);
  assert.equal((await compareEarnings({ occupationGroups: ["Professionals"], countries: ["DE"] }, badRequest.fetchImpl, noWait)).ok, false);
  assert.equal(badRequest.calls.length, 1, "400 is not retried");
});
