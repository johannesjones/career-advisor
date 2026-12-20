# Architecture

Back to the [README](../README.md#architecture).

```mermaid
flowchart LR
    subgraph Browser
        UI["Chat UI<br/>app/components/chat.tsx"]
    end
    subgraph Server["Next.js server"]
        API["POST /api/chat<br/>rate limit, zod validation,<br/>input guard (layer 1)"]
        AG["Agent: createAgent + PostgresSaver<br/>gpt-4o-mini via OpenRouter<br/>call limits, cost tracker"]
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
    subgraph PG["Supabase Postgres (EU)"]
        C[("rag: 895 chunks<br/>pgvector")]
        ST[("agent_state: conversations<br/>app: rate limit")]
    end
    BA["Bundesagentur für Arbeit<br/>Jobsuche API v6"]
    ES["Eurostat API<br/>earn_ses22_14"]
    SK["data/skills/*.json"]
    JB["data/jobs/wef_jobs_2025.json"]
    subgraph ING["Ingestion: npm run ingest"]
        PDF["WEF PDF<br/>data/raw/"] --> SPL["unpdf, per-page split<br/>1000/200 + context header"] --> EMB["text-embedding-3-small"]
    end

    UI -- "message, thread id, résumé" --> API --> AG
    API <--> ST
    AG <--> ST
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
2. The route (`app/api/chat/route.ts`, logic in `lib/api/chat.ts`) first applies the per-IP rate limit of 20 per minute, then validates the input with zod.
   - The limit is counted in Postgres (`app.check_rate_limit`, `lib/api/rate-limit.ts`), keyed by an HMAC of the IP with `RATE_LIMIT_SECRET`, so all server instances share it and a restart does not reset it.
   - If the database does not answer within 5 s, the request ends with 503 before any model call (screenshot 07).
3. Input guard layer 1 (`lib/security/input-guard.ts`) normalises the text and rejects explicit injection phrases before any LLM call.
4. The thread store (`lib/agent/thread-store.ts`) runs `agent_state.begin_turn`: a thread whose last message is 24 hours old is deleted first, and the thread's expiry moves 24 hours ahead.
5. The agent (`lib/agent/agent.ts`) runs with the thread's state from a `PostgresSaver` (schema `agent_state`).
   - It chooses tools from their descriptions, at most 6 model calls and 6 tool calls per turn.
   - Every tool returns `{ ok, data, sources, caveats, error }` and never throws.
   - An attached résumé is passed as runtime context and read only by `analyze_resume`. The stored message holds a placeholder with the résumé's length.
6. The events are streamed back as newline-delimited JSON:
   - progress lines and tool cards (`tool_start`, `tool_end`), and answer tokens (`token`);
   - the final result, with sources, tool calls, tokens and cost (`done`).
7. Before `done`, output guard layer 2 (`lib/security/output-guard.ts`) checks the answer for system-prompt leaks, keys and environment dumps. A hit replaces the answer (`answer_replaced`).

**Retrieval inside `search_knowledge_base`** (`lib/rag/query-translation.ts`, `lib/tools/search-knowledge-base.ts`):

- **Multi-Query:** the LLM writes 3 paraphrases of the question. Each of the 4 queries retrieves 10 chunks from Postgres (`rag.match_chunks`, an exact cosine search with pgvector), and RRF (`score = Σ 1/(60 + rank)`) fuses them into the top 5.
- **Economy filter:** if the model sets `economy`, or the query names exactly one of the 55 economies with a country profile, a second, profile-filtered retrieval is fused with the first. Comparison questions keep the running text that way.
- **Results as data:** chunks go to the model inside `<document ref page>` tags, as data.
- **Experiments kept behind options:** single-query mode (`RAG_QUERY_MODE=single`), an "angles" prompt and HyDE (`config.queryStyle`, `config.useHyde`; eval flags `--angles`, `--hyde`). They are off by default; see the evaluation summary.

**Database** (Supabase Postgres in Frankfurt; schema only as files in `supabase/migrations/`; plan and checks in [SUPABASE_PLAN.md](SUPABASE_PLAN.md)):

| Schema | Holds | Cleaned up by |
| --- | --- | --- |
| `rag` | the source document versions and the 895 chunks with their embeddings | a new ingest replaces the version in one transaction |
| `agent_state` | the threads with their expiry and the checkpointer's tables | `begin_turn` before each turn, an app-side sweep at most every 15 minutes, pg_cron every 15 minutes; `delete_thread` for "New conversation" |
| `app` | the rate-limit hits (HMAC key and time) | `check_rate_limit` on each request, pg_cron every 15 minutes (hits older than an hour) |

- **Access control:** RLS is on for every table. The server connects as `career_app` through the transaction pooler, a role with only what the app needs:
  - read the chunks and call `rag.match_chunks`;
  - call the three thread functions and `app.check_rate_limit`;
  - the statements the checkpointer runs on its own tables (select and insert, update where it upserts, no delete).
  - The threads table and the rate-limit table it reaches only through the functions.
- **The Data API roles** (`anon`, `authenticated`, `service_role`) have no access to these schemas.
- **Where it is tested:** the SQL tests apply all migrations in PGlite and check these privileges without a database server; the `db:check*` scripts check the same on the project.

**Code map:**

Which file uses which (arrows point from the caller to the code it uses). For an interactive version with a description of every module, the request steps and the structure decisions, open [`docs/code-map.html`](code-map.html) in a browser after cloning (`open docs/code-map.html` on macOS); GitHub shows HTML files as source only.

![Module map: browser code, request handling, agent, tools, retrieval, shared helpers, external services and the scripts run by hand](code-map.png)


| Path | Contents |
| --- | --- |
| `app/` | the page, the UI components, the API route and the browser helpers in `app/lib/` (stream reader, cost line, chat state) |
| `lib/contract.ts` | the event and result types of the `/api/chat` stream, shared by server and browser |
| `lib/agent/` | the agent, the system prompt, cost tracking, the thread store (expiry and deletion) and the expected database privileges for `agent_state` |
| `lib/tools/` | the six tools (each with its presentation: label, progress text, summary and tool-card details), the registry in `index.ts` and the test fixtures |
| `lib/rag/` | the vector store (search in Postgres, the ingest's versioned write), query translation, `sanitize.ts` for retrieved text and the Phase 1 RAG chain (used by `npm run ask` only) |
| `lib/api/` | the chat handlers, the rate limiters (Postgres and in-memory for tests and the injection eval) and the expected database privileges for `app` |
| `lib/security/` | the input and output guards, the CSP, the server's start checks (`RATE_LIMIT_SECRET`, tracing off) and the SCRAM verifier for the password script |
| `lib/db.ts`, `lib/db-credentials.ts` | the Postgres pools (TLS always verified) and the connection-string helpers of the password script |
| `lib/data/` | the loader for the data extracted from the WEF report (skills, skill scopes, job rankings) |
| `scripts/` | ingestion, the database scripts (password, checks, `thread-db`), the CLIs and the eval scripts |
| `supabase/` | the migrations, the CA certificate and the CLI's project config |
| `eval/ragas/` | the RAGAs project (Python, uv) |
| `data/` | the derived data, the eval sets and the results |
| `IMPLEMENTATION_PLAN.md` | the decisions and measurements, phase by phase |
