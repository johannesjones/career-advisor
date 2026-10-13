// Reads a newline-delimited JSON response body as a stream of events.
import type { StreamEvent } from "@/lib/ui/types";

export async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }); // stream: true keeps multi-byte characters split across chunks intact
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) yield JSON.parse(line) as StreamEvent;
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) yield JSON.parse(buffer) as StreamEvent;
}

export const TOOL_PROGRESS: Record<string, string> = {
  search_knowledge_base: "Searching the WEF report…",
  search_jobs: "Searching job listings…",
  compare_earnings: "Looking up Eurostat earnings…",
  analyze_resume: "Analysing your résumé…",
  get_skills_outlook: "Looking up the skills ranking…",
  get_jobs_outlook: "Looking up the jobs ranking…",
};

export const TOOL_LABEL: Record<string, string> = {
  search_knowledge_base: "WEF report search",
  search_jobs: "Job search (Bundesagentur für Arbeit)",
  compare_earnings: "Earnings comparison (Eurostat)",
  analyze_resume: "Résumé analysis",
  get_skills_outlook: "Skills outlook (WEF figures)",
  get_jobs_outlook: "Jobs outlook (WEF figures)",
};
