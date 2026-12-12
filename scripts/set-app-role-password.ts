// Sets the password of the server's database role career_app (docs/SUPABASE_PLAN.md, step 1).
//   npm run db:set-app-password
// Run it yourself in a terminal: it reads the new password from the keyboard without echoing it, twice.
// It connects with INGEST_DATABASE_URL (role postgres) from .env.local and sends only a SCRAM verifier computed here,
// so the password is never sent to the database, never logged and never printed.
import { checkPassword, scramSha256Verifier, VERIFIER_PATTERN } from "@/lib/security/scram";
import { createScriptPool } from "@/lib/db";

const ROLE = "career_app";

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

async function main() {
  const password = await askHidden(`New password for ${ROLE}: `);
  const problem = checkPassword(password);
  if (problem) throw new Error(problem);
  if ((await askHidden("Repeat it: ")) !== password) throw new Error("The two entries differ. Nothing was changed.");

  const verifier = scramSha256Verifier(password);
  // ALTER ROLE takes no bind parameters; the verifier is base64 and fixed punctuation only, checked before use.
  if (!VERIFIER_PATTERN.test(verifier)) throw new Error("Unexpected verifier format. Nothing was changed.");

  const pool = createScriptPool("INGEST_DATABASE_URL");
  try {
    const { rows } = await pool.query<{ rolcanlogin: boolean; rolbypassrls: boolean; rolsuper: boolean }>(
      "select rolcanlogin, rolbypassrls, rolsuper from pg_roles where rolname = $1",
      [ROLE],
    );
    if (rows.length === 0) throw new Error(`Role ${ROLE} does not exist. Run "npx supabase db push" first.`);
    if (!rows[0].rolcanlogin || rows[0].rolbypassrls || rows[0].rolsuper) {
      throw new Error(`Role ${ROLE} must have LOGIN and neither BYPASSRLS nor SUPERUSER. Nothing was changed.`);
    }
    await pool.query(`alter role ${ROLE} with password '${verifier}'`);
    console.log(`Password set for ${ROLE}. Now put it into DATABASE_URL in .env.local (see .env.example).`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  // pg errors carry no connection string; still, print only the message.
  console.error(error instanceof Error ? error.message : "Failed.");
  process.exit(1);
});
