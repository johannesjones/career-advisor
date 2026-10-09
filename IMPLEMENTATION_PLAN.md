# Sprint 2 Final Project – Implementation Plan

Career Advisor chatbot with advanced RAG, tool calling and a Next.js UI.
Requirements, optional tasks and grading criteria are defined in `125.md` (repo root) and are **not repeated here**. If the two files disagree, `125.md` wins. This plan only records decisions, architecture and order of work.

## 1. Goal and decisions

- **Domain (decided):** career advisor built on labour-market and skills reports (one of the example domains in `125.md`).
- **UI (decided):** Next.js, TypeScript, App Router (`create-next-app`).
- **Stack:** LangChain.js (v1 interfaces) with OpenRouter, ChromaDB. The LangChain Next.js template is outdated for LangChain v1 and is **not** used.
- **Models via OpenRouter:** `openai/gpt-4o-mini` (chat), `openai/text-embedding-3-small` (embeddings), as in the course notebooks.
- **Repo:** the provided submission repo was cloned and is the project repo from day one.
- **Budget:** 20–25 hours, planned as 25 h (see section 5).

## 2. Architecture

```mermaid
flowchart LR
    UI[Next.js UI] --> V[Input validation]
    V --> QT["Query translation<br/>Multi-Query + RRF"]
    QT --> R[Retriever]
    R <--> C[(ChromaDB)]
    R -->|context| A["Agent + LLM<br/>via OpenRouter"]
    A <--> T["Tools (min. 3)<br/>domain-specific"]
    A -->|"answer + sources + tool results"| UI
    subgraph ING["Knowledge base (offline, once)"]
        S["Sources<br/>PDF, web, CSV"] --> L[Loader + Splitter]
        L --> E[Embeddings]
    end
    E --> C
```

- **Stack notes:** The JS client of ChromaDB works, to my knowledge, with a running Chroma server (local or Docker). Verify this early in Phase 1; otherwise fall back to a local vector store.
- **Agent and memory:** the agent is built with `createAgent` (LangChain v1). A checkpointer with `thread_id` keeps the conversation (start with `InMemorySaver`, `SqliteSaver` if needed). Every tool has exactly one purpose and a precise description, because the model chooses tools by description.
- **Open design decision:** keep retrieval as a fixed step before the agent (as in the diagram), or expose it to the agent as its own tool so it decides when to look things up.
- **Candidate tools** (to be refined together): `search_jobs` (API), `compare_salaries` (calculation), `analyze_resume` (data analysis). The mock tools in `tool_calling_eval` return fixed example data; the real ones must use data from the knowledge base or a real API.
- **Security:** limit and validate input, clearly delimit document content as data in prompts, allow tools only from a fixed list, keep API keys in environment variables only (`.env.local`, plus `.env.example`).

## 3. Query translation

- **Mandatory:** Multi-Query with Reciprocal Rank Fusion (RAG-Fusion). RRF score of a document = sum over all queries of `1 / (k + rank)`, with `k = 60`.
- **Optional second technique:** Step-back prompting or HyDE.
- **Deliberately out of scope:** Q-PRM (needs model training) and LangGraph routing (Sprint 3 topic).
- Be able to explain in the review why the chosen techniques fit the career domain.
- Research source: `rag_advanced_techniques_claude_context.md` (sections 3.2–3.6), kept outside the repo. Its LaTeX formulas are partly corrupted by escape characters (e.g. `\text` became `ext`); verify formulas against the original before using them.

## 4. Course material

| Lesson (course order) | Relevant for the project |
| --- | --- |
| 1 Intro to LangChain and Chains | models, messages, tools, memory and agents as building blocks |
| 2 Retrieval-Augmented Generation | embeddings, BM25 vs. vector vs. hybrid, ChromaDB |
| 3 Integrating RAG with LangChain | loader, splitter, embedding + store, RAG chain; RAGAs evaluation (Python) |
| 4 Function calling and beyond RAGs | tools, `createAgent` with checkpointer, tool-selection evaluation, MCP |

Reference notebooks (Python only, kept outside the repo; use approach and test data, do not copy code one-to-one):

- `sprint2_part3_following_langchain_rag_tutorial`: template for the RAG chain (Phase 1)
- `sprint2_part2_lab3_retrieval_evaluation`: retrieval spot checks, precision/recall@5 (Phase 1)
- `sprint2_part4_function_calling_lab`, `tool_calling_eval`: tools, agent and the 14-case tool-selection test set (Phase 2)
- `rag_eval`: RAGAs evaluation (Phase 4)

The only topic not covered by any lesson is query translation (see section 3).

## 5. Phases and schedule

| Phase | Hours | Work packages | Result |
| --- | --- | --- | --- |
| 0 Preparation | 2 | set up Next.js and TypeScript environment in the cloned repo, choose optional tasks, review lesson 4, read the query-translation research | repo runs, decisions recorded |
| 1 Knowledge base + RAG | 5 | collect and clean sources, loader, splitter, embeddings, ChromaDB, first RAG chain, retrieval spot checks (precision and recall as in the retrieval lab) | questions are answered with matching chunks |
| 2 Advanced RAG + tools | 6 | query translation (Multi-Query with RRF), 3 tools, agent with conversation history, domain-specific prompts, tool-selection test set after `tool_calling_eval` (14 cases, including no-tool cases) adapted to our own tools | agent picks tools correctly, answers cite sources |
| 3 UI + security | 4 | Next.js chat with streaming, show sources and tool results, progress indicator, input validation, error handling | **Gate: mandatory part works end to end (at about 17 h)** |
| 4 Optional tasks | 6 | medium: protection against prompt injection, token and cost display. Hard: RAGAs evaluation as a small Python script (uv) over exported JSON outputs with the fields `user_input`, `retrieved_contexts`, `response`, `reference`; alternative: tools as MCP servers. Optional easy: source citations, history export | 2 medium + 1 hard task done |
| 5 Wrap-up | 2 | README, screenshots, reflection, review preparation, push, schedule review | submission |

- Optional tasks start only after the gate. If Phase 4 falls behind, reduce the RAGAs evaluation to the faithfulness metric.
- Why these optional tasks: RAGAs is practised in lab 3 (a Python library, hence the JSON export from the TypeScript app), prompt-injection protection also satisfies the security criterion, and OpenRouter returns token counts with each response. Alternative from lesson 4: connect tools of a public remote MCP server (medium) or implement our tools as MCP servers (hard).

## 6. Risks

| Risk | Consequence | Countermeasure |
| --- | --- | --- |
| Knowledge base too large or messy | poor retrieval, high ingestion effort | start small (about 10–30 documents), clean sources first |
| Vector store setup in TypeScript | lost time at the start | test ChromaDB first in Phase 1, otherwise use a local vector store |
| Query translation has no lesson, research is very broad | slow start | limit scope: Multi-Query with RRF, second technique optional |
| Hallucinations despite context | answers not verifiable | system prompt "use context only", show sources, RAGAs faithfulness (target ≥ 0.8) |
| Prompt injection via user input or documents | security criterion missed | input validation, delimiters in prompts, tool allow-list |
| Wrong tool choice or wrong parameters | agent gives wrong results or calls tools needlessly | precise tool descriptions, test set with no-tool cases |

## 7. Open decisions

- [x] Domain fixed (career advisor); knowledge sources still to be chosen
- [x] Next.js as UI
- [ ] Which optional tasks (proposal in section 5)
- [ ] Review date and submission date

## 8. Submission checklist

Submission is via the provided GitHub repo, then the project review is scheduled.

- [ ] Knowledge base documented in the repo (sources, licence, ingestion script)
- [ ] Mandatory requirements and chosen optional tasks ticked off against `125.md`
- [ ] README with setup, architecture, example dialogues and screenshots
- [ ] Reflection: known weaknesses and concrete improvement ideas
- [ ] Explanation prepared for the review: RAG flow, tool calling, edge cases
- [ ] Repo pushed, review booked

## 9. Next steps

1. Choose the optional tasks.
2. Set up Next.js in the cloned repo.
3. Review lesson 4 and read the query-translation research.
4. Start Phase 1.
