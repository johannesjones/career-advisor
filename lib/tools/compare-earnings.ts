// Tool: mean gross hourly earnings by ISCO-08 major group and country (Eurostat Structure of Earnings Survey 2022).
// Verified 2026-10-12: dataset earn_ses22_14, dimensions freq, sex, indic_se, age, sizeclas, isco08, unit, geo, time.
// We fix sex=T, indic_se=ERN (gross earnings), age=TOTAL, sizeclas=GE10 (10+ employees; the TOTAL size class is empty
// for e.g. FR and EU27_2020), unit=EUR, time=2022. Confidential cells carry status "|C" and have no value.
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { fetchWithRetry, type RetryOptions } from "@/lib/tools/http";
import { fail, ok, runTool, type ToolResult, type ToolPresentation } from "@/lib/tools/result";

const DATASET = "earn_ses22_14";
const YEAR = 2022;
const TIMEOUT_MS = 15_000;

// Readable labels for the model, mapped to Eurostat isco08 codes.
export const OCCUPATION_GROUPS = {
  Managers: "OC1",
  Professionals: "OC2",
  "Technicians and associate professionals": "OC3",
  "Clerical support workers": "OC4",
  "Service and sales workers": "OC5",
  "Skilled agricultural, forestry and fishery workers": "OC6",
  "Craft and related trades workers": "OC7",
  "Plant and machine operators and assemblers": "OC8",
  "Elementary occupations": "OC9",
  "All occupations": "TOTAL",
} as const;
type OccupationGroup = keyof typeof OCCUPATION_GROUPS;
const GROUP_LABELS = Object.keys(OCCUPATION_GROUPS) as [OccupationGroup, ...OccupationGroup[]];

// geo codes available in the dataset (EU27_2020 = EU average; EL = Greece).
export const COUNTRIES = [
  "EU27_2020", "BE", "BG", "CZ", "DK", "DE", "EE", "IE", "EL", "ES", "FR", "HR", "IT", "CY", "LV", "LT", "LU", "HU", "MT",
  "NL", "AT", "PL", "PT", "RO", "SI", "SK", "FI", "SE", "IS", "NO", "CH", "BA", "MK", "AL", "RS",
] as const;

export const compareEarningsSchema = z.object({
  occupationGroups: z
    .array(z.enum(GROUP_LABELS))
    .min(1)
    .max(2)
    .describe(
      "1-2 ISCO-08 major groups for the job. If the group is unclear, pass both plausible groups in this one call. Examples: software developer, " +
        "teacher, engineer, nurse with a university degree -> Professionals; vocationally trained nurse (e.g. German Pflegefachkraft), lab or " +
        "engineering technician -> Technicians and associate professionals (for nurses, if unclear, pass both Professionals and Technicians and " +
        "associate professionals); office clerk -> Clerical support workers; cook, shop salesperson, care worker -> Service and sales workers; " +
        "electrician, mechanic -> Craft and related trades workers; truck driver, machine operator -> Plant and machine operators and assemblers; " +
        "cleaner, labourer -> Elementary occupations.",
    ),
  countries: z
    .array(z.enum(COUNTRIES))
    .min(1)
    .max(5)
    .describe(
      "1-5 Eurostat country codes, e.g. DE, FR, ES; EL is Greece, EU27_2020 is the EU average. Put ALL countries the user asks about into this one list " +
        "(one call, not one call per country), and only those countries.",
    ),
});

type JsonStat = {
  id: string[];
  size: number[];
  value: Record<string, number>;
  status?: Record<string, string>;
  dimension: Record<string, { category: { index: Record<string, number>; label: Record<string, string> } }>;
};

export type GroupCountryEarnings = {
  occupationGroup: string;
  iscoCode: string;
  country: string;
  countryName: string;
  hourlyEarningsEur: number | null;
  allOccupationsEur: number | null;
  summary: string; // ready-made sentence that starts with the group, for the answer
};

const euro = (value: number | null) => (value === null ? "n/a" : `€${value.toFixed(2)}`);

export function summarySentence(group: string, countryName: string, hourly: number | null, allOccupations: number | null): string {
  if (hourly === null) return `ISCO group '${group}', ${countryName}, ${YEAR}: no published value (confidential or not available).`;
  return (
    `ISCO group '${group}', ${countryName}, ${YEAR}: mean gross hourly earnings ${euro(hourly)} (all occupations: ${euro(allOccupations)}). ` +
    "This is a group average, not the pay for a specific job."
  );
}

const SOURCE = {
  title: "Eurostat, Structure of Earnings Survey 2022: mean hourly earnings by occupation (earn_ses22_14)",
  url: `https://ec.europa.eu/eurostat/databrowser/view/${DATASET}/default/table`,
};
const CAVEAT =
  "These are mean gross hourly earnings in EUR in 2022 per ISCO-08 occupation group and country (enterprises with 10+ employees, public administration excluded). " +
  "They are averages per occupation group, not role-, employer- or city-level salaries.";

export function earningsUrl(): string {
  const params = new URLSearchParams({ format: "JSON", lang: "EN", sex: "T", indic_se: "ERN", age: "TOTAL", sizeclas: "GE10", unit: "EUR", time: String(YEAR) });
  for (const code of Object.values(OCCUPATION_GROUPS)) params.append("isco08", code);
  return `https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/${DATASET}?${params}`;
}

// JSON-stat 2.0: values are stored row-major over the dimensions in `id`, the last dimension varying fastest.
export function lookup(data: JsonStat, coords: Record<string, string>): number | null {
  let flat = 0;
  for (let d = 0; d < data.id.length; d++) {
    const name = data.id[d];
    const index = data.size[d] === 1 && coords[name] === undefined ? 0 : data.dimension[name].category.index[coords[name]];
    if (index === undefined) return null;
    flat = flat * data.size[d] + index;
  }
  return data.value[String(flat)] ?? null;
}

let cache: Promise<JsonStat> | undefined;

export function resetEarningsCache(): void {
  cache = undefined;
}

async function loadEarnings(fetchImpl: typeof fetch, retry?: RetryOptions): Promise<JsonStat> {
  const response = await fetchWithRetry(fetchImpl, earningsUrl(), () => ({ headers: { Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) }), retry);
  if (!response.ok) throw new Error(`Eurostat returned HTTP ${response.status}`);
  const data = (await response.json()) as JsonStat;
  if (!Array.isArray(data.id) || !data.dimension?.geo || !data.dimension?.isco08) throw new Error("Unexpected Eurostat response format");
  return data;
}

// The dataset is small (one request covers all countries and groups), so it is fetched once per process.
function getEarnings(fetchImpl: typeof fetch, retry?: RetryOptions): Promise<JsonStat> {
  cache ??= loadEarnings(fetchImpl, retry).catch((error) => {
    cache = undefined; // do not cache failures
    throw error;
  });
  return cache;
}

export async function compareEarnings(
  input: z.input<typeof compareEarningsSchema>,
  fetchImpl: typeof fetch = fetch,
  retry?: RetryOptions,
): Promise<ToolResult<{ year: number; unit: string; occupationGroups: { label: string; iscoCode: string }[]; earnings: GroupCountryEarnings[] }>> {
  const { occupationGroups, countries } = compareEarningsSchema.parse(input);
  let data: JsonStat;
  try {
    data = await getEarnings(fetchImpl, retry);
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return fail(timedOut ? `Eurostat did not answer within ${TIMEOUT_MS / 1000} s.` : `Could not load Eurostat earnings data (${(error as Error).message}).`);
  }

  const groups = [...new Set(occupationGroups)];
  const geoLabels = data.dimension.geo.category.label;
  const earnings = groups.flatMap((group) =>
    [...new Set(countries)].map((country) => {
      const countryName = geoLabels[country] ?? country;
      const hourlyEarningsEur = lookup(data, { isco08: OCCUPATION_GROUPS[group], geo: country });
      const allOccupationsEur = lookup(data, { isco08: "TOTAL", geo: country });
      return {
        occupationGroup: group,
        iscoCode: OCCUPATION_GROUPS[group],
        country,
        countryName,
        hourlyEarningsEur,
        allOccupationsEur,
        summary: summarySentence(group, countryName, hourlyEarningsEur, allOccupationsEur),
      };
    }),
  );

  const missing = earnings.filter((e) => e.hourlyEarningsEur === null).map((e) => `${e.countryName} (${e.occupationGroup})`);
  const caveats = [CAVEAT];
  if (missing.length) caveats.push(`No published value for ${missing.join(", ")} (confidential or not available).`);
  return ok(
    { year: YEAR, unit: "EUR per hour (gross, mean)", occupationGroups: groups.map((label) => ({ label, iscoCode: OCCUPATION_GROUPS[label] })), earnings },
    { sources: [SOURCE], caveats },
  );
}

export const compareEarningsTool = tool((input) => runTool("compare_earnings", () => compareEarnings(input)), {
  name: "compare_earnings",
  description:
    "Compare mean gross hourly earnings (EUR, 2022) for 1-2 ISCO-08 occupation groups across 1-5 European countries, with the all-occupations average for context (Eurostat). " +
    "Each row has a ready-made summary sentence that names the group. " +
    "Use it when the user asks what a type of job earns or how pay compares between European countries; map the job title to the closest occupation group(s). " +
    "Do NOT use it for exact salaries of a specific role, employer or city (the data cannot answer that), for countries outside Europe, " +
    "for job openings (use search_jobs), or for job and skill trends (use search_knowledge_base).",
  schema: compareEarningsSchema,
});

export const compareEarningsPresentation: ToolPresentation = {
  label: "Earnings comparison (Eurostat)",
  progress: "Looking up Eurostat earnings…",
  summarize: (d) => {
    const rows = (d.earnings as { occupationGroup: string; country: string; hourlyEarningsEur: number | null }[] | undefined) ?? [];
    const groups = [...new Set(rows.map((r) => r.occupationGroup))];
    return `${groups
      .map((g) => `${g}: ${rows.filter((r) => r.occupationGroup === g).map((r) => `${r.country} ${r.hourlyEarningsEur ?? "n/a"} EUR/h`).join(", ")}`)
      .join("; ")} (2022)`;
  },
  details: (d) => ({ year: d.year, unit: d.unit, earnings: d.earnings }),
};
