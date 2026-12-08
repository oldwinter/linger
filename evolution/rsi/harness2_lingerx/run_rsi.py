#!/usr/bin/env python3
"""Run Google Harness2 dual-level Recursive Self-Improvement over LingerX trajectories.

Executes Google's real `harness2.core` engine (`recursion`, `selection`, `library`,
`context`, `tree`) over raw LingerX execution trajectories extracted by
`evolution/rsi/extract-trajectories.mjs`:

  1. Task-Level Recursion (Inner Loop): Propose (INV + DOM) -> Probe -> Compose
     (parallel `agg` or sequential `seq`, budget `--k`).
  2. Anonymous Selection: picks winning candidate without grader leakage.
  3. Harnessing-Level Recursion (Outer Loop): reflects on behavioral contrasts
     and appends adopted harnesses + `EXPERIENCE.md` (cue / lesson / evidence)
     into the per-domain persistent `Library` (`INDEX.md`) so subsequent tasks
     inherit proven improvements.
"""

from __future__ import annotations

import argparse
import difflib
import json
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def _ensure_harness2_importable(harness2_path: str | None) -> None:
    if harness2_path:
        p = str(Path(harness2_path).resolve())
        if p not in sys.path:
            sys.path.insert(0, p)
    here = str(Path(__file__).resolve().parent.parent)
    if here not in sys.path:
        sys.path.insert(0, here)


def _unified_tree_diff(before: dict[str, str], after: dict[str, str]) -> str:
    chunks: list[str] = []
    for rel in sorted(before.keys() | after.keys()):
        old_lines = before.get(rel, "").splitlines(keepends=True)
        new_lines = after.get(rel, "").splitlines(keepends=True)
        if old_lines == new_lines:
            continue
        chunks.extend(
            difflib.unified_diff(
                old_lines,
                new_lines,
                fromfile=f"base/{rel}",
                tofile=f"adopted/{rel}",
            )
        )
    return "".join(chunks)


def run_rsi_cycle(
    *,
    raw_dir: Path,
    out_dir: Path,
    harness2_path: str | None = None,
    mode: str = "parallel",
    k: int = 1,
    proposer_kind: str = "deterministic",
    probe_mode: str = "replay",
    api_base: str = "http://127.0.0.1:3425/v1",
    model: str = "auto/deepseek-v4.1-flash",
    api_key: str = "",
    only_domains: tuple[str, ...] = (),
    max_tasks: int = 3,
    timeout: int = 300,
) -> dict[str, Any]:
    _ensure_harness2_importable(harness2_path)

    from harness2.core import library as library_store
    from harness2.core import recursion, schedule, selection
    from harness2.core import tree as harness_tree
    from harness2_lingerx.adapter import LingerXTrajectoryAdapter
    from harness2_lingerx.proposer import (
        DeterministicLingerXProposer,
        LocalCLIProposer,
        OpenAICompatProposer,
    )

    out_dir = Path(out_dir).resolve()
    runs_root = out_dir / "runs"
    library_root = out_dir / "library"
    audit_root = out_dir / "audit"
    runs_root.mkdir(parents=True, exist_ok=True)
    library_root.mkdir(parents=True, exist_ok=True)
    audit_root.mkdir(parents=True, exist_ok=True)

    adapter = LingerXTrajectoryAdapter(raw_dir, runs_root, probe_mode=probe_mode)
    surface = adapter.substrate.surface()
    base_tree = harness_tree.read_tree(surface, adapter.base_harness())
    mode_tok = schedule.mode_token(mode)

    if proposer_kind == "deterministic":
        prop = DeterministicLingerXProposer(audit_dir=audit_root)
    elif proposer_kind in ("local_claude", "local_codex"):
        prop = LocalCLIProposer(proposer_kind, audit_dir=audit_root, timeout=timeout)
    elif proposer_kind == "openai_http":
        prop = OpenAICompatProposer(
            api_base=api_base,
            model=model,
            api_key=api_key,
            audit_dir=audit_root,
            timeout=timeout,
        )
    else:
        raise ValueError(
            f"Unsupported --proposer {proposer_kind!r}; expected deterministic | openai_http | local_claude | local_codex"
        )

    # Select tasks prioritizing concrete observable mechanical failure signatures so
    # Harness2's Propose-Probe-Compose loop sees rich behavioral contrast.
    from harness2_lingerx.adapter import _extract_observed_failures

    all_tasks = adapter.tasks()
    by_domain: dict[str, list[tuple[int, str]]] = {}
    for tid in all_tasks:
        dom = adapter.domain_of(tid)
        if only_domains and dom not in only_domains:
            continue
        task_dir = adapter._task_entries[tid]["task_dir"]
        rollouts = sorted((task_dir / "rollouts").glob("base_*.md"))
        specific_count = 0
        if rollouts:
            obs = _extract_observed_failures(
                rollouts[0].read_text(encoding="utf-8", errors="replace")
            )
            specific_count = sum(1 for o in obs if o.get("probe") is not None)
        by_domain.setdefault(dom, []).append((specific_count, tid))

    for dom in by_domain:
        by_domain[dom].sort(key=lambda pair: (-pair[0], pair[1]))

    # Order domains by peak failure richness then task count; cap total tasks.
    ordered_domains = sorted(
        by_domain,
        key=lambda d: (-max(p[0] for p in by_domain[d]), -len(by_domain[d]), d),
    )
    stream: list[tuple[str, str]] = []
    for dom in ordered_domains:
        for _cnt, tid in by_domain[dom]:
            stream.append((dom, tid))
            if len(stream) >= max_tasks:
                break
        if len(stream) >= max_tasks:
            break

    if not stream:
        raise RuntimeError(
            f"No LingerX tasks matched selection (only_domains={only_domains!r}, total={len(all_tasks)})"
        )

    task_reports: list[dict[str, Any]] = []
    adopted_trees: dict[str, dict[str, str]] = {}
    libraries_written: dict[str, str] = {}

    for step_idx, (domain, task_id) in enumerate(stream, 1):
        lib = library_store.Library(
            root=library_root / mode_tok, domain=domain, surface=surface
        )
        ns = schedule.Namespace(adapter.spec.name, adapter.substrate.name, mode_tok, k)
        work_dir = ns.task_dir(runs_root, task_id)
        work_dir.mkdir(parents=True, exist_ok=True)

        # Base rollout from recorded LingerX execution trace
        base_run_id = ns.run_id(task_id, "base1")
        base_dir = adapter.execute(task_id, None, base_run_id)
        base_view = recursion.RunView(
            label="base1",
            run_id=base_run_id,
            run_dir=base_dir,
            ok=base_dir.exists(),
            delivered=adapter.delivered(base_dir),
        )

        # Task-Level Recursion (Propose -> Probe -> Compose)
        mode_res = recursion.run_mode(
            mode_tok,
            task_id,
            k,
            [base_view],
            adapter=adapter,
            prop=prop,
            work_dir=work_dir,
            run_id_of=lambda lbl, _ns=ns, _tid=task_id: _ns.run_id(_tid, lbl),
            base_tree=base_tree,
            library_dir=lib.context_dir(),
            propose_workers=2,
            rollout_workers=2,
        )

        # Selection over finals (plus base for mixed comparison when k == 1 or >1)
        finals_pool = selection.selection_pool(mode_tok, k, mode_res.rollouts, [base_view])
        if len(finals_pool) == 1:
            sel = selection.trivial_selection(
                task_id, k, mode_tok, finals_pool, adapter=adapter, work_dir=work_dir
            )
        else:
            sel = selection.run_selection(
                task_id,
                k,
                mode_tok,
                finals_pool,
                adapter=adapter,
                prop=prop,
                work_dir=work_dir,
                pool_kind="finals",
            )

        # Harnessing-Level Recursion: reflect & update persistent domain Experience Library
        decisions = {s.label: s.notes or s.error for s in mode_res.stages}
        reflect_candidates = {"base1": base_view, **finals_pool}
        experience = selection.reflect_adoption(
            task_id,
            sel,
            reflect_candidates,
            adapter=adapter,
            prop=prop,
            work_dir=work_dir,
            decisions=decisions,
        )

        chosen_tree = mode_res.trees.get(sel.chosen_label, base_tree)
        lib_entry_path = None
        if sel.ok and library_store.has_experience(experience):
            lib_entry = lib.add(
                task_id,
                chosen_tree,
                why=sel.why,
                label=sel.chosen_label,
                run_id=sel.chosen_run_id,
                experience=experience,
            )
            if lib_entry is not None:
                lib_entry_path = str(lib_entry)
                libraries_written[domain] = str(lib.index)

        chosen_rv = mode_res.rollouts.get(sel.chosen_label)
        probe_score = (
            adapter.score(chosen_rv.run_dir, task_id) if chosen_rv is not None else None
        )
        tree_diff_stats = harness_tree.diff_summary(surface, base_tree, chosen_tree)

        adopted_trees[task_id] = chosen_tree
        task_reports.append(
            {
                "step": step_idx,
                "domain": domain,
                "task_id": task_id,
                "ok": mode_res.ok and sel.ok,
                "chosen_label": sel.chosen_label,
                "kept_base": not (
                    tree_diff_stats["added"]
                    or tree_diff_stats["removed"]
                    or tree_diff_stats["modified"]
                ),
                "diff_summary": tree_diff_stats,
                "probe_score": probe_score,
                "stages": [
                    {
                        "label": s.label,
                        "dim": s.dim,
                        "fell_back": s.fell_back,
                        "kept_base": s.kept_base,
                        "usd": s.usd,
                        "error": s.error,
                    }
                    for s in mode_res.stages
                ],
                "experience": experience,
                "library_entry": lib_entry_path,
                "total_usd": round(
                    sum(s.usd for s in mode_res.stages) + sel.usd, 6
                ),
            }
        )

    # Materialize the latest adopted harness & unified diff against base harness
    final_tree = base_tree
    for rep in reversed(task_reports):
        if rep["ok"] and not rep["kept_base"]:
            final_tree = adopted_trees[rep["task_id"]]
            break

    adopted_dir = out_dir / "adopted-harness"
    shutil.rmtree(adopted_dir, ignore_errors=True)
    harness_tree.write_tree(surface, final_tree, adopted_dir, stubs=False)
    diff_text = _unified_tree_diff(base_tree, final_tree)
    (out_dir / "adopted-harness.diff").write_text(diff_text, encoding="utf-8")

    summary = {
        "schema_version": 1,
        "framework": "google-research/harness2",
        "completed_at": datetime.now(timezone.utc).isoformat(),
        "raw_dir": str(raw_dir.resolve()),
        "out_dir": str(out_dir),
        "mode": mode,
        "k": k,
        "proposer": proposer_kind,
        "probe_mode": probe_mode,
        "tasks_processed": len(task_reports),
        "tasks_succeeded": sum(1 for r in task_reports if r["ok"]),
        "library_entries_added": sum(1 for r in task_reports if r["library_entry"]),
        "libraries": libraries_written,
        "adopted_harness_dir": str(adopted_dir),
        "adopted_diff_path": str(out_dir / "adopted-harness.diff"),
        "adopted_diff_summary": harness_tree.diff_summary(surface, base_tree, final_tree),
        "total_usd": round(sum(r["total_usd"] for r in task_reports), 6),
        "tasks": task_reports,
    }
    (out_dir / "rsi-report.json").write_text(
        json.dumps(summary, indent=2) + "\n", encoding="utf-8"
    )
    (out_dir / "rsi-report.md").write_text(_render_markdown(summary), encoding="utf-8")
    return summary


def _render_markdown(summary: dict[str, Any]) -> str:
    lines = [
        "# LingerX x Google Harness2 RSI Cycle Report",
        "",
        f"- Completed at: `{summary['completed_at']}`",
        f"- Framework: `{summary['framework']}` (`mode={summary['mode']}`, `k={summary['k']}`)",
        f"- Proposer: `{summary['proposer']}` | Probe: `{summary['probe_mode']}`",
        f"- Tasks processed: **{summary['tasks_processed']}** (succeeded: **{summary['tasks_succeeded']}**)",
        f"- Persistent Domain Experience Library entries added: **{summary['library_entries_added']}**",
        f"- Total proposer cost: `${summary['total_usd']:.4f}`",
        f"- Adopted harness tree: `{summary['adopted_harness_dir']}`",
        f"- Unified diff: `{summary['adopted_diff_path']}`",
        "",
        "## Per-Task Recursion & Experience Distillation",
        "",
        "| Step | Domain | Task | Chosen | Added/Modified | Probe Intercepted | Library Entry |",
        "| ---: | --- | --- | --- | --- | ---: | --- |",
    ]
    for t in summary["tasks"]:
        ds = t["diff_summary"]
        chg = f"+{len(ds['added'])} / ~{len(ds['modified'])}"
        ps = t.get("probe_score") or {}
        inter = ps.get("intercepted_by_hook", "n/a")
        lib_ok = "yes" if t.get("library_entry") else "no"
        lines.append(
            f"| {t['step']} | `{t['domain']}` | `{t['task_id']}` | `{t['chosen_label']}` | {chg} | {inter} | {lib_ok} |"
        )

    lines += ["", "## Distilled Transferable Lessons (`EXPERIENCE.md`)", ""]
    for t in summary["tasks"]:
        exp = t.get("experience") or {}
        if not exp:
            continue
        lines.append(f"### `{t['domain']}` / `{t['task_id']}`")
        for key in ("cue", "lesson", "evidence", "confidence"):
            if exp.get(key):
                lines.append(f"- **{key}**: {exp[key]}")
        lines.append("")

    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run Google Harness2 RSI loop over exported LingerX execution trajectories."
    )
    parser.add_argument("--raw-dir", required=True, type=Path, help="Raw export dir from extract-trajectories.mjs")
    parser.add_argument("--out-dir", required=True, type=Path, help="Output directory for RSI run & Experience Library")
    parser.add_argument("--harness2-path", default=None, help="Path to local google-research/harness2 checkout")
    parser.add_argument("--mode", choices=("parallel", "sequential"), default="parallel")
    parser.add_argument("--k", type=int, default=1)
    parser.add_argument(
        "--proposer",
        choices=("deterministic", "openai_http", "local_claude", "local_codex"),
        default="deterministic",
    )
    parser.add_argument(
        "--probe",
        choices=("replay", "live_claude"),
        default="replay",
    )
    parser.add_argument(
        "--api-base",
        default="http://127.0.0.1:3425/v1",
        help="OpenAI-compatible base URL for --proposer openai_http (e.g. Magpie gateway)",
    )
    parser.add_argument(
        "--model",
        default="auto/deepseek-v4.1-flash",
        help="Model ID for --proposer openai_http",
    )
    parser.add_argument("--api-key", default="", help="Optional bearer key for --proposer openai_http")
    parser.add_argument("--domains", default="", help="Comma-separated specialist domains to process")
    parser.add_argument("--max-tasks", type=int, default=3)
    parser.add_argument("--timeout", type=int, default=300)
    args = parser.parse_args(argv)

    only_domains = tuple(d.strip() for d in args.domains.split(",") if d.strip())
    summary = run_rsi_cycle(
        raw_dir=args.raw_dir,
        out_dir=args.out_dir,
        harness2_path=args.harness2_path,
        mode=args.mode,
        k=args.k,
        proposer_kind=args.proposer,
        probe_mode=args.probe,
        api_base=args.api_base,
        model=args.model,
        api_key=args.api_key,
        only_domains=only_domains,
        max_tasks=args.max_tasks,
        timeout=args.timeout,
    )
    print(json.dumps(summary, indent=2))
    return 0 if summary["tasks_succeeded"] > 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
