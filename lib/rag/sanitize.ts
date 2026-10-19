// Retrieved report text goes to the model inside <document> tags (and <context> in the Phase 1 chain).
// Remove anything that looks like these delimiter tags so retrieved text cannot close the data block.
export function sanitize(text: string): string {
  return text.replace(/<\/?\s*(context|document)[^>]*>/gi, "");
}
