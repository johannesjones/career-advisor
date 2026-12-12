// An in-process Postgres (PGlite, with pgvector) that has every migration in supabase/migrations/ applied, in order.
// No server and no network. The stubs stand in for what a Supabase project already has before any migration runs.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";

const MIGRATIONS_DIR = "supabase/migrations";

const SUPABASE_STUBS = `
  create schema extensions;
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  grant usage on schema extensions to anon, authenticated, service_role;
`;

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

export async function migratedDatabase(): Promise<PGlite> {
  const db = await PGlite.create({ extensions: { vector } });
  await db.exec(SUPABASE_STUBS);
  for (const file of migrationFiles()) await db.exec(readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
  return db;
}

// Runs fn as another role (SET ROLE) and switches back to the superuser afterwards, also on errors.
export async function asRole<T>(db: PGlite, role: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
  }
}
