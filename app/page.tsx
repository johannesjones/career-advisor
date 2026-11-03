import { connection } from "next/server";
import { Chat } from "@/app/components/chat";

// Rendered per request so Next.js can put the CSP nonce from proxy.ts on every script. A prerendered shell (static or
// partial prerendering) has its scripts baked in at build time without a nonce, and the CSP would block them.
export const instant = false;

export default async function Home() {
  await connection();
  return <Chat />;
}
