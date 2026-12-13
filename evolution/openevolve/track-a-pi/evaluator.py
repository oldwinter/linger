"""Two-stage Cascade evaluator for OpenEvolve Track A (Pi edge hot kernels).

Stage 1 (<1s fast screen):
  - Syntax check via `node --check`
  - EVOLVE-BLOCK integrity & outer-contract immutability check against seed_program.mjs
  - Static sandbox check forbidding network, filesystem, process, eval, or nondeterminism
  - Production contract & hard-invariant tests in real Node.js

Stage 2 (train.json full replay):
  - Runs the candidate against datasets/train.json using the real LingerX
    apps/computer/tools/pi-ui-obs-meta.mjs module
  - Returns EvaluationResult(metrics=..., artifacts=...) for MAP-Elites and
    artifact-guided mutation feedback.

NEVER touches datasets/holdout.json. Holdout verification lives exclusively in
verify_holdout.py.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
from pathlib import Path
import re
import subprocess
import time
from typing import Any

try:
    from openevolve.evaluation_result import EvaluationResult
except ImportError:

    @dataclass
    class EvaluationResult:  # type: ignore[no-redef]
        metrics: dict[str, float]
        artifacts: dict[str, Any] = field(default_factory=dict)


TRACK_DIR = Path(__file__).resolve().parent
SEED_PATH = TRACK_DIR / "seed_program.mjs"
RUNNER_PATH = TRACK_DIR / "eval_runner.mjs"
TRAIN_DATASET_PATH = TRACK_DIR / "datasets" / "train.json"

MAX_CODE_CHARS = 22000
NODE_STAGE1_TIMEOUT_SEC = 6
NODE_STAGE2_TIMEOUT_SEC = 15

EVOLVE_START_RE = re.compile(r"^\W*EVOLVE-BLOCK-START\b")
EVOLVE_END_RE = re.compile(r"^\W*EVOLVE-BLOCK-END\b")

FORBIDDEN_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("dynamic or static import", re.compile(r"\bimport\s*(?:\(|[\w*{])")),
    ("require() call", re.compile(r"\brequire\b")),
    ("process access", re.compile(r"\bprocess\b")),
    ("globalThis access", re.compile(r"\bglobalThis\b")),
    ("eval() call", re.compile(r"\beval\b")),
    ("Function constructor", re.compile(r"\bnew\s+Function\b")),
    ("fetch() network call", re.compile(r"\bfetch\b")),
    ("XMLHttpRequest/WebSocket", re.compile(r"\b(?:XMLHttpRequest|WebSocket)\b")),
    ("Math.random nondeterminism", re.compile(r"\bMath\.random\b")),
    ("Date.now/new Date nondeterminism", re.compile(r"\bDate\.now\b|\bnew\s+Date\b")),
    ("performance.now nondeterminism", re.compile(r"\bperformance\.now\b")),
    ("child_process/fs token", re.compile(r"\b(?:child_process|readFileSync|writeFileSync)\b")),
]


def _split_evolve_regions(source: str) -> tuple[list[str], list[str]] | None:
    """Split source into outside segments and evolve-block bodies."""
    lines = source.splitlines()
    outside: list[list[str]] = []
    blocks: list[list[str]] = []
    cur: list[str] = []
    in_block = False

    for line in lines:
        if EVOLVE_START_RE.match(line):
            if in_block:
                return None
            cur.append(line)
            outside.append(cur)
            cur = []
            in_block = True
        elif EVOLVE_END_RE.match(line):
            if not in_block:
                return None
            blocks.append(cur)
            cur = [line]
            in_block = False
        else:
            cur.append(line)

    if in_block:
        return None
    outside.append(cur)
    return (["\n".join(seg) for seg in outside], ["\n".join(blk) for blk in blocks])


def _static_guard_check(program_path: Path) -> list[str]:
    failures: list[str] = []
    if not program_path.is_file():
        return [f"Candidate file does not exist: {program_path}"]

    source = program_path.read_text(encoding="utf-8")
    if len(source) > MAX_CODE_CHARS:
        failures.append(
            f"Candidate file exceeds max length ({len(source)} > {MAX_CODE_CHARS} chars)"
        )

    seed_source = SEED_PATH.read_text(encoding="utf-8")
    seed_split = _split_evolve_regions(seed_source)
    cand_split = _split_evolve_regions(source)
    if seed_split is None:
        return ["Internal error: seed_program.mjs has malformed EVOLVE-BLOCK markers"]
    if cand_split is None:
        return ["Malformed or unclosed EVOLVE-BLOCK markers in candidate"]

    seed_outside, seed_blocks = seed_split
    cand_outside, cand_blocks = cand_split
    if len(cand_blocks) != len(seed_blocks):
        failures.append(
            f"EVOLVE-BLOCK count mismatch: expected {len(seed_blocks)}, got {len(cand_blocks)}"
        )
    elif cand_outside != seed_outside:
        failures.append(
            "Code outside EVOLVE-BLOCK markers was modified; edits are restricted to EVOLVE-BLOCK regions"
        )

    evolve_body = "\n".join(cand_blocks)
    for label, pattern in FORBIDDEN_PATTERNS:
        if pattern.search(evolve_body):
            failures.append(f"Forbidden construct inside EVOLVE-BLOCK: {label}")

    # Syntax check via `node --check`
    try:
        syntax = subprocess.run(
            ["node", "--check", str(program_path)],
            capture_output=True,
            text=True,
            timeout=NODE_STAGE1_TIMEOUT_SEC,
            check=False,
        )
    except subprocess.TimeoutExpired:
        failures.append("Syntax check (`node --check`) timed out")
        return failures

    if syntax.returncode != 0:
        err = (syntax.stderr or syntax.stdout).strip().splitlines()[:6]
        failures.append(f"JavaScript syntax error: {' | '.join(err)}")

    return failures


def _run_node_runner(
    program_path: Path,
    stage: int,
    dataset_path: Path | None = None,
    timeout_sec: int = NODE_STAGE2_TIMEOUT_SEC,
) -> tuple[dict[str, Any] | None, str | None]:
    cmd = ["node", str(RUNNER_PATH), "--candidate", str(program_path), "--stage", str(stage)]
    if dataset_path is not None:
        cmd.extend(["--dataset", str(dataset_path)])
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return None, f"Node runner stage {stage} timed out after {timeout_sec}s"

    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout).strip()
        return None, f"Node runner stage {stage} exited {proc.returncode}: {err[:800]}"

    try:
        return json.loads(proc.stdout), None
    except json.JSONDecodeError as exc:
        return None, f"Invalid JSON from Node runner stage {stage}: {exc}"


def _format_stage2_artifacts(payload: dict[str, Any]) -> dict[str, str]:
    diagnostics = payload.get("diagnostics", {})
    counts = payload.get("counts", {})
    metrics = payload.get("metrics", {})

    lines: list[str] = [
        (
            f"Summary: combined={metrics.get('combined_score', 0):.4f} "
            f"cmp_recall={metrics.get('compaction_signal_recall', 0):.4f} "
            f"cmp_eff={metrics.get('compaction_token_efficiency', 0):.4f} "
            f"cmp_stab={metrics.get('compaction_prefix_stability', 0):.4f} "
            f"gear_safety={metrics.get('gear_safety', 0):.4f} "
            f"gear_savings={metrics.get('gear_token_savings', 0):.4f} "
            f"gear_tier={metrics.get('gear_tier_accuracy', 0):.4f}"
        ),
        (
            f"Tokens: compaction_summary={counts.get('compaction_total_summary_tokens', 0)}/"
            f"{counts.get('compaction_total_raw_tokens', 0)} "
            f"gear_spent={counts.get('gear_total_spent_tokens', 0)} "
            f"(oracle={counts.get('gear_total_oracle_tokens', 0)}, "
            f"always_plan={counts.get('gear_total_planning_tokens', 0)})"
        ),
    ]
    if counts.get("deferral_failures", 0) > 0:
        lines.append(f"ALERT: deferral_failures={counts['deferral_failures']}")
    if counts.get("gear_hard_safety_violations", 0) > 0:
        lines.append(
            f"ALERT: gear_hard_safety_violations={counts['gear_hard_safety_violations']}"
        )

    worst_cmp = diagnostics.get("worst_compaction", [])
    worst_gear = diagnostics.get("worst_gear", [])
    worst_lines: list[str] = []
    if worst_cmp:
        worst_lines.append("Worst compaction cases:")
        for item in worst_cmp:
            worst_lines.append(
                f"  - {item.get('id')} ({item.get('family')}): "
                f"recall={item.get('recall')} eff={item.get('efficiency')} "
                f"tokens={item.get('summaryTokens')}/{item.get('targetSummaryTokens')} "
                f"issue={item.get('issue')}"
            )
    if worst_gear:
        worst_lines.append("Worst thinking-gear turns:")
        for item in worst_gear:
            worst_lines.append(
                f"  - {item.get('traceId')}/{item.get('checkId')} ({item.get('family')}): "
                f"pred={item.get('predictedBand')}({item.get('budget')}) "
                f"expected={item.get('expectedBand')}(min={item.get('minSafeTokens')},opt={item.get('optimalTokens')}) "
                f"issue={item.get('issue')}"
            )

    return {
        "failure_diagnostics": "\n".join(lines),
        "worst_cases": "\n".join(worst_lines) if worst_lines else "No failing cases.",
    }


def evaluate_stage1(program_path: str) -> EvaluationResult:
    """Fast (<1s) Stage 1 screen: static guards + hard production contracts."""
    started = time.perf_counter()
    path = Path(program_path).resolve()
    static_failures = _static_guard_check(path)
    if static_failures:
        return EvaluationResult(
            metrics={
                "stage1_passed": 0.0,
                "combined_score": 0.0,
                "signal_and_gear_safety": 0.0,
                "compaction_token_efficiency": 0.0,
                "gear_token_savings": 0.0,
            },
            artifacts={
                "failure_stage": "stage1_static_guard",
                "failure_diagnostics": "\n".join(static_failures),
            },
        )

    payload, err = _run_node_runner(path, stage=1, timeout_sec=NODE_STAGE1_TIMEOUT_SEC)
    if err or payload is None:
        return EvaluationResult(
            metrics={
                "stage1_passed": 0.0,
                "combined_score": 0.0,
                "signal_and_gear_safety": 0.0,
                "compaction_token_efficiency": 0.0,
                "gear_token_savings": 0.0,
            },
            artifacts={
                "failure_stage": "stage1_runtime",
                "failure_diagnostics": err or "Unknown stage1 runner error",
            },
        )

    passed = bool(payload.get("ok"))
    elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    if not passed:
        failures = payload.get("failures", ["Stage 1 invariant failure"])
        return EvaluationResult(
            metrics={
                "stage1_passed": 0.0,
                "combined_score": 0.0,
                "signal_and_gear_safety": 0.0,
                "compaction_token_efficiency": 0.0,
                "gear_token_savings": 0.0,
            },
            artifacts={
                "failure_stage": "stage1_invariants",
                "failure_diagnostics": "\n".join(str(f) for f in failures),
                "stage1_elapsed_ms": str(elapsed_ms),
            },
        )

    return EvaluationResult(
        metrics={
            "stage1_passed": 1.0,
            "combined_score": 1.0,
        },
        artifacts={
            "stage1_elapsed_ms": str(elapsed_ms),
        },
    )


def evaluate_stage2(program_path: str) -> EvaluationResult:
    """Stage 2 full replay evaluation on datasets/train.json ONLY."""
    path = Path(program_path).resolve()
    payload, err = _run_node_runner(
        path,
        stage=2,
        dataset_path=TRAIN_DATASET_PATH,
        timeout_sec=NODE_STAGE2_TIMEOUT_SEC,
    )
    if err or payload is None:
        return EvaluationResult(
            metrics={
                "stage2_passed": 0.0,
                "combined_score": 0.0,
                "signal_and_gear_safety": 0.0,
                "compaction_token_efficiency": 0.0,
                "gear_token_savings": 0.0,
            },
            artifacts={
                "failure_stage": "stage2_runtime",
                "failure_diagnostics": err or "Unknown stage2 runner error",
            },
        )

    raw_metrics = payload.get("metrics", {})
    metrics: dict[str, float] = {"stage2_passed": 1.0 if payload.get("ok") else 0.0}
    for key, val in raw_metrics.items():
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            metrics[key] = float(val)

    artifacts = _format_stage2_artifacts(payload)
    return EvaluationResult(metrics=metrics, artifacts=artifacts)


def evaluate(program_path: str) -> EvaluationResult:
    """Full two-stage cascade entrypoint (Stage 1 -> Stage 2)."""
    s1 = evaluate_stage1(program_path)
    if s1.metrics.get("stage1_passed", 0.0) < 0.5:
        return s1
    s2 = evaluate_stage2(program_path)
    merged_metrics = {**s1.metrics, **s2.metrics}
    merged_artifacts = {**s1.artifacts, **s2.artifacts}
    return EvaluationResult(metrics=merged_metrics, artifacts=merged_artifacts)
