// Node.js runtime only (imported by instrumentation.ts when NEXT_RUNTIME is "nodejs"): process.exit does not exist on edge.
import { assertServerConfig } from "@/lib/security/server-config";

export function exitIfMisconfigured(env: Record<string, string | undefined> = process.env): void {
  try {
    assertServerConfig(env);
  } catch (error) {
    console.error(`The server does not start. ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
