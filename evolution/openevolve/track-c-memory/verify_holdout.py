#!/usr/bin/env python3
"""
Independent Locked Holdout verifier for OpenEvolve Track C (LingerX memory retrieval).

Evaluates Baseline vs Champion on datasets/holdout.json (which OpenEvolve never sees during
evolution) and optionally on datasets/train.json to report the train-to-holdout generalization
gap. Also verifies strict train/holdout disjointness to guarantee zero data leakage.

Exit codes:
  0 - verification succeeded (and champion did not regress when --fail-on-regression is set)
  1 - invalid arguments, dataset leakage, or Stage-1 failure
  2 - anti-regression gate triggered (champion regressed on locked holdout)
"""

from __future__ import annotations

import argparse
import json
import pathlib
import sys
from typing import Any, Dict, List, Tuple

TRACK_DIR = pathlib.Path(__file__).resolve().parent
if str(TRACK_DIR) not in sys.path:
    sys.path.insert(0, str(TRACK_DIR))

import evaluator  # noqa: E402

DEFAULT_BASELINE = TRACK_DIR / "seed_ranker.mjs"
DEFAULT_TRAIN = TRACK_DIR / "datasets" / "train.json"
DEFAULT_HOLDOUT = TRACK_DIR / "datasets" / "holdout.json"


def check_dataset_disjointness(
    train_path: pathlib.Path, holdout_path: pathlib.Path
) -> Dict[str, Any]:
    train = json.loads(train_path.read_text(encoding="utf-8"))
    holdout = json.loads(holdout_path.read_text(encoding="utf-8"))

    tr_doc_ids = {d["id"] for d in train["documents"]}
    ho_doc_ids = {d["id"] for d in holdout["documents"]}
    shared_doc_ids = sorted(tr_doc_ids & ho_doc_ids)

    tr_q_ids = {q["id"] for q in train["queries"]}
    ho_q_ids = {q["id"] for q in holdout["queries"]}
    shared_q_ids = sorted(tr_q_ids & ho_q_ids)

    tr_doc_texts = {d["text"].strip().lower() for d in train["documents"]}
    ho_doc_texts = {d["text"].strip().lower() for d in holdout["documents"]}
    shared_doc_texts = len(tr_doc_texts & ho_doc_texts)

    tr_titles = {d["title"].strip().lower() for d in train["documents"]}
    ho_titles = {d["title"].strip().lower() for d in holdout["documents"]}
    shared_titles = sorted(tr_titles & ho_titles)

    tr_queries = {q["query"].strip().lower() for q in train["queries"]}
    ho_queries = {q["query"].strip().lower() for q in holdout["queries"]}
    shared_queries = len(tr_queries & ho_queries)

    ok = (
        len(shared_doc_ids) == 0
        and len(shared_q_ids) == 0
        and shared_doc_texts == 0
        and len(shared_titles) == 0
        and shared_queries == 0
    )
    return {
        "disjoint": ok,
        "train_docs": len(train["documents"]),
        "holdout_docs": len(holdout["documents"]),
        "train_queries": len(train["queries"]),
        "holdout_queries": len(holdout["queries"]),
        "shared_doc_ids": shared_doc_ids,
        "shared_query_ids": shared_q_ids,
        "shared_doc_texts": shared_doc_texts,
        "shared_titles": shared_titles,
        "shared_queries": shared_queries,
    }


def evaluate_candidate_full(
    program_path: pathlib.Path,
    dataset_path: pathlib.Path,
    rounds: int = 5,
) -> Tuple[bool, Dict[str, Any]]:
    s1 = evaluator.evaluate_stage1(str(program_path))
    if s1.metrics.get("stage1_passed", 0.0) < 0.5:
        return False, {
            "program": str(program_path),
            "stage1_passed": False,
            "stage1_error": s1.artifacts.get("stage1_error", "Stage 1 failed"),
            "metrics": s1.metrics,
            "categories": {},
        }
    s2, raw = evaluator.evaluate_dataset(str(program_path), dataset_path, rounds=rounds)
    if s2.metrics.get("stage2_passed", 0.0) < 0.5:
        return False, {
            "program": str(program_path),
            "stage1_passed": True,
            "stage2_passed": False,
            "stage2_error": s2.artifacts.get("stage2_error", "Stage 2 failed"),
            "metrics": s2.metrics,
            "categories": {},
        }
    return True, {
        "program": str(program_path),
        "stage1_passed": True,
        "stage2_passed": True,
        "stage1_p95_ms": s1.metrics.get("stage1_p95_ms", 0.0),
        "metrics": s2.metrics,
        "categories": raw.get("categories", {}),
        "bad_cases": raw.get("bad_cases", {}),
    }


def compute_deltas(base_metrics: Dict[str, float], champ_metrics: Dict[str, float]) -> Dict[str, float]:
    keys = [
        "combined_score",
        "ndcg_at_5",
        "mrr",
        "recall_at_5",
        "neg_rejection_rate",
        "latency_ms",
        "p95_query_ms",
        "latency_score",
        "code_complexity",
    ]
    return {
        k: round(float(champ_metrics.get(k, 0.0)) - float(base_metrics.get(k, 0.0)), 6)
        for k in keys
    }


def check_regression(
    base_metrics: Dict[str, float],
    champ_metrics: Dict[str, float],
    max_positive_drop: float = 0.02,
) -> Tuple[bool, List[str]]:
    reasons: List[str] = []
    if champ_metrics["combined_score"] < base_metrics["combined_score"] - 1e-6:
        reasons.append(
            f"combined_score regressed ({base_metrics['combined_score']:.4f} -> {champ_metrics['combined_score']:.4f})"
        )
    for key in ("ndcg_at_5", "mrr", "recall_at_5"):
        if champ_metrics[key] < base_metrics[key] - max_positive_drop:
            reasons.append(
                f"{key} regressed by more than {max_positive_drop:.2f} "
                f"({base_metrics[key]:.4f} -> {champ_metrics[key]:.4f})"
            )
    if champ_metrics["latency_ms"] > max(60.0, base_metrics["latency_ms"] * 5.0):
        reasons.append(
            f"latency_ms regressed excessively ({base_metrics['latency_ms']:.2f}ms -> {champ_metrics['latency_ms']:.2f}ms)"
        )
    return len(reasons) > 0, reasons


def render_markdown(report: Dict[str, Any]) -> str:
    base_ho = report["holdout"]["baseline"]["metrics"]
    champ_ho = report["holdout"]["champion"]["metrics"]
    deltas = report["holdout"]["delta"]
    lines = [
        "# Track C Locked Holdout Verification",
        "",
        f"- Disjointness verified: `{report['disjointness']['disjoint']}` "
        f"(train={report['disjointness']['train_docs']} docs / {report['disjointness']['train_queries']} queries; "
        f"holdout={report['disjointness']['holdout_docs']} docs / {report['disjointness']['holdout_queries']} queries)",
        f"- Baseline: `{report['baseline_path']}`",
        f"- Champion: `{report['champion_path']}`",
        f"- Anti-regression gate: `{'PASS' if not report['regressed'] else 'FAIL'}`",
        "",
        "## Overall Locked Holdout Metrics",
        "",
        "| Metric | Baseline | Champion | Delta |",
        "| --- | ---: | ---: | ---: |",
    ]
    for label, key, fmt in [
        ("Combined Score", "combined_score", ".4f"),
        ("NDCG@5", "ndcg_at_5", ".4f"),
        ("MRR", "mrr", ".4f"),
        ("Recall@5", "recall_at_5", ".4f"),
        ("Neg Rejection Rate", "neg_rejection_rate", ".4f"),
        ("Latency (ms, median)", "latency_ms", ".2f"),
        ("P95 Query Latency (ms)", "p95_query_ms", ".3f"),
        ("Code Complexity (LOC)", "code_complexity", ".0f"),
    ]:
        bval = base_ho.get(key, 0.0)
        cval = champ_ho.get(key, 0.0)
        dval = deltas.get(key, 0.0)
        sign = "+" if dval > 0 else ""
        lines.append(
            f"| {label} | {bval:{fmt}} | {cval:{fmt}} | {sign}{dval:{fmt}} |"
        )

    lines.extend(
        [
            "",
            "## Holdout Breakdown by Category",
            "",
            "| Category | n | Baseline NDCG@5 / Rej | Champion NDCG@5 / Rej | Baseline MRR | Champion MRR | Baseline Recall@5 | Champion Recall@5 |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    base_cats = report["holdout"]["baseline"]["categories"]
    champ_cats = report["holdout"]["champion"]["categories"]
    for cat in sorted(set(base_cats) | set(champ_cats)):
        bc = base_cats.get(cat, {})
        cc = champ_cats.get(cat, {})
        count = cc.get("count", bc.get("count", 0))
        if "neg_rejection_rate" in bc or "neg_rejection_rate" in cc:
            lines.append(
                f"| `{cat}` | {count} | {bc.get('neg_rejection_rate', 0.0):.4f} (rej) | "
                f"{cc.get('neg_rejection_rate', 0.0):.4f} (rej) | - | - | - | - |"
            )
        else:
            lines.append(
                f"| `{cat}` | {count} | {bc.get('ndcg_at_5', 0.0):.4f} | "
                f"{cc.get('ndcg_at_5', 0.0):.4f} | {bc.get('mrr', 0.0):.4f} | "
                f"{cc.get('mrr', 0.0):.4f} | {bc.get('recall_at_5', 0.0):.4f} | "
                f"{cc.get('recall_at_5', 0.0):.4f} |"
            )

    if "train" in report:
        bt = report["train"]["baseline"]["metrics"]
        ct = report["train"]["champion"]["metrics"]
        gap_base = bt["combined_score"] - base_ho["combined_score"]
        gap_champ = ct["combined_score"] - champ_ho["combined_score"]
        lines.extend(
            [
                "",
                "## Train vs Locked Holdout Generalization Check",
                "",
                "| Split | Baseline Combined | Champion Combined | Gain |",
                "| --- | ---: | ---: | ---: |",
                f"| Train | {bt['combined_score']:.4f} | {ct['combined_score']:.4f} | {ct['combined_score'] - bt['combined_score']:+.4f} |",
                f"| Locked Holdout | {base_ho['combined_score']:.4f} | {champ_ho['combined_score']:.4f} | {champ_ho['combined_score'] - base_ho['combined_score']:+.4f} |",
                "",
                f"- Train-minus-Holdout gap: baseline `{gap_base:+.4f}`, champion `{gap_champ:+.4f}`",
            ]
        )

    if report["regression_reasons"]:
        lines.extend(["", "## Regression Gate Details", ""])
        for reason in report["regression_reasons"]:
            lines.append(f"- {reason}")

    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Verify Baseline vs Champion on Track C Locked Holdout dataset."
    )
    parser.add_argument("--baseline", default=str(DEFAULT_BASELINE))
    parser.add_argument("--champion", default=None)
    parser.add_argument("--dataset", default=str(DEFAULT_HOLDOUT))
    parser.add_argument("--train-dataset", default=str(DEFAULT_TRAIN))
    parser.add_argument("--rounds", type=int, default=5)
    parser.add_argument("--skip-train", action="store_true")
    parser.add_argument("--fail-on-regression", action="store_true")
    parser.add_argument("--json-out", default=None)
    parser.add_argument("--markdown-out", default=None)
    args = parser.parse_args()

    baseline_path = pathlib.Path(args.baseline).resolve()
    champion_path = (
        pathlib.Path(args.champion).resolve() if args.champion else baseline_path
    )
    holdout_path = pathlib.Path(args.dataset).resolve()
    train_path = pathlib.Path(args.train_dataset).resolve()

    disjoint = check_dataset_disjointness(train_path, holdout_path)
    if not disjoint["disjoint"]:
        sys.stderr.write(
            f"ERROR: train and holdout datasets are not disjoint: {json.dumps(disjoint)}\n"
        )
        return 1

    ok_base, base_ho = evaluate_candidate_full(baseline_path, holdout_path, rounds=args.rounds)
    if not ok_base:
        sys.stderr.write(f"ERROR: baseline failed holdout evaluation: {json.dumps(base_ho)}\n")
        return 1

    if champion_path == baseline_path:
        ok_champ, champ_ho = True, base_ho
    else:
        ok_champ, champ_ho = evaluate_candidate_full(
            champion_path, holdout_path, rounds=args.rounds
        )
        if not ok_champ:
            sys.stderr.write(
                f"ERROR: champion failed holdout evaluation: {json.dumps(champ_ho)}\n"
            )
            return 2 if args.fail_on_regression else 1

    deltas = compute_deltas(base_ho["metrics"], champ_ho["metrics"])
    regressed, reasons = check_regression(base_ho["metrics"], champ_ho["metrics"])

    report: Dict[str, Any] = {
        "schema_version": 1,
        "baseline_path": str(baseline_path),
        "champion_path": str(champion_path),
        "holdout_dataset": str(holdout_path),
        "disjointness": disjoint,
        "holdout": {
            "baseline": base_ho,
            "champion": champ_ho,
            "delta": deltas,
        },
        "regressed": regressed,
        "regression_reasons": reasons,
    }

    if not args.skip_train:
        ok_bt, base_tr = evaluate_candidate_full(baseline_path, train_path, rounds=args.rounds)
        ok_ct, champ_tr = (
            (ok_bt, base_tr)
            if champion_path == baseline_path
            else evaluate_candidate_full(champion_path, train_path, rounds=args.rounds)
        )
        if ok_bt and ok_ct:
            report["train"] = {
                "baseline": base_tr,
                "champion": champ_tr,
                "delta": compute_deltas(base_tr["metrics"], champ_tr["metrics"]),
            }

    md = render_markdown(report)
    if args.json_out:
        out_json = pathlib.Path(args.json_out)
        out_json.parent.mkdir(parents=True, exist_ok=True)
        out_json.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    if args.markdown_out:
        out_md = pathlib.Path(args.markdown_out)
        out_md.parent.mkdir(parents=True, exist_ok=True)
        out_md.write_text(md, encoding="utf-8")

    sys.stdout.write(json.dumps(report, indent=2) + "\n")
    if args.fail_on_regression and regressed:
        sys.stderr.write(f"Anti-regression gate failed: {'; '.join(reasons)}\n")
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
