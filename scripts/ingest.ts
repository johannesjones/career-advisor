// Ingest the WEF Future of Jobs Report 2025 into Postgres (rag.*, docs/SUPABASE_PLAN.md step 4).
//   npm run ingest -- --dry-run   (free: load and split the PDF, print stats and sample chunks, and compare ids, text and
//                                  metadata with the active version in the database; reads as career_app, writes nothing)
//   npm run ingest                (paid, about half a cent: embeds every chunk, then writes them as a new version in one
//                                  transaction as role postgres (INGEST_DATABASE_URL) and switches to it atomically; the
//                                  previous version is deleted in the same transaction)
// The embeddings are made before the first write, so a failed embedding call writes nothing.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { getDocumentProxy, extractText } from "unpdf";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { Document } from "@langchain/core/documents";
import { config } from "@/lib/config";
import { createScriptPool } from "@/lib/db";
import { getEmbeddings } from "@/lib/llm";
import { compareChunks, readActiveVersion, writeVersion, type ChunkComparison, type DocumentInfo, type PlannedChunk } from "@/lib/rag/ingest-store";
import type { ChunkMetadata } from "@/lib/rag/vectorstore";

const PDF_PATH = "data/raw/WEF_Future_of_Jobs_Report_2025.pdf";
const REPORT = "Future of Jobs Report 2025";
const YEAR = 2025;
const CHUNK_SIZE = 1000;
const CHUNK_OVERLAP = 200;
// Pages 1-3: cover, copyright, contents. Pages 222+: lists of contributors and partner companies.
const FIRST_PAGE = 4;
const LAST_PAGE = 221;

// Start pages taken from the table of contents (PDF page 3); printed page numbers equal PDF pages.
const SECTIONS: { start: number; section: string; subsection?: string }[] = [
  { start: 4, section: "Preface" },
  { start: 5, section: "Key findings" },
  { start: 7, section: "Part I: The Future of Jobs 2025" },
  { start: 8, section: "Introduction: The global labour market landscape in 2025" },
  { start: 10, section: "1 Drivers of labour-market transformation", subsection: "1.1 Expected impact of macrotrends on business transformation" },
  { start: 18, section: "2 Jobs outlook", subsection: "2.1 Total job growth and loss" },
  { start: 25, section: "2 Jobs outlook", subsection: "2.2 Expected impact of macrotrends on employment" },
  { start: 32, section: "3 Skills outlook", subsection: "3.1 Expected disruptions to skills" },
  { start: 43, section: "3 Skills outlook", subsection: "3.2 Drivers of skill disruption" },
  { start: 45, section: "3 Skills outlook", subsection: "3.3 Reskilling and upskilling strategies" },
  { start: 49, section: "4 Workforce strategies", subsection: "4.1 Barriers to transformation" },
  { start: 52, section: "4 Workforce strategies", subsection: "4.2 Improving talent availability" },
  { start: 65, section: "5 Region, economy and industry insights", subsection: "5.1 Region and economy insights" },
  { start: 81, section: "5 Region, economy and industry insights", subsection: "5.2 Industry insights" },
  { start: 94, section: "Conclusions" },
  { start: 95, section: "Endnotes" },
  { start: 97, section: "Appendix: Report Methodology" },
  { start: 108, section: "User Guide: Economy, Region and Industry Profiles" },
];

function sectionForPage(page: number) {
  return SECTIONS.filter((s) => s.start <= page).at(-1);
}

// Profile pages end with e.g. "1 / 2Economy Profile\nGermany".
function profileForPage(text: string): string | undefined {
  return text.match(/(?:Economy|Industry|Region) Profile\n([^\n]+)/)?.[1].trim();
}

// On profile pages a value line ("21% Global 22%") comes BEFORE its label ("Labour-market churn"),
// verified on all 110 profile pages. Rewrite each pair into one explicit line:
// "Labour-market churn: 21% (global 22%)". Lines that do not match are left unchanged and counted.
const PROFILE_VALUE = /^(-?\d+%?) Global (-?\d+%?)$/;
const PROFILE_TITLES = new Set(["Labour-market churn", "Skill disruption", "Organizations with DEI priorities", "AI exposure"]);
const PROFILE_BLOCK_END = /^(Human-machine frontier|AI Strategy|Trend outlook)$|Profile/;
const MAX_LABEL_LINES = 3;

function restructureProfileValues(raw: string): { text: string; rewritten: number; unchanged: number } {
  const lines = raw.split("\n").map((l) => l.trim());
  const out: string[] = [];
  let rewritten = 0;
  let unchanged = 0;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(PROFILE_VALUE);
    if (!match) {
      if (lines[i].includes("Global")) unchanged++; // column headers such as "Economy Global"
      out.push(lines[i]);
      continue;
    }
    const label: string[] = [];
    for (let j = i + 1; j < lines.length && label.length < MAX_LABEL_LINES; j++) {
      if (PROFILE_VALUE.test(lines[j]) || PROFILE_BLOCK_END.test(lines[j])) break;
      label.push(lines[j]);
      if (PROFILE_TITLES.has(lines[j])) break; // the subtitle line after a title stays as is
    }
    if (label.length === 0) {
      unchanged++;
      out.push(lines[i]);
      continue;
    }
    out.push(`${label.join(" ")}: ${match[1]} (global ${match[2]})`);
    rewritten++;
    i += label.length;
  }
  return { text: out.join("\n"), rewritten, unchanged };
}

function cleanPageText(text: string): string {
  return text
    .replace(/Future of Jobs Report 2025\s*January 2025(Future of Jobs Report 2025)?/g, "") // glued running header
    .replace(/\s*Future of Jobs Report 2025\s*\|?\s*\d{1,3}\s*$/, "") // running footer with page number
    .replace(/\b[A-Z](?: [A-Z]){2,}\b/g, (m) => m.replace(/ /g, "")) // "F I G U R E" -> "FIGURE"
    .replace(/(\w)-\n(\w)/g, "$1-$2") // compound words broken across lines
    .replace(/[ \t]+/g, " ")
    .trim();
}

type IngestStats = { profileValuesRewritten: number; profileLinesUnchanged: number };

async function loadChunks(): Promise<{ docs: Document<ChunkMetadata>[]; ids: string[]; pages: number; stats: IngestStats }> {
  const pdf = await getDocumentProxy(new Uint8Array(await readFile(PDF_PATH)));
  const { text: pageTexts } = await extractText(pdf, { mergePages: false });
  const splitter = new RecursiveCharacterTextSplitter({ chunkSize: CHUNK_SIZE, chunkOverlap: CHUNK_OVERLAP });
  const source = path.basename(PDF_PATH);

  const docs: Document<ChunkMetadata>[] = [];
  const ids: string[] = [];
  const stats: IngestStats = { profileValuesRewritten: 0, profileLinesUnchanged: 0 };
  for (let page = FIRST_PAGE; page <= Math.min(LAST_PAGE, pageTexts.length); page++) {
    const raw = pageTexts[page - 1];
    const profile = profileForPage(raw);
    let pageText = raw;
    if (profile) {
      const restructured = restructureProfileValues(raw);
      pageText = restructured.text;
      stats.profileValuesRewritten += restructured.rewritten;
      stats.profileLinesUnchanged += restructured.unchanged;
    }
    const text = cleanPageText(pageText);
    if (text.length < 50) continue;
    const sec = sectionForPage(page);
    const metadata: ChunkMetadata = { source, report: REPORT, year: YEAR, page, section: sec?.section, subsection: sec?.subsection, profile };
    // Short context header so chunks without the economy/section name in their text still match such queries.
    const header = `[${REPORT}, p. ${page} | ${sec?.subsection ?? sec?.section ?? ""}${profile ? ` | Profile: ${profile}` : ""}]`;

    const chunks = await splitter.splitText(text);
    chunks.forEach((chunk, i) => {
      docs.push(new Document({ pageContent: `${header}\n${chunk}`, metadata }));
      ids.push(`wef-fojr-2025-p${page}-c${i}`);
    });
  }
  return { docs, ids, pages: pageTexts.length, stats };
}

const EMBED_BATCH = 100;

function describeComparison(c: ChunkComparison): string {
  const list = (ids: string[]) => (ids.length > 5 ? `${ids.slice(0, 5).join(", ")} …` : ids.join(", "));
  const parts = [`${c.identical} identical`];
  if (c.changed.length) parts.push(`${c.changed.length} changed (${list(c.changed.map((x) => `${x.id}: ${x.fields.join("+")}`))})`);
  if (c.missing.length) parts.push(`${c.missing.length} new (${list(c.missing)})`);
  if (c.extra.length) parts.push(`${c.extra.length} no longer produced (${list(c.extra)})`);
  return parts.join(", ");
}

const isUnchanged = (c: ChunkComparison) => c.changed.length === 0 && c.missing.length === 0 && c.extra.length === 0;

async function main() {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean", default: false } } });

  const { docs, ids, pages, stats } = await loadChunks();
  const lengths = docs.map((d) => d.pageContent.length);
  const profiles = new Set(docs.map((d) => d.metadata.profile).filter(Boolean));
  console.log(`PDF pages: ${pages}, ingested pages: ${FIRST_PAGE}-${LAST_PAGE}, chunks: ${docs.length}`);
  console.log(`chunk length: min ${Math.min(...lengths)}, avg ${Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length)}, max ${Math.max(...lengths)}`);
  console.log(`profiles detected: ${profiles.size}`);
  console.log(
    `profile value lines rewritten: ${stats.profileValuesRewritten}, profile lines with "Global" left unchanged (no match): ${stats.profileLinesUnchanged}`,
  );

  const planned: PlannedChunk[] = docs.map((d, i) => ({ id: ids[i], content: d.pageContent, metadata: d.metadata }));
  const info: DocumentInfo = {
    sourceFile: path.basename(PDF_PATH),
    report: REPORT,
    year: YEAR,
    checksumSha256: createHash("sha256").update(await readFile(PDF_PATH)).digest("hex"),
    embeddingModel: config.embeddingModel,
    note: "ingested from the PDF by scripts/ingest.ts",
  };
  console.log(`source: ${info.sourceFile}, SHA-256 ${info.checksumSha256}, embedding model ${info.embeddingModel}`);

  if (values["dry-run"]) {
    const samplePages = [6, 33, 140];
    for (const p of samplePages) {
      const i = docs.findIndex((d) => d.metadata.page === p);
      if (i === -1) continue;
      console.log(`\n=== ${ids[i]} ${JSON.stringify(docs[i].metadata)} ===\n${docs[i].pageContent}`);
      if (docs[i + 1]?.metadata.page === p) console.log(`\n--- next chunk ${ids[i + 1]} (overlap check) ---\n${docs[i + 1].pageContent}`);
    }
    // career_app can only read rag.*, so the dry run cannot write even by mistake.
    const pool = createScriptPool("DATABASE_URL");
    try {
      const active = await readActiveVersion(pool, info.sourceFile);
      console.log("\n=== against the database ===");
      if (!active) {
        console.log(`No active version of ${info.sourceFile} in rag.source_documents; an ingest would write version 1.`);
        return;
      }
      const d = active.document;
      console.log(`active version ${d.version} (id ${d.id}): ${d.chunkCount} chunks, embedding model ${d.embeddingModel}, SHA-256 ${d.checksumSha256}`);
      const docDiffs = [
        d.report !== info.report && `report "${d.report}" -> "${info.report}"`,
        d.year !== info.year && `year ${d.year} -> ${info.year}`,
        d.checksumSha256 !== info.checksumSha256 && "the PDF's SHA-256 differs from the stored one",
        d.embeddingModel !== info.embeddingModel && `embedding model ${d.embeddingModel} -> ${info.embeddingModel} (stored vectors would not match new query embeddings until a re-ingest)`,
      ].filter(Boolean);
      const comparison = compareChunks(planned, active.chunks);
      console.log(`document: ${docDiffs.length ? docDiffs.join("; ") : "identical (report, year, checksum, embedding model)"}`);
      console.log(`chunks (ids, text, page, section, subsection, profile): ${describeComparison(comparison)}`);
      console.log(
        isUnchanged(comparison) && docDiffs.length === 0
          ? `Dry run: an ingest would write version ${d.version + 1} with the same ${planned.length} chunks and new embeddings. Nothing was written.`
          : `Dry run: an ingest would write version ${d.version + 1} with the differences above. Nothing was written.`,
      );
    } finally {
      await pool.end();
    }
    return;
  }

  // Both settings are checked before the paid part; no connection is opened yet.
  const embeddings = getEmbeddings();
  const pool = createScriptPool("INGEST_DATABASE_URL");
  try {
    // Paid: every chunk is embedded before anything is written.
    const vectors: number[][] = [];
    for (let start = 0; start < planned.length; start += EMBED_BATCH) {
      vectors.push(...(await embeddings.embedDocuments(planned.slice(start, start + EMBED_BATCH).map((c) => c.content))));
      console.log(`embedded ${Math.min(start + EMBED_BATCH, planned.length)}/${planned.length}`);
    }

    const client = await pool.connect();
    let result;
    try {
      result = await writeVersion(client, info, planned, vectors, { onProgress: (done, total) => process.stdout.write(`\r  inserted ${done}/${total}`) });
      process.stdout.write("\n");
    } finally {
      client.release();
    }
    console.log(
      `Activated version ${result.version} (id ${result.documentId})${result.previousVersion ? `, replacing version ${result.previousVersion}` : ""}; deleted document rows: ${result.deletedDocumentIds.join(", ") || "none"}.`,
    );

    // Read back after the commit: ids, text and metadata, and every vector at float32 (pgvector stores float4).
    const active = await readActiveVersion(pool, info.sourceFile);
    if (!active || active.document.id !== result.documentId) throw new Error("The new version is not the active one after the commit.");
    const comparison = compareChunks(planned, active.chunks);
    const { rows } = await pool.query<{ chunk_id: string; embedding: string }>("select chunk_id, embedding::text as embedding from rag.chunks where document_id = $1", [result.documentId]);
    const expected = new Map(planned.map((c, i) => [c.id, vectors[i]]));
    const vectorMismatches = rows.filter((r) => {
      const stored = r.embedding.slice(1, -1).split(",").map(Number);
      const v = expected.get(r.chunk_id);
      return !v || stored.length !== v.length || stored.some((x, i) => Math.fround(x) !== Math.fround(v[i]));
    }).length;
    console.log(`Read back: ${active.document.chunkCount} chunks; ${describeComparison(comparison)}; vectors differing: ${vectorMismatches}`);
    if (!isUnchanged(comparison) || vectorMismatches || active.document.chunkCount !== planned.length) throw new Error("The read-back check failed (see above).");
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
