#!/usr/bin/env python3
"""
One-command pilot driver for OpenEvolve Track C (LingerX memory retrieval).

Modes:
  1. Offline zero-LLM dry-run (CI-safe, stdlib Python 3 + Node):
     python3 evolution/openevolve/track-c-memory/run_pilot.py --dry-run

  2. Live multi-generation OpenEvolve run via local Magpie gateway:
     OPENAI_API_KEY=dummy ~/.lingerx/openevolve/venvs/track-c-memory/bin/python \
       evolution/openevolve/track-c-memory/run_pilot.py \
       --iterations 25 \
       --out-dir ~/.lingerx/openevolve/runs/track-c-memory/pilot-01
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import sys
import time
from typing import Any, Dict

TRACK_DIR = pathlib.Path(__file__).resolve().parent
if str(TRACK_DIR) not in sys.path:
    sys.path.insert(0, str(TRACK_DIR))

import evaluator  # noqa: E402
import verify_holdout  # noqa: E402

DEFAULT_SEED = TRACK_DIR / "seed_ranker.mjs"
DEFAULT_CONFIG = TRACK_DIR / "config.yaml"
DEFAULT_EVALUATOR = TRACK_DIR / "evaluator.py"
DEFAULT_HOLDOUT = TRACK_DIR / "datasets" / "holdout.json"
DEFAULT_TRAIN = TRACK_DIR / "datasets" / "train.json"


def run_dry_run(rounds: int = 3) -> int:
    started = time.perf_counter()
    disjoint = verify_holdout.check_dataset_disjointness(DEFAULT_TRAIN, DEFAULT_HOLDOUT)
    if not disjoint["disjoint"]:
        sys.stderr.write(f"Dataset disjointness failed: {json.dumps(disjoint)}\n")
        return 1

    stage1 = evaluator.evaluate_stage1(str(DEFAULT_SEED))
    if stage1.metrics.get("stage1_passed", 0.0) < 0.5:
        sys.stderr.write(f"Baseline failed Stage 1: {stage1.artifacts}\n")
        return 1

    train_res, train_raw = evaluator.evaluate_dataset(
        str(DEFAULT_SEED), DEFAULT_TRAIN, rounds=rounds
    )
    holdout_res, holdout_raw = evaluator.evaluate_dataset(
        str(DEFAULT_SEED), DEFAULT_HOLDOUT, rounds=rounds
    )
    elapsed = round(time.perf_counter() - started, 3)

    summary = {
        "mode": "dry_run",
        "elapsed_sec": elapsed,
        "disjointness": disjoint,
        "stage1": stage1.metrics,
        "train": {
            "metrics": train_res.metrics,
            "categories": train_raw.get("categories", {}),
        },
        "holdout": {
            "metrics": holdout_res.metrics,
            "categories": holdout_raw.get("categories", {}),
        },
    }
    sys.stdout.write(json.dumps(summary, indent=2) + "\n")
    return 0


def _collect_run_stats(out_dir: pathlib.Path) -> Dict[str, Any]:
    """Inspects OpenEvolve checkpoint/database files to summarize Stage-1 interception."""
    stats: Dict[str, Any] = {
        "total_programs_recorded": 0,
        "stage1_rejected_count": 0,
        "stage1_rejection_rate": 0.0,
    }
    program_files = sorted(out_dir.rglob("programs/*.json"))
    if not program_files:
        return stats
    seen: Dict[str, Dict[str, Any]] = {}
    for pf in program_files:
        try:
            data = json.loads(pf.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        pid = str(data.get("id") or pf.stem)
        seen[pid] = data
    total = len(seen)
    rejected = sum(
        1
        for data in seen.values()
        if float((data.get("metrics") or {}).get("stage1_passed", 1.0)) < 0.5
        or float((data.get("metrics") or {}).get("stage2_passed", 1.0)) < 0.5
    )
    stats["total_programs_recorded"] = total
    stats["stage1_rejected_count"] = rejected
    stats["stage1_rejection_rate"] = round(rejected / total, 4) if total else 0.0
    return stats


def run_live(args: argparse.Namespace) -> int:
    try:
        import openevolve
        from openevolve.api import run_evolution
        from openevolve.config import Config
    except ImportError as exc:
        sys.stderr.write(
            "OpenEvolve is not installed in this Python interpreter. "
            "Use ~/.lingerx/openevolve/venvs/track-c-memory/bin/python or pass --dry-run.\n"
            f"ImportError: {exc}\n"
        )
        return 1

    out_dir = pathlib.Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("OPENAI_API_KEY", "dummy")

    config = Config.from_yaml(str(pathlib.Path(args.config).resolve()))
    config.max_iterations = args.iterations
    config.evaluator.parallel_evaluations = min(
        2, max(1, int(args.parallel_evaluations))
    )
    config.log_dir = str(out_dir / "logs")

    started = time.perf_counter()
    evo_result = run_evolution(
        initial_program=str(DEFAULT_SEED),
        evaluator=str(DEFAULT_EVALUATOR),
        config=config,
        iterations=args.iterations,
        output_dir=str(out_dir),
        cleanup=False,
    )
    elapsed = round(time.perf_counter() - started, 2)

    champion_path = out_dir / "best" / "best_program.mjs"
    if not champion_path.is_file() and getattr(evo_result, "best_code", None):
        champion_path.parent.mkdir(parents=True, exist_ok=True)
        champion_path.write_text(evo_result.best_code, encoding="utf-8")

    holdout_json = out_dir / "holdout_comparison.json"
    holdout_md = out_dir / "holdout_comparison.md"
    verify_cmd = [
        sys.executable,
        str(TRACK_DIR / "verify_holdout.py"),
        "--baseline",
        str(DEFAULT_SEED),
        "--champion",
        str(champion_path),
        "--dataset",
        str(DEFAULT_HOLDOUT),
        "--train-dataset",
        str(DEFAULT_TRAIN),
        "--rounds",
        "5",
        "--json-out",
        str(holdout_json),
        "--markdown-out",
        str(holdout_md),
    ]
    verify_proc = subprocess.run(verify_cmd, capture_output=True, text=True, check=False)

    holdout_report = (
        json.loads(holdout_json.read_text(encoding="utf-8"))
        if holdout_json.is_file()
        else {"error": (verify_proc.stderr or verify_proc.stdout or "").strip()[:1000]}
    )
    run_stats = _collect_run_stats(out_dir)

    summary = {
        "mode": "live",
        "openevolve_version": getattr(openevolve, "__version__", "unknown"),
        "iterations": args.iterations,
        "elapsed_sec": elapsed,
        "out_dir": str(out_dir),
        "champion_path": str(champion_path),
        "best_train_score": getattr(evo_result, "best_score", None),
        "run_stats": run_stats,
        "holdout_exit_code": verify_proc.returncode,
        "holdout_error": holdout_report.get("error"),
        "holdout_summary": {
            "baseline_combined": (
                holdout_report.get("holdout", {})
                .get("baseline", {})
                .get("metrics", {})
                .get("combined_score")
            ),
            "champion_combined": (
                holdout_report.get("holdout", {})
                .get("champion", {})
                .get("metrics", {})
                .get("combined_score")
            ),
            "delta": holdout_report.get("holdout", {}).get("delta"),
            "regressed": holdout_report.get("regressed"),
        },
    }
    summary_path = out_dir / "pilot_summary.json"
    summary_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    sys.stdout.write(json.dumps(summary, indent=2) + "\n")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="OpenEvolve Track C Pilot Driver")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Zero-LLM offline validation of baseline Stage 1, Stage 2, and Locked Holdout.",
    )
    parser.add_argument("--iterations", type=int, default=25)
    parser.add_argument(
        "--out-dir",
        default=str(
            pathlib.Path.home()
            / ".lingerx"
            / "openevolve"
            / "runs"
            / "track-c-memory"
            / "pilot"
        ),
    )
    parser.add_argument("--config", default=str(DEFAULT_CONFIG))
    parser.add_argument("--parallel-evaluations", type=int, default=2)
    args = parser.parse_args()

    if args.dry_run:
        return run_dry_run()
    return run_live(args)


if __name__ == "__main__":
    raise SystemExit(main())
