// Central configuration. Secrets come from the environment only (.env.local). Models and the Chroma address can be
// overridden there too (CHAT_MODEL, EMBEDDING_MODEL, CHROMA_HOST, CHROMA_PORT); unset or empty means the default below.
const env = (name: string, fallback: string) => process.env[name]?.trim() || fallback;

export function envPort(name: string, fallback: number): number {
  const value = env(name, String(fallback));
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name} must be a port number, got "${value}".`);
  return port;
}

export const config = {
  openRouterBaseUrl: "https://openrouter.ai/api/v1",
  // changing the embedding model needs a new ingest (npm run ingest): the stored vectors come from the old model
  chatModel: env("CHAT_MODEL", "openai/gpt-4o-mini"),
  embeddingModel: env("EMBEDDING_MODEL", "openai/text-embedding-3-small"),
  chroma: { host: env("CHROMA_HOST", "localhost"), port: envPort("CHROMA_PORT", 8000) },
  collectionName: "wef_future_of_jobs_2025",
  // Public copy of the ingested PDF (same SHA-256 as data/raw, checked 2026-10-13); "#page=N" opens the page in browser PDF viewers.
  reportPdfUrl: "https://reports.weforum.org/docs/WEF_Future_of_Jobs_Report_2025.pdf",
  // Multi-Query defaults (decided in Phase 2a, see IMPLEMENTATION_PLAN.md): paraphrase prompt, no HyDE.
  queryStyle: "paraphrase",
  useHyde: false,
} as const;

// USD per million tokens, used only as a fallback when OpenRouter's response carries no usage.cost.
// Checked 2026-10-13 against OpenRouter's cost_details for openai/gpt-4o-mini (input 9 tokens = $0.00000135, output 2 tokens = $0.0000012).
export const MODEL_PRICES: Record<string, { inputPerMillion: number; outputPerMillion: number; checked: string }> = {
  "openai/gpt-4o-mini": { inputPerMillion: 0.15, outputPerMillion: 0.6, checked: "2026-10-13" },
};

export type RagQueryMode = "multi" | "single";

// RAG_QUERY_MODE=single switches search_knowledge_base back to plain similarity search (eval baseline and fallback).
export function getRagQueryMode(): RagQueryMode {
  const mode = process.env.RAG_QUERY_MODE ?? "multi";
  if (mode !== "multi" && mode !== "single") throw new Error(`RAG_QUERY_MODE must be "multi" or "single", got "${mode}".`);
  return mode;
}

export type VectorStore = "chroma" | "postgres";

// Temporary switch for the move to Postgres (docs/SUPABASE_PLAN.md, steps 2 and 3): search uses rag.match_chunks in
// Postgres; VECTOR_STORE=chroma switches back to Chroma, so the same eval can run against both stores. Removed with
// Chroma in step 7.
export function getVectorStore(): VectorStore {
  const store = process.env.VECTOR_STORE?.trim() || "postgres";
  if (store !== "chroma" && store !== "postgres") throw new Error(`VECTOR_STORE must be "chroma" or "postgres", got "${store}".`);
  return store;
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}. Copy .env.example to .env.local and fill it in.`);
  return value;
}
