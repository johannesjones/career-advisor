// Minimal Chroma helper (replaces the deprecated @langchain/community Chroma store).
// We embed texts ourselves via OpenRouter and pass vectors to Chroma, so Chroma never embeds.
import { ChromaClient, ChromaConnectionError, type Collection, type Where } from "chromadb";
import { Document } from "@langchain/core/documents";
import { config, getVectorStore } from "@/lib/config";
import { KNOWLEDGE_BASE_UNREACHABLE } from "@/lib/contract";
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

let client: ChromaClient | undefined;

function getClient(): ChromaClient {
  client ??= new ChromaClient({ host: config.chroma.host, port: config.chroma.port });
  return client;
}

async function withConnectionHint<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ChromaConnectionError) {
      throw new Error(`${KNOWLEDGE_BASE_UNREACHABLE}: Chroma at ${config.chroma.host}:${config.chroma.port} did not answer. Start it with "npm run chroma".`, { cause: error });
    }
    throw error;
  }
}

export function getCollection(name: string = config.collectionName): Promise<Collection> {
  return withConnectionHint(() =>
    getClient().getOrCreateCollection({ name, embeddingFunction: null, configuration: { hnsw: { space: "cosine" } } }),
  );
}

export async function countDocuments(collectionName?: string): Promise<number> {
  const collection = await getCollection(collectionName);
  return collection.count();
}

export async function deleteCollection(name: string = config.collectionName): Promise<void> {
  const existing = await withConnectionHint(() => getClient().listCollections());
  if (existing.some((c) => c.name === name)) await getClient().deleteCollection({ name });
}

// Chroma metadata values must not be undefined, so optional fields are dropped.
function toChromaMetadata(metadata: ChunkMetadata): Record<string, string | number> {
  return Object.fromEntries(Object.entries(metadata).filter(([, v]) => v !== undefined));
}

export function toWhere(filter?: MetadataFilter): Where | undefined {
  const clauses = Object.entries(filter ?? {})
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => ({ [k]: v }) as Where);
  if (clauses.length === 0) return undefined;
  return clauses.length === 1 ? clauses[0] : { $and: clauses };
}

export async function addDocuments(
  docs: Document<ChunkMetadata>[],
  ids: string[],
  options: { batchSize?: number; collectionName?: string; onProgress?: (done: number, total: number) => void } = {},
): Promise<void> {
  if (docs.length !== ids.length) throw new Error("docs and ids must have the same length");
  const { batchSize = 100, collectionName, onProgress } = options;
  const collection = await getCollection(collectionName);
  const embeddings = getEmbeddings();

  for (let start = 0; start < docs.length; start += batchSize) {
    const batch = docs.slice(start, start + batchSize);
    const texts = batch.map((d) => d.pageContent);
    const vectors = await embeddings.embedDocuments(texts);
    // upsert with deterministic ids makes re-running the ingestion idempotent
    await collection.upsert({
      ids: ids.slice(start, start + batchSize),
      embeddings: vectors,
      documents: texts,
      metadatas: batch.map((d) => toChromaMetadata(d.metadata)),
    });
    onProgress?.(Math.min(start + batchSize, docs.length), docs.length);
  }
}

export async function similaritySearch(
  query: string,
  k = 5,
  filter?: MetadataFilter,
  collectionName?: string,
): Promise<SearchResult[]> {
  const embeddings = getEmbeddings(); // checks the API key before any network call
  if (getVectorStore() === "postgres") getPool(); // checks DATABASE_URL before the embedding call
  return searchByQueryVector(await embeddings.embedQuery(query), k, filter, collectionName);
}

// The search for an already embedded query, in the configured store. The retrieval eval uses it to keep the vector.
export async function searchByQueryVector(queryVector: number[], k = 5, filter?: MetadataFilter, collectionName?: string): Promise<SearchResult[]> {
  if (getVectorStore() === "postgres") return searchByVector(getPool(), queryVector, k, filter);
  return searchChroma(queryVector, k, filter, collectionName);
}

// The Chroma search on its own, so a script can query both stores in one process (scripts/replay-multi-stores.ts).
export async function searchChroma(queryVector: number[], k = 5, filter?: MetadataFilter, collectionName?: string): Promise<SearchResult[]> {
  const collection = await getCollection(collectionName);
  const result = await collection.query<ChunkMetadata>({
    queryEmbeddings: [queryVector],
    nResults: k,
    where: toWhere(filter),
    include: ["documents", "metadatas", "distances"],
  });

  return result.ids[0].map((id, i) => ({
    document: new Document<ChunkMetadata>({
      id,
      pageContent: result.documents[0][i] ?? "",
      metadata: result.metadatas[0][i] as ChunkMetadata,
    }),
    distance: result.distances[0][i] ?? Number.NaN,
  }));
}

export type StoredChunk = { id: string; content: string; metadata: ChunkMetadata; embedding: number[] };

// Every stored chunk with its vector, for the copy to Postgres and the parity check (scripts only). Fails if the
// collection does not exist instead of creating it.
export async function readAllChunks(name: string = config.collectionName, pageSize = 200): Promise<StoredChunk[]> {
  const collection = await withConnectionHint(() => getClient().getCollection({ name, embeddingFunction: null as never }));
  const chunks: StoredChunk[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await collection.get<ChunkMetadata>({ limit: pageSize, offset, include: ["documents", "metadatas", "embeddings"] });
    page.ids.forEach((id, i) =>
      chunks.push({ id, content: page.documents[i] ?? "", metadata: page.metadatas[i] as ChunkMetadata, embedding: page.embeddings[i] as number[] }),
    );
    if (page.ids.length < pageSize) return chunks;
  }
}

// Top-k for given vectors (no embedding call), for the parity check.
export async function queryByVectors(vectors: number[][], k: number, filter?: MetadataFilter, name: string = config.collectionName) {
  const collection = await withConnectionHint(() => getClient().getCollection({ name, embeddingFunction: null as never }));
  const result = await collection.query({ queryEmbeddings: vectors, nResults: k, where: toWhere(filter), include: ["distances"] });
  return result.ids.map((ids, q) => ids.map((id, i) => ({ id, distance: result.distances[q][i] ?? Number.NaN })));
}
