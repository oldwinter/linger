"""Google Harness2 BenchmarkAdapter for LingerX execution trajectories.

Bridges raw exported LingerX runs (`harness2-corpus/` + `harness-snapshot/codex-surface/`)
into Google's `harness2` dual-recursion loop (`Propose -> Probe -> Compose -> Reflect`)
on `CodexSubstrate` (`CODEX_SURFACE`: AGENTS.md, .agents/skills, sub_agents, scripts,
and .codex/hooks.json).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from harness2 import config as h2_config
from harness2.core import tree as harness_tree
from harness2.core.spec import BenchPrompts, BenchSpec, ChannelSpec
from harness2.substrate.codex import CodexSubstrate

LINGERX_PROMPTS = BenchPrompts(
    work=(
        "Autonomous multi-agent engineering, verification, release operations, and "
        "workspace coordination inside LingerX. Specialist agents receive room messages "
        "or delegated tasks, inspect repositories and runtime state via file/shell/CLI "
        "tools, perform scoped edits or audits, and deliver concise verified reports "
        "and artifacts without triggering avoidable tool errors or human recovery."
    ),
    domain_word="specialist role",
    deliverable_word="task output",
    inv_levers=(
        "- eliminate recurring tool invocation errors observed in trajectories (such as "
        "relative paths passed to read_file/write_file, invalid CLI flags on teamhub/gh, "
        "unquoted paths containing spaces, or killing already-completed background tasks)\n"
        "- prefer mechanical enforcement via .codex/hooks.json PreToolUse/PostToolUse hooks "
        "backed by deterministic scripts/*.py helpers over verbose always-on prose\n"
        "- keep AGENTS.md compact and within budget; move multi-step workflows into "
        "triggered .agents/skills/<name>/SKILL.md files"
    ),
    dom_levers=(
        "- encode verified specialist workflows, pre-flight checklists, and output contracts "
        "as triggered skills under .agents/skills/<name>/SKILL.md\n"
        "- document authoritative CLI contracts (teamhub, gh, git, pnpm, go test) grounded "
        "strictly in observed trajectory evidence\n"
        "- never embed one-off issue numbers, transient commit hashes, or room-specific facts "
        "into standing always-on instructions"
    ),
    yardstick=(
        "A stronger LingerX harness eliminates repeat tool failures shown in the baseline "
        "trajectory, intercepts known-bad tool inputs mechanically before they fail, "
        "keeps always-on text lean, and produces complete verified deliverables on the "
        "first pass without requiring human recovery intervention."
    ),
)

_ACTION_RE = re.compile(r"^\[ACTION\]\s+([^:]+):\s*(.*)$")
_OBS_ERR_RE = re.compile(r"^\[OBSERVATION ERROR\]\s*(.*)$")

# Map observable baseline error patterns to structured checks so replay probes
# can mechanically test candidate hooks and harness edits against real recorded actions.
_FAILURE_PROBES: tuple[dict[str, Any], ...] = (
    {
        "id": "relative_path_rejected",
        "pattern": re.compile(r"must be an absolute path|path is not absolute", re.I),
        "hook_event": "PreToolUse",
        "tool_name": "read_file",
        "sample_input": {"Path": "./playground/sample.md"},
        "rule_keywords": ("absolute path", "relative path", "read_file"),
    },
    {
        "id": "teamhub_message_file_misuse",
        "pattern": re.compile(
            r"--file sends plain text|--file path could not be read", re.I
        ),
        "hook_event": "PreToolUse",
        "tool_name": "Bash",
        "sample_input": {"command": "teamhub message send --room r1 --file payload.json"},
        "rule_keywords": ("--message-file", "teamhub message send"),
    },
    {
        "id": "gh_unknown_json_field",
        "pattern": re.compile(r"Unknown JSON field:", re.I),
        "hook_event": "PreToolUse",
        "tool_name": "Bash",
        "sample_input": {"command": "gh release list --json tagName,isLatest"},
        "rule_keywords": ("gh ", "json field", "--json"),
    },
    {
        "id": "shell_unquoted_path",
        "pattern": re.compile(r"syntax error near unexpected token", re.I),
        "hook_event": "PreToolUse",
        "tool_name": "Bash",
        "sample_input": {
            "command": "cd /Users/cdd/Library/Application Support/LingerX/computer/state"
        },
        "rule_keywords": ("quote", "application support", "spaces"),
    },
    {
        "id": "manage_task_kill_done",
        "pattern": re.compile(r"cannot kill task.*not running", re.I),
        "hook_event": "PreToolUse",
        "tool_name": "manage_task",
        "sample_input": {"Action": "kill", "TaskId": "done-task-1"},
        "rule_keywords": ("manage_task", "status", "running"),
    },
    {
        "id": "teamhub_docs_get_write_failed",
        "pattern": re.compile(
            r"A local file could not be written|The -o path could not be written", re.I
        ),
        "hook_event": "PreToolUse",
        "tool_name": "Bash",
        "sample_input": {"command": "teamhub docs get doc_1 -o ./missing/dir/out.md"},
        "rule_keywords": ("mkdir -p", "docs get", "parent directory"),
    },
    {
        "id": "teamhub_shell_expansion_denied",
        "pattern": re.compile(
            r"the shell would change this teamhub command's text", re.I
        ),
        "hook_event": "PreToolUse",
        "tool_name": "Bash",
        "sample_input": {
            "command": 'teamhub message send --room r1 "Budget is $180 with `backticks`"'
        },
        "rule_keywords": ("single-quoted", "heredoc", "--message-file", "shell would change"),
    },
)


_TAG_RE = re.compile(r"^\[(?:USER|USER INBOX|REASONING|ACTION|OBSERVATION|OBSERVATION ERROR|ASSISTANT|ERROR|HARNESS)\b")


def _extract_observed_failures(trajectory_text: str) -> list[dict[str, Any]]:
    """Extract failing action/observation blocks (including multi-line stderr) from a Harness2 trajectory."""
    lines = trajectory_text.splitlines()
    last_action = ""
    found: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    i = 0
    while i < len(lines):
        line = lines[i]
        m_act = _ACTION_RE.match(line)
        if m_act:
            last_action = f"{m_act.group(1).strip()}: {m_act.group(2).strip()}"
            i += 1
            continue
        m_err = _OBS_ERR_RE.match(line)
        if not m_err:
            i += 1
            continue
        start_line = i + 1
        block_lines = [m_err.group(1)]
        j = i + 1
        while j < len(lines) and not _TAG_RE.match(lines[j]):
            block_lines.append(lines[j])
            j += 1
        err_text = "\n".join(block_lines).strip()
        i = j

        matched_probes = [p for p in _FAILURE_PROBES if p["pattern"].search(err_text)]
        if matched_probes:
            for probe in matched_probes:
                pid = probe["id"]
                if pid not in seen_ids:
                    seen_ids.add(pid)
                    found.append(
                        {
                            "line": start_line,
                            "probe_id": pid,
                            "action": last_action[:240],
                            "error": err_text[:280],
                            "probe": probe,
                        }
                    )
        elif "generic_tool_error" not in seen_ids and len(found) < 12:
            seen_ids.add("generic_tool_error")
            found.append(
                {
                    "line": start_line,
                    "probe_id": "generic_tool_error",
                    "action": last_action[:240],
                    "error": err_text[:280],
                    "probe": None,
                }
            )
    return found


def _run_hook_probe(
    harness_dir: Path,
    event_name: str,
    tool_name: str,
    tool_input: dict[str, Any],
) -> dict[str, Any]:
    """Execute matching command hooks in .codex/hooks.json against a recorded failing input."""
    hooks_path = harness_dir / ".codex" / "hooks.json"
    if not hooks_path.is_file():
        return {"matched": False, "blocked": False, "reason": "", "executed": 0}
    try:
        doc = json.loads(hooks_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return {"matched": False, "blocked": False, "reason": f"invalid hooks.json: {exc}", "executed": 0}

    entries = (doc.get("hooks") or {}).get(event_name) or []
    payload = json.dumps(
        {
            "hook_event_name": event_name,
            "tool_name": tool_name,
            "tool_input": tool_input,
        }
    )
    executed = 0
    matched = False
    for entry in entries:
        matcher = str(entry.get("matcher") or "*")
        if matcher not in ("*", ".*"):
            try:
                if not re.search(matcher, tool_name, re.I):
                    continue
            except re.error:
                if matcher.lower() != tool_name.lower():
                    continue
        matched = True
        for hook in entry.get("hooks") or []:
            if not isinstance(hook, dict) or hook.get("type") != "command":
                continue
            cmd = str(hook.get("command") or "").strip()
            if not cmd:
                continue
            executed += 1
            try:
                proc = subprocess.run(
                    ["/bin/sh", "-c", cmd],
                    input=payload,
                    cwd=harness_dir,
                    env=h2_config.scrub_env(),
                    text=True,
                    capture_output=True,
                    timeout=5,
                )
            except subprocess.TimeoutExpired:
                return {
                    "matched": True,
                    "blocked": False,
                    "reason": f"hook timed out: {cmd}",
                    "executed": executed,
                }
            stdout = (proc.stdout or "").strip()
            if stdout:
                try:
                    verdict = json.loads(stdout.splitlines()[-1])
                    if isinstance(verdict, dict) and verdict.get("decision") == "block":
                        return {
                            "matched": True,
                            "blocked": True,
                            "reason": str(verdict.get("reason") or "blocked by hook"),
                            "executed": executed,
                        }
                except json.JSONDecodeError:
                    pass
            if proc.returncode == 2:
                return {
                    "matched": True,
                    "blocked": True,
                    "reason": (proc.stderr or stdout or "blocked via exit 2").strip()[:300],
                    "executed": executed,
                }
    return {"matched": matched, "blocked": False, "reason": "", "executed": executed}


def _evaluate_replay_probe(
    harness_dir: Path,
    base_dir: Path,
    base_trajectory: str,
    base_deliverable: str,
    surface,
) -> tuple[str, str, dict[str, Any]]:
    """Run mechanical hook & script verification over a candidate harness against
    the recorded baseline trajectory, producing a real behavioral contrast trace."""
    base_tree = harness_tree.read_tree(surface, base_dir)
    cand_tree = harness_tree.read_tree(surface, harness_dir)
    diff = harness_tree.diff_summary(surface, base_tree, cand_tree)
    census = harness_tree.validate(surface, cand_tree, allow_subagents=True)

    observed = _extract_observed_failures(base_trajectory)
    combined_text = "\n".join(cand_tree.values()).lower()

    lines = [
        "[HARNESS] Replay probe over recorded LingerX baseline trajectory",
        (
            f"[HARNESS] Harness diff: +{len(diff['added'])} added, "
            f"~{len(diff['modified'])} modified, -{len(diff['removed'])} removed | "
            f"always_on={census['always_on_chars']} chars (delta {diff['always_on_char_delta']:+d}) | "
            f"skills={census['skills']} scripts={census['scripts']} hooks={census.get('hooks', 0)}"
        ),
    ]

    # Verify every Python script compiles cleanly and optionally responds to --help
    script_checks = []
    for rel in sorted(cand_tree):
        if rel.startswith("scripts/") and rel.endswith(".py"):
            script_path = harness_dir / rel
            lines.append(f"[ACTION] verify_script: python3 -m py_compile {rel}")
            proc = subprocess.run(
                ["python3", "-m", "py_compile", str(script_path)],
                cwd=harness_dir,
                env=h2_config.scrub_env(),
                text=True,
                capture_output=True,
                timeout=10,
            )
            ok = proc.returncode == 0
            script_checks.append({"script": rel, "compiles": ok})
            lines.append(
                f"[OBSERVATION{'' if ok else ' ERROR'}] "
                + ("py_compile succeeded" if ok else (proc.stderr or "compile failed")[:300])
            )

    intercepted = 0
    guided = 0
    unaddressed = 0
    probe_results: list[dict[str, Any]] = []

    unique_probes = []
    seen = set()
    for item in observed:
        pid = item["probe_id"]
        if pid in seen:
            continue
        seen.add(pid)
        unique_probes.append(item)

    for item in unique_probes:
        probe = item["probe"]
        if probe is None:
            unaddressed += 1
            probe_results.append(
                {
                    "probe_id": item["probe_id"],
                    "status": "observed_generic_error",
                    "line": item["line"],
                }
            )
            continue

        lines.append(
            f"[ACTION] replay_hook_probe({probe['id']}): "
            f"{probe['tool_name']} {json.dumps(probe['sample_input'])}"
        )
        hook_res = _run_hook_probe(
            harness_dir,
            probe["hook_event"],
            probe["tool_name"],
            probe["sample_input"],
        )
        has_guidance = any(kw in combined_text for kw in probe["rule_keywords"])

        if hook_res["blocked"]:
            intercepted += 1
            status = "intercepted_by_hook"
            lines.append(
                f"[OBSERVATION] BLOCKED mechanically by {probe['hook_event']} hook: "
                f"{hook_res['reason']}"
            )
        elif has_guidance:
            guided += 1
            status = "addressed_in_guidance"
            lines.append(
                f"[OBSERVATION] Guidance/skill covers {probe['id']} "
                f"(no blocking {probe['hook_event']} hook fired; executed={hook_res['executed']})"
            )
        else:
            unaddressed += 1
            status = "unaddressed"
            lines.append(
                f"[OBSERVATION ERROR] Baseline failure {probe['id']} (line {item['line']}) "
                "remains unintercepted and unaddressed by candidate harness."
            )

        probe_results.append(
            {
                "probe_id": probe["id"],
                "line": item["line"],
                "status": status,
                "hook_blocked": hook_res["blocked"],
                "hook_reason": hook_res["reason"],
                "guidance_present": has_guidance,
            }
        )

    summary = {
        "changed_files": {
            "added": diff["added"],
            "modified": diff["modified"],
            "removed": diff["removed"],
        },
        "always_on_chars": census["always_on_chars"],
        "always_on_char_delta": diff["always_on_char_delta"],
        "skills": census["skills"],
        "scripts": census["scripts"],
        "hooks": census.get("hooks", 0),
        "observed_failure_types": len(unique_probes),
        "intercepted_by_hook": intercepted,
        "addressed_in_guidance": guided,
        "unaddressed": unaddressed,
        "script_checks": script_checks,
        "probe_results": probe_results,
    }

    deliverable_lines = [
        "# Candidate Harness Replay Verification Summary",
        "",
        f"- Changed files: added={diff['added']}, modified={diff['modified']}, removed={diff['removed']}",
        f"- Always-on AGENTS.md size: {census['always_on_chars']} chars (delta {diff['always_on_char_delta']:+d})",
        f"- Skills: {census['skills']} | Scripts: {census['scripts']} | Hooks file present: {census.get('hooks', 0)}",
        f"- Recorded baseline failure classes tested: {len(unique_probes)}",
        f"- Mechanically intercepted by live PreToolUse/PostToolUse hooks: {intercepted}",
        f"- Covered in skill/AGENTS.md guidance only: {guided}",
        f"- Unaddressed failure classes: {unaddressed}",
        "",
        "## Per-Failure-Class Probe Outcomes",
        "",
    ]
    for pr in probe_results:
        deliverable_lines.append(
            f"- `{pr['probe_id']}` (baseline line {pr['line']}): **{pr['status']}**"
            + (f" — {pr['hook_reason']}" if pr.get("hook_reason") else "")
        )
    deliverable_lines += [
        "",
        "## Baseline Deliverable Reference (excerpt)",
        "",
        base_deliverable[:2_000],
        "",
    ]

    lines.append(
        f"[ASSISTANT] Replay probe completed: {intercepted} mechanically intercepted, "
        f"{guided} guided, {unaddressed} unaddressed across {len(unique_probes)} failure class(es)."
    )
    return "\n".join(lines) + "\n", "\n".join(deliverable_lines), summary


class LingerXTrajectoryAdapter:
    """Harness2 BenchmarkAdapter backed by extracted LingerX raw trajectories."""

    def __init__(
        self,
        raw_dir: Path | str,
        runs_root: Path | str,
        *,
        probe_mode: str = "replay",
        proposer_channel: ChannelSpec | None = None,
        selected_tasks: list[str] | None = None,
    ) -> None:
        self.raw_dir = Path(raw_dir).resolve()
        self.corpus_root = self.raw_dir / "harness2-corpus"
        self.runs_root = Path(runs_root).resolve()
        self.probe_mode = probe_mode
        self.substrate = CodexSubstrate()

        index_path = self.corpus_root / "index.json"
        if not index_path.is_file():
            raise FileNotFoundError(
                f"Harness2 corpus index not found at {index_path}. "
                "Run evolution/rsi/extract-trajectories.mjs first."
            )
        index_doc = json.loads(index_path.read_text(encoding="utf-8"))
        self._base_harness_dir = Path(
            index_doc.get("base_harness_dir")
            or (self.raw_dir / "harness-snapshot" / "codex-surface")
        ).resolve()

        self._task_entries: dict[str, dict[str, Any]] = {}
        self._task_order: list[str] = []
        allowed = set(selected_tasks) if selected_tasks else None
        for entry in index_doc.get("tasks") or []:
            domain = str(entry["domain"])
            tid = f"{domain}/{entry['task_id']}"
            if allowed is not None and tid not in allowed and entry["task_id"] not in allowed:
                continue
            task_dir = Path(entry.get("task_dir") or (self.corpus_root / "tasks" / domain / entry["task_id"]))
            if not (task_dir / "task.md").is_file():
                continue
            self._task_entries[tid] = {
                "domain": domain,
                "task_dir": task_dir,
                "meta": entry,
            }
            self._task_order.append(tid)

        channel = proposer_channel or ChannelSpec("claude_cli", "local-default")
        self.spec = BenchSpec(
            name="lingerx",
            runs_root=self.runs_root,
            install_mode="codex_root",
            prompts=LINGERX_PROMPTS,
            channels={"proposer": channel, "selector": channel},
            domain_word="specialist role",
            leak_globs=("meta.json",),
            allow_subagents=True,
            obs_trunc=25_000,
        )

    def tasks(self, split: str = "all") -> list[str]:
        del split
        return list(self._task_order)

    def domain_of(self, task_id: str) -> str:
        return str(self._task_entries[task_id]["domain"])

    def task_prompt(self, task_id: str) -> str:
        task_dir = self._task_entries[task_id]["task_dir"]
        return (task_dir / "task.md").read_text(encoding="utf-8", errors="replace")

    def task_files(self, task_id: str) -> Path | None:
        del task_id
        return None

    def base_harness(self) -> Path:
        return self._base_harness_dir

    def validate_tree(self, tree: dict[str, str]) -> None:
        if "AGENTS.md" not in tree or not tree["AGENTS.md"].strip():
            raise ValueError("AGENTS.md must remain present and non-empty")

    def execute(
        self,
        task_id: str,
        harness_dir: Path | None,
        run_id: str,
        *,
        timeout: int | None = None,
    ) -> Path:
        del timeout
        task_dir = self._task_entries[task_id]["task_dir"]
        safe_run = run_id.replace("/", "__")
        run_dir = self.runs_root / "executions" / safe_run
        run_dir.mkdir(parents=True, exist_ok=True)

        base_rollouts = sorted((task_dir / "rollouts").glob("base_*.md"))
        base_delivs = sorted((task_dir / "deliverables").glob("base_*.md"))
        base_traj = (
            base_rollouts[0].read_text(encoding="utf-8", errors="replace")
            if base_rollouts
            else "(no baseline trajectory)"
        )
        base_deliv = (
            base_delivs[0].read_text(encoding="utf-8", errors="replace")
            if base_delivs
            else "(no baseline deliverable)"
        )

        # Base rollout: serve the real recorded LingerX execution trace directly.
        if harness_dir is None:
            (run_dir / "trajectory.md").write_text(base_traj, encoding="utf-8")
            (run_dir / "deliverable.md").write_text(base_deliv, encoding="utf-8")
            return run_dir

        if self.probe_mode == "live_claude":
            return self._execute_live_claude(task_id, Path(harness_dir), run_dir)

        # Default: mechanical replay probe (live hook execution + script compile + coverage).
        traj_md, deliv_md, summary = _evaluate_replay_probe(
            Path(harness_dir),
            self._base_harness_dir,
            base_traj,
            base_deliv,
            self.substrate.surface(),
        )
        (run_dir / "trajectory.md").write_text(traj_md, encoding="utf-8")
        (run_dir / "deliverable.md").write_text(deliv_md, encoding="utf-8")
        (run_dir / "probe_summary.json").write_text(
            json.dumps(summary, indent=2) + "\n", encoding="utf-8"
        )
        return run_dir

    def _execute_live_claude(self, task_id: str, harness_dir: Path, run_dir: Path) -> Path:
        """Run a real bounded local Claude CLI probe in a staging workspace with the candidate harness."""
        cli = shutil.which("claude")
        if not cli:
            raise RuntimeError("claude CLI not found on PATH for probe_mode='live_claude'")
        tmp = Path(tempfile.mkdtemp(prefix="lingerx-h2-probe-"))
        try:
            install = self.substrate.materialise(harness_dir, self.spec, {})
            shutil.copytree(install.staging_dir, tmp, dirs_exist_ok=True)
            shutil.rmtree(install.staging_dir, ignore_errors=True)
            prompt = (
                "Read AGENTS.md in this workspace, then execute a concise dry-run plan and "
                "tool-contract self-check for the following task without modifying external state:\n\n"
                + self.task_prompt(task_id)[:6_000]
            )
            proc = subprocess.run(
                [cli, "-p", "--output-format", "json"],
                input=prompt,
                cwd=tmp,
                env=dict(os.environ),
                text=True,
                capture_output=True,
                timeout=180,
            )
            out_text = proc.stdout or ""
            try:
                payload = json.loads(out_text)
                answer = str(payload.get("result") or payload.get("text") or out_text)
            except json.JSONDecodeError:
                answer = out_text
            traj = (
                f"[USER] {prompt[:1_500]}\n"
                f"[ASSISTANT] {answer}\n"
                f"[HARNESS] live_claude probe exited rc={proc.returncode}\n"
            )
            (run_dir / "trajectory.md").write_text(traj, encoding="utf-8")
            (run_dir / "deliverable.md").write_text(answer or "(empty)", encoding="utf-8")
            return run_dir
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def delivered(self, run_dir: Path) -> bool:
        p = Path(run_dir) / "deliverable.md"
        return p.is_file() and bool(p.read_text(encoding="utf-8", errors="replace").strip())

    def trajectory(self, run_dir: Path, *, obs_trunc: int) -> str:
        p = Path(run_dir) / "trajectory.md"
        if not p.is_file():
            return "(missing trajectory)"
        raw = p.read_text(encoding="utf-8", errors="replace")
        # Preserve every [ACTION], [OBSERVATION ERROR], [ERROR], [USER], and [ASSISTANT]
        # event verbatim while compacting huge non-error [OBSERVATION] blobs so agentic
        # proposers inspect the entire trace in a few turns without timing out.
        max_total = max(36_000, int(obs_trunc))
        if len(raw) <= max_total:
            return raw
        out_lines: list[str] = []
        in_ok_obs = False
        obs_chars = 0
        for line in raw.splitlines():
            if _TAG_RE.match(line):
                in_ok_obs = line.startswith("[OBSERVATION]")
                obs_chars = 0
                if in_ok_obs and len(line) > 1_200:
                    out_lines.append(
                        line[:1_200] + f"...(+{len(line) - 1_200} chars — render truncation)"
                    )
                    obs_chars = 1_200
                else:
                    out_lines.append(line)
                    obs_chars = len(line)
                continue
            if in_ok_obs:
                if obs_chars >= 1_200:
                    continue
                rem = 1_200 - obs_chars
                if len(line) > rem:
                    out_lines.append(line[:rem] + "...(render truncation)")
                    obs_chars = 1_200
                else:
                    out_lines.append(line)
                    obs_chars += len(line) + 1
            else:
                out_lines.append(line)
        compacted = "\n".join(out_lines)
        if len(compacted) > max_total:
            compacted = (
                compacted[:max_total]
                + f"\n...(+{len(compacted) - max_total} chars — render truncation)"
            )
        return compacted

    def deliverable_text(self, run_dir: Path) -> str:
        p = Path(run_dir) / "deliverable.md"
        return p.read_text(encoding="utf-8", errors="replace") if p.is_file() else ""

    def deliverable_files(self, run_dir: Path) -> dict[str, str]:
        return {"deliverable.md": self.deliverable_text(run_dir)}

    def score(self, run_dir: Path, task_id: str) -> dict | None:
        del task_id
        summary_path = Path(run_dir) / "probe_summary.json"
        if not summary_path.is_file():
            return None
        summary = json.loads(summary_path.read_text(encoding="utf-8"))
        total = max(1, int(summary.get("observed_failure_types", 0)))
        resolved = int(summary.get("intercepted_by_hook", 0)) + 0.5 * int(
            summary.get("addressed_in_guidance", 0)
        )
        return {
            "resolution_score": round(min(1.0, resolved / total), 4),
            "intercepted_by_hook": int(summary.get("intercepted_by_hook", 0)),
            "addressed_in_guidance": int(summary.get("addressed_in_guidance", 0)),
            "unaddressed": int(summary.get("unaddressed", 0)),
            "always_on_chars": int(summary.get("always_on_chars", 0)),
        }
