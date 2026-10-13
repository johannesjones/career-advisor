"use client"; // error boundaries must be client components
import { useEffect } from "react";
import { ErrorDetails } from "@/app/components/error-details";

export default function Error({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  return <ErrorDetails error={error} retry={retry} />;
}
