// Runs once when a Next.js server instance starts, before it handles any request
// (node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/instrumentation.md). Next.js only logs an
// error thrown here and keeps listening (every request then fails with 500), so on the Node.js runtime the server exits
// instead: it does not start while LangSmith tracing is on or RATE_LIMIT_SECRET is missing (lib/security/server-config.ts).
// Elsewhere (edge, tests) it throws.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { exitIfMisconfigured } = await import("@/lib/security/server-config-node");
    exitIfMisconfigured();
  } else {
    const { assertServerConfig } = await import("@/lib/security/server-config");
    assertServerConfig();
  }
}
