import { test } from "node:test";
import assert from "node:assert/strict";
import { appUrlFromIngestUrl, generatePassword, hasEnvValue, setEnvValue } from "@/lib/db-credentials";
import { checkPassword } from "@/lib/security/scram";

const REF = "abcdefghijklmnopqrst";
const INGEST = `postgresql://postgres.${REF}:db-Pass_word1234@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`;

test("generatePassword makes 32 URL-safe characters that pass the password check, different each time", () => {
  const a = generatePassword();
  assert.equal(a.length, 32);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
  assert.equal(checkPassword(a), undefined);
  assert.notEqual(a, generatePassword());
});

test("appUrlFromIngestUrl gives career_app on the same pooler host in transaction mode", () => {
  assert.equal(
    appUrlFromIngestUrl(INGEST, "app-Pass_word1234567890123456789"),
    `postgresql://career_app.${REF}:app-Pass_word1234567890123456789@aws-0-eu-central-1.pooler.supabase.com:6543/postgres`,
  );
  // Query parameters (e.g. sslmode) of the ingest URL are not carried over.
  assert.doesNotMatch(appUrlFromIngestUrl(`${INGEST}?sslmode=require`, "x".repeat(32)), /\?/);
});

test("appUrlFromIngestUrl refuses URLs that are not the Supabase pooler, without echoing them", () => {
  const direct = `postgresql://postgres:s3cret@db.${REF}.supabase.co:5432/postgres`;
  assert.throws(() => appUrlFromIngestUrl(direct, "x"), (e: Error) => /pooler host/.test(e.message) && !e.message.includes("s3cret"));
  const wrongUser = `postgresql://someone:s3cret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`;
  assert.throws(() => appUrlFromIngestUrl(wrongUser, "x"), (e: Error) => /postgres\.<project-ref>/.test(e.message) && !e.message.includes("s3cret"));
  assert.throws(() => appUrlFromIngestUrl("s3cret nonsense", "x"), (e: Error) => !e.message.includes("s3cret"));
});

test("setEnvValue fills an empty line, appends a missing one and never overwrites a value", () => {
  assert.equal(setEnvValue("A=1\nDATABASE_URL=\nB=2\n", "DATABASE_URL", "x"), "A=1\nDATABASE_URL=x\nB=2\n");
  assert.equal(setEnvValue("A=1\n", "DATABASE_URL", "x"), "A=1\nDATABASE_URL=x\n");
  assert.equal(setEnvValue("A=1", "DATABASE_URL", "x"), "A=1\nDATABASE_URL=x\n");
  assert.equal(setEnvValue("", "DATABASE_URL", "x"), "DATABASE_URL=x\n");
  // INGEST_DATABASE_URL must not be mistaken for DATABASE_URL.
  assert.equal(setEnvValue("INGEST_DATABASE_URL=y\n", "DATABASE_URL", "x"), "INGEST_DATABASE_URL=y\nDATABASE_URL=x\n");
  assert.throws(() => setEnvValue("DATABASE_URL=old\n", "DATABASE_URL", "x"), (e: Error) => /already has a value/.test(e.message) && !e.message.includes("old"));
});

test("hasEnvValue ignores empty lines and other keys", () => {
  assert.equal(hasEnvValue("DATABASE_URL=\n", "DATABASE_URL"), false);
  assert.equal(hasEnvValue("INGEST_DATABASE_URL=y\n", "DATABASE_URL"), false);
  assert.equal(hasEnvValue("DATABASE_URL=postgresql://x\n", "DATABASE_URL"), true);
});
