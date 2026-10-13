// Central configuration. Secrets come from the environment only (.env.local).
export const config = {
  openRouterBaseUrl: "https://openrouter.ai/api/v1",
  chatModel: "openai/gpt-4o-mini",
  embeddingModel: "openai/text-embedding-3-small",
  chroma: { host: "localhost", port: 8000 },
  collectionName: "wef_future_of_jobs_2025",
  // Public copy of the ingested PDF (same SHA-256 as data/raw, checked 2026-10-13); "#page=N" opens the page in browser PDF viewers.
  reportPdfUrl: "https://reports.weforum.org/docs/WEF_Future_of_Jobs_Report_2025.pdf",
  // Multi-Query defaults (decided in Phase 2a, see IMPLEMENTATION_PLAN.md): paraphrase prompt, no HyDE.
  queryStyle: "paraphrase",
  useHyde: false,
} as const;

export type RagQueryMode = "multi" | "single";

// RAG_QUERY_MODE=single switches search_knowledge_base back to plain similarity search (eval baseline and fallback).
export function getRagQueryMode(): RagQueryMode {
  const mode = process.env.RAG_QUERY_MODE ?? "multi";
  if (mode !== "multi" && mode !== "single") throw new Error(`RAG_QUERY_MODE must be "multi" or "single", got "${mode}".`);
  return mode;
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}. Copy .env.example to .env.local and fill it in.`);
  return value;
}
