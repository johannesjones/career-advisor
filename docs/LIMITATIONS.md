# Known limitations and improvement ideas

Back to the [README](../README.md#known-limitations).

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
- **Open zod advisory.** `npm audit` reports a high-severity advisory for the installed zod 3.25.76 (GHSA-mrhx-c7xc-m3w5: memory exhaustion when validating oversized constrained collections); the `openai` package used by LangChain depends on the same zod. The fix is in zod 4.6.6, a major-version change, so it was not made before the review.
  - The exposure is small: the only user input zod validates is the chat request, whose schema has no lists, and the request body is capped at 20,000 characters before it is parsed. Tool arguments come from the model and are bounded by its output length.
  - *Idea:* move to zod 4 once the LangChain packages in use are confirmed to work with it, then re-run the tests and evals.
