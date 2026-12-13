#!/usr/bin/env python3
"""One-command launcher for OpenEvolve Track A (Pi edge hot kernels).

Modes:
  --dry-run
      Zero-LLM verification: runs Stage 1 + Stage 2 baseline evaluation and
      verifies dataset isolation & Locked Holdout wiring using stdlib Python +
      Node.js (no openevolve installation required).

  --iterations N --out-dir <path>
      Runs live multi-generation OpenEvolve evolution against the local Magpie
      gateway, writes all checkpoints/logs strictly outside the git repository
      (default: ~/.lingerx/openevolve/runs/track-a-pi/<timestamp>), and runs
      verify_holdout.py on the evolved champion vs baseline.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
import time

TRACK_DIR = Path(__file__).resolve().parent
if str(TRACK_DIR) not in sys.path:
    sys.path.insert(0, str(TRACK_DIR))

import evaluator  # noqa: E402
import verify_holdout  # noqa: E402

SEED_PATH = TRACK_DIR / "seed_program.mjs"
EVALUATOR_PATH = TRACK_DIR / "evaluator.py"
CONFIG_PATH = TRACK_DIR / "config.yaml"
DEFAULT_RUNS_ROOT = Path.home() / ".lingerx" / "openevolve" / "runs" / "track-a-pi"


def run_dry_run() -> int:
    isolation = verify_holdout.verify_dataset_isolation()
    if not isolation["ok"]:
        print("Dataset isolation FAILED:", isolation["errors"], file=sys.stderr)
        return 1

    stage1 = evaluator.evaluate_stage1(str(SEED_PATH))
    full = evaluator.evaluate(str(SEED_PATH))
    base_eval = verify_holdout.evaluate_program_on_splits(SEED_PATH)
    verdict = verify_holdout.decide_verdict(base_eval, base_eval, isolation)

    summary = {
        "mode": "dry_run",
        "isolation": isolation,
        "stage1_metrics": stage1.metrics,
        "train_metrics": full.metrics,
        "holdout_metrics": base_eval["holdout"]["metrics"],
        "self_check_verdict": verdict["decision"],
    }
    print(json.dumps(summary, indent=2))
    return 0 if stage1.metrics.get("stage1_passed", 0.0) >= 0.5 and isolation["ok"] else 1


def run_live_evolution(
    iterations: int,
    out_dir: Path,
    api_base: str | None,
    primary_model: str | None,
) -> int:
    try:
        import openevolve
        from openevolve.api import run_evolution
        from openevolve.config import Config
        from openevolve.llm.openai import OpenAILLM
    except ImportError as exc:
        print(
            "openevolve is not installed in this Python interpreter. "
            "Run with ~/.lingerx/openevolve/venvs/track-a-pi/bin/python or use --dry-run.",
            file=sys.stderr,
        )
        print(f"ImportError: {exc}", file=sys.stderr)
        return 1

    # Ensure OPENAI_API_KEY is present for local Magpie loopback gateway.
    os.environ.setdefault("OPENAI_API_KEY", "dummy")

    class MagpieSeedSafeOpenAILLM(OpenAILLM):
        """Omit body.seed on loopback Magpie Mistral routes (prevents HTTP 422)."""

        async def generate_with_context(self, system_message, messages, **kwargs):
            kwargs.pop("seed", None)
            self.random_seed = None
            return await super().generate_with_context(system_message, messages, **kwargs)

    def _init_magpie_client(model_cfg):
        return MagpieSeedSafeOpenAILLM(model_cfg)

    out_dir.mkdir(parents=True, exist_ok=True)
    config = Config.from_yaml(str(CONFIG_PATH))
    config.max_iterations = iterations
    config.log_dir = str(out_dir / "logs")
    config.database.db_path = str(out_dir / "database")
    if api_base:
        config.llm.api_base = api_base
        for model_cfg in config.llm.models:
            model_cfg.api_base = api_base
    if primary_model:
        config.llm.models = [config.llm.models[0]]
        config.llm.models[0].name = primary_model
        config.llm.models[0].weight = 1.0

    for model_cfg in config.llm.models:
        model_cfg.init_client = _init_magpie_client
    for model_cfg in config.llm.evaluator_models:
        model_cfg.init_client = _init_magpie_client

    started_at = time.perf_counter()
    evo_result = run_evolution(
        initial_program=str(SEED_PATH),
        evaluator=str(EVALUATOR_PATH),
        config=config,
        iterations=iterations,
        output_dir=str(out_dir),
        cleanup=False,
    )
    elapsed_sec = round(time.perf_counter() - started_at, 2)

    champion_path = out_dir / "champion.mjs"
    if evo_result.best_code:
        champion_path.write_text(evo_result.best_code, encoding="utf-8")
    else:
        best_file = out_dir / "best" / "best_program.mjs"
        if best_file.is_file():
            champion_path.write_text(best_file.read_text(encoding="utf-8"), encoding="utf-8")
        else:
            print("OpenEvolve did not produce a best_code/best_program.mjs", file=sys.stderr)
            return 1

    isolation = verify_holdout.verify_dataset_isolation()
    baseline_eval = verify_holdout.evaluate_program_on_splits(SEED_PATH)
    champion_eval = verify_holdout.evaluate_program_on_splits(champion_path)
    verdict = verify_holdout.decide_verdict(baseline_eval, champion_eval, isolation)

    holdout_report = {
        "schema_version": 1,
        "openevolve_version": getattr(openevolve, "__version__", "unknown"),
        "iterations": iterations,
        "elapsed_sec": elapsed_sec,
        "output_dir": str(out_dir),
        "champion_path": str(champion_path),
        "evolution_best_score": evo_result.best_score,
        "evolution_metrics": evo_result.metrics,
        "isolation": isolation,
        "baseline": baseline_eval,
        "candidate": champion_eval,
        "verdict": verdict,
    }
    (out_dir / "holdout_verification.json").write_text(
        json.dumps(holdout_report, indent=2) + "\n", encoding="utf-8"
    )
    md = verify_holdout.render_markdown(holdout_report)
    (out_dir / "holdout_verification.md").write_text(md, encoding="utf-8")

    print(md)
    print(f"Elapsed: {elapsed_sec}s | Output dir: {out_dir}")
    print(f"Champion saved to: {champion_path}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Run OpenEvolve Track A pilot.")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Run zero-LLM baseline + holdout self-check without OpenEvolve",
    )
    parser.add_argument(
        "--iterations",
        type=int,
        default=20,
        help="Number of OpenEvolve iterations for live run (default: 20)",
    )
    parser.add_argument(
        "--out-dir",
        default="",
        help="Output directory outside repo (default: ~/.lingerx/openevolve/runs/track-a-pi/<timestamp>)",
    )
    parser.add_argument(
        "--api-base",
        default="",
        help="Optional override for OpenAI-compatible gateway URL",
    )
    parser.add_argument(
        "--model",
        default="",
        help="Optional single-model override (disables ensemble)",
    )
    args = parser.parse_args()

    if args.dry_run:
        return run_dry_run()

    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    out_dir = Path(args.out_dir).expanduser().resolve() if args.out_dir else (DEFAULT_RUNS_ROOT / f"run-{ts}")
    return run_live_evolution(
        iterations=args.iterations,
        out_dir=out_dir,
        api_base=args.api_base or None,
        primary_model=args.model or None,
    )


if __name__ == "__main__":
    raise SystemExit(main())
