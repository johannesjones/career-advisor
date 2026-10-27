"use client";
// Expandable card for one tool call: arguments, status, summary and tool-specific details.
// Ranking and earnings results are shown as bar charts, with the exact values in a collapsible table below.
import { useState } from "react";
import { BarChart, ExactValues, MarkerKey, RisingSkillsBar } from "@/app/components/charts";
import type { ToolCallRecord } from "@/lib/contract";

type Job = { title: string; employer?: string; location: string; publishedAt?: string; url: string };
type EarningsRow = { occupationGroup: string; countryName: string; hourlyEarningsEur: number | null; allOccupationsEur: number | null; summary: string };
type Passage = { page: number; section?: string; economy?: string };
type Finding = { skill: string; netIncrease: number; evidence?: string; pages: number[] };
type Filter = { economy: string; appliedBy: "model" | "detected" } | null;
type JobEntry = { rank: number; job: string; list: string; approxValue: string; value: number; unit: string; valueSource: string };
type Figure = { figure: string; page: number; title?: string };

const euro = (v: number | null) => (v === null ? "n/a" : `€${v.toFixed(2)}`);
const signed = (v: number) => (v > 0 ? `+${v}` : String(v));

// Short value label for a job bar: "≈ +112.5%" when measured from the figure, "+35 m" when stated in the text.
const jobValue = (e: JobEntry) => `${e.valueSource === "stated in text" ? "" : "≈ "}${signed(e.value)}${e.unit === "percent" ? "%" : " m"}`;

function Caveat({ text }: { text: string }) {
  return <p className="rounded-md bg-sky-50 px-3 py-2 text-xs text-sky-900 dark:bg-sky-950 dark:text-sky-200">Note: {text}</p>;
}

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
      const year = String(d.year ?? 2022);
      const groups = [...new Set(rows.map((r) => r.occupationGroup))];
      const countries = [...new Set(rows.map((r) => r.countryName))];
      // one bar per country, and per group if there are two; the groups of a country stay next to each other
      const ordered = countries.flatMap((c) => groups.flatMap((g) => rows.filter((r) => r.countryName === c && r.occupationGroup === g)));
      const caveat = call.caveats?.[0];
      return (
        <div className="space-y-2">
          <BarChart
            title={`${groups.length === 1 ? `${groups[0]}: m` : "M"}ean gross hourly earnings, EUR per hour, ${year}`}
            label={`Bar chart of mean gross hourly earnings in EUR, ${year}: ${ordered
              .map((r) => `${r.countryName}${groups.length > 1 ? ` ${r.occupationGroup}` : ""} ${euro(r.hourlyEarningsEur)} (all occupations ${euro(r.allOccupationsEur)})`)
              .join("; ")}. Exact values in the table below.`}
            rows={ordered.map((r) => ({
              key: `${r.occupationGroup}-${r.countryName}`,
              label: groups.length > 1 ? `${r.countryName} · ${r.occupationGroup}` : r.countryName,
              value: r.hourlyEarningsEur,
              marker: r.allOccupationsEur,
              valueText: euro(r.hourlyEarningsEur),
            }))}
            note={
              <>
                <MarkerKey />
                all-occupations average of that country. Source: Eurostat, Structure of Earnings Survey {year}.
              </>
            }
          />
          {caveat ? <Caveat text={caveat} /> : null}
          <ExactValues>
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
          </ExactValues>
        </div>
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
      const entries = (d.entries as JobEntry[] | undefined) ?? [];
      if (entries.length === 0) return null;
      const figures = (d.figures as Record<string, Figure> | undefined) ?? {};
      const lists = [...new Set(entries.map((e) => e.list))];
      return (
        <div className="space-y-3">
          {lists.map((list) => {
            const rows = entries.filter((e) => e.list === list); // in rank order, as in the figure
            const f = figures[list];
            const stated = rows.some((e) => e.valueSource === "stated in text");
            return (
              <BarChart
                key={list}
                title={f?.title ?? list}
                label={`Bar chart of ${rows.length} jobs, ${f?.title ?? list}, approximate values: ${rows.map((e) => `${e.rank}. ${e.job} ${jobValue(e)}`).join("; ")}. Exact values in the table below.`}
                rows={rows.map((e) => ({ key: `${list}-${e.rank}`, label: `${e.rank}. ${e.job}`, value: e.value, valueText: jobValue(e), approximate: e.valueSource !== "stated in text" }))}
                note={
                  <>
                    Approximate: values measured from the bar lengths in the report&apos;s figure{stated ? " (solid bars: stated in the text)" : ""}.
                    {f ? ` World Economic Forum, Future of Jobs Report 2025, ${f.figure}, p. ${f.page}.` : ""}
                  </>
                }
              />
            );
          })}
          <ExactValues>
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
          </ExactValues>
        </div>
      );
    }
    case "get_skills_outlook": {
      const skills = (d.skills as { rank: number; skill: string; netIncrease2025_2030: number; coreShare2025: number }[] | undefined) ?? [];
      const byCore = d.rankBy === "coreShare2025";
      const f = d.figure as Figure | undefined;
      const source = f ? ` World Economic Forum, Future of Jobs Report 2025, ${f.figure}, p. ${f.page}.` : "";
      return (
        <div className="space-y-2">
          <BarChart
            title={byCore ? "Core skills in 2025, share of employers" : "Net increase in use, 2025-2030"}
            label={`Bar chart of ${skills.length} skills ranked by ${byCore ? "core skill share 2025" : "net increase 2025-2030"}: ${skills
              .map((s) => `${s.skill} ${byCore ? `${s.coreShare2025}%` : signed(s.netIncrease2025_2030)}`)
              .join("; ")}. Exact values in the table below.`}
            rows={skills.map((s) => ({
              key: s.skill,
              label: s.skill,
              value: byCore ? s.coreShare2025 : s.netIncrease2025_2030,
              valueText: byCore ? `${s.coreShare2025}%` : signed(s.netIncrease2025_2030),
            }))}
            note={
              (byCore
                ? "Share of employers who consider the skill a core skill in 2025."
                : "Share of employers expecting the skill to grow in use minus the share expecting a decline, in percentage points; bars left of the line are a net decline.") + source
            }
          />
          <ExactValues>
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
          </ExactValues>
        </div>
      );
    }
    case "analyze_resume": {
      const groups: [string, string][] = [
        ["skillsOnTheRisePresent", "Skills on the rise you show"],
        ["skillsOnTheRiseMissing", "Skills on the rise not found in the résumé"],
        ["presentWithNetDecline", "Your skills where employers expect a net decline in demand"],
        ["otherMatchedSkills", "Other matched skills"],
      ];
      const count = (key: string) => ((d[key] as Finding[] | undefined) ?? []).length;
      return (
        <div className="space-y-2">
          <RisingSkillsBar present={count("skillsOnTheRisePresent")} missing={count("skillsOnTheRiseMissing")} />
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
  const [open, setOpen] = useState(false);
  const earningsCaveat = call.name === "compare_earnings" && call.ok ? call.caveats?.[0] : undefined;
  return (
    <div className="space-y-1">
      <details
        onToggle={(e) => setOpen(e.currentTarget.open)}
        className="rounded-md border border-zinc-200 bg-zinc-50 text-sm dark:border-zinc-700 dark:bg-zinc-900"
      >
        <summary className="cursor-pointer select-none px-3 py-2">
          <span className={call.ok ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"}>{call.ok ? "✓" : "✗"}</span>{" "}
          <span className="font-medium">{call.label}</span>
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
      {/* outside the collapsible card so the caveat is always visible; an open card shows it under the chart instead */}
      {earningsCaveat && !open ? <Caveat text={earningsCaveat} /> : null}
    </div>
  );
}
