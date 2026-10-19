// All agent tools, in one place for createAgent and the try-tool script, with how each tool's calls are shown.
// A new tool goes here, in the system prompt (lib/agent/prompts.ts) and, for a custom tool card, in app/components/tool-card.tsx.
import { analyzeResumePresentation, analyzeResumeTool } from "@/lib/tools/analyze-resume";
import { compareEarningsPresentation, compareEarningsTool } from "@/lib/tools/compare-earnings";
import { jobsOutlookPresentation, jobsOutlookTool } from "@/lib/tools/jobs-outlook";
import type { ToolPresentation } from "@/lib/tools/result";
import { searchJobsPresentation, searchJobsTool } from "@/lib/tools/search-jobs";
import { searchKnowledgeBasePresentation, searchKnowledgeBaseTool } from "@/lib/tools/search-knowledge-base";
import { skillsOutlookPresentation, skillsOutlookTool } from "@/lib/tools/skills-outlook";

export const tools = [searchKnowledgeBaseTool, searchJobsTool, compareEarningsTool, analyzeResumeTool, skillsOutlookTool, jobsOutlookTool];

const PRESENTATIONS: Record<string, ToolPresentation> = {
  [searchKnowledgeBaseTool.name]: searchKnowledgeBasePresentation,
  [searchJobsTool.name]: searchJobsPresentation,
  [compareEarningsTool.name]: compareEarningsPresentation,
  [analyzeResumeTool.name]: analyzeResumePresentation,
  [skillsOutlookTool.name]: skillsOutlookPresentation,
  [jobsOutlookTool.name]: jobsOutlookPresentation,
};

export function presentationOf(name: string): ToolPresentation | undefined {
  return PRESENTATIONS[name];
}
