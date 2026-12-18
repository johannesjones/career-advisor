// Search in Postgres (rag.match_chunks, see supabase/migrations/…_rag.sql). Takes any client with a pg-style query(),
// so the app passes its pool, scripts pass theirs, and tests pass PGlite or a fake.
import { Document } from "@langchain/core/documents";
import { toVectorLiteral } from "@/lib/db";
import { KNOWLEDGE_BASE_UNREACHABLE } from "@/lib/contract";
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

// SQLSTATE classes that mean our query or data is wrong (data exception, integrity, syntax or access rule), i.e. a bug or
// a broken migration, not an unreachable database. Everything else from the driver (network and DNS errors, TLS,
// timeouts, a closed connection, login refused, too many connections, the pooler's own errors) means the store could
// not be used right now.
const OUR_FAULT = new Set(["22", "23", "42"]);

export function isUnreachable(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return !(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) && OUR_FAULT.has(code.slice(0, 2)));
}

// The message names no host, role or driver detail: it reaches the browser through the tool card. The driver's error
// stays attached as `cause` and is logged on the server (logUnreachable).
export const DATABASE_UNREACHABLE_MESSAGE = `${KNOWLEDGE_BASE_UNREACHABLE}: the database did not answer. Please try again in a minute.`;

export type DriverErrorDetails = { sqlstate?: string; code?: string; message: string };

// Passwords of the configured database URLs, raw and URL-decoded, so they can be removed from a log line.
function configuredPasswords(): string[] {
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  return ["DATABASE_URL", "INGEST_DATABASE_URL"].flatMap((name) => {
    let password = "";
    try {
      password = new URL(process.env[name] ?? "").password;
    } catch {
      return [];
    }
    return password ? [password, decode(password)] : [];
  });
}

// What the server log keeps of a driver error: the SQLSTATE (errors from Postgres or the pooler carry a severity), the
// code (SQLSTATE or Node's, e.g. ECONNREFUSED) and the message. Any URL in the message is cut, and so is any password
// of a configured database URL, so neither a password nor a connection string reaches the log.
export function driverErrorDetails(error: unknown, passwords: string[] = configuredPasswords()): DriverErrorDetails {
  const e = (error ?? {}) as { code?: unknown; severity?: unknown; message?: unknown; errors?: unknown };
  const code = typeof e.code === "string" ? e.code : undefined;
  const sqlstate = code && typeof e.severity === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
  // Node reports a refused connection to several addresses as an AggregateError with an empty message.
  const inner = Array.isArray(e.errors) ? e.errors.map((x) => (x as { message?: unknown })?.message).filter((m) => typeof m === "string" && m) : [];
  let message = typeof e.message === "string" && e.message ? e.message : inner.join("; ") || String(error);
  message = message.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url removed]");
  for (const password of passwords) if (password) message = message.split(password).join("[password removed]");
  return { ...(sqlstate ? { sqlstate } : {}), ...(code ? { code } : {}), message };
}

export function logUnreachable(
  error: unknown,
  log: (line: string) => void = (line) => console.error(line),
  event: "knowledge_base_unreachable" | "conversation_store_unreachable" | "rate_limit_unreachable" = "knowledge_base_unreachable",
): void {
  log(JSON.stringify({ event, store: "postgres", ...driverErrorDetails(error) }));
}

export async function searchByVector(db: Queryable, vector: readonly number[], k: number, filter?: MetadataFilter): Promise<SearchResult[]> {
  const params = [toVectorLiteral(vector), k, toFilterJson(filter)];
  let rows: unknown[];
  try {
    ({ rows } = await db.query(MATCH_CHUNKS_SQL, params));
  } catch (error) {
    if (!isUnreachable(error)) throw error;
    logUnreachable(error);
    throw new Error(DATABASE_UNREACHABLE_MESSAGE, { cause: error });
  }
  return (rows as MatchRow[]).map(toSearchResult);
}
