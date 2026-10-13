// All agent tools, in one place for createAgent and the try-tool script.
import { analyzeResumeTool } from "@/lib/tools/analyze-resume";
import { compareEarningsTool } from "@/lib/tools/compare-earnings";
import { jobsOutlookTool } from "@/lib/tools/jobs-outlook";
import { searchJobsTool } from "@/lib/tools/search-jobs";
import { searchKnowledgeBaseTool } from "@/lib/tools/search-knowledge-base";
import { skillsOutlookTool } from "@/lib/tools/skills-outlook";

export const tools = [searchKnowledgeBaseTool, searchJobsTool, compareEarningsTool, analyzeResumeTool, skillsOutlookTool, jobsOutlookTool];
