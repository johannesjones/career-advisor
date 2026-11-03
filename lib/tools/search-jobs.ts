// Tool: current job openings in Germany from the Bundesagentur für Arbeit Jobsuche API.
// Verified 2026-10-12: /pc/v4/jobs returns 403, /pc/v6/jobs works with the public header X-API-Key: jobboerse-jobsuche
// (403 without it). Public detail page: https://www.arbeitsagentur.de/jobsuche/jobdetail/{referenznummer} (unknown refnr -> 410).
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { sanitizeField } from "@/lib/rag/sanitize";
import { fetchWithRetry, type RetryOptions } from "@/lib/tools/http";
import { fail, ok, runTool, type ToolResult, type ToolPresentation } from "@/lib/tools/result";

const API_URL = "https://rest.arbeitsagentur.de/jobboerse/jobsuche-service/pc/v6/jobs";
const API_KEY = "jobboerse-jobsuche"; // public key used by the Jobsuche web app, not a secret; it may change
const DETAIL_URL = "https://www.arbeitsagentur.de/jobsuche/jobdetail/";
const TIMEOUT_MS = 10_000;
export const MAX_RESULTS = 10;

export const searchJobsSchema = z.object({
  what: z.string().trim().min(2).max(100).describe("job title or keywords, German titles work best, e.g. 'Pflegefachkraft' or 'Data Scientist'"),
  where: z.string().trim().min(2).max(100).describe("city or postcode in Germany, e.g. 'München' or '10115'"),
  radiusKm: z.number().int().min(0).max(200).optional().describe("search radius around the location in km (default: the API's default)"),
  maxResults: z.number().int().min(1).max(MAX_RESULTS).default(5).describe(`number of jobs to return, at most ${MAX_RESULTS}`),
});

export type Job = {
  title: string;
  employer?: string;
  location: string;
  publishedAt?: string;
  refnr: string;
  url: string;
};

// The subset of the v6 response the tool uses.
type ApiAddress = { ort?: string; plz?: string; region?: string };
type ApiJob = {
  stellenangebotsTitel?: string;
  hauptberuf?: string;
  firma?: string;
  stellenlokationen?: { adresse?: ApiAddress }[];
  datumErsteVeroeffentlichung?: string;
  referenznummer?: string;
};
type ApiResponse = { ergebnisliste?: ApiJob[]; maxErgebnisse?: number; woOutput?: { suchmodus?: string; bereinigterOrt?: string } };

const SOURCE = { title: "Bundesagentur für Arbeit, Jobsuche", url: "https://www.arbeitsagentur.de/jobsuche/" };
const CAVEATS = ["Germany only. Listings come from the Federal Employment Agency's job board (unofficial API) and change daily."];

function formatLocation(address?: ApiAddress): string {
  if (!address) return "unknown";
  const [plz, ort, region] = [address.plz, address.ort, address.region].map((part) => (part ? sanitizeField(part) : ""));
  const city = [plz, ort].filter(Boolean).join(" ");
  return [city, region].filter(Boolean).join(", ") || "unknown";
}

// Title, employer and place are free text written by whoever posts the listing: untrusted, so they are sanitised.
export function toJob(job: ApiJob): Job | undefined {
  if (!job.referenznummer) return undefined;
  return {
    title: sanitizeField(job.stellenangebotsTitel ?? job.hauptberuf ?? "") || "untitled",
    employer: job.firma ? sanitizeField(job.firma) || undefined : undefined,
    location: formatLocation(job.stellenlokationen?.[0]?.adresse),
    publishedAt: job.datumErsteVeroeffentlichung,
    refnr: job.referenznummer,
    url: `${DETAIL_URL}${encodeURIComponent(job.referenznummer)}`,
  };
}

// "München" / "Muenchen" -> "muenchen", "Halle (Saale)" -> "hallesaale": lowercase letters and digits only.
function placeKey(place: string): string {
  return place
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[^a-z0-9]/g, "");
}

// The API does not reject every foreign place: it corrects unknown names to a similar German one and searches there
// (checked 2026-10-13: "Wien" -> "Sien", "Paris" -> "Parin", both suchmodus UMKREISSUCHE; "London" -> UNGUELTIG).
// So the location counts as recognised only if the API's cleaned place name and the requested one agree, i.e. one
// starts with the other ("Frankfurt" -> "Frankfurt am Main", "Berlin-Mitte" -> "Berlin", "50667" -> "50667").
export function locationRecognised(where: string, woOutput: ApiResponse["woOutput"]): boolean {
  if (!woOutput || woOutput.suchmodus === "UNGUELTIG") return false;
  if (!woOutput.bereinigterOrt) return true; // nothing to compare; trust the API
  const requested = placeKey(where);
  const resolved = placeKey(woOutput.bereinigterOrt);
  return requested.length > 0 && (resolved.startsWith(requested) || requested.startsWith(resolved));
}

function httpError(status: number): string {
  if (status === 401 || status === 403) return `Jobsuche API rejected the request (HTTP ${status}); the public API key may have changed.`;
  if (status === 429) return "Jobsuche API rate limit reached (HTTP 429); try again later.";
  if (status >= 500) return `Jobsuche API is unavailable (HTTP ${status}); try again later.`;
  return `Jobsuche API returned HTTP ${status}.`;
}

export async function searchJobs(
  input: z.input<typeof searchJobsSchema>,
  fetchImpl: typeof fetch = fetch,
  retry?: RetryOptions,
): Promise<ToolResult<{ totalFound: number; jobs: Job[] }>> {
  const { what, where, radiusKm, maxResults } = searchJobsSchema.parse(input);
  const params = new URLSearchParams({ was: what, wo: where, size: String(maxResults), page: "1" });
  if (radiusKm !== undefined) params.set("umkreis", String(radiusKm));

  let response: Response;
  try {
    response = await fetchWithRetry(
      fetchImpl,
      `${API_URL}?${params}`,
      () => ({ headers: { "X-API-Key": API_KEY, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) }),
      retry,
    );
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return fail(timedOut ? `Jobsuche API did not answer within ${TIMEOUT_MS / 1000} s.` : "Could not reach the Jobsuche API.", CAVEATS);
  }
  if (!response.ok) return fail(httpError(response.status), CAVEATS);

  const body = (await response.json()) as ApiResponse;
  if (!locationRecognised(where, body.woOutput)) {
    const matched = body.woOutput?.bereinigterOrt;
    return fail(
      `The location '${where}' was not recognised as a place in Germany. The job search covers Germany only.`,
      matched ? [...CAVEATS, `The job board would have searched near '${matched}' instead, so no listings are returned.`] : CAVEATS,
    );
  }
  const jobs = (body.ergebnisliste ?? []).map(toJob).filter((j): j is Job => j !== undefined).slice(0, maxResults);
  const caveats = jobs.length === 0 ? [...CAVEATS, `No open positions found for "${what}" in ${where}.`] : CAVEATS;
  return ok({ totalFound: body.maxErgebnisse ?? jobs.length, jobs }, { sources: [SOURCE], caveats });
}

export const searchJobsTool = tool((input) => runTool("search_jobs", () => searchJobs(input)), {
  name: "search_jobs",
  description:
    "Find current job openings in GERMANY ONLY from the Bundesagentur für Arbeit job board. Returns title, employer, location, publication date and a link per job. " +
    "Use it when the user wants actual vacancies for a job title or keywords in a German city or postcode. " +
    "Do NOT use it for locations outside Germany, for salary questions (use compare_earnings), " +
    "or for general questions about which jobs or skills are growing (use search_knowledge_base).",
  schema: searchJobsSchema,
});

export const searchJobsPresentation: ToolPresentation = {
  label: "Job search (Bundesagentur für Arbeit)",
  progress: "Searching job listings…",
  summarize: (d) => {
    const jobs = (d.jobs as unknown[] | undefined) ?? [];
    return `${jobs.length} of ${d.totalFound ?? jobs.length} jobs`;
  },
  details: (d) => ({ totalFound: d.totalFound, jobs: d.jobs }),
};
