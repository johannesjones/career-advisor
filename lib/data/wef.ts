// Data extracted from the WEF Future of Jobs Report 2025 (data/skills/, data/jobs/): values and statements from the report,
// with page numbers, plus the skill scopes written by us. Loaded once per process.
import { readFileSync } from "node:fs";
import path from "node:path";

const load = (file: string) => JSON.parse(readFileSync(path.join(process.cwd(), file), "utf8"));

type Statement = { text: string; page: number };

export type SkillRecord = {
  name: string;
  family: string;
  cluster: string;
  coreShare2025: number; // Figure 3.3, p35
  inTop10Core: boolean;
  netIncrease2025_2030: number; // Figure 3.4, p37
  onTheRise: boolean; // named as rising on p37
  namedMostStable: boolean; // named as most stable on p37
  statements: Statement[];
};

// The 26 skills of the report's taxonomy (data/skills/wef_skills_2025.json).
export const SKILLS: SkillRecord[] = load("data/skills/wef_skills_2025.json").skills;

// One-line scope per skill, written by us (the report lists only names), see data/skills/skill_scopes.json.
export const SKILL_SCOPES: Record<string, string> = load("data/skills/skill_scopes.json").scopes;

// Job rankings from Figures 2.2 and 2.4 (data/jobs/wef_jobs_2025.json).
export const JOB_LISTS = ["fastestGrowing", "fastestDeclining", "largestGrowth", "largestDecline"] as const;
export type JobListName = (typeof JOB_LISTS)[number];
export type JobEntry = { rank: number; job: string; value: number; unit: "percent" | "millionJobs"; valueSource: string; figure: string; page: number };
export type JobsData = Record<JobListName, JobEntry[]> & { statements: Statement[] };
export const JOBS: JobsData = load("data/jobs/wef_jobs_2025.json");
