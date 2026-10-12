// Compare the legacy and the current résumé skill extraction on fictional résumés with hand-written expected skills.
//   npm run eval:resume
// Prints skill names and metrics only, never résumé text.
import { readFile } from "node:fs/promises";
import { assessExtract, legacyExtract, type Extract } from "@/lib/tools/analyze-resume";

type Case = { id: string; file: string; targetRole?: string; expected: string[]; acceptable: string[] };

const pct = (x: number) => `${Math.round(x * 100)}%`.padStart(4);

async function main() {
  const { cases }: { cases: Case[] } = JSON.parse(await readFile("data/eval/resume_skill_cases.json", "utf8"));
  const methods: [string, Extract][] = [
    ["legacy (free list)", legacyExtract],
    ["assessment (per skill + verified quote)", assessExtract],
  ];
  const totals = new Map<string, { recall: number; precision: number; strict: number; dropped: number }>();

  for (const c of cases) {
    const resume = await readFile(c.file, "utf8");
    console.log(`\n${c.id}: ${c.expected.length} expected, ${c.acceptable.length} acceptable`);
    for (const [name, extract] of methods) {
      const started = performance.now();
      const { skills, droppedUnverified = 0 } = await extract(resume, c.targetRole);
      const found = [...new Set(skills.map((s) => s.skill))];
      const hits = found.filter((s) => c.expected.includes(s));
      const allowed = found.filter((s) => c.expected.includes(s) || c.acceptable.includes(s));
      const recall = hits.length / c.expected.length;
      const precision = found.length ? allowed.length / found.length : 1; // expected or acceptable count as correct
      const strict = found.length ? hits.length / found.length : 1; // only expected counts as correct
      const t = totals.get(name) ?? { recall: 0, precision: 0, strict: 0, dropped: 0 };
      totals.set(name, { recall: t.recall + recall, precision: t.precision + precision, strict: t.strict + strict, dropped: t.dropped + droppedUnverified });

      console.log(`  ${name.padEnd(40)} recall ${pct(recall)}  precision ${pct(precision)} (strict ${pct(strict)})  found ${found.length}, dropped unverified ${droppedUnverified}, ${Math.round(performance.now() - started)} ms`);
      const missed = c.expected.filter((s) => !found.includes(s));
      const wrong = found.filter((s) => !c.expected.includes(s) && !c.acceptable.includes(s));
      const acceptable = found.filter((s) => c.acceptable.includes(s));
      if (missed.length) console.log(`    missed:     ${missed.join("; ")}`);
      if (wrong.length) console.log(`    false pos.: ${wrong.join("; ")}`);
      if (acceptable.length) console.log(`    acceptable: ${acceptable.join("; ")}`);
    }
  }

  console.log(`\nAverages over ${cases.length} résumés:`);
  for (const [name, t] of totals) {
    console.log(`  ${name.padEnd(40)} recall ${pct(t.recall / cases.length)}  precision ${pct(t.precision / cases.length)} (strict ${pct(t.strict / cases.length)})  dropped unverified ${t.dropped}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
