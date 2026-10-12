// All agent tools, in one place for createAgent and the try-tool script.
import { searchJobsTool } from "@/lib/tools/search-jobs";
import { searchKnowledgeBaseTool } from "@/lib/tools/search-knowledge-base";

export const tools = [searchKnowledgeBaseTool, searchJobsTool];
