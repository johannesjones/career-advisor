"use client";
// Expandable card for one tool call: arguments, status, summary and tool-specific details.
import { TOOL_LABEL } from "@/app/lib/stream";
import type { ToolCallRecord } from "@/lib/contract";

type Job = { title: string; employer?: string; location: string; publishedAt?: string; url: string };
type EarningsRow = { occupationGroup: string; countryName: string; hourlyEarningsEur: number | null; allOccupationsEur: number | null; summary: string };
type Passage = { page: number; section?: string; economy?: string };
type Finding = { skill: string; netIncrease: number; evidence?: string; pages: number[] };
type Filter = { economy: string; appliedBy: "model" | "detected" } | null;

const euro = (v: number | null) => (v === null ? "n/a" : `€${v.toFixed(2)}`);

export function FilterBadge({ filter }: { filter: Filter }) {
  if (!filter) return null;
  return (
    <span className="inline-block rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
      Filtered to: {filter.economy} profile{" "}
      {filter.appliedBy === "detected" ? "(detected in query, combined with an unfiltered search)" : "(set by the assistant)"}
    </span>
  );
}

function Details({ call }: { call: ToolCallRecord }) {
  const d = call.details ?? {};
  switch (call.name) {
    case "search_jobs": {
      const jobs = (d.jobs as Job[] | undefined) ?? [];
      if (jobs.length === 0) return null;
      return (
        <ul className="space-y-1">
          {jobs.map((j) => (
            <li key={j.url}>
              <a href={j.url} target="_blank" rel="noopener noreferrer" className="font-medium text-blue-700 underline dark:text-blue-400">
                {j.title}
              </a>
              <span className="text-zinc-600 dark:text-zinc-400">
                {" "}
                · {j.employer ?? "employer not stated"} · {j.location}
                {j.publishedAt ? ` · published ${j.publishedAt}` : ""}
              </span>
            </li>
          ))}
        </ul>
      );
    }
    case "compare_earnings": {
      const rows = (d.earnings as EarningsRow[] | undefined) ?? [];
      return (
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="text-zinc-500">
              <th className="py-1 pr-2 font-medium">ISCO group</th>
              <th className="py-1 pr-2 font-medium">Country</th>
              <th className="py-1 pr-2 font-medium">Mean gross hourly ({String(d.year ?? 2022)})</th>
              <th className="py-1 font-medium">All occupations</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.occupationGroup}-${r.countryName}`} className="border-t border-zinc-200 dark:border-zinc-700">
                <td className="py-1 pr-2">{r.occupationGroup}</td>
                <td className="py-1 pr-2">{r.countryName}</td>
                <td className="py-1 pr-2">{euro(r.hourlyEarningsEur)}</td>
                <td className="py-1">{euro(r.allOccupationsEur)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      );
    }
    case "search_knowledge_base": {
      const passages = (d.passages as Passage[] | undefined) ?? [];
      return (
        <div className="space-y-1">
          <FilterBadge filter={(d.filter as Filter) ?? null} />
          <ul className="list-disc pl-5">
            {passages.map((p, i) => (
              <li key={i}>
                p. {p.page}
                {p.section ? ` · ${p.section}` : ""}
                {p.economy ? ` · ${p.economy}` : ""}
              </li>
            ))}
          </ul>
        </div>
      );
    }
    case "get_jobs_outlook": {
      const entries = (d.entries as { rank: number; job: string; list: string; approxValue: string }[] | undefined) ?? [];
      if (entries.length === 0) return null;
      return (
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="text-zinc-500">
              <th className="py-1 pr-2 font-medium">#</th>
              <th className="py-1 pr-2 font-medium">Job</th>
              <th className="py-1 pr-2 font-medium">Ranking</th>
              <th className="py-1 font-medium">Value (approximate)</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={`${e.list}-${e.rank}`} className="border-t border-zinc-200 dark:border-zinc-700">
                <td className="py-1 pr-2 font-medium">{e.rank}</td>
                <td className="py-1 pr-2">{e.job}</td>
                <td className="py-1 pr-2">{e.list}</td>
                <td className="py-1">{e.approxValue}</td>
              </tr>
            ))}
          </tbody>
        </table>
      );
    }
    case "get_skills_outlook": {
      const skills = (d.skills as { rank: number; skill: string; netIncrease2025_2030: number; coreShare2025: number }[] | undefined) ?? [];
      const byCore = d.rankBy === "coreShare2025";
      return (
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="text-zinc-500">
              <th className="py-1 pr-2 font-medium">#</th>
              <th className="py-1 pr-2 font-medium">Skill</th>
              <th className="py-1 pr-2 font-medium">Net increase 2025-2030</th>
              <th className="py-1 font-medium">Core skill share 2025</th>
            </tr>
          </thead>
          <tbody>
            {skills.map((s) => (
              <tr key={s.skill} className="border-t border-zinc-200 dark:border-zinc-700">
                <td className="py-1 pr-2">{s.rank}</td>
                <td className="py-1 pr-2">{s.skill}</td>
                <td className={`py-1 pr-2 ${byCore ? "" : "font-medium"}`}>{s.netIncrease2025_2030 > 0 ? `+${s.netIncrease2025_2030}` : s.netIncrease2025_2030}</td>
                <td className={`py-1 ${byCore ? "font-medium" : ""}`}>{s.coreShare2025}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      );
    }
    case "analyze_resume": {
      const groups: [string, string][] = [
        ["skillsOnTheRisePresent", "Skills on the rise you show"],
        ["skillsOnTheRiseMissing", "Skills on the rise not found in the résumé"],
        ["presentWithNetDecline", "Your skills where employers expect a net decline in demand"],
        ["otherMatchedSkills", "Other matched skills"],
      ];
      return (
        <div className="space-y-2">
          {groups.map(([key, label]) => {
            const items = (d[key] as Finding[] | undefined) ?? [];
            if (items.length === 0) return null;
            return (
              <div key={key}>
                <div className="font-medium">{label}</div>
                <ul className="list-disc pl-5">
                  {items.map((f) => (
                    <li key={f.skill}>
                      {f.skill} (net increase {f.netIncrease > 0 ? `+${f.netIncrease}` : f.netIncrease}; p. {f.pages.join(", ")})
                      {f.evidence ? <span className="text-zinc-500"> · “{f.evidence}”</span> : null}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      );
    }
    default:
      return null;
  }
}

export function ToolCard({ call }: { call: ToolCallRecord }) {
  const earningsCaveat = call.name === "compare_earnings" && call.ok ? call.caveats?.[0] : undefined;
  return (
    <div className="space-y-1">
      <details className="rounded-md border border-zinc-200 bg-zinc-50 text-sm dark:border-zinc-700 dark:bg-zinc-900">
        <summary className="cursor-pointer select-none px-3 py-2">
          <span className={call.ok ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"}>{call.ok ? "✓" : "✗"}</span>{" "}
          <span className="font-medium">{TOOL_LABEL[call.name] ?? call.name}</span>
          <span className="text-zinc-600 dark:text-zinc-400"> · {call.ok ? call.summary : call.error}</span>
        </summary>
        <div className="space-y-2 border-t border-zinc-200 px-3 py-2 dark:border-zinc-700">
          <div>
            <span className="text-xs uppercase tracking-wide text-zinc-500">Arguments</span>
            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-white p-2 font-mono text-xs dark:bg-zinc-950">
              {JSON.stringify(call.args, null, 2)}
            </pre>
          </div>
          <Details call={call} />
        </div>
      </details>
      {earningsCaveat ? (
        // outside the collapsible card so the caveat is always visible
        <p className="rounded-md bg-sky-50 px-3 py-2 text-xs text-sky-900 dark:bg-sky-950 dark:text-sky-200">Note: {earningsCaveat}</p>
      ) : null}
    </div>
  );
}
