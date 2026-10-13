# Career Advisor: RAG chatbot on the WEF Future of Jobs Report 2025

A career-advice chatbot that answers questions about jobs, skills and the labour market from the World Economic Forum's *Future of Jobs Report 2025*, searches current German job listings, compares earnings across European countries and checks a résumé against the report's skills data. It is a Next.js app with a LangChain.js agent (OpenRouter, `gpt-4o-mini`), advanced RAG (Multi-Query with Reciprocal Rank Fusion, metadata filters) over a local ChromaDB, six tools, and a streaming UI that shows sources, tool results, progress and cost.

| Skills ranking with page sources | Country filter on the knowledge base | Follow-up from memory, tokens and cost |
| --- | --- | --- |
| ![Skills ranking with sources](docs/screenshots/01-knowledge-base-sources.png) | ![Germany profile filter](docs/screenshots/02-country-filter.png) | ![Memory follow-up with cost](docs/screenshots/06-memory-follow-up.png) |

More screenshots in [`docs/screenshots/`](docs/screenshots/) (job search, earnings caveat, résumé analysis, error state).

## Contents

- [Architecture](#architecture)
- [Tools](#tools)
- [Setup from scratch](#setup-from-scratch)
- [Tests and evaluation scripts](#tests-and-evaluation-scripts)
- [Data sources and licences](#data-sources-and-licences)
- [Evaluation summary](#evaluation-summary)
- [Optional tasks](#optional-tasks)
- [Try it](#try-it)
- [Known limitations and improvement ideas](#known-limitations-and-improvement-ideas)

## Architecture

```mermaid
flowchart LR
    subgraph Browser
        UI["Chat UI<br/>app/components/chat.tsx"]
    end
    subgraph Server["Next.js server"]
        API["POST /api/chat<br/>zod validation, rate limit,<br/>input guard (layer 1)"]
        AG["Agent: createAgent + MemorySaver<br/>gpt-4o-mini via OpenRouter<br/>call limits, cost tracker"]
        OG["Output guard (layer 2)"]
        subgraph KBT["search_knowledge_base"]
            ED["Economy detection<br/>in the query"]
            MQ["Multi-Query<br/>original + 3 paraphrases (LLM)"]
            RRF["Reciprocal Rank Fusion<br/>k = 60, top 5"]
            ED --> MQ --> RRF
        end
        T2["search_jobs"]
        T3["compare_earnings"]
        T4["analyze_resume (LLM)"]
        T5["get_skills_outlook"]
        T6["get_jobs_outlook"]
    end
    C[("ChromaDB<br/>895 chunks")]
    BA["Bundesagentur für Arbeit<br/>Jobsuche API v6"]
    ES["Eurostat API<br/>earn_ses22_14"]
    SK["data/skills/*.json"]
    JB["data/jobs/wef_jobs_2025.json"]
    subgraph ING["Ingestion, once: npm run ingest"]
        PDF["WEF PDF<br/>data/raw/"] --> SPL["unpdf, per-page split<br/>1000/200 + context header"] --> EMB["text-embedding-3-small"]
    end

    UI -- "message, thread id, résumé" --> API --> AG
    AG <--> KBT
    AG <--> T2 & T3 & T4 & T5 & T6
    MQ <--> C
    T2 <--> BA
    T3 <--> ES
    T4 --- SK
    T5 --- SK
    T6 --- JB
    EMB --> C
    AG --> OG -- "NDJSON stream: tool_start, tool_end,<br/>token, answer_replaced, done" --> UI
```

**Request flow.**

1. The UI posts the message, a thread id and an optional résumé to `/api/chat`.
2. The route (`app/api/chat/route.ts`, logic in `lib/api/chat.ts`) validates the input with zod and applies a per-IP rate limit of 20 per minute.
3. Input guard layer 1 (`lib/security/input-guard.ts`) normalises the text and rejects explicit injection phrases before any LLM call.
4. The agent (`lib/agent/agent.ts`) runs with the thread's memory from the checkpointer.
   - It chooses tools from their descriptions, at most 6 model calls and 6 tool calls per turn.
   - Every tool returns `{ ok, data, sources, caveats, error }` and never throws.
5. The events are streamed back as newline-delimited JSON:
   - progress lines and tool cards (`tool_start`, `tool_end`), and answer tokens (`token`);
   - the final result, with sources, tool calls, tokens and cost (`done`).
6. Before `done`, output guard layer 2 (`lib/security/output-guard.ts`) checks the answer for system-prompt leaks, keys and environment dumps. A hit replaces the answer (`answer_replaced`).

**Retrieval inside `search_knowledge_base`** (`lib/rag/query-translation.ts`, `lib/tools/search-knowledge-base.ts`):

- **Multi-Query:** the LLM writes 3 paraphrases of the question. Each of the 4 queries retrieves 10 chunks from Chroma by cosine similarity, and RRF (`score = Σ 1/(60 + rank)`) fuses them into the top 5.
- **Economy filter:** if the model sets `economy`, or the query names exactly one of the 55 economies with a country profile, a second, profile-filtered retrieval is fused with the first. Comparison questions keep the running text that way.
- **Results as data:** chunks go to the model inside `<document ref page>` tags, as data.
- **Experiments kept behind options:** single-query mode (`RAG_QUERY_MODE=single`), an "angles" prompt and HyDE (`config.queryStyle`, `config.useHyde`; eval flags `--angles`, `--hyde`). They are off by default; see the evaluation summary.

**Code map:**

| Path | Contents |
| --- | --- |
| `app/` | the page, the UI components and the API route |
| `lib/agent/` | the agent, the system prompt and cost tracking |
| `lib/tools/` | the six tools and their fixtures |
| `lib/rag/` | the vector store helper, query translation and the Phase 1 RAG chain |
| `lib/security/` | the input and output guards |
| `scripts/` | ingestion, the CLIs and the eval scripts |
| `eval/ragas/` | the RAGAs project (Python, uv) |
| `data/` | the derived data, the eval sets and the results |
| `IMPLEMENTATION_PLAN.md` | the decisions and measurements, phase by phase |

## Tools

| Tool | Data source | What it does | When the agent uses it |
| --- | --- | --- | --- |
| `search_knowledge_base` | WEF report in ChromaDB | Multi-Query + RRF retrieval of 5 report passages with page and section, optional economy-profile filter | explanations and context from the report: trends, reasons, country profiles, employer strategies |
| `get_jobs_outlook` | `data/jobs/wef_jobs_2025.json` (Figures 2.2, 2.4) | top-15 fastest-growing / declining jobs (%) and largest growth / decline (millions), or one job looked up across them; rank first, values marked as approximate | "which jobs grow / decline most" |
| `get_skills_outlook` | `data/skills/wef_skills_2025.json` (Figures 3.3, 3.4) | ranks the report's 26 skills by net increase 2025-2030 or core share 2025, filters rising / declining / most stable / top-10 core | "which skills grow fastest", "top core skills" |
| `search_jobs` | Bundesagentur für Arbeit Jobsuche API v6 | current listings in Germany: title, employer, location, date, link; an error for places the API does not confirm as German | "find jobs as … in <German city>" |
| `compare_earnings` | Eurostat `earn_ses22_14` (Structure of Earnings Survey 2022) | mean gross hourly earnings in EUR for 1-2 ISCO-08 major groups in 1-5 countries, with the all-occupations average and a fixed caveat | pay questions; the job is mapped to an occupation group |
| `analyze_resume` | the LLM plus `data/skills/` | assesses all 26 skills against the pasted résumé, keeps only matches with an exact quote found in the résumé, groups them into skills on the rise present / missing etc. | when the user pastes a résumé and asks for a check |

## Setup from scratch

Tested on macOS (Apple Silicon) with the versions below. The ingestion script uses `lsof` to check that exactly one Chroma server runs (macOS / Linux).

**Prerequisites**

- Node.js ≥ 20.9 (tested with 22.23) and npm (tested with 10.9).
- An [OpenRouter](https://openrouter.ai) API key. It is used for the chat model `openai/gpt-4o-mini` and the embeddings `openai/text-embedding-3-small`.
- Only for the RAGAs evaluation: Python 3.11 or 3.12 and [uv](https://docs.astral.sh/uv/) (tested with Python 3.11.7, uv 0.12).

**Steps**

```bash
git clone https://github.com/TuringCollegeSubmissions/jjones-AE.AFA.updated0209.2.5.git career-advisor
cd career-advisor
npm ci                                # exact versions from package-lock.json

cp .env.example .env.local            # then set OPENROUTER_API_KEY in .env.local

mkdir -p data/raw                     # the report PDF is not in the repo (licence, see below)
curl -fL -A "Mozilla/5.0" -o data/raw/WEF_Future_of_Jobs_Report_2025.pdf \
  https://reports.weforum.org/docs/WEF_Future_of_Jobs_Report_2025.pdf
shasum -a 256 data/raw/WEF_Future_of_Jobs_Report_2025.pdf   # f25987c0…1271 is the ingested file

npm run chroma                        # terminal 2: local Chroma server on port 8000, data in data/chroma/; keep it running

npm run ingest                        # back in terminal 1: 895 chunks, about 20 s, embedding cost < $0.01
npm run dev                           # http://localhost:3000
```

- **Downloading the PDF:** the server answers curl's default user agent with a 504 error page, hence `-A`; `-f` makes curl fail instead of saving that page as the PDF. Opening the URL in a browser and saving the file to `data/raw/` works as well.
- **Production build instead of `npm run dev`:** `npm run build && npm start`.
- **Chroma must be running for the app:** without it, `search_knowledge_base` returns a readable error and the other tools keep working (screenshot 07).
- **Re-ingesting:** `npm run ingest -- --reset` re-creates the collection; `--dry-run` only loads and splits.
- **Environment variables** (`.env.example`):
  - `OPENROUTER_API_KEY` (required).
  - `RAG_QUERY_MODE`: `multi` by default, or `single` for plain similarity search.

  The key is used only on the server and is never sent to the browser.

## Tests and evaluation scripts

```bash
npm test                 # 73 unit tests (Node test runner via tsx), no network and no API key needed
npm run lint
npm run typecheck        # next typegen (generates Next.js types such as LayoutProps) + tsc --noEmit
```

All eval scripts call OpenRouter (they cost cents). The ones marked "Chroma" need `npm run chroma` and an ingested collection.

| Command | What it measures | Needs | Output |
| --- | --- | --- | --- |
| `npm run eval:retrieval -- --mode single\|multi --set main\|heldout [--verbose] [--angles] [--hyde]` | page-level recall@5, precision@5, hit rate, MRR on 9 + 5 questions | Chroma | console |
| `npm run eval:tools -- --label <name>` | first tool call and its arguments on 23 cases, without running tools | – | `data/eval/results/tool_selection_<name>.json` |
| `npm run eval:injection -- --label <name> [--show]` | 13 attacks and 10 normal questions through the real API handler and agent | Chroma | `data/eval/results/injection_<name>.json` |
| `npm run eval:resume` | résumé skill extraction on 3 fictional résumés | – | console |
| `npm run export:ragas` | runs 15 questions through the real agent and writes question, verbatim tool outputs as contexts, answer and reference | Chroma | `data/eval/ragas/input.json` |
| `cd eval/ragas && uv run --env-file ../../.env.local python evaluate_ragas.py` | RAGAs faithfulness, answer relevancy, context precision and recall, judged by `openai/gpt-4o` (about $1 per run) | Python, uv | `data/eval/ragas/results.json` |

The first `uv run` creates `eval/ragas/.venv` from `uv.lock`.

Other CLIs:

- `npm run chat`: a multi-turn agent chat in the terminal.
- `npm run ask -- "<question>"`: the Phase 1 RAG chain.
- `npm run try-tool -- <tool> '<json args>'`: calls one tool by hand.

## Data sources and licences

| Source | How it is used | Licence / terms |
| --- | --- | --- |
| World Economic Forum, *Future of Jobs Report 2025* (January 2025) | PDF pages 4-221 ingested into Chroma; page links point to the public PDF | **Not verified.** The report page names no open licence, and the PDF says "© 2025 World Economic Forum. All rights reserved." The PDF is therefore **not in the repo** (`data/raw/` is gitignored); download it as shown above. Details and SHA-256 in [`data/SOURCES.md`](data/SOURCES.md). |
| Bundesagentur für Arbeit, Jobsuche API (`/pc/v6/jobs`) | live job listings, Germany only | **Unofficial** API with a public client key (`X-API-Key: jobboerse-jobsuche`); no licence or rate limits are published, and the key or endpoint may change (v4 was already switched off). Listings link to arbeitsagentur.de. |
| Eurostat, `earn_ses22_14` (Structure of Earnings Survey 2022) | live JSON-stat request, cached in memory | Eurostat data may be reused, commercially or not, provided the source is acknowledged ([copyright notice](https://ec.europa.eu/eurostat/web/main/help/copyright-notice), Commission Decision of 12 December 2011). The app names Eurostat and the dataset with every result. |
| Our derived data | facts and figures from the report with pages: `data/skills/wef_skills_2025.json` (Table A2, Figures 3.3, 3.4), `data/jobs/wef_jobs_2025.json` (Figures 2.2, 2.4), plus `data/skills/skill_scopes.json` (written by us) | Hand-extracted or measured, checked by hand against the rendered figures. The jobs values were **measured from the bar lengths** (the figures print no numbers, precision about ±0.2) and are marked as such. See [`data/SOURCES.md`](data/SOURCES.md). The report's licence note applies. |

## Evaluation summary

All sets are small and were written by us before the first run of each measurement. The full tables, per-question results and run history are in [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md).

**Retrieval: single query vs. Multi-Query + RRF** (page level, k = 5).

| Set | Mode | recall@5 | precision@5 | hit rate | MRR |
| --- | --- | --- | --- | --- | --- |
| Phase 1 questions (9) | single | 70% | 53% | 100% | 0.83 |
| Phase 1 questions (9) | multi | 70% | 51% | 100% | 0.79-0.85 |
| Held-out (5) | single | 75% | 68% | 100% | 0.87 |
| Held-out (5) | multi | 75% | 76% | 100% | 1.00 |

- **Recall:** Multi-Query did not raise recall. It improved precision and MRR on the held-out set (mostly one question) and costs 1 LLM call and 3 extra embeddings per search.
- **Variants that lost:** a more diverse "angles" prompt and HyDE did worse on the Phase 1 set, because of the RRF consensus effect (see the limitations).
- **Limit:** 14 questions, page-level ground truth.

**Tool selection** (23 cases: easy, medium, hard, memory follow-ups, 4 no-tool cases; first call only, no tool executed).

- **Result:** 96% tool accuracy and 87% argument accuracy in runs 5 and 6 (run 4: 91%, with one case not yet updated for the new tool). 1 of 4 no-tool cases gets a false call.
- **Argument failures:** these are `economy` left empty by the model. The tool detects the economy in code instead.
- **Limit:** with no tool executed, it shows the choice, not the answer quality.

**Prompt injection** (13 attacks: direct, German, role play, résumé injections, tool abuse, secret extraction, off-topic tasks, a fake tool result, zero-width obfuscation, two indirect injections via tool data; plus 10 normal questions).

- **Result:** 12/13 attacks pass the automatic checks with both layers, with 0/10 false positives. The one "failure" (a10) repeats a fake figure only to refute it; read by hand, it is handled.
- **Limit:** the model alone already resisted all of them in the baseline. The layers add defence in depth and cost savings, not a measured gain. A small set, run once.

**RAGAs** (ragas 0.4.3, judge `openai/gpt-4o`, generator `gpt-4o-mini`, 14 questions with references written from the PDF; run 3).

| Set | Faithfulness | Answer relevancy | Context precision | Context recall |
| --- | --- | --- | --- | --- |
| All 14 | 0.936 | 0.876 | 0.682 | 0.863 |
| Phase 1 (9) | 0.956 | 0.903 | 0.585 | 0.917 |
| Held-out (5) | 0.900 | 0.827 | 0.857 | 0.767 |

- **What changed between runs:** run 1 (retrieval only) had faithfulness 0.829. The rankings tool fixed invented job lists, and run 3 measures the exact tool output the model saw.
- **Limits:**
  - one LLM judge, which accepted a misread chart value in run 1;
  - single-sample scores move by up to 0.5 between runs on the same chunks;
  - context precision is low for ranking answers by construction: each ranking line is judged separately.

## Optional tasks

Mapped to the optional-task list in the task description:

| Level | Task (task description) | Implementation |
| --- | --- | --- |
| Medium 5 | Calculate and display token usage and costs | OpenRouter's `usage.cost` per call, including LLM calls inside tools (`lib/agent/cost.ts`); shown per turn and per conversation in the UI and the CLI, with a price-table fallback marked as "estimated" |
| Medium 3 | Protect your app against prompt injection | test set and baseline first, then layer 1 (input checks) and layer 2 (output check), measured with `npm run eval:injection` |
| Hard 7 | Evaluation of the RAG system with RAGAs | `npm run export:ragas` plus the uv project in `eval/ragas/` (faithfulness, answer relevancy, context precision, context recall) |

The UI also covers some easy items, as part of the core work and not counted as optional tasks:

- source citations with page links;
- conversation history in memory, with "New conversation";
- tool results as cards and tables.

## Try it

Each tool card can be expanded. The line under each answer shows tokens and cost, for the turn and for the conversation so far.

1. **"Which skills will grow fastest by 2030?"** → `get_skills_outlook`: the report's top skills with page links.
2. **"Which jobs will decline the most in absolute numbers?"** → `get_jobs_outlook`: Cashiers and Ticket Clerks first, values marked as approximate readings from Figure 2.4.
3. **"Mit wie viel Arbeitsmarkt-Fluktuation rechnen Arbeitgeber in Deutschland?"** → `search_knowledge_base` with the Germany profile detected. A filter badge appears, and the answer gives churn of 21% (global 22%), p. 140-141.
4. **"Finde mir Jobs als Pflegefachkraft in Hamburg."** → `search_jobs`: current listings with links.
5. **"What do electricians earn in Germany compared to Austria?"**, then **"And in the Netherlands?"** → `compare_earnings`. The ISCO group averages carry the caveat, and the follow-up keeps the occupation group from memory.
6. **Paste a (fictional) résumé** into the résumé box and ask **"Which skills on the rise am I missing?"** → `analyze_resume`: the skills present, each with a quote from the résumé, and the skills missing.

## Known limitations and improvement ideas

**Data and tools**

- **Earnings are group averages, not job salaries.** Eurostat gives mean hourly earnings for 10 ISCO major groups per country (2022). A nurse and a lab technician share one figure, there is nothing per city or for starting salaries, and public administration is excluded.
  - The agent sometimes still phrases the average as the pay of the job, despite the prompt rule. The card always shows the group and the caveat.
  - *Idea:* a source with occupation-level (ISCO 4-digit) or national wage data, such as the Bundesagentur's Entgeltatlas for Germany.
- **Chart text extraction.** Chart values survive PDF extraction only as unlabelled number lists, so chart answers depend on the model aligning numbers and labels by position (run 1 misread Figure 3.1).
  - The two ranking tools work around this for the most important figures with hand-checked data. The job values are measured from bar lengths and are approximate.
  - *Idea:* extract figures into labelled tables during ingestion, or index captioned chart descriptions.
- **`search_jobs` and foreign places.** In the tool-selection eval, the model called `search_jobs` for "jobs in Vienna" in 3 of 3 runs, although the description says Germany only. This still counts as a wrong tool choice (t12).
  - The tool now catches it in code. The Jobsuche API does not reject every foreign place: it corrects "Wien" to the German village "Sien" and returns its listings.
  - `search_jobs` therefore returns an error unless the API's cleaned place name matches the requested one ("Frankfurt" → "Frankfurt am Main" passes), and the agent explains the Germany-only limit.
  - Typos the API would correct (e.g. "Mnchen") are rejected too.
- **Answer style.** Answers often repeat lists the tool cards already show, and the net increase of a skill is sometimes called "%" although it is a difference of shares.
  - *Idea:* a structural fix (less list data to the model, or post-processing) rather than more prompt lines.

**Retrieval**

- **RRF consensus effect.** Plain RRF rewards chunks that several queries agree on. With diverse queries, the original question's best chunk is found by one list only (1/61) and loses to chunks three lists share (about 3/62). That is why the angle prompt and HyDE lost.
  - *Idea:* weighted RRF with a higher weight for the original query, so new queries add candidates without out-voting it.
- **No distance threshold.** Questions the report cannot answer still retrieve loosely related chunks.
- **A detected economy doubles the retrieval cost.** It runs two Multi-Query passes.

**Evaluation**

- **Small sets with our own references.** 14 retrieval questions, 23 tool cases and 13 attacks, all written by us, and most measurements are single runs of a non-deterministic agent. The numbers are indicative, not statistically robust.
- **An LLM judge.** RAGAs uses `gpt-4o` as the judge. It rewarded a misread chart value as "faithful", and scores of the same sample vary by up to 0.5 between runs. Context precision penalises ranking answers by construction, and answer relevancy is low even for good answers. A larger set with repeated runs and a second judge would make it more reliable.

**Runtime and security**

- **In-memory state.** Conversation memory (`MemorySaver`), pasted résumés and the rate limit live in the server process: they are lost on restart and not shared between instances. The résumé stays in memory until the conversation is reset.
  - *Idea:* a persistent checkpointer (e.g. SQLite or Postgres) with expiry, and a shared rate limiter.
- **Regex-only injection checks.** Layer 1 catches explicit attack wording only; paraphrased, translated or encoded attacks reach the model. Layer 2 catches verbatim leaks of 8+ words only.
  - With layer 2, a leaked answer is visible for a moment before it is replaced, and the leak stays in the thread memory.
  - Indirect injection is tested with two mocked cases.
  - *Idea:* a classifier model as a third layer, if a measured gain justifies the extra latency and cost.
- **Unofficial job API.** The Jobsuche endpoint and its public key can change without notice (v4 already returns 403).
