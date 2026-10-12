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
