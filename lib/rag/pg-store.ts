// Search in Postgres (rag.match_chunks, see supabase/migrations/…_rag.sql). Takes any client with a pg-style query(),
// so the app passes its pool, scripts pass theirs, and tests pass PGlite or a fake.
import { Document } from "@langchain/core/documents";
import { toVectorLiteral } from "@/lib/db";
import type { ChunkMetadata, MetadataFilter, SearchResult } from "@/lib/rag/vectorstore";

export type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };

type MatchRow = {
  chunk_id: string;
  content: string;
  source: string;
  report: string;
  year: number;
  page: number;
  section: string | null;
  subsection: string | null;
  profile: string | null;
  distance: number;
};

export const MATCH_CHUNKS_SQL = "select * from rag.match_chunks($1, $2, $3)";

// Only the keys match_chunks knows, without undefined values; the same filter Chroma got as `where`.
export function toFilterJson(filter?: MetadataFilter): string {
  const keys = ["source", "year", "page", "section", "subsection", "profile"] as const;
  return JSON.stringify(Object.fromEntries(keys.filter((k) => filter?.[k] !== undefined).map((k) => [k, filter![k]])));
}

// Same shape as the Chroma path: optional fields are left out instead of null.
export function toSearchResult(row: MatchRow): SearchResult {
  const metadata: ChunkMetadata = { source: row.source, report: row.report, year: row.year, page: row.page };
  if (row.section !== null) metadata.section = row.section;
  if (row.subsection !== null) metadata.subsection = row.subsection;
  if (row.profile !== null) metadata.profile = row.profile;
  return { document: new Document<ChunkMetadata>({ id: row.chunk_id, pageContent: row.content, metadata }), distance: Number(row.distance) };
}

export async function searchByVector(db: Queryable, vector: readonly number[], k: number, filter?: MetadataFilter): Promise<SearchResult[]> {
  const { rows } = await db.query(MATCH_CHUNKS_SQL, [toVectorLiteral(vector), k, toFilterJson(filter)]);
  return (rows as MatchRow[]).map(toSearchResult);
}
