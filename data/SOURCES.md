# Knowledge base sources

The source files themselves are not committed (`data/raw/` is gitignored). Download them into `data/raw/` and run `npm run ingest`.

| File | Source | Accessed | Licence |
| --- | --- | --- | --- |
| `data/raw/WEF_Future_of_Jobs_Report_2025.pdf` | World Economic Forum, *Future of Jobs Report 2025* (January 2025), https://www.weforum.org/reports/the-future-of-jobs-report-2025/ | 2026-10-12 | Not verified, see below |

## Notes

- **Licence terms were not verified.** The report page names no open licence, and the PDF itself states "© 2025 World Economic Forum. All rights reserved." The PDF is therefore kept out of git and only used locally.
- The URL is the one printed in the PDF (page 2). The WEF site blocks automated requests, so it was not checked by script.
- Access date is the date the file was added to this project (file timestamp).
- SHA-256 of the file used for ingestion: `f25987c0dee6eba2d832f80924b0e926a4705605cbd6a5c5f10323897da31271` (290 pages).
- Ingested pages: 4–221 (preface to the end of the economy profiles). Skipped: pages 1–3 (cover, copyright, contents) and 222–290 (contributors, collaborators, partner lists).

## Derived data (committed)

| File | Derived from | Used by |
| --- | --- | --- |
| `data/skills/wef_skills_2025.json` | Future of Jobs Report 2025: Table A2 (Global Skills Taxonomy, p101), Figure 3.3 (core skills in 2025, p35), Figure 3.4 (skills on the rise 2025–2030, p37) and the text on pp. 5, 35–38 | `analyze_resume` tool |
| `data/skills/skill_scopes.json` | **Written by us**, not taken from the report: one-line scope per skill (the report's Table A2 lists only names) | `analyze_resume` extraction prompt |
| `data/jobs/wef_jobs_2025.json` | Future of Jobs Report 2025: Figure 2.2 (fastest-growing and fastest-declining jobs, %, p19), Figure 2.4 (largest growth and decline in absolute numbers, millions, p23) and the text on pp. 6, 19, 20, 22 | `get_jobs_outlook` tool |

- Hand-extracted from the PDF text on 2026-10-12: the 26 skills with family and cluster, core-skill share in 2025, net increase 2025–2030, whether the text names the skill as rising or as most stable (p37), and short statements from the report with page numbers. No labels or judgements of our own are added.
- Figure values were aligned with their labels by position, cross-checked against figures quoted in the text, and all 26 rows were checked by hand against the rendered Figures 3.3 and 3.4 and the lists on p37.
- These are a small set of facts and figures from the report with page citations, not a copy of the report; the licence note above applies to the report itself.
- `wef_jobs_2025.json`: the four top-15 rankings of Figures 2.2 and 2.4 (rank as the primary fact, job names as in the figures) plus short statements from the text with pages. The figures print no numbers, so each value was **measured** from the bar length in the PDF's vector graphics against the chart's gridlines (Figure 2.4 has a compressed axis above +15 million, mapped piecewise; precision about ±0.2 units) and is marked `"valueSource": "measured from figure"`. Where the text states a number it is used instead and marked `"stated in text"` (Farmworkers: 35 million, p22; measured 34.9). Names, order and spot values were checked by hand against the rendered figures on 2026-10-13. The measuring script was a one-off local tool (PyMuPDF) and is not part of the repo.

## All sources used by the app

| Source | How it is used | Licence / terms |
| --- | --- | --- |
| World Economic Forum, *Future of Jobs Report 2025* (January 2025) | PDF pages 4-221 ingested into Supabase Postgres (pgvector, 895 chunks; the PDF itself is not stored); page links point to the public PDF | **Not verified.** The report page names no open licence, and the PDF says "© 2025 World Economic Forum. All rights reserved." The PDF is therefore **not in the repo** (`data/raw/` is gitignored); download it as shown in [docs/SETUP.md](../docs/SETUP.md). Details and SHA-256 above. |
| Bundesagentur für Arbeit, Jobsuche API (`/pc/v6/jobs`) | live job listings, Germany only | **Unofficial** API with a public client key (`X-API-Key: jobboerse-jobsuche`); no licence or rate limits are published, and the key or endpoint may change (v4 was already switched off). Listings link to arbeitsagentur.de. |
| Eurostat, `earn_ses22_14` (Structure of Earnings Survey 2022) | live JSON-stat request, cached in memory | Eurostat data may be reused, commercially or not, provided the source is acknowledged ([copyright notice](https://ec.europa.eu/eurostat/web/main/help/copyright-notice), Commission Decision of 12 December 2011). The app names Eurostat and the dataset with every result. |
| Our derived data | facts and figures from the report with pages: `data/skills/wef_skills_2025.json` (Table A2, Figures 3.3, 3.4), `data/jobs/wef_jobs_2025.json` (Figures 2.2, 2.4), plus `data/skills/skill_scopes.json` (written by us) | Hand-extracted or measured, checked by hand against the rendered figures. The jobs values were **measured from the bar lengths** (the figures print no numbers, precision about ±0.2) and are marked as such. See "Derived data" above. The report's licence note applies. |
