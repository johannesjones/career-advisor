import { test } from "node:test";
import assert from "node:assert/strict";
import { jobsOutlook, jobsOutlookTool } from "@/lib/tools/jobs-outlook";

const jobs = (r: ReturnType<typeof jobsOutlook>) => r.data!.entries.map((e) => e.job);

test("largest absolute decline: clerical roles first, rank before value, values marked approximate", () => {
  const r = jobsOutlook({ list: "largestDecline", topN: 3 });
  assert.deepEqual(jobs(r), ["Cashiers and Ticket Clerks", "Administrative Assistants and Executive Secretaries", "Building Caretakers, Cleaners and Housekeepers"]);
  assert.deepEqual(Object.keys(r.data!.entries[0]).slice(0, 2), ["rank", "job"]);
  assert.equal(r.data!.entries[0].approxValue, "about -13.6 million jobs (read from Figure 2.4)");
  assert.match(r.caveats![0], /approximate readings/);
  assert.equal(r.sources![0].page, 23);
  assert.match(r.sources![0].url!, /#page=23$/);
  assert.ok(r.data!.statements!.some((s) => s.page === 22));
});

test("the farmworkers value comes from the text, not the bar", () => {
  const top = jobsOutlook({ list: "largestGrowth", topN: 1 }).data!.entries[0];
  assert.equal(top.value, 35);
  assert.equal(top.approxValue, "+35 million jobs (stated in the text, p. 22)");
});

test("fastest-growing in percent follows Figure 2.2", () => {
  const r = jobsOutlook({ list: "fastestGrowing", topN: 4 });
  assert.deepEqual(jobs(r), ["Big Data Specialists", "FinTech Engineers", "AI and Machine Learning Specialists", "Software and Applications Developers"]);
  assert.equal(r.data!.entries[0].approxValue, "about +112.5% (read from Figure 2.2)");
});

test("job lookup across all rankings: General and Operations Managers grow, they do not decline", () => {
  const r = jobsOutlook({ job: "general and operations managers" });
  assert.deepEqual(
    r.data!.entries.map((e) => [e.list, e.rank]),
    [["largestGrowth", 10]],
  );
  const clerks = jobsOutlook({ job: "Data Entry Clerks" });
  assert.deepEqual(
    clerks.data!.entries.map((e) => [e.list, e.rank]),
    [
      ["fastestDeclining", 3],
      ["largestDecline", 11],
    ],
  );
});

test("unknown jobs and missing arguments", async () => {
  const none = jobsOutlook({ job: "Astronaut" });
  assert.equal(none.ok, true);
  assert.deepEqual(none.data!.entries, []);
  assert.match(none.caveats![0], /not among the top-15/);
  assert.equal(jobsOutlook({}).ok, false);
  const out = JSON.parse(await jobsOutlookTool.invoke({ list: "fastestDeclining", topN: 2 }));
  assert.equal(out.data.entries[0].job, "Postal Service Clerks");
});
