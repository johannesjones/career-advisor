// Tool: rankings of jobs from the WEF Future of Jobs Report 2025 (Figures 2.2 and 2.4, data/jobs/wef_jobs_2025.json).
// No LLM call, no retrieval. The rank is the primary fact; values are approximate readings from the figures.
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { config } from "@/lib/config";
import { JOB_LISTS as LISTS, JOBS as DATA, type JobEntry as Entry, type JobListName as ListName } from "@/lib/data/wef";
import { fail, ok, runTool, type ToolResult, type ToolPresentation } from "@/lib/tools/result";

const LIST_INFO: Record<ListName, { title: string; figure: string; page: number; statementPages: number[] }> = {
  fastestGrowing: { title: "Fastest-growing jobs, net growth in % of current workforce, 2025-2030", figure: "Figure 2.2", page: 19, statementPages: [6, 19] },
  fastestDeclining: { title: "Fastest-declining jobs, net decline in %, 2025-2030", figure: "Figure 2.2", page: 19, statementPages: [6, 20] },
  largestGrowth: { title: "Largest job growth in absolute numbers, millions of jobs, 2025-2030", figure: "Figure 2.4", page: 23, statementPages: [6, 22] },
  largestDecline: { title: "Largest job decline in absolute numbers, millions of jobs, 2025-2030", figure: "Figure 2.4", page: 23, statementPages: [6, 22] },
};

export const jobsOutlookSchema = z.object({
  list: z
    .enum(LISTS)
    .optional()
    .describe(
      "fastestGrowing / fastestDeclining = growth or decline in percent of the role's current workforce (Figure 2.2); " +
        "largestGrowth / largestDecline = most jobs added or lost in absolute numbers, millions (Figure 2.4). Required unless job is given.",
    ),
  job: z.string().trim().min(3).max(80).optional().describe("look up one job by name (English, e.g. 'Data Entry Clerks') across all four rankings"),
  topN: z.number().int().min(1).max(15).optional().describe("return only the first N entries of the ranking (default 15)"),
});

const NOTE =
  "Ranks are as shown in the report's figures. Values are approximate readings from the bar lengths (the figures print no numbers), " +
  "except where marked 'stated in text'; present them as approximate, e.g. 'about 112%, read from Figure 2.2'.";

// "about +112.5% (read from Figure 2.2)" or "+35 million jobs (stated in the text, p. 22)"
function display(e: Entry): string {
  const sign = e.value > 0 ? "+" : "";
  const value = e.unit === "percent" ? `${sign}${e.value}%` : `${sign}${e.value} million jobs`;
  return e.valueSource === "stated in text" ? `${value} (stated in the text, p. ${e.page})` : `about ${value} (read from Figure ${e.figure})`;
}

export type JobsOutlookEntry = { rank: number; job: string; list: ListName; approxValue: string; value: number; unit: string; valueSource: string; page: number };

type JobsOutlookData = { list?: string; title?: string; entries: JobsOutlookEntry[]; statements?: { text: string; page: number }[] };

export function jobsOutlook(input: z.input<typeof jobsOutlookSchema>): ToolResult<JobsOutlookData> {
  const { list, job, topN } = jobsOutlookSchema.parse(input);
  if (!list && !job) return fail("Give a ranking (list) or a job name (job).");

  const lists = list ? [list] : LISTS;
  const needle = job?.toLowerCase();
  const entries = lists.flatMap((name) =>
    DATA[name]
      .filter((e) => !needle || e.job.toLowerCase().includes(needle))
      .slice(0, needle ? 15 : (topN ?? 15))
      .map((e) => ({ rank: e.rank, job: e.job, list: name, approxValue: display(e), value: e.value, unit: e.unit, valueSource: e.valueSource, page: e.page })),
  );
  if (entries.length === 0) {
    return ok(
      { list, entries },
      { caveats: [`"${job}" is not among the top-15 jobs of Figures 2.2 or 2.4. The report may still discuss it; use search_knowledge_base for that.`] },
    );
  }

  const used = [...new Set(entries.map((e) => e.list))];
  const statementPages = new Set(used.flatMap((n) => LIST_INFO[n].statementPages));
  const statements = DATA.statements.filter((s) => statementPages.has(s.page));
  return ok(
    { list, ...(list ? { title: LIST_INFO[list].title } : {}), entries, statements },
    {
      sources: [
        ...used.map((n) => ({
          title: "World Economic Forum, Future of Jobs Report 2025",
          page: LIST_INFO[n].page,
          section: `${LIST_INFO[n].figure}: ${LIST_INFO[n].title}`,
          url: `${config.reportPdfUrl}#page=${LIST_INFO[n].page}`,
        })),
        ...[...statementPages]
          .filter((p) => !used.some((n) => LIST_INFO[n].page === p))
          .map((page) => ({ title: "World Economic Forum, Future of Jobs Report 2025", page, url: `${config.reportPdfUrl}#page=${page}` })),
      ],
      caveats: [NOTE],
    },
  );
}

export const jobsOutlookTool = tool((input) => runTool("get_jobs_outlook", async () => jobsOutlook(input)), {
  name: "get_jobs_outlook",
  description:
    "Rank jobs from the verified figures of the WEF Future of Jobs Report 2025: the 15 fastest-growing and 15 fastest-declining jobs in percent (Figure 2.2) " +
    "and the 15 jobs with the largest growth and decline in absolute numbers (Figure 2.4), with rank, approximate value and page; or look up whether one job is in these rankings. " +
    "Use it for any ranking or list of jobs (e.g. 'which jobs grow fastest', 'which jobs will decline most', 'which roles add the most jobs'). " +
    "Do NOT use it to explain why jobs grow or decline or for other context (use search_knowledge_base), for skills (use get_skills_outlook), " +
    "for current openings (use search_jobs) or for pay (use compare_earnings).",
  schema: jobsOutlookSchema,
});

export const jobsOutlookPresentation: ToolPresentation = {
  label: "Jobs outlook (WEF figures)",
  progress: "Looking up the jobs ranking…",
  summarize: (d) => {
    const entries = (d.entries as { list: string }[] | undefined) ?? [];
    return entries.length ? `${entries.length} jobs from ${[...new Set(entries.map((e) => e.list))].join(", ")}` : "job not in the report's top-15 rankings";
  },
  // figures: figure number, page and title per ranking shown, for the chart caption
  details: (d) => {
    const lists = [...new Set(((d.entries as { list: ListName }[] | undefined) ?? []).map((e) => e.list))];
    const figures = Object.fromEntries(lists.map((n) => [n, { figure: LIST_INFO[n].figure, page: LIST_INFO[n].page, title: LIST_INFO[n].title }]));
    return { list: d.list, title: d.title, entries: d.entries, figures };
  },
};
