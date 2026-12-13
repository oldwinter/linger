#!/usr/bin/env python3
"""Independent Locked Holdout verifier for OpenEvolve Track A.

Evaluates Baseline (seed_program.mjs) vs Candidate on the locked holdout split
(datasets/holdout.json, never accessed by evaluator.py) as well as train.json
to quantify generalization and detect overfitting.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
import sys
from typing import Any

TRACK_DIR = Path(__file__).resolve().parent
if str(TRACK_DIR) not in sys.path:
    sys.path.insert(0, str(TRACK_DIR))

import evaluator  # noqa: E402

SEED_PATH = TRACK_DIR / "seed_program.mjs"
DATASETS_DIR = TRACK_DIR / "datasets"
TRAIN_PATH = DATASETS_DIR / "train.json"
HOLDOUT_PATH = DATASETS_DIR / "holdout.json"
MANIFEST_PATH = DATASETS_DIR / "manifest.json"

EXIT_KEEP = 0
EXIT_REVERT = 1
EXIT_HOLD = 10

PRIMARY_PILLARS = [
    "compaction_signal_recall",
    "compaction_token_efficiency",
    "compaction_prefix_stability",
    "gear_safety",
    "gear_token_savings",
    "gear_tier_accuracy",
]

MIN_KEEP_DELTA = 0.01
HOLD_FLOOR_DELTA = -0.005
MAX_PILLAR_REGRESSION = 0.03


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _case_content_hash(item: dict[str, Any]) -> str:
    clone = {k: v for k, v in item.items() if k != "id"}
    raw = json.dumps(clone, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def verify_dataset_isolation() -> dict[str, Any]:
    """Verify SHA-256 manifest integrity and zero overlap between train and holdout."""
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    train_sha = _sha256_file(TRAIN_PATH)
    holdout_sha = _sha256_file(HOLDOUT_PATH)

    errors: list[str] = []
    if train_sha != manifest["train"]["sha256"]:
        errors.append(
            f"train.json sha256 mismatch (actual={train_sha}, manifest={manifest['train']['sha256']})"
        )
    if holdout_sha != manifest["holdout"]["sha256"]:
        errors.append(
            f"holdout.json sha256 mismatch (actual={holdout_sha}, manifest={manifest['holdout']['sha256']})"
        )

    train_data = json.loads(TRAIN_PATH.read_text(encoding="utf-8"))
    holdout_data = json.loads(HOLDOUT_PATH.read_text(encoding="utf-8"))

    train_items = train_data.get("compaction_cases", []) + train_data.get(
        "thinking_gear_traces", []
    )
    holdout_items = holdout_data.get("compaction_cases", []) + holdout_data.get(
        "thinking_gear_traces", []
    )

    train_ids = {item["id"] for item in train_items}
    holdout_ids = {item["id"] for item in holdout_items}
    id_overlap = sorted(train_ids & holdout_ids)
    if id_overlap:
        errors.append(f"ID overlap between train and holdout: {id_overlap}")

    train_hashes = {_case_content_hash(item) for item in train_items}
    holdout_hashes = {_case_content_hash(item) for item in holdout_items}
    hash_overlap = len(train_hashes & holdout_hashes)
    if hash_overlap > 0:
        errors.append(
            f"Content hash overlap between train and holdout: {hash_overlap} case(s)"
        )

    return {
        "ok": len(errors) == 0,
        "train_sha256": train_sha,
        "holdout_sha256": holdout_sha,
        "id_overlap_count": len(id_overlap),
        "content_hash_overlap_count": hash_overlap,
        "errors": errors,
    }


def _assert_finite_metrics(metrics: dict[str, Any]) -> list[str]:
    bad: list[str] = []
    for key, val in metrics.items():
        if not isinstance(val, (int, float)) or isinstance(val, bool) or not math.isfinite(val):
            bad.append(f"Non-finite metric {key}={val!r}")
    return bad


def evaluate_program_on_splits(program_path: Path) -> dict[str, Any]:
    s1 = evaluator.evaluate_stage1(str(program_path))
    stage1_ok = s1.metrics.get("stage1_passed", 0.0) >= 0.5

    train_payload, train_err = evaluator._run_node_runner(
        program_path, stage=2, dataset_path=TRAIN_PATH
    )
    holdout_payload, holdout_err = evaluator._run_node_runner(
        program_path, stage=2, dataset_path=HOLDOUT_PATH
    )

    errors: list[str] = []
    if not stage1_ok:
        errors.append(
            f"Stage 1 failed: {s1.artifacts.get('failure_diagnostics', 'unknown error')}"
        )
    if train_err or train_payload is None:
        errors.append(f"Train eval error: {train_err}")
    if holdout_err or holdout_payload is None:
        errors.append(f"Holdout eval error: {holdout_err}")

    if train_payload:
        errors.extend(_assert_finite_metrics(train_payload.get("metrics", {})))
    if holdout_payload:
        errors.extend(_assert_finite_metrics(holdout_payload.get("metrics", {})))

    return {
        "program_path": str(program_path),
        "stage1_passed": stage1_ok,
        "stage1_artifacts": s1.artifacts,
        "train": train_payload,
        "holdout": holdout_payload,
        "errors": errors,
    }


def decide_verdict(
    baseline_eval: dict[str, Any],
    candidate_eval: dict[str, Any],
    isolation: dict[str, Any],
) -> dict[str, Any]:
    reasons: list[str] = []
    if not isolation["ok"]:
        return {
            "decision": "revert",
            "exit_code": EXIT_REVERT,
            "reasons": ["Dataset isolation check failed"] + isolation["errors"],
            "holdout_delta": 0.0,
            "train_delta": 0.0,
            "overfit_gap": 0.0,
            "pillar_regressions": [],
        }

    if baseline_eval["errors"]:
        return {
            "decision": "revert",
            "exit_code": EXIT_REVERT,
            "reasons": ["Baseline evaluation error"] + baseline_eval["errors"],
            "holdout_delta": 0.0,
            "train_delta": 0.0,
            "overfit_gap": 0.0,
            "pillar_regressions": [],
        }

    if candidate_eval["errors"] or not candidate_eval["stage1_passed"]:
        return {
            "decision": "revert",
            "exit_code": EXIT_REVERT,
            "reasons": ["Candidate failed Stage 1 or runtime checks"]
            + candidate_eval["errors"],
            "holdout_delta": 0.0,
            "train_delta": 0.0,
            "overfit_gap": 0.0,
            "pillar_regressions": [],
        }

    base_train = baseline_eval["train"]["metrics"]
    cand_train = candidate_eval["train"]["metrics"]
    base_hold = baseline_eval["holdout"]["metrics"]
    cand_hold = candidate_eval["holdout"]["metrics"]

    hold_ok = bool(candidate_eval["holdout"].get("ok"))
    if not hold_ok:
        reasons.append(
            "Candidate violated hard safety/deferral/determinism invariant on locked holdout"
        )

    pillar_regressions: list[dict[str, Any]] = []
    for pillar in PRIMARY_PILLARS:
        delta = round(cand_hold[pillar] - base_hold[pillar], 4)
        if delta < -MAX_PILLAR_REGRESSION:
            pillar_regressions.append(
                {
                    "pillar": pillar,
                    "baseline": base_hold[pillar],
                    "candidate": cand_hold[pillar],
                    "delta": delta,
                }
            )
            reasons.append(
                f"Holdout pillar regression on {pillar}: {delta:+.4f} (< -{MAX_PILLAR_REGRESSION:.2f})"
            )

    train_delta = round(cand_train["combined_score"] - base_train["combined_score"], 4)
    holdout_delta = round(cand_hold["combined_score"] - base_hold["combined_score"], 4)
    overfit_gap = round(train_delta - holdout_delta, 4)

    if reasons:
        decision = "revert"
        exit_code = EXIT_REVERT
    elif holdout_delta >= MIN_KEEP_DELTA:
        decision = "keep"
        exit_code = EXIT_KEEP
        reasons.append(
            f"Locked holdout combined_score improved by {holdout_delta:+.4f} (>= +{MIN_KEEP_DELTA:.2f}) with zero invariant or pillar regressions"
        )
    elif holdout_delta < HOLD_FLOOR_DELTA:
        decision = "revert"
        exit_code = EXIT_REVERT
        reasons.append(
            f"Locked holdout combined_score regressed by {holdout_delta:+.4f} (< {HOLD_FLOOR_DELTA:+.3f})"
        )
    else:
        decision = "hold_for_human"
        exit_code = EXIT_HOLD
        reasons.append(
            f"Locked holdout delta {holdout_delta:+.4f} is within neutral band [{HOLD_FLOOR_DELTA:+.3f}, +{MIN_KEEP_DELTA:.2f})"
        )

    if overfit_gap > 0.05:
        reasons.append(
            f"Warning: train-vs-holdout generalization gap is {overfit_gap:+.4f} (> 0.05)"
        )

    return {
        "decision": decision,
        "exit_code": exit_code,
        "reasons": reasons,
        "train_delta": train_delta,
        "holdout_delta": holdout_delta,
        "overfit_gap": overfit_gap,
        "pillar_regressions": pillar_regressions,
    }


def render_markdown(report: dict[str, Any]) -> str:
    b_train = report["baseline"]["train"]["metrics"]
    c_train = report["candidate"]["train"]["metrics"]
    b_hold = report["baseline"]["holdout"]["metrics"]
    c_hold = report["candidate"]["holdout"]["metrics"]
    b_hc = report["baseline"]["holdout"]["counts"]
    c_hc = report["candidate"]["holdout"]["counts"]
    verdict = report["verdict"]

    rows = [
        ("`combined_score`", "combined_score"),
        ("`compaction_signal_recall`", "compaction_signal_recall"),
        ("`compaction_token_efficiency`", "compaction_token_efficiency"),
        ("`compaction_prefix_stability`", "compaction_prefix_stability"),
        ("`gear_safety`", "gear_safety"),
        ("`gear_token_savings`", "gear_token_savings"),
        ("`gear_tier_accuracy`", "gear_tier_accuracy"),
        ("`simplicity_score`", "simplicity_score"),
    ]

    lines = [
        "# OpenEvolve Track A — Locked Holdout Verification Report",
        "",
        f"- **Decision**: `{verdict['decision']}` (exit code `{verdict['exit_code']}`)",
        f"- **Baseline**: `{report['baseline']['program_path']}`",
        f"- **Candidate**: `{report['candidate']['program_path']}`",
        f"- **Train Delta**: `{verdict['train_delta']:+.4f}` | **Holdout Delta**: `{verdict['holdout_delta']:+.4f}` | **Overfit Gap**: `{verdict['overfit_gap']:+.4f}`",
        f"- **Dataset Isolation**: `ok={report['isolation']['ok']}` (`id_overlap={report['isolation']['id_overlap_count']}`, `hash_overlap={report['isolation']['content_hash_overlap_count']}`)",
        "",
        "## Metric Comparison (Train vs Locked Holdout)",
        "",
        "| Metric | Train Base | Train Cand | Train Delta | Holdout Base | Holdout Cand | Holdout Delta |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]

    for label, key in rows:
        bt = b_train[key]
        ct = c_train[key]
        bh = b_hold[key]
        ch = c_hold[key]
        lines.append(
            f"| {label} | {bt:.4f} | {ct:.4f} | {ct - bt:+.4f} | {bh:.4f} | {ch:.4f} | {ch - bh:+.4f} |"
        )

    lines.extend(
        [
            "",
            "## Locked Holdout Token & Safety Telemetry",
            "",
            f"- Compaction summary tokens: `{b_hc['compaction_total_summary_tokens']}` -> `{c_hc['compaction_total_summary_tokens']}` (raw input `{c_hc['compaction_total_raw_tokens']}`)",
            f"- Thinking-gear tokens spent: `{b_hc['gear_total_spent_tokens']}` -> `{c_hc['gear_total_spent_tokens']}` (oracle `{c_hc['gear_total_oracle_tokens']}`, always-planning `{c_hc['gear_total_planning_tokens']}`)",
            f"- Hard invariants (candidate holdout): `deferral_failures={c_hc['deferral_failures']}`, `gear_hard_safety_violations={c_hc['gear_hard_safety_violations']}`",
            "",
            "## Verdict Rationale",
            "",
        ]
    )
    for reason in verdict["reasons"]:
        lines.append(f"- {reason}")
    lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Verify OpenEvolve Track A candidate against Baseline on Locked Holdout."
    )
    parser.add_argument(
        "--baseline",
        default=str(SEED_PATH),
        help="Path to baseline .mjs program (default: seed_program.mjs)",
    )
    parser.add_argument(
        "--candidate",
        required=True,
        help="Path to candidate .mjs program to verify",
    )
    parser.add_argument("--json-out", default="", help="Optional path to write JSON report")
    parser.add_argument(
        "--markdown-out", default="", help="Optional path to write Markdown report"
    )
    parser.add_argument(
        "--quiet",
        action="store_true",
        help="Suppress stdout markdown summary (still prints JSON when --json is passed)",
    )
    parser.add_argument("--json", action="store_true", help="Print JSON report to stdout")
    args = parser.parse_args()

    isolation = verify_dataset_isolation()
    baseline_eval = evaluate_program_on_splits(Path(args.baseline).resolve())
    candidate_eval = evaluate_program_on_splits(Path(args.candidate).resolve())
    verdict = decide_verdict(baseline_eval, candidate_eval, isolation)

    report = {
        "schema_version": 1,
        "isolation": isolation,
        "baseline": baseline_eval,
        "candidate": candidate_eval,
        "verdict": verdict,
    }

    markdown = (
        render_markdown(report)
        if baseline_eval.get("holdout") and candidate_eval.get("holdout")
        else f"# Verification Failed\n\nDecision: `{verdict['decision']}`\n\n"
        + "\n".join(f"- {r}" for r in verdict["reasons"])
        + "\n"
    )

    if args.json_out:
        out_path = Path(args.json_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    if args.markdown_out:
        md_path = Path(args.markdown_out)
        md_path.parent.mkdir(parents=True, exist_ok=True)
        md_path.write_text(markdown, encoding="utf-8")

    if args.json:
        print(json.dumps(report, indent=2))
    elif not args.quiet:
        print(markdown)

    return int(verdict["exit_code"])


if __name__ == "__main__":
    raise SystemExit(main())
