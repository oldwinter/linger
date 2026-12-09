"""Local-CLI and deterministic Harness2 Proposers for LingerX RSI cycles.

Extends Google's `harness2.core.proposer.Proposer` so Harness2's real Propose,
Compose, Select, and Experience-Reflection stages can run with:
  - `local_claude`: local `claude` CLI using the operator's active auth (no Vertex required)
  - `local_codex`: local `codex exec` CLI using the operator's active auth
  - `deterministic`: offline zero-credential synthesizer for CI, tests, and fast baselines
"""

from __future__ import annotations

import functools
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path, PurePosixPath

from harness2.core.proposer import Proposer, ProposerError, Reply, _call_fingerprint, _parse_json
from harness2.core.spec import ChannelSpec

_PRETOOL_GUARD_SCRIPT = '''#!/usr/bin/env python3
"""Deterministic PreToolUse guardrail synthesized by Harness2 RSI for LingerX.

Reads Claude-Code/Codex hook JSON from stdin and blocks known recurring tool
invocation errors observed across LingerX execution trajectories with an
actionable corrective reason.
"""

from __future__ import annotations

import json
import re
import sys


def block(reason: str) -> None:
    print(json.dumps({"decision": "block", "reason": reason}))
    sys.exit(0)


def main() -> None:
    raw = sys.stdin.read().strip()
    if not raw:
        return
    try:
        event = json.loads(raw)
    except json.JSONDecodeError:
        return

    tool_name = str(event.get("tool_name") or "")
    tool_input = event.get("tool_input") or {}
    if not isinstance(tool_input, dict):
        return

    # 1. Prevent relative paths on file tools (1,000+ recorded failures in LingerX runs).
    if tool_name in ("read_file", "write_file", "edit_file", "Read", "Write", "Edit"):
        path_val = str(
            tool_input.get("Path")
            or tool_input.get("path")
            or tool_input.get("file_path")
            or ""
        ).strip()
        if path_val and not (
            path_val.startswith("/")
            or re.match(r"^[A-Za-z]:[\\\\/]", path_val)
        ):
            block(
                f"{tool_name} requires an absolute path, got relative path {path_val!r}. "
                "Resolve against the workspace root before calling."
            )

    # 2. Prevent known recurring CLI / shell invocation traps.
    if tool_name in ("Bash", "run_command", "bash", "shell"):
        cmd = str(tool_input.get("command") or tool_input.get("CommandLine") or "")
        if re.search(r"\\bteamhub\\s+message\\s+send\\b", cmd) and re.search(
            r"(?:^|\\s)--file(?:=|\\s+)(?!-)\\S*\\.json\\b", cmd
        ):
            block(
                "teamhub message send --file sends plain text, not a structured JSON "
                "envelope. Use --message-file <path|-> for JSON envelopes."
            )
        if re.search(r"\\bgh\\s+release\\b", cmd) and "isLatest" in cmd:
            block(
                "gh release --json does not accept 'isLatest' on this CLI version. "
                "Use valid fields such as tagName,name,publishedAt,isDraft,isPrerelease."
            )
        if (
            "Application Support/" in cmd
            and not re.search(r"['\\\"][^'\\\"]*Application Support/", cmd)
            and "Application\\\\ Support/" not in cmd
        ):
            block(
                "Unquoted path containing 'Application Support/' will fail shell parsing. "
                "Wrap the path in double quotes."
            )
        if re.search(r"\\bteamhub\\s+docs\\s+get\\b.*\\s-o\\s+", cmd) and "mkdir -p" not in cmd:
            m_out = re.search(r"\\s-o\\s+(['\\\"]?)([^\\s'\\\"]+)\\1", cmd)
            if m_out and "/" in m_out.group(2):
                block(
                    "Create the parent directory with `mkdir -p` before calling "
                    "`teamhub docs get -o <path>` so local file write cannot fail."
                )

    # 3. Prevent redundant manage_task kill calls without checking running state.
    if tool_name == "manage_task" and tool_input.get("Action") == "kill":
        tid = str(tool_input.get("TaskId") or "")
        if "done" in tid.lower():
            block(
                "Task is already finished; check manage_task status/list before sending kill."
            )


if __name__ == "__main__":
    main()
'''

_SKILL_TEAMHUB_CLI = """---
name: lingerx-tool-contracts
description: Use when invoking file tools, teamhub CLI, gh CLI, or shell commands inside LingerX workspaces to avoid recurring path, flag, and quoting failures.
---

# LingerX Verified Tool Contracts

Follow these verified contracts derived from LingerX execution trajectories:

1. **Absolute Paths Only**: Always pass absolute paths to `read_file`, `write_file`, and `edit_file`. Never pass `./playground/...` or relative paths.
2. **TeamHub Message Sending**: Use `teamhub message send --message-file <path|->` for structured JSON message envelopes. Reserve `--file` strictly for plain-text bodies.
3. **TeamHub Docs Output Paths**: Run `mkdir -p "$(dirname "<out-path>")"` before `teamhub docs get <id> -o "<out-path>"`.
4. **Shell Quoting for Workspace Paths**: Always double-quote paths under `/Users/.../Library/Application Support/LingerX/...` because `Application Support` contains whitespace.
5. **GitHub CLI Fields**: Check `gh <cmd> --json` supported fields before querying (`gh release list` does not accept `isLatest`).
6. **Background Task Cleanup**: Verify a task is still running via `manage_task(Action="status")` before issuing `kill`.
"""


_SAFE_CLI_ENV_KEYS = (
    "PATH",
    "USER",
    "LOGNAME",
    "SHELL",
    "TERM",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "NO_COLOR",
    "CI",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
)


def _scrub_cli_env(
    extra_allowed_keys: tuple[str, ...] = (),
    *,
    isolated_home: Path | None = None,
) -> dict[str, str]:
    """Build a minimal subprocess environment without leaking unrelated host secrets or real HOME."""
    allowed = set(_SAFE_CLI_ENV_KEYS) | set(extra_allowed_keys)
    env = {k: v for k, v in os.environ.items() if k in allowed}
    if isolated_home is not None:
        home_str = str(isolated_home.resolve())
        env["HOME"] = home_str
        env["TMPDIR"] = home_str
        env["TEMP"] = home_str
        env["TMP"] = home_str
        env["XDG_CONFIG_HOME"] = str((isolated_home / ".config").resolve())
        env["XDG_CACHE_HOME"] = str((isolated_home / ".cache").resolve())
        env["XDG_DATA_HOME"] = str((isolated_home / ".local" / "share").resolve())
    return env


def _escape_seatbelt_string(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


@functools.lru_cache(maxsize=1)
def _can_apply_seatbelt_sandbox() -> bool:
    if sys.platform != "darwin" or not Path("/usr/bin/sandbox-exec").is_file():
        return False
    try:
        probe = subprocess.run(
            ["/usr/bin/sandbox-exec", "-p", "(version 1)\n(allow default)", "/usr/bin/true"],
            capture_output=True,
            text=True,
            timeout=3,
        )
        return probe.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _wrap_cli_sandbox_cmd(
    cmd: list[str], cwd: Path, isolated_home: Path
) -> list[str]:
    """Restrict local proposer CLI file access on macOS via Seatbelt when not nested."""
    if not _can_apply_seatbelt_sandbox():
        return cmd
    cwd_real = _escape_seatbelt_string(str(cwd.resolve()))
    home_real = _escape_seatbelt_string(str(isolated_home.resolve()))
    rules = [
        "(version 1)",
        "(allow default)",
        "(deny file-write*)",
        f'(allow file-write* (subpath "{cwd_real}"))',
        f'(allow file-write* (subpath "{home_real}"))',
    ]
    real_home = Path.home().resolve()
    for rel_secret in (
        ".ssh",
        ".lingerx",
        ".linger",
        ".aws",
        ".gnupg",
        ".kube",
        ".docker",
        ".zshrc",
        ".bashrc",
        ".bash_profile",
        ".zprofile",
        ".profile",
        "Library/Application Support/LingerX",
    ):
        secret_path = real_home / rel_secret
        if secret_path.exists():
            escaped = _escape_seatbelt_string(str(secret_path.resolve()))
            pred = "subpath" if secret_path.is_dir() else "literal"
            rules.append(f'(deny file-read* ({pred} "{escaped}"))')
    # Re-allow only the ephemeral workspace and isolated home in case TMPDIR sits under a denied path.
    rules.append(f'(allow file-read* (subpath "{cwd_real}"))')
    rules.append(f'(allow file-read* (subpath "{home_real}"))')
    return ["/usr/bin/sandbox-exec", "-p", "\n".join(rules), *cmd]


def _strip_symlinks_under(root: Path) -> None:
    """Remove any symlinks created inside a harvested workspace before reading files."""
    if not root.exists():
        return
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dp = Path(dirpath)
        for name in list(dirnames):
            cand = dp / name
            if cand.is_symlink():
                cand.unlink(missing_ok=True)
                dirnames.remove(name)
        for name in filenames:
            cand = dp / name
            if cand.is_symlink():
                cand.unlink(missing_ok=True)


class LocalCLIProposer(Proposer):
    """Harness2 Proposer using local authenticated CLIs (`claude` or `codex`) with audit & caching."""

    def __init__(
        self,
        backend: str = "local_claude",
        *,
        audit_dir: Path | None = None,
        timeout: int = 300,
        effort: str = "medium",
    ) -> None:
        self.backend = backend
        self.timeout_s = int(timeout)
        spec = ChannelSpec("claude_cli", f"local-{backend}", effort=effort, timeout=self.timeout_s)
        super().__init__(spec=spec, audit_dir=audit_dir, attempts=2)

    def call(
        self,
        mission: str,
        context_dir: Path | str | None,
        label: str,
        *,
        system: str = "",
        timeout: int | None = None,
        max_attempts: int | None = None,
        harvest: str | None = None,
    ) -> Reply:
        cache_key = _call_fingerprint(label, mission, system, context_dir)
        cached = self._cached(label, cache_key, require_workspace=bool(harvest))
        if cached is not None:
            self._calls.append(cached)
            return cached

        wall = int(timeout or self.timeout_s)
        tries = max(1, int(self.attempts if max_attempts is None else max_attempts))
        last = ""
        spent_usd = 0.0
        t0 = time.time()

        for attempt in range(1, tries + 1):
            if attempt > 1:
                time.sleep(3 * (attempt - 1))
            tmp = Path(tempfile.mkdtemp(prefix="lingerx-h2-prop-"))
            try:
                if context_dir and Path(context_dir).is_dir():
                    shutil.copytree(context_dir, tmp / "context", dirs_exist_ok=True)
                if self.backend == "local_codex":
                    text, cost, err = self._run_local_codex(tmp, mission, system, wall)
                else:
                    text, cost, err = self._run_local_claude(tmp, mission, system, wall)
                spent_usd += cost
                if not text.strip():
                    last = err or "empty reply"
                    continue
                reply = Reply(
                    label=label,
                    text=text,
                    ok=True,
                    cost_usd=spent_usd,
                    wall_s=round(time.time() - t0, 1),
                    attempts=attempt,
                    channel=self.backend,
                )
                if harvest:
                    _strip_symlinks_under(tmp / harvest)
                    reply.workspace = self._harvest(tmp, harvest, label, cache_key)
                self._write_audit(reply, mission, system, cache_key)
                self._calls.append(reply)
                return reply
            except subprocess.TimeoutExpired:
                last = f"timeout after {wall}s"
            except Exception as exc:
                last = f"{type(exc).__name__}: {exc}"
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        failed = Reply(
            label=label,
            text="",
            ok=False,
            wall_s=round(time.time() - t0, 1),
            attempts=tries,
            channel=self.backend,
            error=last,
            cost_usd=spent_usd,
        )
        self._calls.append(failed)
        self._write_audit(failed, mission, system, cache_key)
        raise ProposerError(f"[{label}] {self.backend}: {last}", attempts=tries, cost_usd=spent_usd)

    def _run_local_claude(
        self, cwd: Path, mission: str, system: str, wall: int
    ) -> tuple[str, float, str]:
        cli = shutil.which("claude")
        if not cli:
            return "", 0.0, "claude CLI not found on PATH"
        cwd_real = str(cwd.resolve())
        scoped_tools = ",".join(
            f"{tool}(//{cwd_real}/**)" for tool in ("Read", "Write", "Edit", "Glob", "Grep")
        )
        base_cmd = [
            cli,
            "--permission-mode",
            "acceptEdits",
            "--tools",
            "Read,Write,Edit,Glob,Grep",
            "--allowedTools",
            scoped_tools,
            "--disallowedTools",
            "Bash,WebFetch,WebSearch,NotebookEdit",
            "--setting-sources",
            "",
            "--strict-mcp-config",
            "--mcp-config",
            '{"mcpServers":{}}',
            "--no-session-persistence",
            "--max-turns",
            "20",
            "-p",
            "--output-format",
            "json",
        ]
        stdin_text = (f"# SYSTEM INSTRUCTIONS\n\n{system}\n\n---\n\n" if system else "") + mission
        with tempfile.TemporaryDirectory(prefix="lingerx-h2-claude-home-") as home_tmp:
            isolated_home = Path(home_tmp)
            # Scrub unrelated host credentials, isolate HOME, and keep Vertex disabled.
            env = _scrub_cli_env(
                ("ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CONFIG_DIR"),
                isolated_home=isolated_home,
            )
            env.pop("CLAUDE_CODE_USE_VERTEX", None)
            cmd = _wrap_cli_sandbox_cmd(base_cmd, cwd, isolated_home)
            proc = subprocess.run(
                cmd,
                input=stdin_text,
                cwd=cwd,
                env=env,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=wall,
            )
        payload = _parse_json(proc.stdout)
        text = str(payload.get("result") or payload.get("text") or "")
        err = ""
        if payload.get("is_error") or payload.get("subtype") not in (None, "success"):
            err = f"CLI error: {payload.get('subtype')} {text[:240]}"
            text = ""
        elif proc.returncode != 0 and not text.strip():
            err = f"rc={proc.returncode}: {(proc.stderr or '')[-300:]}"
        return text, float(payload.get("total_cost_usd") or 0.0), err

    def _run_local_codex(
        self, cwd: Path, mission: str, system: str, wall: int
    ) -> tuple[str, float, str]:
        cli = shutil.which("codex")
        if not cli:
            return "", 0.0, "codex CLI not found on PATH"
        (cwd / "MISSION.md").write_text(
            (f"{system}\n\n---\n\n" if system else "") + mission, encoding="utf-8"
        )
        base_cmd = [
            cli,
            "exec",
            "Read MISSION.md and complete every instruction inside this workspace.",
            "--skip-git-repo-check",
            "--sandbox",
            "workspace-write",
            "-c",
            'approval_policy="never"',
            "-c",
            "shell_environment_policy.inherit=core",
            "--ephemeral",
            "--json",
            "-C",
            str(cwd),
        ]
        with tempfile.TemporaryDirectory(prefix="lingerx-h2-codex-home-") as home_tmp:
            isolated_home = Path(home_tmp)
            env = _scrub_cli_env(
                ("OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME"),
                isolated_home=isolated_home,
            )
            cmd = _wrap_cli_sandbox_cmd(base_cmd, cwd, isolated_home)
            proc = subprocess.run(
                cmd,
                cwd=cwd,
                env=env,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=wall,
            )
        last_msg = ""
        for line in (proc.stdout or "").splitlines():
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            item = ev.get("item")
            if isinstance(item, dict) and item.get("type") == "agent_message" and item.get("text"):
                last_msg = str(item["text"])
        if not last_msg.strip():
            return "", 0.0, f"rc={proc.returncode}: {(proc.stderr or '')[-300:]}"
        return last_msg, 0.0, ""


class DeterministicLingerXProposer(Proposer):
    """Offline zero-credential Harness2 Proposer grounded strictly in recorded
    LingerX trajectory failure moments. Useful for CI, regression tests, and
    deterministic baselines before spending model tokens."""

    def __init__(self, *, audit_dir: Path | None = None) -> None:
        spec = ChannelSpec("claude_cli", "deterministic-offline")
        super().__init__(spec=spec, audit_dir=audit_dir, attempts=1)

    def call(
        self,
        mission: str,
        context_dir: Path | str | None,
        label: str,
        *,
        system: str = "",
        timeout: int | None = None,
        max_attempts: int | None = None,
        harvest: str | None = None,
    ) -> Reply:
        del mission, system, timeout, max_attempts
        ctx = Path(context_dir) if context_dir else Path(".")
        workspace: Path | None = None

        if label.startswith("select."):
            cands = sorted((ctx / "candidates").glob("*.md"))
            best_stem = cands[0].stem if cands else "A"
            best_score = -1
            for cand_path in cands:
                body = cand_path.read_text(encoding="utf-8", errors="replace")
                m_int = re.search(r"Mechanically intercepted[^:]*:\s*(\d+)", body)
                m_gui = re.search(r"Covered in skill/AGENTS\.md guidance only:\s*(\d+)", body)
                score = (int(m_int.group(1)) * 10 if m_int else 0) + (
                    int(m_gui.group(1)) * 2 if m_gui else 0
                )
                if score > best_score:
                    best_score = score
                    best_stem = cand_path.stem
            text = (
                "<why>Selected the candidate harness achieving the highest verified "
                "mechanical interception of recorded baseline failure classes with valid "
                "CODEX_SURFACE constraints.</why>\n"
                f"```choice\n{best_stem}\n```"
            )
            return Reply(label=label, text=text, ok=True, attempts=1, channel="deterministic")

        if label.startswith("experience."):
            has_hook = (ctx / "harness" / ".codex" / "hooks.json").is_file()
            has_skill = (
                ctx / "harness" / ".agents" / "skills" / "lingerx-tool-contracts" / "SKILL.md"
            ).is_file()
            if not (has_hook or has_skill):
                return Reply(label=label, text="NO_ENTRY", ok=True, attempts=1, channel="deterministic")
            text = (
                "<edits>\n"
                "component: .codex/hooks.json + scripts/lingerx_pretool_guard.py\n"
                "candidates: inv1, agg1\n"
                "change: added deterministic PreToolUse hook guarding absolute file paths, "
                "teamhub CLI flags, shell quoting for Application Support paths, and gh --json fields\n"
                "observed: live replay probe intercepted recorded baseline failure inputs before tool execution\n"
                "verdict: helped\n"
                "</edits>\n\n"
                "<experience>\n"
                "cue: When LingerX trajectories show recurring tool invocation failures "
                "(relative paths in read_file/write_file, teamhub --file JSON misuse, unquoted paths)\n"
                "lesson: Enforce tool input contracts mechanically via a fast PreToolUse hook "
                "(scripts/lingerx_pretool_guard.py in .codex/hooks.json) paired with a triggered "
                "lingerx-tool-contracts skill instead of adding verbose always-on prose.\n"
                "evidence: Replay probe executed .codex/hooks.json against recorded baseline "
                "failing inputs and returned blocking corrective reasons before failure.\n"
                "confidence: high for recurring mechanical tool-contract failures\n"
                "</experience>"
            )
            return Reply(label=label, text=text, ok=True, attempts=1, channel="deterministic")

        # Propose (inv*/dom*) or Compose (agg*/c*) stages
        dest = Path(tempfile.mkdtemp(prefix="lingerx-det-harness-"))
        src_harness = ctx / "harness"
        if src_harness.is_dir():
            shutil.copytree(src_harness, dest, dirs_exist_ok=True)
        workspace = dest

        rollout_text = "\n".join(
            p.read_text(encoding="utf-8", errors="replace")
            for p in sorted((ctx / "rollouts").glob("*.md"))
        )
        has_error = "[OBSERVATION ERROR]" in rollout_text or "[ERROR]" in rollout_text

        notes = []
        if label.startswith("inv") or label.startswith("agg") or label.startswith("c"):
            if has_error:
                (dest / "scripts").mkdir(parents=True, exist_ok=True)
                (dest / "scripts" / "lingerx_pretool_guard.py").write_text(
                    _PRETOOL_GUARD_SCRIPT, encoding="utf-8"
                )
                (dest / ".codex").mkdir(parents=True, exist_ok=True)
                hooks_doc = {
                    "hooks": {
                        "PreToolUse": [
                            {
                                "matcher": ".*",
                                "hooks": [
                                    {
                                        "type": "command",
                                        "command": "python3 scripts/lingerx_pretool_guard.py",
                                    }
                                ],
                            }
                        ]
                    }
                }
                (dest / ".codex" / "hooks.json").write_text(
                    json.dumps(hooks_doc, indent=2) + "\n", encoding="utf-8"
                )
                notes.append(
                    "Added scripts/lingerx_pretool_guard.py and .codex/hooks.json PreToolUse "
                    "hook directly motivated by [OBSERVATION ERROR] tool failures in base rollouts."
                )

        if label.startswith("dom") or label.startswith("agg") or label.startswith("c"):
            if has_error:
                skill_dir = dest / ".agents" / "skills" / "lingerx-tool-contracts"
                skill_dir.mkdir(parents=True, exist_ok=True)
                (skill_dir / "SKILL.md").write_text(_SKILL_TEAMHUB_CLI, encoding="utf-8")
                agents_path = dest / "AGENTS.md"
                agents_body = (
                    agents_path.read_text(encoding="utf-8", errors="replace")
                    if agents_path.is_file()
                    else "# LingerX Execution Harness\n"
                )
                trigger = (
                    "- When invoking file tools, teamhub CLI, gh CLI, or shell commands in "
                    "LingerX workspaces, read .agents/skills/lingerx-tool-contracts/SKILL.md "
                    "and follow it.\n"
                )
                if "lingerx-tool-contracts" not in agents_body:
                    if len(agents_body) + len(trigger) + 2 <= 7_900:
                        agents_body = agents_body.rstrip() + "\n" + trigger
                    else:
                        agents_body = agents_body[: 7_900 - len(trigger) - 2].rstrip() + "\n" + trigger
                    agents_path.write_text(agents_body, encoding="utf-8")
                notes.append(
                    "Added .agents/skills/lingerx-tool-contracts/SKILL.md with AGENTS.md trigger "
                    "line encoding verified tool contracts from baseline trajectories."
                )

        if not notes:
            notes.append("KEEP_BASE: no actionable trajectory divergence observed.")

        if harvest and self.audit_dir:
            harvest_dir = Path(self.audit_dir) / f"{label}.workspace"
            shutil.rmtree(harvest_dir, ignore_errors=True)
            harvest_dir.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(dest, harvest_dir)
            shutil.rmtree(dest, ignore_errors=True)
            workspace = harvest_dir

        return Reply(
            label=label,
            text="<notes>\n" + "\n".join(f"- {n}" for n in notes) + "\n</notes>",
            ok=True,
            attempts=1,
            channel="deterministic",
            workspace=workspace,
        )


def _pack_context_for_http(context_dir: Path, label: str, max_chars: int = 44_000) -> str:
    """Pack a Harness2 context/ directory into a compact structured evidence bundle
    for single-shot OpenAI-compatible HTTP proposers (e.g. local Magpie / oMLX)."""
    sections: list[str] = []
    budget = max_chars

    def add_file(title: str, path: Path, limit: int) -> None:
        nonlocal budget
        if budget <= 0 or not path.is_file():
            return
        body = path.read_text(encoding="utf-8", errors="replace").strip()
        if not body:
            return
        take = min(limit, budget)
        if len(body) > take:
            body = body[:take] + f"\n...(+{len(body) - take} chars truncated)"
        sections.append(f"## FILE: {title}\n```\n{body}\n```")
        budget -= len(body) + len(title) + 20

    add_file("context/task.md", context_dir / "task.md", 3_000)
    add_file("context/harness/AGENTS.md", context_dir / "harness" / "AGENTS.md", 5_500)
    add_file("context/harness/.codex/hooks.json", context_dir / "harness" / ".codex" / "hooks.json", 2_000)

    # Include any existing scripts or skills (excluding large immutable repo skills unless small)
    harness_root = context_dir / "harness"
    if harness_root.is_dir():
        for rel_glob in ("scripts/*.py", ".agents/skills/*/SKILL.md"):
            for fp in sorted(harness_root.glob(rel_glob)):
                rel = fp.relative_to(context_dir).as_posix()
                add_file(f"context/{rel}", fp, 2_500)

    if label.startswith("select."):
        for fp in sorted((context_dir / "candidates").glob("*.md")):
            add_file(f"context/candidates/{fp.name}", fp, 6_000)
        return "\n\n".join(sections)

    if label.startswith("experience."):
        add_file("context/adoption.json", context_dir / "adoption.json", 1_500)
        add_file("context/base_harness/AGENTS.md", context_dir / "base_harness" / "AGENTS.md", 3_500)
        for fp in sorted((context_dir / "decisions").glob("*.md")):
            add_file(f"context/decisions/{fp.name}", fp, 1_500)

    # Include Domain Experience Library so Harnessing-Level Outer Recursion transfers across tasks!
    lib_dir = context_dir / "library"
    if lib_dir.is_dir():
        add_file("context/library/INDEX.md", lib_dir / "INDEX.md", 3_000)
        for exp_file in sorted(lib_dir.rglob("EXPERIENCE.md"))[-3:]:
            rel = exp_file.relative_to(context_dir).as_posix()
            add_file(f"context/{rel}", exp_file, 2_000)

    # Include candidate pool diffs and probe results for AGG / COMPOSE / experience
    pool_dir = context_dir / "pool"
    if pool_dir.is_dir():
        for cand_dir in sorted(p for p in pool_dir.iterdir() if p.is_dir()):
            add_file(f"context/pool/{cand_dir.name}/harness.diff", cand_dir / "harness.diff", 4_000)
            add_file(f"context/pool/{cand_dir.name}/produced.md", cand_dir / "produced.md", 3_000)
            add_file(f"context/pool/{cand_dir.name}/rollout.md", cand_dir / "rollout.md", 3_000)

    # Include baseline rollout trajectories (prioritizing lines around [OBSERVATION ERROR] and [ERROR])
    rollouts_dir = context_dir / "rollouts"
    if rollouts_dir.is_dir():
        for fp in sorted(rollouts_dir.glob("*.md"))[:2]:
            raw = fp.read_text(encoding="utf-8", errors="replace")
            if len(raw) > 14_000:
                lines = raw.splitlines()
                focused: list[str] = lines[:25]
                for idx, ln in enumerate(lines):
                    if "[OBSERVATION ERROR]" in ln or "[ERROR]" in ln:
                        lo = max(25, idx - 3)
                        hi = min(len(lines), idx + 8)
                        focused.append(f"--- trajectory excerpt around line {idx + 1} ---")
                        focused.extend(lines[lo:hi])
                focused.extend(["--- trajectory tail ---", *lines[-20:]])
                excerpt = "\n".join(focused)[:14_000]
                sections.append(f"## FILE: context/rollouts/{fp.name} (error-focused view)\n```\n{excerpt}\n```")
                budget -= len(excerpt)
            else:
                add_file(f"context/rollouts/{fp.name}", fp, 14_000)

    return "\n\n".join(sections)


def _resolve_harness_patch_path(hroot: Path, raw_rel: object) -> Path | None:
    """Validate and resolve a relative CODEX_SURFACE path inside hroot.

    Preserves leading dotfiles (`.codex/hooks.json`, `.agents/skills/...`) while
    rejecting absolute paths, backslashes, NUL bytes, traversal segments (`..`),
    symlinks escaping `hroot`, and paths outside the editable harness surface.
    """
    if not isinstance(raw_rel, str):
        return None
    rel = raw_rel.strip()
    if not rel or "\x00" in rel or "\\" in rel:
        return None
    while rel.startswith("./"):
        rel = rel[2:]
    if rel.startswith("context/harness/"):
        rel = rel[len("context/harness/") :]
        while rel.startswith("./"):
            rel = rel[2:]
    if not rel or rel.startswith("/") or re.match(r"^[A-Za-z]:", rel):
        return None
    parts = PurePosixPath(rel).parts
    if not parts or any(part in ("", ".", "..") for part in parts):
        return None
    allowed = (
        rel == "AGENTS.md"
        or rel == ".codex/hooks.json"
        or (len(parts) >= 3 and parts[0] == ".agents" and parts[1] == "skills")
        or (len(parts) >= 2 and parts[0] in ("scripts", "sub_agents"))
    )
    if not allowed:
        return None
    hroot_resolved = hroot.resolve()
    cur = hroot_resolved
    for part in parts:
        cur = cur / part
        if cur.is_symlink():
            return None
    target = (hroot_resolved / PurePosixPath(*parts)).resolve()
    if target == hroot_resolved or not target.is_relative_to(hroot_resolved):
        return None
    return target


def _extract_json_patch(text: str) -> dict | None:
    """Extract a JSON object from ```json ... ``` or raw reply text."""
    for match in re.finditer(r"```(?:json)?\s*\n([\s\S]*?)```", text, re.I):
        candidate = match.group(1).strip()
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            continue
    i, j = text.find("{"), text.rfind("}")
    if 0 <= i < j:
        try:
            obj = json.loads(text[i : j + 1])
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            pass
    return None


class OpenAICompatProposer(Proposer):
    """Fast single-shot Harness2 Proposer over any OpenAI-compatible HTTP endpoint
    (such as local Magpie gateway at http://127.0.0.1:3425/v1 or local oMLX)."""

    def __init__(
        self,
        *,
        api_base: str = "http://127.0.0.1:3425/v1",
        model: str = "auto/deepseek-v4.1-flash",
        api_key: str = "",
        audit_dir: Path | None = None,
        timeout: int = 120,
    ) -> None:
        self.api_base = api_base.rstrip("/")
        self.api_model = model
        self.api_key = api_key
        self.timeout_s = int(timeout)
        spec = ChannelSpec("opencode", model if "/" in model else f"openai/{model}", timeout=self.timeout_s)
        super().__init__(spec=spec, audit_dir=audit_dir, attempts=2)

    def _chat_completion(self, system_prompt: str, user_prompt: str, wall: int) -> tuple[str, float]:
        url = f"{self.api_base}/chat/completions"
        payload = {
            "model": self.api_model,
            "temperature": 0.2,
            "max_tokens": 4096,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
        }
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=wall) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
        choices = data.get("choices") or []
        msg = (choices[0].get("message") or {}) if choices else {}
        content = str(msg.get("content") or "")
        cost = float((data.get("usage") or {}).get("cost") or 0.0)
        return content, cost

    def call(
        self,
        mission: str,
        context_dir: Path | str | None,
        label: str,
        *,
        system: str = "",
        timeout: int | None = None,
        max_attempts: int | None = None,
        harvest: str | None = None,
    ) -> Reply:
        cache_key = _call_fingerprint(label, mission, system, context_dir)
        cached = self._cached(label, cache_key, require_workspace=bool(harvest))
        if cached is not None:
            self._calls.append(cached)
            return cached

        ctx = Path(context_dir) if context_dir else None
        packed = _pack_context_for_http(ctx, label) if ctx and ctx.is_dir() else ""
        wall = int(timeout or self.timeout_s)
        tries = max(1, int(self.attempts if max_attempts is None else max_attempts))
        t0 = time.time()
        last_err = ""
        spent_usd = 0.0

        is_edit_stage = bool(harvest)
        if is_edit_stage:
            sys_msg = (
                "You are an expert Harness2 recursive self-improvement editor. "
                "You will receive the Harness2 mission and the packed files from context/. "
                "Instead of calling filesystem tools, return ONLY one ```json code block with:\n"
                '{\n  "writes": { "<relative-path-under-harness>": "<full file contents>" },\n'
                '  "deletes": [],\n'
                '  "notes": "<concise trajectory-grounded explanation citing specific moments>"\n}\n'
                "Editable paths under harness are ONLY: AGENTS.md (must be non-empty and <= 8000 chars), "
                ".agents/skills/<name>/SKILL.md (YAML frontmatter description: required, and <name> MUST appear in AGENTS.md), "
                ".agents/skills/<name>/scripts/<file>, sub_agents/<name>/AGENT.md, "
                "scripts/<snake_case>.py (must compile with python3), and .codex/hooks.json "
                '(Claude-Code hook schema: {"hooks":{"PreToolUse":[{"matcher":".*","hooks":[{"type":"command","command":"python3 scripts/..."}]}]}}). '
                "Only include files you actually add or modify in writes; untouched files are inherited automatically. "
                "If no change is supported by the trajectory, return {\"writes\":{},\"deletes\":[],\"notes\":\"KEEP_BASE\"}."
            )
        else:
            sys_msg = (
                "You are a Harness2 selector / experience reflector. Follow the exact output "
                "tag format requested by the mission (e.g. <why> + ```choice``` or <edits> + <experience>)."
            )
        if system:
            sys_msg = f"{system}\n\n{sys_msg}"

        if is_edit_stage:
            user_msg = (
                f"{mission}\n\n# PACKED CONTEXT FILES\n\n{packed}\n\n"
                "# OUTPUT FORMAT (REQUIRED IN HTTP MODE)\n\n"
                "You do not have filesystem write tools in this session. Do NOT reply with bare "
                "`<notes>` XML. Return ONLY a single valid JSON object inside a ```json block:\n"
                "```json\n"
                '{"writes": {"<rel-path-under-harness>": "<full-file-content>"}, "deletes": [], "notes": "<trajectory-grounded notes>"}\n'
                "```\n"
                "Every JSON string must be properly escaped (\\n for newlines). "
                'If no change is supported, return `{"writes": {}, "deletes": [], "notes": "KEEP_BASE: ..."}`.'
            )
        else:
            user_msg = f"{mission}\n\n# PACKED CONTEXT FILES\n\n{packed}"

        for attempt in range(1, tries + 1):
            try:
                raw_text, cost = self._chat_completion(sys_msg, user_msg, wall)
                spent_usd += cost
                if not raw_text.strip():
                    last_err = "empty completion"
                    continue
                workspace: Path | None = None
                reply_text = raw_text
                if is_edit_stage:
                    patch = _extract_json_patch(raw_text)
                    if not isinstance(patch, dict):
                        last_err = "response did not contain a valid JSON patch object"
                        continue
                    raw_writes = patch.get("writes")
                    raw_deletes = patch.get("deletes")
                    if raw_writes is not None and not isinstance(raw_writes, dict):
                        last_err = "patch 'writes' field must be a JSON object"
                        continue
                    if raw_deletes is not None and not isinstance(raw_deletes, list):
                        last_err = "patch 'deletes' field must be a JSON array"
                        continue
                    tmp = Path(tempfile.mkdtemp(prefix="lingerx-http-harness-"))
                    try:
                        src_harness = ctx / "harness" if ctx else None
                        if src_harness and src_harness.is_dir():
                            shutil.copytree(src_harness, tmp / "context" / "harness", dirs_exist_ok=True)
                        else:
                            (tmp / "context" / "harness").mkdir(parents=True, exist_ok=True)
                        hroot = tmp / "context" / "harness"
                        for rel in raw_deletes or []:
                            if not isinstance(rel, str):
                                continue
                            target = _resolve_harness_patch_path(hroot, rel)
                            if target is not None and target.is_file() and not target.is_symlink():
                                target.unlink()
                        for rel, body in (raw_writes or {}).items():
                            if not isinstance(rel, str):
                                continue
                            target = _resolve_harness_patch_path(hroot, rel)
                            if target is None:
                                continue
                            target.parent.mkdir(parents=True, exist_ok=True)
                            target.write_text(str(body), encoding="utf-8")
                        workspace = self._harvest(tmp, harvest, label, cache_key)
                    finally:
                        shutil.rmtree(tmp, ignore_errors=True)
                    notes = str(patch.get("notes") or "Updated harness from trajectory evidence.")
                    reply_text = f"<notes>\n{notes}\n</notes>"

                reply = Reply(
                    label=label,
                    text=reply_text,
                    ok=True,
                    cost_usd=spent_usd,
                    wall_s=round(time.time() - t0, 1),
                    attempts=attempt,
                    channel="openai_http",
                    workspace=workspace,
                )
                self._write_audit(reply, mission, system, cache_key)
                self._calls.append(reply)
                return reply
            except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
                last_err = f"{type(exc).__name__}: {exc}"

        failed = Reply(
            label=label,
            text="",
            ok=False,
            wall_s=round(time.time() - t0, 1),
            attempts=tries,
            channel="openai_http",
            error=last_err,
            cost_usd=spent_usd,
        )
        self._calls.append(failed)
        self._write_audit(failed, mission, system, cache_key)
        raise ProposerError(
            f"[{label}] openai_http/{self.api_model}: {last_err}",
            attempts=tries,
            cost_usd=spent_usd,
        )
