// Ingest the WEF Future of Jobs Report 2025 into Chroma.
//   npm run chroma                       (in a second terminal, exactly one server)
//   npm run ingest -- --dry-run          (load + split only, print stats and sample chunks)
//   npm run ingest -- --reset            (drop the collection first, then ingest everything)
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { getDocumentProxy, extractText } from "unpdf";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { Document } from "@langchain/core/documents";
import { config } from "@/lib/config";
import { addDocuments, countDocuments, deleteCollection, type ChunkMetadata } from "@/lib/rag/vectorstore";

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

function cleanPageText(text: string): string {
  return text
    .replace(/Future of Jobs Report 2025\s*January 2025(Future of Jobs Report 2025)?/g, "") // glued running header
    .replace(/\s*Future of Jobs Report 2025\s*\|?\s*\d{1,3}\s*$/, "") // running footer with page number
    .replace(/\b[A-Z](?: [A-Z]){2,}\b/g, (m) => m.replace(/ /g, "")) // "F I G U R E" -> "FIGURE"
    .replace(/(\w)-\n(\w)/g, "$1-$2") // compound words broken across lines
    .replace(/[ \t]+/g, " ")
    .trim();
}

function assertSingleChromaServer(): void {
  let pids: string[] = [];
  try {
    pids = execFileSync("lsof", ["-nP", `-iTCP:${config.chroma.port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
  } catch {
    // lsof exits with 1 when nothing is listening
  }
  const unique = [...new Set(pids)];
  if (unique.length !== 1) {
    throw new Error(
      `Expected exactly one process listening on port ${config.chroma.port}, found ${unique.length} (${unique.join(", ") || "none"}). ` +
        `Start one server with "npm run chroma" or stop the extra ones.`,
    );
  }
}

async function loadChunks(): Promise<{ docs: Document<ChunkMetadata>[]; ids: string[]; pages: number }> {
  const pdf = await getDocumentProxy(new Uint8Array(await readFile(PDF_PATH)));
  const { text: pageTexts } = await extractText(pdf, { mergePages: false });
  const splitter = new RecursiveCharacterTextSplitter({ chunkSize: CHUNK_SIZE, chunkOverlap: CHUNK_OVERLAP });
  const source = path.basename(PDF_PATH);

  const docs: Document<ChunkMetadata>[] = [];
  const ids: string[] = [];
  for (let page = FIRST_PAGE; page <= Math.min(LAST_PAGE, pageTexts.length); page++) {
    const raw = pageTexts[page - 1];
    const text = cleanPageText(raw);
    if (text.length < 50) continue;
    const sec = sectionForPage(page);
    const profile = profileForPage(raw);
    const metadata: ChunkMetadata = { source, report: REPORT, year: YEAR, page, section: sec?.section, subsection: sec?.subsection, profile };
    // Short context header so chunks without the economy/section name in their text still match such queries.
    const header = `[${REPORT}, p. ${page} | ${sec?.subsection ?? sec?.section ?? ""}${profile ? ` | Profile: ${profile}` : ""}]`;

    const chunks = await splitter.splitText(text);
    chunks.forEach((chunk, i) => {
      docs.push(new Document({ pageContent: `${header}\n${chunk}`, metadata }));
      ids.push(`wef-fojr-2025-p${page}-c${i}`);
    });
  }
  return { docs, ids, pages: pageTexts.length };
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const reset = process.argv.includes("--reset");

  const { docs, ids, pages } = await loadChunks();
  const lengths = docs.map((d) => d.pageContent.length);
  const profiles = new Set(docs.map((d) => d.metadata.profile).filter(Boolean));
  console.log(`PDF pages: ${pages}, ingested pages: ${FIRST_PAGE}-${LAST_PAGE}, chunks: ${docs.length}`);
  console.log(`chunk length: min ${Math.min(...lengths)}, avg ${Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length)}, max ${Math.max(...lengths)}`);
  console.log(`profiles detected: ${profiles.size}`);

  if (dryRun) {
    const samplePages = [6, 33, 140];
    for (const p of samplePages) {
      const i = docs.findIndex((d) => d.metadata.page === p);
      if (i === -1) continue;
      console.log(`\n=== ${ids[i]} ${JSON.stringify(docs[i].metadata)} ===\n${docs[i].pageContent}`);
      if (docs[i + 1]?.metadata.page === p) console.log(`\n--- next chunk ${ids[i + 1]} (overlap check) ---\n${docs[i + 1].pageContent}`);
    }
    return;
  }

  assertSingleChromaServer();
  if (reset) await deleteCollection();
  await addDocuments(docs, ids, {
    onProgress: (done, total) => console.log(`embedded and stored ${done}/${total}`),
  });
  const stored = await countDocuments();
  console.log(`Done. Chunks prepared: ${docs.length}, collection "${config.collectionName}" count: ${stored}.`);
  if (stored !== docs.length) throw new Error("Collection count does not match the number of chunks.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
