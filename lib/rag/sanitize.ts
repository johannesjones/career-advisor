import { stripInvisible } from "@/lib/security/input-guard";

// Retrieved report text goes to the model inside <document> tags (and <context> in the Phase 1 chain).
// Remove anything that looks like these delimiter tags so retrieved text cannot close the data block.
export function sanitize(text: string): string {
  return text.replace(/<\/?\s*(context|document)[^>]*>/gi, "");
}

export const MAX_FIELD_LENGTH = 200;

// Short text fields from external APIs (job title, employer, place), shown to the model and in the tool card.
// On top of sanitize(): no invisible or control characters, no URLs or markdown image syntax (a field never needs
// them, and an injected image link is the exfiltration path), whitespace collapsed, length capped.
export function sanitizeField(text: string, maxLength = MAX_FIELD_LENGTH): string {
  const cleaned = stripInvisible(sanitize(text))
    .text.replace(/!\[/g, "[")
    .replace(/\b(https?:\/\/|www\.)\S+/gi, "[link removed]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}
