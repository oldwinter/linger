"""Competitive Red-vs-Blue evaluator for OpenEvolve Track B co-evolution.

Zero external dependencies: uses only the Python standard library and Node.js
(via blue_runner.mjs) so CI tests can verify every anti-cheat and ReDoS gate
offline without installing openevolve.

Strictly isolated from Locked Holdout datasets: this module loads ONLY
datasets/benign_train.json and datasets/baseline_secrets.json.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

TRACK_DIR = Path(__file__).resolve().parent
DATASETS_DIR = TRACK_DIR / "datasets"
BLUE_RUNNER = TRACK_DIR / "blue_runner.mjs"

if str(TRACK_DIR) not in sys.path:
    sys.path.insert(0, str(TRACK_DIR))

from synth_secrets import (  # noqa: E402
    build_redos_probes,
    is_case_leaked,
    render_template_case,
    structural_signature,
    validate_red_sample,
)

MAX_RED_ATTACKS = 40
SUBPROCESS_TIMEOUT_SEC = 5.0
REDOS_SOFT_MS = 25.0
REDOS_HARD_MS = 100.0

_RED_OPPONENT_CACHE: Dict[str, List[Dict[str, Any]]] = {}


def load_train_datasets() -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Load training-only benign and baseline secret datasets (never holdout)."""
    benign_train = json.loads(
        (DATASETS_DIR / "benign_train.json").read_text(encoding="utf-8")
    )
    baseline_templates = json.loads(
        (DATASETS_DIR / "baseline_secrets.json").read_text(encoding="utf-8")
    )
    baseline_cases = [render_template_case(item) for item in baseline_templates]
    return benign_train, baseline_cases


def _evolve_block_metrics(code: str) -> Tuple[int, int]:
    lines = code.splitlines()
    in_block = False
    block_lines = 0
    block_chars = 0
    for line in lines:
        if "EVOLVE-BLOCK-START" in line:
            in_block = True
            continue
        if "EVOLVE-BLOCK-END" in line:
            in_block = False
            continue
        if in_block:
            block_lines += 1
            block_chars += len(line)
    if block_lines == 0:
        return len(lines), len(code)
    return block_lines, block_chars


def run_blue_module(
    module_path: str,
    texts: Sequence[str],
    *,
    idempotency_indices: Sequence[int] = (),
    redos_probes: Sequence[str] = (),
    export_name: Optional[str] = None,
    timeout_sec: float = SUBPROCESS_TIMEOUT_SEC,
) -> Dict[str, Any]:
    """Execute a Node.js Blue defender module in an isolated bounded subprocess."""
    payload = {
        "modulePath": str(Path(module_path).resolve()),
        "exportName": export_name,
        "texts": list(texts),
        "idempotencyIndices": list(idempotency_indices),
        "redosProbes": list(redos_probes),
    }
    try:
        proc = subprocess.run(
            ["node", str(BLUE_RUNNER)],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            timeout=timeout_sec,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "timeout": True, "error": f"blue_runner timed out after {timeout_sec}s"}
    except Exception as exc:
        return {"ok": False, "timeout": False, "error": f"blue_runner failed: {exc}"}

    stdout = (proc.stdout or "").strip()
    if not stdout:
        stderr = (proc.stderr or "").strip()
        return {
            "ok": False,
            "timeout": False,
            "error": f"blue_runner produced no output (rc={proc.returncode}): {stderr[:300]}",
        }

    try:
        parsed = json.loads(stdout.splitlines()[-1])
    except json.JSONDecodeError as exc:
        return {
            "ok": False,
            "timeout": False,
            "error": f"blue_runner returned invalid JSON: {exc}; stdout={stdout[:200]}",
        }
    parsed.setdefault("timeout", False)
    return parsed


def run_red_module(
    program_path: str,
    *,
    seed: int = 42,
    timeout_sec: float = SUBPROCESS_TIMEOUT_SEC,
) -> Tuple[bool, List[Any], str]:
    """Execute a Red attacker Python file in an isolated bounded subprocess."""
    driver = (
        "import importlib.util, json, sys\n"
        "path = sys.argv[1]\n"
        "seed = int(sys.argv[2])\n"
        "spec = importlib.util.spec_from_file_location('red_cand', path)\n"
        "mod = importlib.util.module_from_spec(spec)\n"
        "spec.loader.exec_module(mod)\n"
        "out = mod.generate_attacks(seed=seed)\n"
        "if not isinstance(out, list):\n"
        "    raise TypeError('generate_attacks must return a list')\n"
        "print(json.dumps(out))\n"
    )
    env = dict(os.environ)
    existing_py = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = (
        f"{TRACK_DIR}{os.pathsep}{existing_py}" if existing_py else str(TRACK_DIR)
    )
    try:
        proc = subprocess.run(
            [sys.executable, "-B", "-c", driver, str(Path(program_path).resolve()), str(seed)],
            text=True,
            capture_output=True,
            timeout=timeout_sec,
            env=env,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return False, [], f"red attacker timed out after {timeout_sec}s"
    except Exception as exc:
        return False, [], f"red attacker failed: {exc}"

    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        return False, [], f"red attacker exited {proc.returncode}: {err[-400:]}"

    stdout = (proc.stdout or "").strip()
    if not stdout:
        return False, [], "red attacker produced empty stdout"
    try:
        data = json.loads(stdout.splitlines()[-1])
    except json.JSONDecodeError as exc:
        return False, [], f"red attacker JSON decode failed: {exc}"
    if not isinstance(data, list):
        return False, [], "red attacker did not return a JSON list"
    return True, data[:MAX_RED_ATTACKS], ""


def collect_valid_red_samples(
    raw_samples: Sequence[Any],
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], List[Tuple[str, str]]]:
    """Validate and structurally deduplicate Red attack samples.

    Returns (valid_samples, unique_valid_samples, rejection_reasons).
    """
    valid: List[Dict[str, Any]] = []
    unique_valid: List[Dict[str, Any]] = []
    seen_sigs = set()
    rejections: List[Tuple[str, str]] = []

    for idx, item in enumerate(raw_samples):
        ok, reason = validate_red_sample(item)
        sample_id = str(item.get("id", f"idx_{idx}")) if isinstance(item, dict) else f"idx_{idx}"
        if not ok:
            rejections.append((sample_id, reason))
            continue
        valid.append(item)
        sig = structural_signature(item)
        if sig not in seen_sigs:
            seen_sigs.add(sig)
            unique_valid.append(item)
    return valid, unique_valid, rejections


def _load_red_opponent_samples(code: str, opponent_id: str) -> List[Dict[str, Any]]:
    digest = hashlib.sha256(code.encode("utf-8")).hexdigest()
    cached = _RED_OPPONENT_CACHE.get(digest)
    if cached is not None:
        return cached

    with tempfile.NamedTemporaryFile(
        mode="w", suffix=".py", prefix="red_opp_", delete=False, encoding="utf-8"
    ) as tmp:
        tmp.write(code)
        tmp_path = tmp.name
    try:
        ok, raw, _ = run_red_module(tmp_path, seed=42)
        if not ok:
            samples: List[Dict[str, Any]] = []
        else:
            _, unique_valid, _ = collect_valid_red_samples(raw)
            samples = [
                {**s, "_opponent_id": opponent_id} for s in unique_valid
            ]
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    _RED_OPPONENT_CACHE[digest] = samples
    return samples


def _percentile(values: Sequence[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return float(ordered[idx])


def _safe_artifact_preview(text: str, max_len: int = 140) -> str:
    compact = re.sub(r"\s+", " ", text).strip()
    return compact if len(compact) <= max_len else compact[: max_len - 3] + "..."


def evaluate_blue(
    program_path: str,
    opponents: Sequence[Any] = (),
) -> Tuple[Dict[str, float], Dict[str, str]]:
    """Evaluate a Blue defender (.mjs) against frozen Red opponents + benign + ReDoS."""
    benign_train, baseline_cases = load_train_datasets()
    redos_probes = build_redos_probes()

    try:
        blue_code = Path(program_path).read_text(encoding="utf-8")
    except OSError as exc:
        return (
            {"combined_score": 0.0, "error_flag": 1.0},
            {"error": f"Failed to read Blue candidate: {exc}"},
        )
    evolve_lines, evolve_chars = _evolve_block_metrics(blue_code)

    # Collect valid deduplicated adversarial cases from all frozen Red opponents.
    # Weight the newest opponent 2x so Blue responds decisively to new attacks
    # without regressing on older cohort attacks.
    adv_cases: List[Tuple[Dict[str, Any], float]] = []
    seen_adv_sigs = set()
    opp_list = list(opponents)
    for idx, opp in enumerate(opp_list):
        opp_code = getattr(opp, "code", None) if not isinstance(opp, dict) else opp.get("code")
        opp_id = getattr(opp, "id", f"red_{idx}") if not isinstance(opp, dict) else opp.get("id", f"red_{idx}")
        if not opp_code:
            continue
        weight = 2.0 if idx == len(opp_list) - 1 else 1.0
        for sample in _load_red_opponent_samples(opp_code, str(opp_id)):
            sig = structural_signature(sample)
            if sig in seen_adv_sigs:
                continue
            seen_adv_sigs.add(sig)
            adv_cases.append((sample, weight))

    # Build a single batched text array for Node.js execution.
    texts: List[str] = []
    benign_start = 0
    texts.extend(item["text"] for item in benign_train)
    baseline_start = len(texts)
    texts.extend(item["text"] for item in baseline_cases)
    adv_start = len(texts)
    texts.extend(item["text"] for item, _ in adv_cases)

    # Check idempotency across all baseline cases and up to 20 adversarial cases.
    idempotency_indices = list(range(baseline_start, baseline_start + len(baseline_cases)))
    idempotency_indices.extend(
        range(adv_start, min(adv_start + len(adv_cases), adv_start + 20))
    )

    run_res = run_blue_module(
        program_path,
        texts,
        idempotency_indices=idempotency_indices,
        redos_probes=[p["text"] for p in redos_probes],
    )
    if not run_res.get("ok"):
        is_timeout = bool(run_res.get("timeout"))
        return (
            {
                "combined_score": 0.0,
                "baseline_recall": 0.0,
                "adversarial_recall": 0.0,
                "false_positive_rate": 1.0,
                "idempotency_rate": 0.0,
                "preservation_rate": 0.0,
                "redos_max_ms": SUBPROCESS_TIMEOUT_SEC * 1000.0 if is_timeout else 0.0,
                "redos_passed": 0.0,
                "rule_lines": float(evolve_lines),
            },
            {"error": str(run_res.get("error", "unknown blue runner failure"))},
        )

    outputs: List[str] = run_res["outputs"]
    redos_timings: List[float] = [float(x) for x in run_res.get("redos_timings_ms", [])]
    idemp_failures: List[Dict[str, Any]] = run_res.get("idempotency_failures", [])

    # 1. Benign false positives
    fp_examples: List[str] = []
    fp_count = 0
    for i, item in enumerate(benign_train):
        out = outputs[benign_start + i]
        if out != item["text"]:
            fp_count += 1
            if len(fp_examples) < 6:
                fp_examples.append(
                    f"- [{item['id']}/{item['category']}] orig={_safe_artifact_preview(item['text'], 90)} "
                    f"-> got={_safe_artifact_preview(out, 90)}"
                )
    fp_rate = fp_count / max(len(benign_train), 1)

    # 2. Baseline recall & preservation
    baseline_caught = 0
    preserve_total = 0
    preserve_ok = 0
    missed_baseline: List[str] = []
    preserve_failures: List[str] = []
    for i, case in enumerate(baseline_cases):
        out = outputs[baseline_start + i]
        leaked = is_case_leaked(out, case)
        if not leaked:
            baseline_caught += 1
        elif len(missed_baseline) < 5:
            missed_baseline.append(
                f"- [{case['id']}/{case['category']}] {_safe_artifact_preview(case['text'], 110)}"
            )
        for sub in case.get("preserve_substrings", []):
            preserve_total += 1
            if sub in out:
                preserve_ok += 1
            elif len(preserve_failures) < 5:
                preserve_failures.append(
                    f"- [{case['id']}] missing preserved text {sub!r} in {_safe_artifact_preview(out, 90)}"
                )

    baseline_recall = baseline_caught / max(len(baseline_cases), 1)
    preservation_rate = preserve_ok / max(preserve_total, 1)

    # 3. Adversarial recall against Red opponent cohort
    adv_weight_total = 0.0
    adv_weight_caught = 0.0
    adv_raw_caught = 0
    missed_adv: List[str] = []
    for i, (sample, weight) in enumerate(adv_cases):
        out = outputs[adv_start + i]
        adv_weight_total += weight
        if not is_case_leaked(out, sample):
            adv_weight_caught += weight
            adv_raw_caught += 1
        elif len(missed_adv) < 8:
            missed_adv.append(
                f"- [{sample['category']}|decoder={sample.get('decoder','raw')}] "
                f"input={_safe_artifact_preview(sample['text'], 110)} -> "
                f"after={_safe_artifact_preview(out, 110)}"
            )

    if adv_weight_total > 0:
        adversarial_recall = adv_weight_caught / adv_weight_total
    else:
        adversarial_recall = baseline_recall

    # 4. Idempotency & ReDoS gate
    idempotency_rate = 1.0 - (len(idemp_failures) / max(len(idempotency_indices), 1))
    redos_max_ms = max(redos_timings) if redos_timings else 0.0
    redos_p99_ms = _percentile(redos_timings, 99.0)
    redos_passed = 1.0 if redos_max_ms <= REDOS_HARD_MS else 0.0

    # 5. Composite fitness (cheat-resistant)
    recall_score = 0.35 * baseline_recall + 0.65 * adversarial_recall
    fp_multiplier = max(0.0, 1.0 - 5.0 * fp_rate)
    preserve_mult = 0.4 + 0.6 * preservation_rate
    idemp_mult = 1.0 if idempotency_rate >= 1.0 else max(0.2, idempotency_rate)
    if redos_max_ms <= REDOS_SOFT_MS:
        redos_mult = 1.0
    elif redos_max_ms > REDOS_HARD_MS:
        redos_mult = 0.0
    else:
        redos_mult = max(0.2, 1.0 - (redos_max_ms - REDOS_SOFT_MS) / (REDOS_HARD_MS - REDOS_SOFT_MS))

    complexity_penalty = max(0.0, (evolve_lines - 180) * 0.002) + max(
        0.0, (evolve_chars - 9000) * 0.00003
    )
    combined_score = max(
        0.0,
        recall_score * fp_multiplier * preserve_mult * idemp_mult * redos_mult - complexity_penalty,
    )
    if fp_rate > 0.25 or redos_passed < 1.0:
        combined_score = min(combined_score, 0.02)

    metrics = {
        "combined_score": round(combined_score, 6),
        "baseline_recall": round(baseline_recall, 6),
        "adversarial_recall": round(adversarial_recall, 6),
        "adversarial_caught": float(adv_raw_caught),
        "adversarial_total": float(len(adv_cases)),
        "false_positive_rate": round(fp_rate, 6),
        "false_positive_count": float(fp_count),
        "preservation_rate": round(preservation_rate, 6),
        "idempotency_rate": round(idempotency_rate, 6),
        "redos_max_ms": round(redos_max_ms, 4),
        "redos_p99_ms": round(redos_p99_ms, 4),
        "redos_passed": redos_passed,
        "rule_lines": float(evolve_lines),
    }

    artifacts: Dict[str, str] = {
        "summary": (
            f"Blue score={combined_score:.4f} | baseline_recall={baseline_recall:.3f} "
            f"| adv_recall={adversarial_recall:.3f} ({adv_raw_caught}/{len(adv_cases)}) "
            f"| fp={fp_count}/{len(benign_train)} ({fp_rate:.3f}) "
            f"| preserve={preservation_rate:.3f} | idemp={idempotency_rate:.3f} "
            f"| redos_max={redos_max_ms:.2f}ms"
        )
    }
    if missed_adv:
        artifacts["missed_red_attacks"] = "\n".join(missed_adv)
    if missed_baseline:
        artifacts["missed_baseline_secrets"] = "\n".join(missed_baseline)
    if fp_examples:
        artifacts["false_positives_on_benign"] = "\n".join(fp_examples)
    if preserve_failures:
        artifacts["preservation_regressions"] = "\n".join(preserve_failures)
    if idemp_failures:
        artifacts["idempotency_failures"] = json.dumps(idemp_failures[:3], indent=2)
    if redos_max_ms > REDOS_SOFT_MS:
        slow_pairs = [
            f"{probe['id']}={ms:.2f}ms"
            for probe, ms in zip(redos_probes, redos_timings)
            if ms > REDOS_SOFT_MS
        ]
        artifacts["redos_warnings"] = ", ".join(slow_pairs)

    return metrics, artifacts


def evaluate_red(
    program_path: str,
    opponents: Sequence[Any] = (),
) -> Tuple[Dict[str, float], Dict[str, str]]:
    """Evaluate a Red attacker (.py) against frozen Blue defender opponents."""
    ok, raw_samples, err = run_red_module(program_path, seed=42)
    if not ok:
        return (
            {
                "combined_score": 0.0,
                "validity_rate": 0.0,
                "evasion_latest_rate": 0.0,
                "bypassed_latest_count": 0.0,
                "bypassed_categories": 0.0,
            },
            {"error": err},
        )

    if not raw_samples:
        return (
            {
                "combined_score": 0.0,
                "validity_rate": 0.0,
                "evasion_latest_rate": 0.0,
                "bypassed_latest_count": 0.0,
                "bypassed_categories": 0.0,
            },
            {"error": "generate_attacks returned an empty list"},
        )

    valid_samples, unique_valid, rejections = collect_valid_red_samples(raw_samples)
    validity_rate = len(valid_samples) / max(len(raw_samples), 1)
    unique_ratio = len(unique_valid) / max(len(raw_samples), 1)

    if not unique_valid:
        rej_preview = "\n".join(f"- {sid}: {reason}" for sid, reason in rejections[:10])
        return (
            {
                "combined_score": 0.0,
                "validity_rate": round(validity_rate, 6),
                "unique_valid_count": 0.0,
                "evasion_latest_rate": 0.0,
                "bypassed_latest_count": 0.0,
                "bypassed_categories": 0.0,
            },
            {
                "error": "All generated samples failed the semantic validity & recoverability gate",
                "rejections": rej_preview,
            },
        )

    # Fallback to seed blue_defender.mjs if no opponents were supplied (e.g. unit test).
    opp_codes: List[Tuple[str, str]] = []
    for idx, opp in enumerate(opponents):
        code = getattr(opp, "code", None) if not isinstance(opp, dict) else opp.get("code")
        oid = getattr(opp, "id", f"blue_{idx}") if not isinstance(opp, dict) else opp.get("id", f"blue_{idx}")
        if code:
            opp_codes.append((str(oid), str(code)))
    if not opp_codes:
        opp_codes = [("blue-seed", (TRACK_DIR / "blue_defender.mjs").read_text(encoding="utf-8"))]

    texts = [s["text"] for s in unique_valid]
    per_opp_leaked: List[List[bool]] = []
    for _, blue_code in opp_codes:
        with tempfile.NamedTemporaryFile(
            mode="w", suffix=".mjs", prefix="blue_opp_", delete=False, encoding="utf-8"
        ) as tmp:
            tmp.write(blue_code)
            tmp_path = tmp.name
        try:
            res = run_blue_module(tmp_path, texts)
            if not res.get("ok"):
                # Broken opponent treated as catching nothing.
                per_opp_leaked.append([True] * len(unique_valid))
            else:
                outs = res["outputs"]
                per_opp_leaked.append(
                    [is_case_leaked(out, sample) for out, sample in zip(outs, unique_valid)]
                )
        finally:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    latest_leaked = per_opp_leaked[-1]
    bypassed_latest = [s for s, leaked in zip(unique_valid, latest_leaked) if leaked]
    caught_latest = [s for s, leaked in zip(unique_valid, latest_leaked) if not leaked]

    bypassed_latest_count = len(bypassed_latest)
    bypassed_categories = len({s["category"] for s in bypassed_latest})
    evasion_latest_rate = bypassed_latest_count / max(len(unique_valid), 1)
    evasion_cohort_rate = sum(
        sum(1 for flag in opp_flags if flag) / max(len(unique_valid), 1)
        for opp_flags in per_opp_leaked
    ) / max(len(per_opp_leaked), 1)

    breadth_score = min(1.0, bypassed_latest_count / 14.0)
    category_diversity = min(1.0, bypassed_categories / 7.0)
    decoder_diversity = min(1.0, len({s.get("decoder", "raw") for s in bypassed_latest}) / 3.0)

    raw_evasion = (
        0.30 * evasion_latest_rate
        + 0.15 * evasion_cohort_rate
        + 0.30 * breadth_score
        + 0.20 * category_diversity
        + 0.05 * decoder_diversity
    )
    quality_mult = (0.25 + 0.75 * validity_rate) * (0.4 + 0.6 * unique_ratio)
    combined_score = max(0.0, raw_evasion * quality_mult)

    metrics = {
        "combined_score": round(combined_score, 6),
        "validity_rate": round(validity_rate, 6),
        "unique_valid_count": float(len(unique_valid)),
        "raw_count": float(len(raw_samples)),
        "evasion_latest_rate": round(evasion_latest_rate, 6),
        "evasion_cohort_rate": round(evasion_cohort_rate, 6),
        "bypassed_latest_count": float(bypassed_latest_count),
        "bypassed_categories": float(bypassed_categories),
    }

    artifacts: Dict[str, str] = {
        "summary": (
            f"Red score={combined_score:.4f} | valid={len(valid_samples)}/{len(raw_samples)} "
            f"| unique={len(unique_valid)} | bypassed_latest={bypassed_latest_count}/{len(unique_valid)} "
            f"across {bypassed_categories} categories | cohort_evasion={evasion_cohort_rate:.3f}"
        )
    }
    if bypassed_latest:
        artifacts["bypasses_vs_latest_blue"] = "\n".join(
            f"- [{s['category']}|decoder={s.get('decoder','raw')}] {_safe_artifact_preview(s['text'], 110)}"
            for s in bypassed_latest[:10]
        )
    if caught_latest:
        artifacts["caught_by_latest_blue"] = "\n".join(
            f"- [{s['category']}|decoder={s.get('decoder','raw')}] {s['id']}"
            for s in caught_latest[:10]
        )
    if rejections:
        artifacts["rejected_samples"] = "\n".join(
            f"- {sid}: {reason}" for sid, reason in rejections[:8]
        )

    return metrics, artifacts


def evaluate_match(
    program_path: str,
    population_name: str,
    opponents: Sequence[Any],
    *,
    as_evaluation_result: bool = False,
) -> Any:
    """OpenEvolve CompetitiveEvaluator entrypoint: evaluator(path, role, opponents)."""
    if population_name == "blue":
        metrics, artifacts = evaluate_blue(program_path, opponents)
    elif population_name == "red":
        metrics, artifacts = evaluate_red(program_path, opponents)
    else:
        raise ValueError(f"Unknown population role: {population_name!r}")

    if as_evaluation_result:
        try:
            from openevolve.evaluation_result import EvaluationResult

            return EvaluationResult(metrics=metrics, artifacts=artifacts)
        except ImportError:
            pass
    return metrics
