import { test } from "node:test";
import assert from "node:assert/strict";
import { skillsOutlook, skillsOutlookTool } from "@/lib/tools/skills-outlook";

const names = (r: ReturnType<typeof skillsOutlook>) => r.data!.skills.map((s) => s.skill);

test("fastest-growing skills follow Figure 3.4 and include the report's top 10", () => {
  const top10 = skillsOutlook({ rankBy: "netIncrease", topN: 10 });
  assert.deepEqual(names(top10), [
    "AI and big data",
    "Networks and cybersecurity",
    "Technological literacy",
    "Creative thinking",
    "Resilience, flexibility and agility",
    "Curiosity and lifelong learning",
    "Leadership and social influence",
    "Talent management",
    "Analytical thinking",
    "Environmental stewardship",
  ]);
  assert.equal(top10.data!.skills[0].netIncrease2025_2030, 87);
  assert.ok(top10.data!.skills.every((s) => s.onTheRise));
  assert.equal(top10.sources![0].page, 37);
  assert.match(top10.sources![0].url!, /#page=37$/);
});

test("declining, most stable and core-skill rankings", () => {
  assert.deepEqual(names(skillsOutlook({ only: "declining" })), ["Reading, writing and mathematics", "Manual dexterity, endurance and precision"]);
  assert.equal(skillsOutlook({ only: "namedMostStable" }).data!.skills.length, 5);
  const core = skillsOutlook({ rankBy: "coreShare2025", topN: 3 });
  assert.deepEqual(
    core.data!.skills.map((s) => [s.skill, s.coreShare2025]),
    [
      ["Analytical thinking", 69],
      ["Resilience, flexibility and agility", 67],
      ["Leadership and social influence", 61],
    ],
  );
  assert.equal(core.sources![0].page, 35);
});

test("the tool returns the shared JSON shape", async () => {
  const out = JSON.parse(await skillsOutlookTool.invoke({ only: "declining" }));
  assert.equal(out.ok, true);
  assert.equal(out.data.skills.length, 2);
});
