// SCRAM-SHA-256 password verifier in the form Postgres stores (RFC 5802 / RFC 7677), computed locally.
// `ALTER ROLE … PASSWORD '<verifier>'` stores it as is, so the password itself never reaches the database or its logs.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

export const SCRAM_ITERATIONS = 4096; // Postgres' default (scram_iterations)

// Passwords go into a connection URL, so only characters that never need percent-encoding are allowed.
// Postgres runs SASLprep on the password; for these ASCII characters it changes nothing, so the verifier matches.
export const PASSWORD_PATTERN = /^[A-Za-z0-9._~-]+$/;
export const MIN_PASSWORD_LENGTH = 24;

export const VERIFIER_PATTERN = /^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*:[A-Za-z0-9+/]+=*$/;

export function checkPassword(password: string): string | undefined {
  if (password.length < MIN_PASSWORD_LENGTH) return `The password must have at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (!PASSWORD_PATTERN.test(password)) return "Use only letters, digits and . _ ~ - (they need no encoding in the connection URL).";
  return undefined;
}

export function scramSha256Verifier(password: string, salt: Buffer = randomBytes(16), iterations = SCRAM_ITERATIONS): string {
  const saltedPassword = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", saltedPassword).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", saltedPassword).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}
