"use client"; // replaces the root layout when it fails, so it renders its own <html> and <body>
import { useEffect } from "react";
import { ErrorDetails } from "@/app/components/error-details";
import "./globals.css";

export default function GlobalError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <html lang="en">
      <body>
        <ErrorDetails error={error} retry={retry} />
      </body>
    </html>
  );
}
