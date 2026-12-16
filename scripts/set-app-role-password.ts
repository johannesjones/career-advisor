// Sets the password of the server's database role career_app (docs/SUPABASE_PLAN.md, step 1). Two ways:
//   npm run db:set-app-password                 you type the new password (twice, not echoed); then you put it into
//                                               DATABASE_URL in .env.local yourself
//   npm run db:set-app-password -- --generate   a random 32-character password is generated, set, and written into
//                                               DATABASE_URL in .env.local (derived from INGEST_DATABASE_URL); it is
//                                               never shown, and nobody needs to know it
// Both connect with INGEST_DATABASE_URL (role postgres) from .env.local and send only a SCRAM verifier computed here,
// so the password is never sent to the database, never logged and never printed.
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { checkPassword, scramSha256Verifier, VERIFIER_PATTERN } from "@/lib/security/scram";
import { createScriptPool } from "@/lib/db";
import { appUrlFromIngestUrl, generatePassword, hasEnvValue, setEnvValue } from "@/lib/db-credentials";

const ROLE = "career_app";
const ENV_FILE = ".env.local";

function askHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return Promise.reject(new Error("Run this in a terminal: it reads the password from the keyboard."));
  process.stdout.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  let value = "";
  return new Promise((resolve, reject) => {
    const done = (error?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new Error("Cancelled."));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

// Replaces the env file in one step (write a temporary file, then rename) and keeps it readable by its owner only.
function writeEnvFile(content: string) {
  const tmp = `${ENV_FILE}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, ENV_FILE);
}

async function setRolePassword(password: string) {
  const verifier = scramSha256Verifier(password);
  // ALTER ROLE takes no bind parameters; the verifier is base64 and fixed punctuation only, checked before use.
  if (!VERIFIER_PATTERN.test(verifier)) throw new Error("Unexpected verifier format. Nothing was changed.");

  const pool = createScriptPool("INGEST_DATABASE_URL");
  try {
    const { rows } = await pool.query<{ rolcanlogin: boolean; rolbypassrls: boolean; rolsuper: boolean }>(
      "select rolcanlogin, rolbypassrls, rolsuper from pg_roles where rolname = $1",
      [ROLE],
    );
    if (rows.length === 0) throw new Error(`Role ${ROLE} does not exist. Run "npx supabase@3.4.0 db push --remote" first.`);
    if (!rows[0].rolcanlogin || rows[0].rolbypassrls || rows[0].rolsuper) {
      throw new Error(`Role ${ROLE} must have LOGIN and neither BYPASSRLS nor SUPERUSER. Nothing was changed.`);
    }
    await pool.query(`alter role ${ROLE} with password '${verifier}'`);
  } finally {
    await pool.end();
  }
}

async function typed() {
  const password = await askHidden(`New password for ${ROLE}: `);
  const problem = checkPassword(password);
  if (problem) throw new Error(problem);
  if ((await askHidden("Repeat it: ")) !== password) throw new Error("The two entries differ. Nothing was changed.");
  await setRolePassword(password);
  console.log(`Password set for ${ROLE}. Now put it into DATABASE_URL in ${ENV_FILE} (see .env.example).`);
}

async function generated() {
  // Every check that can fail runs before the password is changed, so a refusal leaves the database as it was.
  const envText = readFileSync(ENV_FILE, "utf8");
  if (hasEnvValue(envText, "DATABASE_URL") || process.env.DATABASE_URL?.trim()) {
    throw new Error(`DATABASE_URL is already set in ${ENV_FILE}. Remove that line first to generate a new password. Nothing was changed.`);
  }
  const ingestUrl = process.env.INGEST_DATABASE_URL?.trim();
  if (!ingestUrl) throw new Error(`INGEST_DATABASE_URL is missing in ${ENV_FILE}. Nothing was changed.`);
  const password = generatePassword();
  const updated = setEnvValue(envText, "DATABASE_URL", appUrlFromIngestUrl(ingestUrl, password, ROLE));
  const mode = statSync(ENV_FILE).mode & 0o777;

  await setRolePassword(password);
  try {
    writeEnvFile(updated);
  } catch {
    throw new Error(`The new password was set, but ${ENV_FILE} could not be written. Run the command again to generate another one.`);
  }
  const note = mode & 0o077 ? ` (${ENV_FILE} is now readable by you only; it was ${mode.toString(8)})` : "";
  console.log(`A new password was generated and set for ${ROLE}, and DATABASE_URL was written to ${ENV_FILE}${note}. The password is not shown.`);
}

async function main() {
  await (process.argv.includes("--generate") ? generated() : typed());
}

main().catch((error) => {
  // pg errors carry no connection string; still, print only the message.
  console.error(error instanceof Error ? error.message : "Failed.");
  process.exit(1);
});
