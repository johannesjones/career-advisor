// Helpers for `npm run db:set-app-password -- --generate`: a random password for career_app, the server's DATABASE_URL
// derived from INGEST_DATABASE_URL, and writing it into .env.local. Nothing here logs or returns a password in an error.
import { randomBytes } from "node:crypto";
import { checkPassword } from "@/lib/security/scram";

const POOLER_HOST = /\.pooler\.supabase\.com$/;
const POOLER_USER = /^postgres\.([a-z0-9]{20})$/;
const TRANSACTION_MODE_PORT = "6543";

// 32 characters of base64url: letters, digits, - and _, so the URL needs no encoding.
export function generatePassword(): string {
  const password = randomBytes(24).toString("base64url");
  if (checkPassword(password)) throw new Error("Generated password failed the password check.");
  return password;
}

// INGEST_DATABASE_URL is postgres.<ref> through the pooler in session mode (5432). The server uses the same pooler
// host in transaction mode (6543) as career_app.<ref>.
export function appUrlFromIngestUrl(ingestUrl: string, password: string, role = "career_app"): string {
  let url: URL;
  try {
    url = new URL(ingestUrl);
  } catch {
    throw new Error("INGEST_DATABASE_URL is not a valid URL.");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") throw new Error("INGEST_DATABASE_URL must start with postgresql://.");
  if (!POOLER_HOST.test(url.hostname)) {
    throw new Error("INGEST_DATABASE_URL must use the Supabase pooler host (…pooler.supabase.com), as shown under Connect → Session pooler.");
  }
  const ref = decodeURIComponent(url.username).match(POOLER_USER)?.[1];
  if (!ref) throw new Error("INGEST_DATABASE_URL must use the user postgres.<project-ref>, as shown under Connect → Session pooler.");
  const app = new URL(`postgresql://${url.hostname}:${TRANSACTION_MODE_PORT}${url.pathname || "/postgres"}`);
  app.username = `${role}.${ref}`;
  app.password = password;
  return app.toString();
}

// Sets KEY=value in a dotenv file's text: fills an empty `KEY=` line or appends one. Refuses to overwrite a value,
// so a working DATABASE_URL is never replaced by accident.
export function setEnvValue(content: string, key: string, value: string): string {
  const line = new RegExp(`^${key}=(.*)$`, "m");
  const existing = content.match(line);
  if (existing && existing[1].trim() !== "") throw new Error(`${key} already has a value in the env file. Remove that line first to generate a new one.`);
  if (existing) return content.replace(line, `${key}=${value}`);
  return `${content}${content === "" || content.endsWith("\n") ? "" : "\n"}${key}=${value}\n`;
}

export function hasEnvValue(content: string, key: string): boolean {
  const existing = content.match(new RegExp(`^${key}=(.*)$`, "m"));
  return Boolean(existing && existing[1].trim() !== "");
}
