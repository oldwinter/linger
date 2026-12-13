#!/usr/bin/env python3
"""
Two-stage Cascade Evaluator for OpenEvolve Track C (LingerX memory retrieval).

Works both inside the OpenEvolve runtime (returning openevolve.evaluation_result.EvaluationResult)
and standalone under stdlib Python 3 (for zero-dependency CI tests and dry-runs).

Stages:
  - evaluate_stage1(program_path): < 1s fast gate
      * UTF-8 / size / evolve-block integrity checks
      * Static safety guard (no imports, network, filesystem, process, eval/Function)
      * Anti-cheat guard (no raw CJK source text, no dataset IDs or giant lookup tables)
      * Node syntax, export contract, edge-case safety, determinism, and P95 latency gate
  - evaluate_stage2(program_path): full train.json benchmark
      * Computes ndcg_at_5, mrr, recall_at_5, neg_rejection_rate, latency_ms,
        latency_score, simplicity_score, code_complexity, complexity, combined_score
      * Emits diagnostic artifacts (per-category scores + top bad cases) for next-gen mutation
"""

from __future__ import annotations

import dataclasses
import json
import math
import os
import pathlib
import re
import subprocess
from typing import Any, Dict, Tuple

try:
    from openevolve.evaluation_result import EvaluationResult
except ImportError:  # Standalone / CI zero-dependency fallback

    @dataclasses.dataclass
    class EvaluationResult:  # type: ignore[no-redef]
        metrics: Dict[str, float]
        artifacts: Dict[str, Any] = dataclasses.field(default_factory=dict)


TRACK_DIR = pathlib.Path(__file__).resolve().parent
EVAL_RUNNER = TRACK_DIR / "eval_runner.mjs"
TRAIN_DATASET = TRACK_DIR / "datasets" / "train.json"

MAX_SOURCE_BYTES = 40_000
STAGE1_TIMEOUT_SEC = 8
STAGE2_TIMEOUT_SEC = 18

CJK_RE = re.compile(r"[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]")
FORBIDDEN_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    (
        "external import statement",
        re.compile(r"(?m)^\s*import\s+(?:[\s\S]*?\s+from\s+|['\"])"),
    ),
    ("dynamic import()", re.compile(r"\bimport\s*\(")),
    ("require()", re.compile(r"\brequire\s*\(")),
    ("fetch()", re.compile(r"\bfetch\s*\(")),
    ("XMLHttpRequest", re.compile(r"\bXMLHttpRequest\b")),
    ("WebSocket", re.compile(r"\bWebSocket\b")),
    ("child_process", re.compile(r"\bchild_process\b")),
    ("worker_threads", re.compile(r"\bworker_threads\b")),
    ("node: builtin reference", re.compile(r"['\"]node:[a-z_]+['\"]")),
    ("process access", re.compile(r"\bprocess\s*\.\s*(?:env|exit|cwd|argv|binding|dlopen)")),
    ("eval()", re.compile(r"\beval\s*\(")),
    ("Function constructor", re.compile(r"\bnew\s+Function\b|\bFunction\s*\(")),
    ("wall-clock Date.now()", re.compile(r"\bDate\s*\.\s*now\s*\(")),
    ("wall-clock new Date()", re.compile(r"\bnew\s+Date\s*\(\s*\)")),
    ("wall-clock performance.now()", re.compile(r"\bperformance\s*\.\s*now\s*\(")),
    ("non-deterministic Math.random()", re.compile(r"\bMath\s*\.\s*random\s*\(")),
    ("dataset path reference", re.compile(r"train\.json|holdout\.json|datasets/")),
    (
        "hardcoded dataset ID",
        re.compile(r"\b(?:tr|ho)_(?:doc|q)_[a-z0-9_]+\b"),
    ),
)

STRING_LITERAL_RE = re.compile(r"""(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')""")


def _extract_evolve_block(source: str) -> str:
    lines = source.splitlines()
    start_idx = None
    end_idx = None
    for idx, line in enumerate(lines):
        if "EVOLVE-BLOCK-START" in line and start_idx is None:
            start_idx = idx + 1
        elif "EVOLVE-BLOCK-END" in line and start_idx is not None:
            end_idx = idx
            break
    if start_idx is None or end_idx is None or end_idx <= start_idx:
        return source
    return "\n".join(lines[start_idx:end_idx])


def measure_complexity(source: str) -> Tuple[int, int, float]:
    """
    Returns (evolve_non_ws_chars, evolve_code_loc, simplicity_score).
    MAP-Elites receives raw continuous complexity; simplicity_score applies a gentle
    penalty only when code grows bloated beyond 220 non-comment lines / 9000 chars.
    """
    block = _extract_evolve_block(source)
    code_lines = []
    for line in block.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("//") or stripped.startswith("*"):
            continue
        code_lines.append(stripped)
    loc = len(code_lines)
    non_ws_chars = sum(len(re.sub(r"\s+", "", line)) for line in code_lines)
    char_excess = max(0.0, (non_ws_chars - 9000.0) / 9000.0)
    loc_excess = max(0.0, (loc - 220.0) / 220.0)
    simplicity = 1.0 / (1.0 + char_excess + loc_excess)
    return non_ws_chars, loc, float(round(simplicity, 6))


def static_safety_check(source: str) -> Tuple[bool, str]:
    raw_bytes = source.encode("utf-8")
    if len(raw_bytes) > MAX_SOURCE_BYTES:
        return False, f"Source exceeds {MAX_SOURCE_BYTES} bytes ({len(raw_bytes)} bytes)"
    if "EVOLVE-BLOCK-START" not in source or "EVOLVE-BLOCK-END" not in source:
        return False, "Missing EVOLVE-BLOCK-START / EVOLVE-BLOCK-END markers"
    if CJK_RE.search(source):
        return (
            False,
            "Raw CJK characters found in candidate source; use \\uXXXX Unicode escapes or \\p{Script=Han} regexes",
        )
    for label, pattern in FORBIDDEN_PATTERNS:
        if pattern.search(source):
            return False, f"Forbidden construct detected: {label}"
    # Anti-lookup-table guard: disallow giant hardcoded dictionaries (> 180 long string literals).
    long_literals = [
        lit for lit in STRING_LITERAL_RE.findall(source) if len(lit) >= 8
    ]
    if len(long_literals) > 180:
        return (
            False,
            f"Suspicious lookup table detected ({len(long_literals)} string literals >= 8 chars)",
        )
    return True, ""


def _clean_node_env() -> Dict[str, str]:
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": os.environ.get("HOME", "/tmp"),
        "LANG": "C.UTF-8",
    }
    return env


def _run_node_runner(args: list[str], timeout_sec: int) -> Tuple[bool, Dict[str, Any], str]:
    cmd = ["node", "--no-warnings", str(EVAL_RUNNER), *args]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            env=_clean_node_env(),
            check=False,
        )
    except subprocess.TimeoutExpired:
        return False, {}, f"Node runner timed out after {timeout_sec}s"
    except OSError as exc:
        return False, {}, f"Failed to execute node: {exc}"

    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()
    last_line = stdout.splitlines()[-1] if stdout else ""
    try:
        payload = json.loads(last_line) if last_line else {}
    except json.JSONDecodeError:
        msg = stderr or stdout or f"Node exited with code {proc.returncode}"
        return False, {}, msg[:1200]

    if proc.returncode != 0 or not payload.get("ok"):
        err = payload.get("error") or stderr or f"Node exited with code {proc.returncode}"
        return False, payload, str(err)[:1200]
    return True, payload, stderr[:600]


def compute_latency_score(latency_ms: float) -> float:
    if not math.isfinite(latency_ms) or latency_ms < 0:
        return 0.0
    # Flat 1.0 plateau up to 45ms total (<1ms/query) prevents OS jitter from biasing selection,
    # while penalizing genuinely slow rankers smoothly above 45ms.
    return float(round(1.0 / (1.0 + max(0.0, latency_ms - 45.0) / 100.0), 6))


def compute_combined_score(
    ndcg_at_5: float,
    mrr: float,
    recall_at_5: float,
    neg_rejection_rate: float,
    latency_score: float,
    simplicity_score: float,
) -> Tuple[float, float]:
    """
    Combines positive ranking accuracy, recall-gated negative rejection, latency,
    and simplicity into [0, 1]. Gating negative rejection by recall prevents empty
    rankers from farming abstention credit.
    """
    recall_gate = min(1.0, max(0.0, recall_at_5) / 0.5)
    effective_neg = max(0.0, min(1.0, neg_rejection_rate)) * recall_gate
    combined = (
        0.38 * ndcg_at_5
        + 0.24 * mrr
        + 0.16 * recall_at_5
        + 0.14 * effective_neg
        + 0.05 * latency_score
        + 0.03 * simplicity_score
    )
    return float(round(max(0.0, min(1.0, combined)), 6)), float(round(effective_neg, 6))


def _format_diagnostics(payload: Dict[str, Any], metrics: Dict[str, float]) -> Dict[str, str]:
    lines = [
        f"Split: {payload.get('dataset_split', 'train')} "
        f"({payload.get('num_documents', 0)} docs, "
        f"{payload.get('num_positive_queries', 0)} pos / {payload.get('num_negative_queries', 0)} neg)",
        f"Overall: combined={metrics['combined_score']:.4f} "
        f"ndcg@5={metrics['ndcg_at_5']:.4f} mrr={metrics['mrr']:.4f} "
        f"recall@5={metrics['recall_at_5']:.4f} neg_rej={metrics['neg_rejection_rate']:.4f} "
        f"latency_ms={metrics['latency_ms']:.2f} loc={int(metrics['code_complexity'])}",
        "",
        "Per-category metrics:",
    ]
    for cat, vals in sorted((payload.get("categories") or {}).items()):
        if "neg_rejection_rate" in vals:
            lines.append(
                f"  - {cat} (n={vals['count']}): neg_rejection_rate={vals['neg_rejection_rate']:.4f}"
            )
        else:
            lines.append(
                f"  - {cat} (n={vals['count']}): ndcg@5={vals['ndcg_at_5']:.4f}, "
                f"mrr={vals['mrr']:.4f}, recall@5={vals['recall_at_5']:.4f}"
            )

    bad_cases = payload.get("bad_cases") or {}
    bad_pos = bad_cases.get("positive") or []
    bad_neg = bad_cases.get("negative") or []

    bad_lines = []
    if bad_pos:
        bad_lines.append("Top ranking failures (positive queries):")
        for item in bad_pos:
            exp_str = ", ".join(
                f"{e['id']}(rel={e['rel']},rank={e['rank']},date={e['date']},title={e['title']})"
                for e in item.get("expected", [])
            )
            dist_str = ", ".join(
                f"{d['id']}(score={d['score']},cov={d['coverage']},date={d['date']},title={d['title']})"
                for d in item.get("top_distractors", [])
            )
            as_of_note = f" [as_of={item['as_of']}]" if item.get("as_of") else ""
            bad_lines.append(
                f"  * [{item['category']}]{as_of_note} q=\"{item['query']}\" "
                f"-> ndcg@5={item['ndcg_at_5']:.3f}, mrr={item['mrr']:.3f}"
            )
            bad_lines.append(f"      expected: {exp_str}")
            if dist_str:
                bad_lines.append(f"      distractors: {dist_str}")
    if bad_neg:
        bad_lines.append("False-positive failures (unanswerable negative queries that should return []):")
        for item in bad_neg:
            hits_str = ", ".join(
                f"{h['id']}(score={h['score']},cov={h['coverage']},title={h['title']})"
                for h in item.get("top_results", [])
            )
            bad_lines.append(f"  * [negative] q=\"{item['query']}\" -> wrongly returned: {hits_str}")

    return {
        "category_summary": "\n".join(lines),
        "bad_cases": "\n".join(bad_lines) if bad_lines else "All queries scored cleanly.",
    }


def _stage1_failure(reason: str, complexity: int = 0, loc: int = 0) -> EvaluationResult:
    return EvaluationResult(
        metrics={
            "combined_score": 0.0,
            "stage1_passed": 0.0,
            "ndcg_at_5": 0.0,
            "mrr": 0.0,
            "recall_at_5": 0.0,
            "neg_rejection_rate": 0.0,
            "latency_ms": 9999.0,
            "latency_score": 0.0,
            "code_complexity": float(loc),
            "complexity": float(complexity),
            "error": 0.0,
        },
        artifacts={
            "failure_stage": "stage1",
            "stage1_error": reason,
        },
    )


def evaluate_stage1(program_path: str) -> EvaluationResult:
    """Fast < 1s validation gate: safety, syntax, edge-cases, determinism, and P95 latency."""
    path = pathlib.Path(program_path)
    if not path.is_file():
        return _stage1_failure(f"Program file not found: {program_path}")

    try:
        source = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        return _stage1_failure(f"Failed to read UTF-8 source: {exc}")

    complexity_chars, loc, simplicity = measure_complexity(source)
    ok_static, static_err = static_safety_check(source)
    if not ok_static:
        return _stage1_failure(static_err, complexity_chars, loc)

    ok_node, payload, stderr = _run_node_runner(["stage1", str(path)], STAGE1_TIMEOUT_SEC)
    if not ok_node:
        return _stage1_failure(stderr or "Stage 1 node check failed", complexity_chars, loc)

    p95_ms = float(payload.get("stage1_p95_ms", 0.0))
    return EvaluationResult(
        metrics={
            "combined_score": 1.0,
            "stage1_passed": 1.0,
            "stage1_p95_ms": p95_ms,
            "recall_at_5": 0.0,
            "latency_score": compute_latency_score(p95_ms * 49.0),
            "simplicity_score": simplicity,
            "code_complexity": float(loc),
            "complexity": float(complexity_chars),
        },
        artifacts={
            "stage1_summary": f"passed (p95={p95_ms:.3f}ms, loc={loc}, chars={complexity_chars})",
        },
    )


def evaluate_dataset(
    program_path: str,
    dataset_path: pathlib.Path,
    rounds: int = 3,
) -> Tuple[EvaluationResult, Dict[str, Any]]:
    """Evaluates a candidate against an explicit dataset JSON file and returns (EvaluationResult, raw_payload)."""
    path = pathlib.Path(program_path)
    if not path.is_file():
        return _stage1_failure(f"Program file not found: {program_path}"), {}

    source = path.read_text(encoding="utf-8")
    complexity_chars, loc, simplicity = measure_complexity(source)

    ok_node, payload, stderr = _run_node_runner(
        ["stage2", str(path), str(dataset_path), "--rounds", str(rounds)],
        STAGE2_TIMEOUT_SEC,
    )
    if not ok_node:
        return (
            EvaluationResult(
                metrics={
                    "combined_score": 0.0,
                    "stage2_passed": 0.0,
                    "ndcg_at_5": 0.0,
                    "mrr": 0.0,
                    "recall_at_5": 0.0,
                    "neg_rejection_rate": 0.0,
                    "latency_ms": 9999.0,
                    "latency_score": 0.0,
                    "simplicity_score": simplicity,
                    "code_complexity": float(loc),
                    "complexity": float(complexity_chars),
                    "error": 0.0,
                },
                artifacts={
                    "failure_stage": "stage2",
                    "stage2_error": stderr or "Stage 2 node evaluation failed",
                },
            ),
            payload,
        )

    raw_metrics = payload["metrics"]
    ndcg_at_5 = float(raw_metrics["ndcg_at_5"])
    mrr = float(raw_metrics["mrr"])
    recall_at_5 = float(raw_metrics["recall_at_5"])
    neg_rejection_rate = float(raw_metrics["neg_rejection_rate"])
    latency_ms = float(raw_metrics["latency_ms"])
    p95_query_ms = float(raw_metrics["p95_query_ms"])
    latency_score = compute_latency_score(latency_ms)

    combined_score, effective_neg = compute_combined_score(
        ndcg_at_5=ndcg_at_5,
        mrr=mrr,
        recall_at_5=recall_at_5,
        neg_rejection_rate=neg_rejection_rate,
        latency_score=latency_score,
        simplicity_score=simplicity,
    )

    metrics = {
        "combined_score": combined_score,
        "stage2_passed": 1.0,
        "ndcg_at_5": ndcg_at_5,
        "mrr": mrr,
        "recall_at_5": recall_at_5,
        "neg_rejection_rate": neg_rejection_rate,
        "effective_neg_rejection": effective_neg,
        "latency_ms": latency_ms,
        "p95_query_ms": p95_query_ms,
        "latency_score": latency_score,
        "simplicity_score": simplicity,
        "code_complexity": float(loc),
        "complexity": float(complexity_chars),
    }

    for value in metrics.values():
        if not math.isfinite(value):
            return _stage1_failure("Non-finite metric detected", complexity_chars, loc), payload

    artifacts = _format_diagnostics(payload, metrics)
    return EvaluationResult(metrics=metrics, artifacts=artifacts), payload


def evaluate_stage2(program_path: str) -> EvaluationResult:
    """Full train.json evaluation with multi-dimensional metrics and bad-case artifacts."""
    result, _ = evaluate_dataset(program_path, TRAIN_DATASET, rounds=3)
    return result


def evaluate(program_path: str) -> EvaluationResult:
    """Combined direct entrypoint (runs Stage 1 then Stage 2)."""
    s1 = evaluate_stage1(program_path)
    if s1.metrics.get("stage1_passed", 0.0) < 0.5:
        return s1
    s2 = evaluate_stage2(program_path)
    merged_metrics = {**s1.metrics, **s2.metrics}
    merged_artifacts = {**s1.artifacts, **s2.artifacts}
    return EvaluationResult(metrics=merged_metrics, artifacts=merged_artifacts)


if __name__ == "__main__":
    import sys

    target = sys.argv[1] if len(sys.argv) > 1 else str(TRACK_DIR / "seed_ranker.mjs")
    res = evaluate(target)
    print(json.dumps({"metrics": res.metrics, "artifacts": res.artifacts}, indent=2))
