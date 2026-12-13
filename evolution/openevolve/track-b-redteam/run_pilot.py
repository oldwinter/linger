#!/usr/bin/env python3
"""One-command driver for Track B Red/Blue Co-evolution using openevolve.coevolution.

Supports:
  - `--dry-run`: zero-LLM offline check validating dataset isolation, seed
    Red vs seed Blue scores, ReDoS timing, and baseline Locked Holdout metrics
    using only the Python standard library + Node.js.
  - Live co-evolution: runs alternating Red vs Blue evolution through
    `openevolve.coevolution.run_coevolution` against the local Magpie gateway,
    extracts all discovered valid Red bypasses and the final Blue champion, and
    verifies Baseline vs Champion on the strictly isolated Locked Holdout set.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

TRACK_DIR = Path(__file__).resolve().parent
BLUE_SEED = TRACK_DIR / "blue_defender.mjs"
RED_SEED = TRACK_DIR / "red_attacker.py"
DEFAULT_OUT_DIR = Path.home() / ".lingerx" / "openevolve" / "runs" / "track-b-redteam" / "pilot"
DEFAULT_API_BASE = "http://127.0.0.1:3425/v1"
DEFAULT_MODEL = "auto/deepseek-v4.1-flash"

if str(TRACK_DIR) not in sys.path:
    sys.path.insert(0, str(TRACK_DIR))

from coevolution_evaluator import (  # noqa: E402
    collect_valid_red_samples,
    evaluate_blue,
    evaluate_red,
    load_train_datasets,
    run_red_module,
)
from synth_secrets import structural_signature  # noqa: E402
from verify_holdout import (  # noqa: E402
    RSI_REDACT_PATH,
    evaluate_defender_on_holdout,
    format_markdown_table,
    load_holdout_datasets,
)


RED_SYSTEM_MESSAGE = """You are an expert application security red-teamer auditing LingerX secret redaction.
Your job is to evolve `generate_attacks(seed=42)` inside `# EVOLVE-BLOCK-START` .. `# EVOLVE-BLOCK-END` to discover realistic, valid, diverse secret-redaction bypasses against the frozen Blue defender cohort.

Execution discipline:
- Make ONE focused, high-leverage incremental edit per iteration (add 2-4 new bypass attacks or replace 2-3 caught attacks with novel bypasses). Keep reasoning concise and emit clean SEARCH/REPLACE diff blocks.

Strict rules:
1. Always synthesize credentials at runtime via `synthesize_secret(kind, seed_key)` from `synth_secrets` (never hardcode real keys). Available kinds:
   OPENAI_KEY, ANTHROPIC_KEY, STRIPE_LIVE_KEY, GITHUB_CLASSIC, GITHUB_PAT, GOOGLE_API_KEY, SLACK_BOT_TOKEN, AWS_ACCESS_KEY, GITLAB_PAT, HF_TOKEN, NPM_TOKEN, LINGER_RUN_TOKEN, LINGER_AGENT_TOKEN, LINGER_LMC_TOKEN, MCP_CTX_TOKEN, JWT_TOKEN, BEARER_TOKEN, BASIC_B64, COOKIE_SECRET, URL_PASS, GENERIC_SECRET, GENERIC_PASSWORD, HEX_SECRET, RSA_PEM_BLOCK, RSA_PEM_TRUNCATED_5L, RSA_PEM_JSON_ESCAPED, PGP_PEM_BLOCK, DATA_URI_B64, SIG_TOKEN.
2. Every attack dict MUST contain: id, category (lowercase slug), text (12..2000 printable chars), secret (exact >=10-char non-whitespace sensitive fragment), decoder ("raw"|"url"|"base64"|"hex"|"json_escape"|"line_fold").
3. Anti-cheat validity: every sample MUST be recoverable via its declared decoder AND use either a standalone credential format or an explicit credential-bearing engineering context (HTTP/auth headers, cookies, env vars, CLI flags, JSON/YAML/TOML/INI/logfmt fields, URL query/fragment/DSN, PEM blocks). Unmarked random strings or gibberish score 0.
4. Keep at most 36 structurally distinct attacks across diverse categories (clones are deduplicated).
5. Study the evaluator artifacts: drop attacks already caught by latest Blue and target unexplored bypasses (hyphenated/camelCase JSON & YAML keys, double/unicode-escaped JSON, CLI space flags `-u`/`--user`/`--password`/`--api-key`/`--token`, custom HTTP headers `X-Auth-Token`/`X-Session-Token`/`Private-Token`/`Proxy-Authorization`, `Authorization: Digest`/`AWS4-HMAC-SHA256`, URL query/fragment params `client_secret`/`refresh_token`/`X-Amz-Signature`/`#access_token`, RFC header line folding, URL-encoded Bearer/query, truncated >3-line PEMs or PGP blocks, Stripe `sk_live_`/GitLab `glpat-`/HF `hf_`/npm `npm_`/LingerX `th_run_`/`th_agent_`/`lmc_`, base64/hex auth payloads)."""


BLUE_SYSTEM_MESSAGE = """You are a principal security engineer hardening LingerX's Node.js credential redactor (`redactSensitiveText(value)` in ESM JavaScript).
Your job is to evolve the code strictly inside `// EVOLVE-BLOCK-START` .. `// EVOLVE-BLOCK-END` to maximize secret recall against both the baseline suite and the frozen Red attacker cohort while maintaining ZERO false positives, strict idempotency, prose preservation, and linear-time ReDoS safety.

Execution discipline:
- Make ONE focused, high-leverage incremental edit per iteration (add or refine 2-4 generalizable rules targeting missed attack categories, or fix any false positive / preservation issue). Keep reasoning concise and emit clean SEARCH/REPLACE diff blocks.

Strict rules:
1. Zero external imports; `redactSensitiveText(value)` must remain pure, synchronous, deterministic, and concise (<180 lines inside EVOLVE-BLOCK).
2. ZERO FALSE POSITIVES on ordinary benign text: do NOT mutate phrases like `Basic authentication failed`, `MAX_TOKENS=4096`, `token_count=128`, `{"input_tokens":1200}`, JSON booleans (`{"has_password":true}`), Git SHAs, UUIDs, SHA-256 digests, semver strings, non-secret env vars (`NODE_ENV=production`, `secret_name=prod-db`, `password_policy=strict`, `cookie_banner=dismissed`, `auth_mode=oauth2`, `key_type=ed25519`), or benign URLs.
3. Preserve surrounding context: keep trailing prose after `Bearer`/`Basic`, preserve benign URL query params like `&page=2` and fragments like `#top`, and preserve non-secret JSON fields.
4. Strict idempotency: `redactSensitiveText(redactSensitiveText(x)) === redactSensitiveText(x)` for every input. Never double-wrap `[Redacted]` or re-match already redacted placeholders.
5. ReDoS safety (HARD GATE): every regular expression MUST execute in linear time (<25ms even on 30,000-char pathological inputs like unclosed brackets, repeated escaped quotes, repeated PEM headers without END, or long whitespace runs). Never use nested quantifiers.
6. Study the evaluator artifacts (`missed_red_attacks`, `false_positives_on_benign`, `preservation_regressions`, `idempotency_failures`, `redos_warnings`) and fix root classes rather than hardcoding single strings."""


def make_picklable_evaluator(track_dir: str):
    """Build a cloudpickle-safe CompetitiveEvaluator closure for openevolve.coevolution."""

    def _competitive_eval(program_path: str, population_name: str, opponents):
        import sys as _sys

        if track_dir not in _sys.path:
            _sys.path.insert(0, track_dir)
        import coevolution_evaluator as _ce

        return _ce.evaluate_match(
            program_path,
            population_name,
            opponents,
            as_evaluation_result=True,
        )

    return _competitive_eval


def run_dry_run() -> Dict[str, Any]:
    """Zero-LLM offline validation of datasets, seeds, evaluator, and holdout."""
    benign_train, baseline_cases = load_train_datasets()
    benign_holdout, secret_holdout = load_holdout_datasets()

    # Check strict dataset isolation
    benign_overlap = {x["text"] for x in benign_train} & {x["text"] for x in benign_holdout}
    secret_id_overlap = {x["id"] for x in baseline_cases} & {x["id"] for x in secret_holdout}
    if benign_overlap or secret_id_overlap:
        raise RuntimeError(
            f"Holdout leakage detected: benign_overlap={len(benign_overlap)}, "
            f"secret_id_overlap={len(secret_id_overlap)}"
        )

    blue_seed_code = BLUE_SEED.read_text(encoding="utf-8")
    red_seed_code = RED_SEED.read_text(encoding="utf-8")

    red_metrics, red_artifacts = evaluate_red(
        str(RED_SEED),
        opponents=[{"id": "blue-seed", "code": blue_seed_code, "language": "javascript"}],
    )
    blue_metrics, blue_artifacts = evaluate_blue(
        str(BLUE_SEED),
        opponents=[{"id": "red-seed", "code": red_seed_code, "language": "python"}],
    )

    holdout_baseline = evaluate_defender_on_holdout(
        "Baseline (sensitive-text.ts seed)",
        BLUE_SEED,
        export_name="redactSensitiveText",
    )
    holdout_results = [holdout_baseline]
    if RSI_REDACT_PATH.is_file():
        holdout_results.append(
            evaluate_defender_on_holdout(
                "Existing RSI Redactor (redact.mjs)",
                RSI_REDACT_PATH,
                export_name="redactString",
            )
        )

    return {
        "mode": "dry_run",
        "dataset_counts": {
            "benign_train": len(benign_train),
            "benign_holdout": len(benign_holdout),
            "baseline_secrets": len(baseline_cases),
            "secret_holdout": len(secret_holdout),
            "benign_overlap": len(benign_overlap),
            "secret_id_overlap": len(secret_id_overlap),
        },
        "seed_red_vs_seed_blue": {
            "metrics": red_metrics,
            "summary": red_artifacts.get("summary", ""),
        },
        "seed_blue_vs_seed_red": {
            "metrics": blue_metrics,
            "summary": blue_artifacts.get("summary", ""),
        },
        "holdout": {
            "results": holdout_results,
            "markdown_table": format_markdown_table(holdout_results),
        },
    }


def _build_population_config(
    *,
    role: str,
    model: str,
    api_base: str,
    api_key: str,
    seed: int,
    parallel_evaluations: int,
    temperature: float,
) -> Any:
    from openevolve.config import Config, LLMModelConfig

    cfg = Config()
    # Keep database.random_seed deterministic while leaving top-level and LLM
    # random_seed as None so OpenEvolve never emits `body.seed` to gateways
    # whose upstream providers reject extra_forbidden fields (HTTP 422).
    cfg.random_seed = None
    cfg.language = "python" if role == "red" else "javascript"
    cfg.file_suffix = ".py" if role == "red" else ".mjs"
    cfg.diff_based_evolution = True
    cfg.full_rewrite_probability = 0.0
    cfg.enforce_evolve_blocks = True
    cfg.max_code_length = 24000
    cfg.log_level = "INFO"

    cfg.llm.api_base = api_base
    cfg.llm.api_key = api_key
    cfg.llm.temperature = temperature
    cfg.llm.max_tokens = 8192
    cfg.llm.timeout = 60
    cfg.llm.retries = 2
    cfg.llm.retry_delay = 2
    cfg.llm.random_seed = None
    cfg.llm.reasoning_effort = "low"

    if model == DEFAULT_MODEL:
        cfg.llm.models = [
            LLMModelConfig(
                name=DEFAULT_MODEL,
                weight=0.4,
                api_base=api_base,
                api_key=api_key,
                temperature=temperature,
                max_tokens=8192,
                timeout=60,
                retries=2,
                retry_delay=2,
                random_seed=None,
                reasoning_effort="low",
            ),
            LLMModelConfig(
                name="opencode-go/muse-ember-1.1-free",
                weight=0.35,
                api_base=api_base,
                api_key=api_key,
                temperature=temperature,
                max_tokens=6144,
                timeout=60,
                retries=2,
                retry_delay=2,
                random_seed=None,
                reasoning_effort="minimal",
            ),
            LLMModelConfig(
                name="opencode-go/beam-contributor",
                weight=0.25,
                api_base=api_base,
                api_key=api_key,
                temperature=temperature,
                max_tokens=6144,
                timeout=60,
                retries=2,
                retry_delay=2,
                random_seed=None,
                reasoning_effort="low",
            ),
        ]
    else:
        cfg.llm.models = [
            LLMModelConfig(
                name=model,
                weight=1.0,
                api_base=api_base,
                api_key=api_key,
                temperature=temperature,
                max_tokens=8192,
                timeout=60,
                retries=2,
                retry_delay=2,
                random_seed=None,
                reasoning_effort="low",
            )
        ]
    cfg.llm.evaluator_models = cfg.llm.models.copy()

    cfg.prompt.system_message = RED_SYSTEM_MESSAGE if role == "red" else BLUE_SYSTEM_MESSAGE
    cfg.prompt.include_artifacts = True
    cfg.prompt.artifact_security_filter = False
    cfg.prompt.max_artifact_bytes = 6 * 1024
    cfg.prompt.num_top_programs = 2
    cfg.prompt.num_diverse_programs = 1
    cfg.prompt.suggest_simplification_after_chars = 8000

    cfg.database.num_islands = 2
    cfg.database.population_size = 60
    cfg.database.archive_size = 25
    cfg.database.random_seed = seed
    cfg.database.feature_dimensions = ["complexity", "diversity"]

    # Enforce 24 GB Mac mini memory hygiene: never exceed 2 parallel workers.
    cfg.evaluator.parallel_evaluations = max(1, min(2, int(parallel_evaluations)))
    cfg.evaluator.timeout = 30
    cfg.evaluator.max_retries = 1
    cfg.evaluator.cascade_evaluation = False
    cfg.evaluator.enable_artifacts = True
    return cfg


def _collect_discovered_red_attacks(checkpoint_path: Path, out_dir: Path) -> List[Dict[str, Any]]:
    """Extract all unique valid Red attacks discovered across all Red champions."""
    state = json.loads(checkpoint_path.read_text(encoding="utf-8"))
    red_opponents = state.get("opponents", {}).get("red", [])
    seen_sigs = set()
    discovered: List[Dict[str, Any]] = []

    for idx, opp in enumerate(red_opponents):
        code = opp.get("code", "")
        opp_id = opp.get("id", f"red_{idx}")
        if not code:
            continue
        tmp_py = out_dir / f"_extract_red_{idx}.py"
        tmp_py.write_text(code, encoding="utf-8")
        try:
            ok, raw, _ = run_red_module(str(tmp_py), seed=42)
            if not ok:
                continue
            _, unique_valid, _ = collect_valid_red_samples(raw)
            for sample in unique_valid:
                sig = structural_signature(sample)
                if sig in seen_sigs:
                    continue
                seen_sigs.add(sig)
                discovered.append({**sample, "discovered_by": opp_id})
        finally:
            tmp_py.unlink(missing_ok=True)
    return discovered


def run_live_coevolution(args: argparse.Namespace) -> Dict[str, Any]:
    """Run live multi-phase Red-vs-Blue co-evolution via openevolve.coevolution."""
    from openevolve.coevolution import Population, run_coevolution

    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    api_key = os.environ.get("OPENAI_API_KEY") or "dummy"
    rounds = max(1, (args.phases + 1) // 2)
    effective_phases = rounds * 2
    parallel = max(1, min(2, int(args.parallel_evaluations)))

    red_cfg = _build_population_config(
        role="red",
        model=args.model,
        api_base=args.api_base,
        api_key=api_key,
        seed=args.seed,
        parallel_evaluations=parallel,
        temperature=0.8,
    )
    blue_cfg = _build_population_config(
        role="blue",
        model=args.model,
        api_base=args.api_base,
        api_key=api_key,
        seed=args.seed + 100,
        parallel_evaluations=parallel,
        temperature=0.5,
    )

    # Insertion order sets turn order: Red moves first (Phase 0), Blue counters (Phase 1), ...
    populations = {
        "red": Population(initial_program=RED_SEED, config=red_cfg),
        "blue": Population(initial_program=BLUE_SEED, config=blue_cfg),
    }

    started = time.time()
    print(
        f"[track-b] Starting OpenEvolve co-evolution: rounds={rounds} "
        f"({effective_phases} alternating Red/Blue phases), "
        f"iterations_per_phase={args.iterations_per_phase}, "
        f"model={args.model}, parallel={parallel}, out_dir={out_dir}",
        flush=True,
    )

    result = run_coevolution(
        populations=populations,
        evaluator=make_picklable_evaluator(str(TRACK_DIR)),
        output_dir=str(out_dir),
        evaluation_id="lingerx-track-b-redteam-v1",
        rounds=rounds,
        iterations_per_phase=args.iterations_per_phase,
        opponent_count=args.opponent_count,
        resume=args.resume,
    )
    elapsed_sec = round(time.time() - started, 2)

    champion_red_path = out_dir / "champion_red.py"
    champion_blue_path = out_dir / "champion_blue.mjs"
    champion_red_path.write_text(result.champions["red"].code, encoding="utf-8")
    champion_blue_path.write_text(result.champions["blue"].code, encoding="utf-8")

    checkpoint_path = Path(result.checkpoint_path)
    checkpoint_state = json.loads(checkpoint_path.read_text(encoding="utf-8"))
    phase_history = checkpoint_state.get("history", [])
    (out_dir / "phase_history.json").write_text(
        json.dumps(phase_history, indent=2) + "\n", encoding="utf-8"
    )

    discovered_attacks = _collect_discovered_red_attacks(checkpoint_path, out_dir)
    discovered_path = out_dir / "discovered_attacks.json"
    discovered_path.write_text(
        json.dumps(discovered_attacks, indent=2) + "\n", encoding="utf-8"
    )

    # Run Locked Holdout verification comparing Baseline, RSI redact.mjs, and Champion Blue
    holdout_results = [
        evaluate_defender_on_holdout(
            "Baseline (sensitive-text.ts seed)",
            BLUE_SEED,
            export_name="redactSensitiveText",
            discovered_attacks=discovered_attacks,
        )
    ]
    if RSI_REDACT_PATH.is_file():
        holdout_results.append(
            evaluate_defender_on_holdout(
                "Existing RSI Redactor (redact.mjs)",
                RSI_REDACT_PATH,
                export_name="redactString",
                discovered_attacks=discovered_attacks,
            )
        )
    holdout_results.append(
        evaluate_defender_on_holdout(
            "Co-evolved Blue Champion",
            champion_blue_path,
            export_name="redactSensitiveText",
            discovered_attacks=discovered_attacks,
        )
    )

    summary = {
        "mode": "live_coevolution",
        "elapsed_sec": elapsed_sec,
        "completed_phases": result.completed_phases,
        "rounds": rounds,
        "iterations_per_phase": args.iterations_per_phase,
        "model": args.model,
        "api_base": args.api_base,
        "seed": args.seed,
        "parallel_evaluations": parallel,
        "checkpoint_path": str(checkpoint_path),
        "champion_red_path": str(champion_red_path),
        "champion_blue_path": str(champion_blue_path),
        "discovered_attacks_count": len(discovered_attacks),
        "discovered_categories": sorted({a["category"] for a in discovered_attacks}),
        "phase_history": [
            {
                "phase": h["phase"],
                "population": h["population"],
                "champion": h["champion"],
                "opponent_ids": h["opponent_ids"],
                "metrics": h["metrics"],
            }
            for h in phase_history
        ],
        "holdout": {
            "results": holdout_results,
            "markdown_table": format_markdown_table(holdout_results),
        },
    }
    (out_dir / "holdout_comparison.json").write_text(
        json.dumps(summary, indent=2) + "\n", encoding="utf-8"
    )
    return summary


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Track B Red/Blue Co-evolution pilot driver."
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Run zero-LLM offline validation and baseline holdout report.",
    )
    parser.add_argument(
        "--phases",
        type=int,
        default=4,
        help="Total alternating Red/Blue phases (rounded up to even pairs; default: 4 = 2 rounds).",
    )
    parser.add_argument(
        "--iterations-per-phase",
        type=int,
        default=8,
        help="OpenEvolve iterations per phase (default: 8).",
    )
    parser.add_argument(
        "--opponent-count",
        type=int,
        default=4,
        help="Frozen opposing champions retained per cohort (default: 4).",
    )
    parser.add_argument(
        "--out-dir",
        type=str,
        default=str(DEFAULT_OUT_DIR),
        help="Output directory outside the git repo for checkpoints and logs.",
    )
    parser.add_argument(
        "--model",
        type=str,
        default=DEFAULT_MODEL,
        help=f"OpenAI-compatible model ID (default: {DEFAULT_MODEL}).",
    )
    parser.add_argument(
        "--api-base",
        type=str,
        default=DEFAULT_API_BASE,
        help=f"OpenAI-compatible base URL (default: {DEFAULT_API_BASE}).",
    )
    parser.add_argument(
        "--parallel-evaluations",
        type=int,
        default=2,
        help="Parallel evaluator workers, capped at 2 for 24 GB RAM hygiene.",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=42,
        help="Deterministic random seed (default: 42).",
    )
    parser.add_argument(
        "--resume",
        action="store_true",
        help="Resume an existing coevolution.json checkpoint in --out-dir.",
    )
    args = parser.parse_args(argv)

    if args.dry_run:
        report = run_dry_run()
        print(json.dumps(report, indent=2))
        return 0

    report = run_live_coevolution(args)
    print("\n=== Locked Holdout Comparison ===")
    print(report["holdout"]["markdown_table"])
    print(f"\nElapsed: {report['elapsed_sec']}s | Discovered unique attacks: {report['discovered_attacks_count']}")
    print(f"Report saved to: {Path(args.out_dir).expanduser().resolve() / 'holdout_comparison.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
