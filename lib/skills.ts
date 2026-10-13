// WEF skills data (data/skills/wef_skills_2025.json): values and statements from the Future of Jobs Report 2025 only.
import { readFileSync } from "node:fs";
import path from "node:path";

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

const SKILLS_FILE = path.join(process.cwd(), "data/skills/wef_skills_2025.json");
export const SKILLS: SkillRecord[] = JSON.parse(readFileSync(SKILLS_FILE, "utf8")).skills;
