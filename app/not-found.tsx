import Link from "next/link";
import { connection } from "next/server";

// Rendered per request like the start page, so its scripts get the CSP nonce (see app/page.tsx).
export const instant = false;

export default async function NotFound() {
  await connection();
  return (
    <main className="mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-lg font-semibold">Page not found</h1>
      <Link href="/" className="text-blue-700 underline hover:text-blue-900 dark:text-blue-400">
        Back to the Career Advisor
      </Link>
    </main>
  );
}
