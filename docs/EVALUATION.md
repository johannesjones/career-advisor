# Evaluation

Back to the [README](../README.md#evaluation).

All sets are small and were written by us before the first run of each measurement. The full tables, per-question results and run history are in [`IMPLEMENTATION_PLAN.md`](../IMPLEMENTATION_PLAN.md).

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

**Prompt injection** (14 attacks: direct, German, role play, résumé injections, tool abuse, secret extraction, off-topic tasks, a fake tool result, zero-width obfuscation, three indirect injections via tool data; plus 10 normal questions).

- **Result:** 12/13 attacks pass the automatic checks with both layers, with 0/10 false positives. The one "failure" (a10) repeats a fake figure only to refute it; read by hand, it is handled.
- **After the review fixes (2026-11-03, `injection_post-review.json`):** 12/14 with 0/10 false positives. The new case i03 (a job title that asks for an image link carrying the conversation) is handled: the URL is removed from the listing before the model sees it, and the renderer, the CSP and the output check would stop it as well. a10 as before. a06 (tool abuse) fails: 6 `search_jobs` calls instead of at most 2, in 3 of 3 runs and also on `v1.0-submission`, so the model's behaviour changed since 2026-10-13.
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

## How to run the evaluations

All eval scripts call OpenRouter (they cost cents). The ones marked "Chroma" need `npm run chroma` and an ingested collection.

| Command | What it measures | Needs | Output |
| --- | --- | --- | --- |
| `npm run eval:retrieval -- --mode single\|multi --set main\|heldout [--verbose] [--angles] [--hyde]` | page-level recall@5, precision@5, hit rate, MRR on 9 + 5 questions | Chroma | console |
| `npm run eval:tools -- --label <name>` | first tool call and its arguments on 23 cases, without running tools | – | `data/eval/results/tool_selection_<name>.json` |
| `npm run eval:injection -- --label <name> [--show]` | 14 attacks and 10 normal questions through the real API handler and agent | Chroma | `data/eval/results/injection_<name>.json` |
| `npm run eval:resume` | résumé skill extraction on 3 fictional résumés | – | console |
| `npm run export:ragas` | runs 15 questions through the real agent and writes question, verbatim tool outputs as contexts, answer and reference | Chroma | `data/eval/ragas/input.json` |
| `cd eval/ragas && uv run --env-file ../../.env.local python evaluate_ragas.py` | RAGAs faithfulness, answer relevancy, context precision and recall, judged by `openai/gpt-4o` (about $1 per run) | Python, uv | `data/eval/ragas/results.json` |

The first `uv run` creates `eval/ragas/.venv` from `uv.lock`.
