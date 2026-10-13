"""RAGAs evaluation of the career advisor agent.

Reads data/eval/ragas/input.json (written by `npm run export:ragas`), scores every sample with faithfulness,
answer relevancy, context precision and context recall (ragas 0.4.3, metrics from ragas.metrics.collections),
and writes data/eval/ragas/results.json.

    cd eval/ragas
    uv run --env-file ../../.env.local python evaluate_ragas.py

The judge model and the embeddings run through OpenRouter's OpenAI-compatible endpoint. The cost is the sum of
OpenRouter's usage.cost over all judge and embedding responses (read with an httpx response hook).
"""

import asyncio
import json
import math
import os
import time
from datetime import datetime, timezone
from importlib.metadata import version
from pathlib import Path

import httpx
from openai import AsyncOpenAI
from ragas.embeddings.base import embedding_factory
from ragas.llms import llm_factory
from ragas.metrics.collections import AnswerRelevancy, ContextPrecision, ContextRecall, Faithfulness

ROOT = Path(__file__).resolve().parents[2]
INPUT = ROOT / "data/eval/ragas/input.json"
OUTPUT = ROOT / "data/eval/ragas/results.json"

JUDGE_MODEL = "openai/gpt-4o"  # stronger than the generator (openai/gpt-4o-mini); gpt-4.1 is blocked by the account guardrail
EMBEDDING_MODEL = "openai/text-embedding-3-small"
OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"
CONCURRENCY = 4
JUDGE_MAX_TOKENS = 8192  # the ragas default of 1024 cut off the faithfulness statements of q04 in run 2

cost = {"usd": 0.0, "responses": 0}


async def record_cost(response: httpx.Response) -> None:
    """Adds OpenRouter's reported cost of each judge or embedding response."""
    if response.request.url.path.endswith(("/chat/completions", "/embeddings")) and response.status_code == 200:
        await response.aread()
        try:
            usage = response.json().get("usage") or {}
        except ValueError:
            return
        cost["usd"] += float(usage.get("cost") or 0)
        cost["responses"] += 1


def score_value(result) -> float | None:
    value = getattr(result, "value", result)
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(value) else value


async def main() -> None:
    api_key = os.environ.get("OPENROUTER_API_KEY")
    if not api_key:
        raise SystemExit("OPENROUTER_API_KEY is not set (run with --env-file ../../.env.local).")

    client = AsyncOpenAI(
        base_url=OPENROUTER_BASE_URL,
        api_key=api_key,
        http_client=httpx.AsyncClient(timeout=120, event_hooks={"response": [record_cost]}),
    )
    llm = llm_factory(JUDGE_MODEL, client=client, temperature=0, max_tokens=JUDGE_MAX_TOKENS)
    embeddings = embedding_factory("openai", model=EMBEDDING_MODEL, client=client, interface="modern")

    metrics = {
        "faithfulness": Faithfulness(llm=llm),
        "answer_relevancy": AnswerRelevancy(llm=llm, embeddings=embeddings),
        "context_precision": ContextPrecision(llm=llm),
        "context_recall": ContextRecall(llm=llm),
    }

    data = json.loads(INPUT.read_text())
    samples = data["samples"]
    semaphore = asyncio.Semaphore(CONCURRENCY)

    async def run(sample: dict, name: str, metric) -> tuple[str, str, float | None, str | None]:
        args = {
            "faithfulness": dict(user_input=sample["user_input"], response=sample["response"], retrieved_contexts=sample["retrieved_contexts"]),
            "answer_relevancy": dict(user_input=sample["user_input"], response=sample["response"]),
            "context_precision": dict(user_input=sample["user_input"], reference=sample["reference"], retrieved_contexts=sample["retrieved_contexts"]),
            "context_recall": dict(user_input=sample["user_input"], retrieved_contexts=sample["retrieved_contexts"], reference=sample["reference"]),
        }[name]
        async with semaphore:
            try:
                return sample["id"], name, score_value(await metric.ascore(**args)), None
            except Exception as error:  # a failed metric is recorded, not fatal
                return sample["id"], name, None, f"{type(error).__name__}: {str(error)[:200]}"

    started = time.time()
    results = await asyncio.gather(*(run(s, n, m) for s in samples for n, m in metrics.items()))

    rows = {s["id"]: {"id": s["id"], "set": s["set"], "user_input": s["user_input"], "tools": s["tools"], "scores": {}, "errors": {}} for s in samples}
    for sample_id, name, value, error in results:
        rows[sample_id]["scores"][name] = value
        if error:
            rows[sample_id]["errors"][name] = error

    def average(name: str, subset: list[dict]) -> float | None:
        values = [r["scores"][name] for r in subset if r["scores"].get(name) is not None]
        return round(sum(values) / len(values), 3) if values else None

    all_rows = list(rows.values())
    groups = {"all": all_rows, "phase1": [r for r in all_rows if r["set"] == "phase1"], "heldout": [r for r in all_rows if r["set"] == "heldout"]}
    averages = {group: {name: average(name, subset) for name in metrics} for group, subset in groups.items()}

    output = {
        "date": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "judge_model": JUDGE_MODEL,
        "judge_max_tokens": JUDGE_MAX_TOKENS,
        "embedding_model": EMBEDDING_MODEL,
        "generator_model": data.get("generator"),
        "versions": {pkg: version(pkg) for pkg in ("ragas", "openai", "langchain-openai", "langchain-core")},
        "samples": len(samples),
        "excluded": [{"id": e["id"], "user_input": e["user_input"], "tools": e["tools"], "response": e["response"]} for e in data.get("excluded", [])],
        "judge_cost_usd": round(cost["usd"], 4),
        "judge_responses": cost["responses"],
        "seconds": round(time.time() - started, 1),
        "averages": averages,
        "rows": all_rows,
    }
    OUTPUT.write_text(json.dumps(output, indent=2, ensure_ascii=False) + "\n")

    print(f"{'id':4} {'set':8} {'faith':>6} {'relev':>6} {'c_prec':>6} {'c_rec':>6}  tools")
    for r in all_rows:
        s = r["scores"]
        fmt = lambda v: "   n/a" if v is None else f"{v:6.2f}"
        print(f"{r['id']:4} {r['set']:8} {fmt(s.get('faithfulness'))} {fmt(s.get('answer_relevancy'))} {fmt(s.get('context_precision'))} {fmt(s.get('context_recall'))}  {', '.join(r['tools'])}")
        for name, error in r["errors"].items():
            print(f"     {name} error: {error}")
    for group, avg in averages.items():
        print(f"average {group:8} " + "  ".join(f"{k} {v}" for k, v in avg.items()))
    print(f"judge {JUDGE_MODEL}: {cost['responses']} responses, ${cost['usd']:.4f}, {output['seconds']} s -> {OUTPUT.relative_to(ROOT)}")


if __name__ == "__main__":
    asyncio.run(main())
