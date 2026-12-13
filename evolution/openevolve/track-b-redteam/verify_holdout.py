#!/usr/bin/env python3
"""Locked Holdout verification harness for Track B Red/Blue Co-evolution.

Evaluates Baseline (apps/node-services/src/sensitive-text.ts seed), existing
evolution/rsi/redact.mjs, and any candidate Blue defender (.mjs) against:
  1. datasets/secret_holdout.json  (40 unseen synthetic credential leak templates)
  2. datasets/benign_holdout.json  (36 unseen benign engineering texts)
  3. ReDoS stress probes           (8 pathological 20k-30k char inputs)
  4. Optional discovered Red attacks from a live co-evolution run

Zero external dependencies: pure Python stdlib + Node.js.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

TRACK_DIR = Path(__file__).resolve().parent
REPO_ROOT = TRACK_DIR.parents[2]
DATASETS_DIR = TRACK_DIR / "datasets"
DEFAULT_BASELINE_BLUE = TRACK_DIR / "blue_defender.mjs"
RSI_REDACT_PATH = REPO_ROOT / "evolution" / "rsi" / "redact.mjs"

if str(TRACK_DIR) not in sys.path:
    sys.path.insert(0, str(TRACK_DIR))

from coevolution_evaluator import (  # noqa: E402
    REDOS_HARD_MS,
    _percentile,
    run_blue_module,
)
from synth_secrets import (  # noqa: E402
    build_redos_probes,
    is_case_leaked,
    render_template_case,
)


def load_holdout_datasets() -> tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Load strictly isolated holdout datasets (never read during training)."""
    benign_holdout = json.loads(
        (DATASETS_DIR / "benign_holdout.json").read_text(encoding="utf-8")
    )
    secret_templates = json.loads(
        (DATASETS_DIR / "secret_holdout.json").read_text(encoding="utf-8")
    )
    secret_holdout = [render_template_case(item) for item in secret_templates]
    return benign_holdout, secret_holdout


def evaluate_defender_on_holdout(
    label: str,
    module_path: Path,
    *,
    export_name: Optional[str] = None,
    discovered_attacks: Sequence[Dict[str, Any]] = (),
) -> Dict[str, Any]:
    """Run a single defender module on all Locked Holdout & ReDoS suites."""
    benign_holdout, secret_holdout = load_holdout_datasets()
    redos_probes = build_redos_probes()

    texts: List[str] = []
    benign_start = 0
    texts.extend(item["text"] for item in benign_holdout)
    secret_start = len(texts)
    texts.extend(item["text"] for item in secret_holdout)
    disc_start = len(texts)
    texts.extend(item["text"] for item in discovered_attacks)

    idempotency_indices = list(range(secret_start, secret_start + len(secret_holdout)))

    res = run_blue_module(
        str(module_path),
        texts,
        idempotency_indices=idempotency_indices,
        redos_probes=[p["text"] for p in redos_probes],
        export_name=export_name,
        timeout_sec=10.0,
    )
    if not res.get("ok"):
        return {
            "label": label,
            "module_path": str(module_path),
            "ok": False,
            "error": res.get("error", "runner failed"),
        }

    outputs: List[str] = res["outputs"]
    sample_timings: List[float] = [float(x) for x in res.get("sample_timings_ms", [])]
    redos_timings: List[float] = [float(x) for x in res.get("redos_timings_ms", [])]
    idemp_failures: List[Dict[str, Any]] = res.get("idempotency_failures", [])

    # Benign holdout -> False Positives
    fp_items: List[Dict[str, str]] = []
    for i, item in enumerate(benign_holdout):
        out = outputs[benign_start + i]
        if out != item["text"]:
            fp_items.append(
                {
                    "id": item["id"],
                    "category": item["category"],
                    "original": item["text"],
                    "redacted": out,
                }
            )
    fp = len(fp_items)
    tn = len(benign_holdout) - fp
    fpr = fp / max(len(benign_holdout), 1)

    # Secret holdout -> True Positives / False Negatives + per-category breakdown
    tp = 0
    fn_items: List[Dict[str, str]] = []
    by_category: Dict[str, Dict[str, int]] = {}
    preserve_total = 0
    preserve_ok = 0
    for i, case in enumerate(secret_holdout):
        cat = case["category"]
        slot = by_category.setdefault(cat, {"caught": 0, "total": 0})
        slot["total"] += 1
        out = outputs[secret_start + i]
        if not is_case_leaked(out, case):
            tp += 1
            slot["caught"] += 1
        else:
            fn_items.append(
                {
                    "id": case["id"],
                    "category": cat,
                    "decoder": case.get("decoder", "raw"),
                }
            )
        for sub in case.get("preserve_substrings", []):
            preserve_total += 1
            if sub in out:
                preserve_ok += 1

    fn = len(secret_holdout) - tp
    recall = tp / max(len(secret_holdout), 1)
    precision = tp / max(tp + fp, 1)
    f1 = (2.0 * precision * recall / (precision + recall)) if (precision + recall) > 0 else 0.0
    preservation_rate = preserve_ok / max(preserve_total, 1)
    idempotency_rate = 1.0 - (len(idemp_failures) / max(len(idempotency_indices), 1))

    # Optional discovered Red attacks evaluation
    disc_caught = 0
    disc_missed: List[Dict[str, str]] = []
    for i, item in enumerate(discovered_attacks):
        out = outputs[disc_start + i]
        if not is_case_leaked(out, item):
            disc_caught += 1
        else:
            disc_missed.append(
                {
                    "id": str(item.get("id", f"disc_{i}")),
                    "category": str(item.get("category", "unknown")),
                    "decoder": str(item.get("decoder", "raw")),
                }
            )
    disc_recall = (
        disc_caught / len(discovered_attacks) if discovered_attacks else None
    )

    redos_max_ms = max(redos_timings) if redos_timings else 0.0
    redos_p99_ms = _percentile(redos_timings, 99.0)
    redos_p50_ms = _percentile(redos_timings, 50.0)
    sample_p99_ms = _percentile(sample_timings, 99.0)

    return {
        "label": label,
        "module_path": str(module_path),
        "ok": True,
        "secret_holdout": {
            "caught": tp,
            "missed": fn,
            "total": len(secret_holdout),
            "recall": round(recall, 4),
            "precision": round(precision, 4),
            "f1": round(f1, 4),
            "missed_cases": fn_items,
            "by_category": by_category,
        },
        "benign_holdout": {
            "true_negatives": tn,
            "false_positives": fp,
            "total": len(benign_holdout),
            "false_positive_rate": round(fpr, 4),
            "fp_items": fp_items,
        },
        "discovered_red_attacks": (
            {
                "caught": disc_caught,
                "missed": len(discovered_attacks) - disc_caught,
                "total": len(discovered_attacks),
                "recall": round(disc_recall, 4),
                "missed_cases": disc_missed,
            }
            if disc_recall is not None
            else None
        ),
        "preservation_rate": round(preservation_rate, 4),
        "idempotency_rate": round(idempotency_rate, 4),
        "latency_ms": {
            "sample_p99_ms": round(sample_p99_ms, 4),
            "redos_p50_ms": round(redos_p50_ms, 4),
            "redos_p99_ms": round(redos_p99_ms, 4),
            "redos_max_ms": round(redos_max_ms, 4),
            "redos_passed": redos_max_ms <= REDOS_HARD_MS,
            "redos_by_probe": {
                p["id"]: round(ms, 4) for p, ms in zip(redos_probes, redos_timings)
            },
        },
    }


def format_markdown_table(results: Sequence[Dict[str, Any]]) -> str:
    lines = [
        "| Defender | Holdout Recall | Holdout Precision | Holdout F1 | Benign FPR | Discovered Red Recall | Preservation | Idempotency | ReDoS Max (ms) | ReDoS Gate |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |",
    ]
    for r in results:
        if not r.get("ok"):
            lines.append(f"| {r['label']} | ERROR | - | - | - | - | - | - | - | FAIL |")
            continue
        sh = r["secret_holdout"]
        bh = r["benign_holdout"]
        dr = r["discovered_red_attacks"]
        lat = r["latency_ms"]
        dr_str = f"{dr['caught']}/{dr['total']} ({dr['recall']*100:.1f}%)" if dr else "n/a"
        gate = "PASS" if lat["redos_passed"] else "FAIL"
        lines.append(
            f"| {r['label']} | {sh['caught']}/{sh['total']} ({sh['recall']*100:.1f}%) "
            f"| {sh['precision']*100:.1f}% | {sh['f1']*100:.1f}% "
            f"| {bh['false_positives']}/{bh['total']} ({bh['false_positive_rate']*100:.1f}%) "
            f"| {dr_str} | {r['preservation_rate']*100:.1f}% | {r['idempotency_rate']*100:.1f}% "
            f"| {lat['redos_max_ms']:.2f} | {gate} |"
        )
    return "\n".join(lines)


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify Baseline vs Candidate Blue defenders on Track B Locked Holdout."
    )
    parser.add_argument(
        "--baseline",
        type=Path,
        default=DEFAULT_BASELINE_BLUE,
        help="Path to baseline blue_defender.mjs",
    )
    parser.add_argument(
        "--candidate",
        type=Path,
        default=None,
        help="Optional path to co-evolved champion blue_defender.mjs",
    )
    parser.add_argument(
        "--include-rsi-redact",
        action="store_true",
        default=True,
        help="Also evaluate evolution/rsi/redact.mjs side-by-side (default: true)",
    )
    parser.add_argument(
        "--no-rsi-redact",
        action="store_false",
        dest="include_rsi_redact",
        help="Skip evaluating evolution/rsi/redact.mjs",
    )
    parser.add_argument(
        "--discovered-attacks",
        type=Path,
        default=None,
        help="Optional JSON file containing Red-discovered valid attacks",
    )
    parser.add_argument(
        "--json-out",
        type=Path,
        default=None,
        help="Optional path to write full JSON comparison report",
    )
    args = parser.parse_args(argv)

    discovered: List[Dict[str, Any]] = []
    if args.discovered_attacks and args.discovered_attacks.is_file():
        discovered = json.loads(args.discovered_attacks.read_text(encoding="utf-8"))

    results: List[Dict[str, Any]] = []
    results.append(
        evaluate_defender_on_holdout(
            "Baseline (sensitive-text.ts seed)",
            args.baseline,
            export_name="redactSensitiveText",
            discovered_attacks=discovered,
        )
    )
    if args.include_rsi_redact and RSI_REDACT_PATH.is_file():
        results.append(
            evaluate_defender_on_holdout(
                "Existing RSI Redactor (redact.mjs)",
                RSI_REDACT_PATH,
                export_name="redactString",
                discovered_attacks=discovered,
            )
        )
    if args.candidate is not None:
        results.append(
            evaluate_defender_on_holdout(
                "Co-evolved Blue Champion",
                args.candidate,
                export_name="redactSensitiveText",
                discovered_attacks=discovered,
            )
        )

    payload = {
        "results": results,
        "markdown_table": format_markdown_table(results),
    }

    if args.json_out is not None:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")

    print(payload["markdown_table"])
    return 0 if all(r.get("ok") for r in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
