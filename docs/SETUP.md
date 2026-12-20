# Setup and tests

Back to the [README](../README.md#full-setup-and-tests). How to run each evaluation: [EVALUATION.md](EVALUATION.md#how-to-run-the-evaluations). How the database was designed and checked: [SUPABASE_PLAN.md](SUPABASE_PLAN.md).

## Setup from scratch

Tested on macOS (Apple Silicon) with the versions below. The app keeps three things in a Supabase Postgres database: the report chunks with their embeddings (schema `rag`), the conversations (`agent_state`) and the rate limit (`app`). The tests need none of this (see [Tests](#tests)).

**Prerequisites**

- Node.js ≥ 20.9 (tested with 22.23) and npm (tested with 10.9).
- An [OpenRouter](https://openrouter.ai) API key. It is used for the chat model `openai/gpt-4o-mini` and the embeddings `openai/text-embedding-3-small`.
- A [Supabase](https://supabase.com) account. The Supabase CLI runs through `npx` in a pinned version (`supabase@3.4.0`); nothing is installed globally.
- `openssl` for one random secret (on macOS and most Linux systems already there).
- Only for the RAGAs evaluation: Python 3.11 or 3.12 and [uv](https://docs.astral.sh/uv/) (tested with Python 3.11.7, uv 0.12).

**1. Clone and install**

```bash
git clone https://github.com/johannesjones/career-advisor.git
cd career-advisor
npm ci                                # exact versions from package-lock.json
cp .env.example .env.local            # all further values go into .env.local, never into a committed file
```

Set `OPENROUTER_API_KEY` in `.env.local`.

**2. Create the Supabase project and apply the schema**

In the Supabase dashboard, create a project in an EU region (this project uses Frankfurt, `eu-central-1`) and keep its database password. Then:

```bash
npx supabase@3.4.0 login
npx supabase@3.4.0 link --project-ref <project-ref>    # the ref is in the project URL
npx supabase@3.4.0 db push --remote                     # applies the 5 files in supabase/migrations/
```

- **`--remote` is needed.** Without it, CLI 3.4.0 targets a local Docker stack, fails to connect and changes nothing.
- **What the migrations create:**
  - the schemas `rag`, `agent_state` and `app`, with RLS on every table;
  - the role `career_app`, which the server uses and which may do only what the app needs;
  - the functions the app calls;
  - two pg_cron jobs, every 15 minutes: one deletes expired conversations, the other deletes old rate-limit hits.
- **The schema exists only as these files.** Nothing is changed in the dashboard. A change is a new migration file, applied with `db push --remote`; a migration that is already applied is never edited.

**3. Connection strings, certificate and secret** (in `.env.local`)

- **`INGEST_DATABASE_URL`:** the session-pooler string from the dashboard's Connect dialog, with the database password. It has user `postgres.<project-ref>` and port 5432, for example `postgresql://postgres.<project-ref>:<database-password>@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`.
  - Only local scripts use it (ingest, password script, checks), never the server.
  - The direct string (`db.<ref>.supabase.co`) does not work with the password script.
- **`DATABASE_CA_CERT=supabase/certs/prod-ca-2021.crt`:** set it before the next step.
  - Supabase signs the pooler's certificate with its own CA, which Node does not trust. Without the file, every connection stops with "self-signed certificate in certificate chain".
  - The file is the Supabase Root 2021 CA from the dashboard (Project Settings → Database → SSL Configuration). It is a public certificate and is committed.
  - TLS is always on, and the certificate is always verified.
- **`RATE_LIMIT_SECRET`:** set it to the output of `openssl rand -hex 32` (at least 32 characters).
  - The rate limit stores an HMAC of each client's IP with this secret, never the IP.
  - The server does not start without it. Changing it resets the limit.

Then let the script set the password of `career_app`:

```bash
npm run db:set-app-password -- --generate
```

- **What it does:** it generates a random 32-character password, sets it on `career_app` and writes `DATABASE_URL` into `.env.local`. That is the transaction-pooler string (port 6543, user `career_app.<project-ref>`), derived from `INGEST_DATABASE_URL`.
- **The password is never printed**, and only its SCRAM verifier is sent to the database.
- **When it refuses:** if `DATABASE_URL` already has a value. To generate a new password, delete that line first.
- **Choosing the password yourself:** `npm run db:set-app-password` asks for it twice (not echoed). Then you put it into `DATABASE_URL` yourself.
- **Optional, free check:** `npm run db:check` makes no model calls and writes nothing. It checks the applied migrations, RLS, the functions and the privileges of `career_app` and the Data API roles, and logs in as `career_app` with TLS.

**4. Load the report**

```bash
mkdir -p data/raw                     # the report PDF is not in the repo (licence, see data/SOURCES.md)
curl -fL -A "Mozilla/5.0" -o data/raw/WEF_Future_of_Jobs_Report_2025.pdf \
  https://reports.weforum.org/docs/WEF_Future_of_Jobs_Report_2025.pdf
shasum -a 256 data/raw/WEF_Future_of_Jobs_Report_2025.pdf   # f25987c0…1271 is the ingested file

npm run ingest -- --dry-run           # free: loads and splits the PDF and compares it with the database; writes nothing
npm run ingest                        # 895 chunks; the embeddings cost under half a cent
```

- **Downloading the PDF:** the server answers curl's default user agent with a 504 error page, hence `-A`; `-f` makes curl fail instead of saving that page as the PDF. Opening the URL in a browser and saving the file to `data/raw/` works as well.
- **How the ingest writes:** it embeds all chunks first, so a failed embedding call writes nothing. Then, in one transaction as `postgres`, it writes them as a new version, switches the app to it and deletes the previous version. A running app sees either the old or the new version, never a mix.
- **Going back to a known state:** run the same ingest from the PDF. Before that, `--dry-run` shows whether the stored chunks still match the PDF. `npm run db:check-reingest` (free) checks that exactly one version with 895 chunks is active and that single-mode search still returns the recorded results.

**5. Run the app**

```bash
npm run dev                           # http://localhost:3000
```

- **Production build instead:** `npm run build && npm start`. The build itself needs no `.env.local`.
- **When the server refuses to start:** it checks two things first. `RATE_LIMIT_SECRET` must be set, and LangSmith tracing (`LANGSMITH_TRACING` and similar) must be off, because tracing would send résumé text to the tracing service.
- **When the database does not answer:** every chat request gets 503 "The service is temporarily unavailable. Please try again in a minute." (screenshot 07), because the rate limit and the conversations need the database too. If only the report search fails while the database answers, `search_knowledge_base` returns a readable error and the other tools keep working.
- **What is stored, and for how long:**
  - **A conversation** is deleted 24 hours after its last message, or at once with "New conversation".
  - **An attached résumé** is used for one message by `analyze_resume` only. The stored message holds a placeholder. The analysis result, with its short quotes, is stored with the conversation.
  - **The rate limit** keeps the HMAC key and the time of each request. A pg_cron job deletes them every 15 minutes once they are older than an hour.
- **Environment variables** (`.env.example`):
  - `OPENROUTER_API_KEY`, `DATABASE_URL`, `DATABASE_CA_CERT`, `RATE_LIMIT_SECRET`: required by the server.
  - `INGEST_DATABASE_URL`: only for the local scripts.
  - `RAG_QUERY_MODE`: `multi` by default, or `single` for plain similarity search.
  - `CHAT_MODEL`, `EMBEDDING_MODEL`: optional, empty means the defaults in `lib/config.ts`. A different embedding model needs a new ingest, and the table accepts only 1536-dimensional vectors.

  The keys and connection strings are used only on the server and are never sent to the browser.

## Tests

```bash
npm test                 # 172 unit tests (Node test runner via tsx)
npm run lint
npm run typecheck        # next typegen (generates Next.js types such as LayoutProps) + tsc --noEmit
```

- **The tests need no network, no database server and no secrets.** Models and APIs are replaced by recorded fixtures and fakes.
- **The SQL tests** apply all migrations in order to [PGlite](https://pglite.dev), a Postgres that runs inside the test process, with pgvector. Then they check the functions, RLS and the privileges of each role.
- **CI:** GitHub Actions runs `npm ci`, lint, typecheck and the tests on every push and pull request (`.github/workflows/ci.yml`), without any secret.

Checks against your Supabase project (free; they need `.env.local`, make no model calls and print no connection string):

- `npm run db:check`: the setup after `db push` (see step 3).
- `npm run db:check-reingest`: the active version, the chunk count and single-mode search on recorded query vectors.
- `npm run db:check-agent-state`: the conversation tables, functions, privileges and the pg_cron job.
- `npm run db:check-rate-limit`: the rate-limit table, function, privileges and the pg_cron job.
- `npm run db:thread -- list`: the stored conversations with their timestamps and row counts, no content. Also `rows`, `expire` and `delete` for one thread.

Other CLIs:

- `npm run chat`: a multi-turn agent chat in the terminal.
- `npm run ask -- "<question>"`: the Phase 1 RAG chain.
- `npm run try-tool -- <tool> '<json args>'`: calls one tool by hand.
