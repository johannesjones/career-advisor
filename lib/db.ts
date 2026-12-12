// Postgres connections (Supabase, see docs/SUPABASE_PLAN.md).
//   DATABASE_URL         the server: role career_app through the Supabase pooler in transaction mode (port 6543)
//   INGEST_DATABASE_URL  local scripts only (ingest, copy, checks): role postgres through the pooler in session mode (port 5432)
// TLS is always on and the server certificate is always verified, against DATABASE_CA_CERT if set, else Node's CAs.
import { readFileSync } from "node:fs";
import { Pool, type PoolConfig } from "pg";
import { requireEnv } from "@/lib/config";

export const EMBEDDING_DIMENSIONS = 1536;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// SSL options in the URL would replace the explicit `ssl` option below (pg merges the parsed URL over the config),
// and pg treats some sslmode values as "no verification". So they are removed and TLS is configured in code only.
const isSslParam = (name: string) => name.startsWith("ssl") || name === "uselibpqcompat";

export type PoolOptions = { max?: number; caCertPath?: string; readFile?: (path: string) => string };

// Never puts the URL (it holds the password) into an error message.
export function poolConfig(url: string, options: PoolOptions = {}): PoolConfig {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("The database URL is not a valid URL (expected postgresql://user:password@host:port/database).");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`The database URL must start with postgresql://, got "${parsed.protocol}//".`);
  }
  for (const name of [...parsed.searchParams.keys()]) if (isSslParam(name)) parsed.searchParams.delete(name);

  const { max = 3, caCertPath, readFile = (p: string) => readFileSync(p, "utf8") } = options;
  // A local Postgres (e.g. a local Supabase stack) has no certificate; every other host must present a valid one.
  const ssl = LOCAL_HOSTS.has(parsed.hostname) ? false : { rejectUnauthorized: true, ...(caCertPath ? { ca: readFile(caCertPath) } : {}) };
  return {
    connectionString: parsed.toString(),
    ssl,
    max,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    application_name: "career-advisor",
  };
}

const caCertPath = () => process.env.DATABASE_CA_CERT?.trim() || undefined;

// The server's pool, created on first use and kept on globalThis so Next.js dev reloads do not open new pools.
const shared = globalThis as typeof globalThis & { __careerPool?: Pool };

export function getPool(): Pool {
  shared.__careerPool ??= new Pool(poolConfig(requireEnv("DATABASE_URL"), { caCertPath: caCertPath() }));
  return shared.__careerPool;
}

// A pool for a local script; the caller ends it with pool.end().
export function createScriptPool(variable: "DATABASE_URL" | "INGEST_DATABASE_URL" = "INGEST_DATABASE_URL"): Pool {
  return new Pool(poolConfig(requireEnv(variable), { max: 1, caCertPath: caCertPath() }));
}

// pgvector's text form, e.g. "[0.1,-0.2,0.3]". Rejects vectors that the column would reject anyway, with a clearer message.
export function toVectorLiteral(vector: readonly number[], dimensions = EMBEDDING_DIMENSIONS): string {
  if (vector.length !== dimensions) throw new Error(`Expected a vector of ${dimensions} dimensions, got ${vector.length}.`);
  if (!vector.every(Number.isFinite)) throw new Error("A vector contains a value that is not a finite number.");
  return `[${vector.join(",")}]`;
}
