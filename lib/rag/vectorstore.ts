// Search over the report chunks in Postgres (rag.match_chunks through lib/rag/pg-store.ts, as career_app). Queries are
// embedded here via OpenRouter; the database does not embed. Writing chunks is scripts/ingest.ts with
// lib/rag/ingest-store.ts.
import type { Document } from "@langchain/core/documents";
import { getEmbeddings } from "@/lib/llm";
import { getPool } from "@/lib/db";
import { searchByVector } from "@/lib/rag/pg-store";

export type ChunkMetadata = {
  source: string; // file name of the source document
  report: string;
  year: number;
  page: number; // 1-based PDF page
  section?: string; // chapter from the table of contents
  subsection?: string;
  profile?: string; // economy or industry name on profile pages
};

export type MetadataFilter = Partial<Pick<ChunkMetadata, "source" | "year" | "page" | "section" | "subsection" | "profile">>;

export type SearchResult = { document: Document<ChunkMetadata>; distance: number };

export async function similaritySearch(query: string, k = 5, filter?: MetadataFilter): Promise<SearchResult[]> {
  const embeddings = getEmbeddings(); // checks the API key before any network call
  getPool(); // checks DATABASE_URL before the embedding call
  return searchByQueryVector(await embeddings.embedQuery(query), k, filter);
}

// The search for an already embedded query. The retrieval eval uses it to keep the vector.
export function searchByQueryVector(queryVector: number[], k = 5, filter?: MetadataFilter): Promise<SearchResult[]> {
  return searchByVector(getPool(), queryVector, k, filter);
}
