"use client";
// Shows what went wrong in the browser, so a client-side crash can be diagnosed instead of a generic error page.
export function ErrorDetails({ error, retry }: { error: Error & { digest?: string }; retry?: () => void }) {
  const stack = (error.stack ?? "").split("\n").slice(0, 6).join("\n");
  return (
    <div className="mx-auto max-w-2xl space-y-3 p-6 font-sans">
      <h1 className="text-lg font-semibold">The page crashed</h1>
      <p className="text-sm">Please send this message to the developer. Reloading the page starts a new conversation.</p>
      <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded bg-zinc-100 p-3 font-mono text-xs text-zinc-900">
        {`${error.name}: ${error.message}${error.digest ? `\ndigest: ${error.digest}` : ""}\n\n${stack}\n\nbrowser: ${typeof navigator === "undefined" ? "?" : navigator.userAgent}\nurl: ${typeof location === "undefined" ? "?" : location.href}`}
      </pre>
      <div className="flex gap-2">
        {retry ? (
          <button type="button" onClick={() => retry()} className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm">
            Try again
          </button>
        ) : null}
        <button type="button" onClick={() => location.reload()} className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm">
          Reload page
        </button>
      </div>
    </div>
  );
}
