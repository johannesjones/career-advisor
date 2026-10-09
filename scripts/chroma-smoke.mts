// Phase 0 smoke test: add documents to a local Chroma server and run a similarity search.
// Start the server first:  npm run chroma
// Run:                     node --env-file-if-exists=.env.local scripts/chroma-smoke.mts
import { ChromaClient } from "chromadb";
import { OpenAIEmbeddings } from "@langchain/openai";

const docs = [
  "Data analysts clean, analyse and visualise data; SQL and Python are core skills.",
  "Nurses provide patient care in hospitals; demand is rising due to ageing populations.",
  "AI and big data skills are among the fastest-growing skills according to labour market reports.",
];
const query = "Which skills are growing fastest?";

async function embed(texts: string[]): Promise<{ vectors: number[][]; mode: string }> {
  if (!process.env.OPENROUTER_API_KEY) {
    // Toy 3-d vectors: only proves the client/server path, not semantic search.
    const toy = (t: string) => [t.includes("data") ? 1 : 0, t.includes("care") ? 1 : 0, t.includes("skills") ? 1 : 0];
    return { vectors: texts.map(toy), mode: "toy vectors (no OPENROUTER_API_KEY)" };
  }
  const embeddings = new OpenAIEmbeddings({
    model: "openai/text-embedding-3-small",
    apiKey: process.env.OPENROUTER_API_KEY,
    configuration: { baseURL: "https://openrouter.ai/api/v1" },
  });
  return { vectors: await embeddings.embedDocuments(texts), mode: "OpenRouter openai/text-embedding-3-small" };
}

const client = new ChromaClient({ host: "localhost", port: 8000 });
console.log("heartbeat:", await client.heartbeat());

const name = "smoke-test";
await client.deleteCollection({ name }).catch(() => {});
// embeddingFunction: null -> we always pass vectors ourselves, Chroma never embeds.
const collection = await client.createCollection({ name, embeddingFunction: null, metadata: { "hnsw:space": "cosine" } });

const { vectors, mode } = await embed([...docs, query]);
console.log(`embedding mode: ${mode}, dimension: ${vectors[0].length}`);

await collection.add({
  ids: docs.map((_, i) => `doc-${i}`),
  documents: docs,
  embeddings: vectors.slice(0, docs.length),
  metadatas: docs.map((_, i) => ({ source: `smoke-${i}` })),
});
console.log("count:", await collection.count());

const result = await collection.query({ queryEmbeddings: [vectors[docs.length]], nResults: 2 });
console.log(`query: "${query}"`);
result.ids[0].forEach((id, i) => console.log(`  ${i + 1}. ${id} (distance ${result.distances[0][i]?.toFixed(4)}): ${result.documents[0][i]}`));

await client.deleteCollection({ name });
