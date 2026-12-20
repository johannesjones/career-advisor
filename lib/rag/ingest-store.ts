// Writing a new version of a source document into rag.* and reading the active one back (docs/SUPABASE_PLAN.md,
// section 2, "How a re-ingest replaces a chunk set", and step 4). Used by scripts/ingest.ts; takes any pg-style client,
// so tests pass PGlite or a fake.
import { EMBEDDING_DIMENSIONS, toVectorLiteral } from "@/lib/db";
import type { Queryable } from "@/lib/rag/pg-store";
import type { ChunkMetadata } from "@/lib/rag/vectorstore";

export type PlannedChunk = { id: string; content: string; metadata: ChunkMetadata };

export type DocumentInfo = { sourceFile: string; report: string; year: number; checksumSha256: string; embeddingModel: string; note?: string };

export type StoredDocument = {
  id: number;
  version: number;
  sourceFile: string;
  report: string;
  year: number;
  checksumSha256: string;
  embeddingModel: string;
  chunkCount: number;
};

export type StoredChunkRow = { chunk_id: string; content: string; page: number; section: string | null; subsection: string | null; profile: string | null };

export type ChunkComparison = {
  identical: number;
  missing: string[]; // planned, not stored
  extra: string[]; // stored, not planned
  changed: { id: string; fields: string[] }[];
};

// Ids, text and the per-chunk metadata of the planned chunks against the stored rows; vectors are not compared.
export function compareChunks(planned: PlannedChunk[], stored: StoredChunkRow[]): ChunkComparison {
  const byId = new Map(stored.map((r) => [r.chunk_id, r]));
  const plannedIds = new Set(planned.map((c) => c.id));
  const result: ChunkComparison = { identical: 0, missing: [], extra: stored.filter((r) => !plannedIds.has(r.chunk_id)).map((r) => r.chunk_id), changed: [] };
  for (const c of planned) {
    const row = byId.get(c.id);
    if (!row) {
      result.missing.push(c.id);
      continue;
    }
    const fields = [
      row.content !== c.content && "content",
      row.page !== c.metadata.page && "page",
      row.section !== (c.metadata.section ?? null) && "section",
      row.subsection !== (c.metadata.subsection ?? null) && "subsection",
      row.profile !== (c.metadata.profile ?? null) && "profile",
    ].filter((f): f is string => Boolean(f));
    if (fields.length) result.changed.push({ id: c.id, fields });
    else result.identical++;
  }
  return result;
}

// The active version of a file and its chunks, or undefined if none is active. Needs only select (career_app can run it).
export async function readActiveVersion(db: Queryable, sourceFile: string): Promise<{ document: StoredDocument; chunks: StoredChunkRow[] } | undefined> {
  const { rows } = await db.query(
    `select id, version, source_file, report, year, checksum_sha256, embedding_model, chunk_count
     from rag.source_documents where source_file = $1 and status = 'active'`,
    [sourceFile],
  );
  const d = rows[0] as Record<string, unknown> | undefined;
  if (!d) return undefined;
  const document: StoredDocument = {
    id: Number(d.id),
    version: Number(d.version),
    sourceFile: String(d.source_file),
    report: String(d.report),
    year: Number(d.year),
    checksumSha256: String(d.checksum_sha256),
    embeddingModel: String(d.embedding_model),
    chunkCount: Number(d.chunk_count),
  };
  const chunks = (await db.query("select chunk_id, content, page, section, subsection, profile from rag.chunks where document_id = $1 order by chunk_id", [document.id])).rows as StoredChunkRow[];
  return { document, chunks };
}

// Checks everything that can be checked before the first statement, so bad input never opens a transaction.
function validate(info: DocumentInfo, chunks: PlannedChunk[], vectors: number[][]): void {
  if (chunks.length === 0) throw new Error("No chunks to write.");
  if (vectors.length !== chunks.length) throw new Error(`Got ${vectors.length} vectors for ${chunks.length} chunks.`);
  if (!/^[0-9a-f]{64}$/.test(info.checksumSha256)) throw new Error("The checksum must be a lower-case SHA-256 hex string.");
  if (new Set(chunks.map((c) => c.id)).size !== chunks.length) throw new Error("Chunk ids are not unique.");
  const foreign = chunks.find((c) => c.metadata.source !== info.sourceFile || c.metadata.report !== info.report || c.metadata.year !== info.year);
  if (foreign) throw new Error(`Chunk ${foreign.id} belongs to another document (${foreign.metadata.source}, ${foreign.metadata.report}, ${foreign.metadata.year}).`);
  vectors.forEach((v) => toVectorLiteral(v)); // throws on a wrong dimension or a non-finite value
}

export type WriteResult = { documentId: number; version: number; previousVersion?: number; deletedDocumentIds: number[] };

// One transaction: a new 'loading' row with the next version number, its chunks in batches, rag.activate_document
// (the old active version becomes 'retired' at the same moment), then the retired rows are deleted with their chunks.
// A search sees the old set until the commit and the new set after it, never a mix; any failure rolls everything back.
// The client must be one connection (a pg PoolClient, not a Pool), as role postgres.
export async function writeVersion(client: Queryable, info: DocumentInfo, chunks: PlannedChunk[], vectors: number[][], options: { batchSize?: number; onProgress?: (done: number, total: number) => void } = {}): Promise<WriteResult> {
  validate(info, chunks, vectors);
  const { batchSize = 50, onProgress } = options;
  await client.query("begin");
  try {
    // Locks this file's rows, so two ingests of the same file cannot interleave.
    const existing = (await client.query("select id, version, status from rag.source_documents where source_file = $1 for update", [info.sourceFile])).rows as { id: number | string; version: number; status: string }[];
    const loading = existing.filter((r) => r.status === "loading");
    if (loading.length) throw new Error(`${info.sourceFile} has an unfinished version (id ${loading.map((r) => r.id).join(", ")}, status loading). Delete it first.`);
    const version = Math.max(0, ...existing.map((r) => Number(r.version))) + 1;
    const previous = existing.find((r) => r.status === "active");

    const inserted = await client.query(
      `insert into rag.source_documents (source_file, report, year, version, checksum_sha256, embedding_model, embedding_dimensions, note)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [info.sourceFile, info.report, info.year, version, info.checksumSha256, info.embeddingModel, EMBEDDING_DIMENSIONS, info.note ?? null],
    );
    const documentId = Number((inserted.rows[0] as { id: number | string }).id);

    for (let start = 0; start < chunks.length; start += batchSize) {
      const params: unknown[] = [];
      const rows = chunks.slice(start, start + batchSize).map((c, i) => {
        const m = c.metadata;
        params.push(documentId, c.id, c.content, toVectorLiteral(vectors[start + i]), m.page, m.section ?? null, m.subsection ?? null, m.profile ?? null);
        const n = params.length - 8;
        return `($${n + 1}, $${n + 2}, $${n + 3}, $${n + 4}, $${n + 5}, $${n + 6}, $${n + 7}, $${n + 8})`;
      });
      await client.query(`insert into rag.chunks (document_id, chunk_id, content, embedding, page, section, subsection, profile) values ${rows.join(", ")}`, params);
      onProgress?.(Math.min(start + batchSize, chunks.length), chunks.length);
    }

    await client.query("select rag.activate_document($1)", [documentId]);
    const deleted = await client.query("delete from rag.source_documents where source_file = $1 and status = 'retired' returning id", [info.sourceFile]);
    await client.query("commit");
    return {
      documentId,
      version,
      ...(previous ? { previousVersion: Number(previous.version) } : {}),
      deletedDocumentIds: (deleted.rows as { id: number | string }[]).map((r) => Number(r.id)),
    };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
}
