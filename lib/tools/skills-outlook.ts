// Tool: rankings of the 26 WEF skills from the verified skills data (Figures 3.3 and 3.4). No LLM call, no retrieval.
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { config } from "@/lib/config";
import { SKILLS, type SkillRecord } from "@/lib/data/wef";
import { ok, runTool, type ToolResult, type ToolPresentation } from "@/lib/tools/result";

export const skillsOutlookSchema = z.object({
  rankBy: z
    .enum(["netIncrease", "coreShare2025"])
    .default("netIncrease")
    .describe("netIncrease = expected change in importance 2025-2030 (Figure 3.4); coreShare2025 = share of employers calling it a core skill today (Figure 3.3)"),
  only: z
    .enum(["all", "onTheRise", "declining", "namedMostStable", "top10Core"])
    .default("all")
    .describe("onTheRise = the 10 skills the report names as rising; declining = negative net increase; namedMostStable = named as most stable; top10Core = top 10 core skills 2025"),
  topN: z.number().int().min(1).max(26).optional().describe("return only the first N skills of the ranking"),
});

export type RankedSkill = {
  rank: number;
  skill: string;
  netIncrease2025_2030: number;
  coreShare2025: number;
  onTheRise: boolean;
  namedMostStable: boolean;
  inTop10Core: boolean;
  cluster: string;
  pages: number[];
};

const FILTERS: Record<z.infer<typeof skillsOutlookSchema>["only"], (s: SkillRecord) => boolean> = {
  all: () => true,
  onTheRise: (s) => s.onTheRise,
  declining: (s) => s.netIncrease2025_2030 < 0,
  namedMostStable: (s) => s.namedMostStable,
  top10Core: (s) => s.inTop10Core,
};

export function skillsOutlook(input: z.input<typeof skillsOutlookSchema>): ToolResult<{ rankBy: string; only: string; skills: RankedSkill[] }> {
  const { rankBy, only, topN } = skillsOutlookSchema.parse(input);
  const value = (s: SkillRecord) => (rankBy === "netIncrease" ? s.netIncrease2025_2030 : s.coreShare2025);
  // stable sort: ties keep the order of the report's figure
  const ranked = SKILLS.filter(FILTERS[only])
    .sort((a, b) => value(b) - value(a))
    .slice(0, topN ?? 26)
    .map((s, i) => ({
      rank: i + 1,
      skill: s.name,
      netIncrease2025_2030: s.netIncrease2025_2030,
      coreShare2025: s.coreShare2025,
      onTheRise: s.onTheRise,
      namedMostStable: s.namedMostStable,
      inTop10Core: s.inTop10Core,
      cluster: s.cluster,
      pages: [...new Set(s.statements.map((st) => st.page))].sort((a, b) => a - b),
    }));

  const figure = rankBy === "netIncrease" ? { page: 37, section: "Figure 3.4: Skills on the rise, 2025-2030" } : { page: 35, section: "Figure 3.3: Core skills in 2025" };
  return ok(
    { rankBy, only, skills: ranked },
    {
      sources: [
        { title: "World Economic Forum, Future of Jobs Report 2025", ...figure, url: `${config.reportPdfUrl}#page=${figure.page}` },
        ...(only === "onTheRise" || only === "namedMostStable"
          ? [{ title: "World Economic Forum, Future of Jobs Report 2025", page: 37, section: "3.1 Expected disruptions to skills", url: `${config.reportPdfUrl}#page=37` }]
          : []),
      ],
      caveats: [
        "Net increase = share of employers expecting a skill to grow in use minus the share expecting a decline (global survey, 2025-2030); core share = share of employers who consider it a core skill in 2025.",
      ],
    },
  );
}

export const skillsOutlookTool = tool((input) => runTool("get_skills_outlook", async () => skillsOutlook(input)), {
  name: "get_skills_outlook",
  description:
    "Rank the 26 skills of the WEF Future of Jobs Report 2025 from its verified figures: fastest-growing skills (net increase 2025-2030), declining skills, " +
    "the skills named as most stable, or today's core skills (share of employers), with page citations. " +
    "Use it for any ranking or list of skills (e.g. 'which skills grow fastest', 'which skills are declining', 'top core skills'). " +
    "Do NOT use it to explain why skills change or for context (use search_knowledge_base), or to assess a résumé (use analyze_resume).",
  schema: skillsOutlookSchema,
});

export const skillsOutlookPresentation: ToolPresentation = {
  label: "Skills outlook (WEF figures)",
  progress: "Looking up the skills ranking…",
  summarize: (d) => {
    const skills = (d.skills as { skill: string }[] | undefined) ?? [];
    return `${skills.length} skills ranked by ${d.rankBy === "coreShare2025" ? "core share 2025" : "net increase 2025-2030"}${d.only && d.only !== "all" ? ` (${d.only})` : ""}`;
  },
  details: (d) => ({
    rankBy: d.rankBy,
    only: d.only,
    skills: d.skills,
    figure: d.rankBy === "coreShare2025" ? { figure: "Figure 3.3", page: 35 } : { figure: "Figure 3.4", page: 37 }, // chart caption, as in the sources
  }),
};
