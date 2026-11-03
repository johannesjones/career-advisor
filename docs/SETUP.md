# Setup and tests

Back to the [README](../README.md#full-setup-and-tests). How to run each evaluation: [EVALUATION.md](EVALUATION.md#how-to-run-the-evaluations).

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

mkdir -p data/raw                     # the report PDF is not in the repo (licence, see data/SOURCES.md)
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
  - `CHAT_MODEL`, `EMBEDDING_MODEL`, `CHROMA_HOST`, `CHROMA_PORT`: optional, empty means the defaults in `lib/config.ts`. A different embedding model needs a new ingest; a different Chroma port needs `npm run chroma -- --port <port>`.

  The key is used only on the server and is never sent to the browser.

## Tests

```bash
npm test                 # 103 unit tests (Node test runner via tsx), no network and no API key needed
npm run lint
npm run typecheck        # next typegen (generates Next.js types such as LayoutProps) + tsc --noEmit
```

GitHub Actions runs `npm ci`, lint, typecheck and the tests on every push and pull request (`.github/workflows/ci.yml`).

Other CLIs:

- `npm run chat`: a multi-turn agent chat in the terminal.
- `npm run ask -- "<question>"`: the Phase 1 RAG chain.
- `npm run try-tool -- <tool> '<json args>'`: calls one tool by hand.
