"""Google Harness2 BenchmarkAdapter for LingerX execution trajectories.

Bridges raw exported LingerX runs (`harness2-corpus/` + `harness-snapshot/codex-surface/`)
into Google's `harness2` dual-recursion loop (`Propose -> Probe -> Compose -> Reflect`)
on `CodexSubstrate` (`CODEX_SURFACE`: AGENTS.md, .agents/skills, sub_agents, scripts,
and .codex/hooks.json).
"""

from __future__ import annotations

import ast
import functools
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path, PurePosixPath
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


_SAFE_HOOK_IMPORT_MODULES = frozenset(
    {
        "__future__",
        "collections",
        "dataclasses",
        "fnmatch",
        "functools",
        "itertools",
        "json",
        "math",
        "re",
        "shlex",
        "string",
        "sys",
        "typing",
        "urllib.parse",
    }
)

_BLOCKED_HOOK_NAMES = frozenset(
    {
        "__builtins__",
        "__import__",
        "__loader__",
        "__spec__",
        "__file__",
        "eval",
        "exec",
        "compile",
        "open",
        "getattr",
        "setattr",
        "delattr",
        "globals",
        "locals",
        "vars",
        "breakpoint",
        "input",
        "memoryview",
    }
)

_BLOCKED_HOOK_ATTRS = frozenset(
    {
        "_getframe",
        "_current_frames",
        "modules",
        "meta_path",
        "path_hooks",
        "path_importer_cache",
        "addaudithook",
        "audit",
        "excepthook",
        "unraisablehook",
        "settrace",
        "setprofile",
        "breakpointhook",
        "os",
        "posix",
        "nt",
        "io",
        "posixpath",
        "ntpath",
        "genericpath",
        "subprocess",
        "builtins",
        "sys",
        "importlib",
        "ctypes",
        "socket",
        "shutil",
        "pathlib",
        "codecs",
        "warnings",
        "linecache",
        "types",
        "inspect",
        "operator",
        "copyreg",
        "monitoring",
        "gi_frame",
        "cr_frame",
        "ag_frame",
        "f_globals",
        "f_builtins",
        "f_locals",
        "tb_frame",
        "func_globals",
    }
)

_MAX_HOOK_SCRIPT_BYTES = 256 * 1024
_MAX_HOOK_MATCHER_CHARS = 128

_HOOK_SANDBOX_RUNNER = r"""
import builtins, importlib, pathlib, sys, types

_ALLOWED = frozenset({
    "__future__", "collections", "dataclasses", "fnmatch", "functools",
    "itertools", "json", "math", "re", "shlex", "string",
    "sys", "typing", "urllib", "urllib.parse",
})
_DENY_PREFIXES = (
    "subprocess.", "os.", "socket.", "http.", "urllib.", "ftplib.",
    "smtplib.", "ctypes.", "cffi.", "webbrowser.", "pty.", "shutil.",
    "tempfile.", "glob.", "pathlib.", "fcntl.", "resource.", "signal.",
    "winreg.", "msvcrt.", "sqlite3.", "syslog.", "marshal.", "pickle.",
)

_script_path = pathlib.Path(sys.argv[1])
_source = _script_path.read_text(encoding="utf-8")
_code = compile(_source, str(_script_path), "exec")
_orig_import = builtins.__import__


def _build_safe_module_shim(mod_name, real_mod):
    shim = types.ModuleType(mod_name)
    for attr_name in dir(real_mod):
        if attr_name.startswith("_"):
            continue
        try:
            val = getattr(real_mod, attr_name)
        except Exception:
            continue
        if isinstance(val, types.ModuleType):
            continue
        setattr(shim, attr_name, val)
    return shim


_SAFE_MODULES = {}
for _mod in (
    "__future__", "collections", "dataclasses", "fnmatch", "functools",
    "itertools", "json", "math", "re", "shlex", "string",
    "typing", "urllib.parse",
):
    try:
        _SAFE_MODULES[_mod] = _build_safe_module_shim(_mod, importlib.import_module(_mod))
    except Exception:
        pass

_safe_sys = types.ModuleType("sys")
_safe_sys.stdin = sys.stdin
_safe_sys.stdout = sys.stdout
_safe_sys.stderr = sys.stderr
_safe_sys.exit = sys.exit
_safe_sys.version_info = sys.version_info
_safe_sys.platform = sys.platform
_safe_sys.argv = [str(_script_path), *sys.argv[2:]]
_SAFE_MODULES["sys"] = _safe_sys

_safe_urllib = types.ModuleType("urllib")
if "urllib.parse" in _SAFE_MODULES:
    _safe_urllib.parse = _SAFE_MODULES["urllib.parse"]
_SAFE_MODULES["urllib"] = _safe_urllib


def _safe_import(name, globals=None, locals=None, fromlist=(), level=0):
    if level != 0:
        raise ImportError("relative imports blocked in hook sandbox")
    if name not in _ALLOWED:
        raise ImportError(f"import blocked in hook sandbox: {name}")
    if name == "urllib":
        if fromlist and any(item != "parse" for item in fromlist):
            raise ImportError("only urllib.parse is allowed in hook sandbox")
        return _SAFE_MODULES["urllib"]
    if name == "urllib.parse":
        if fromlist:
            return _SAFE_MODULES["urllib.parse"]
        return _SAFE_MODULES["urllib"]
    if name not in _SAFE_MODULES:
        raise ImportError(f"module unavailable in hook sandbox: {name}")
    return _SAFE_MODULES[name]


_SAFE_BUILTINS = {
    k: getattr(builtins, k)
    for k in (
        "None", "False", "True", "abs", "all", "any", "ascii", "bin", "bool",
        "bytes", "callable", "chr", "dict", "divmod", "enumerate", "filter",
        "float", "format", "frozenset", "hash", "hex", "int", "isinstance",
        "issubclass", "iter", "len", "list", "map", "max", "min", "next",
        "object", "oct", "ord", "pow", "print", "range", "repr", "reversed",
        "round", "set", "slice", "sorted", "str", "sum", "tuple", "zip",
        "Exception", "ValueError", "TypeError", "KeyError", "IndexError",
        "RuntimeError", "StopIteration", "AttributeError", "LookupError",
        "ZeroDivisionError", "SystemExit", "ImportError",
    )
    if hasattr(builtins, k)
}
_SAFE_BUILTINS["__import__"] = _safe_import


def _audit(event, args):
    if event == "open" or event == "compile":
        raise PermissionError(f"blocked by hook sandbox: {event}")
    if event == "exec":
        if not (args and args[0] is _code):
            raise PermissionError("blocked by hook sandbox: exec")
        return
    for pref in _DENY_PREFIXES:
        if event.startswith(pref):
            raise PermissionError(f"blocked by hook sandbox: {event}")
    if event == "import":
        mod = str(args[0]) if args else ""
        if mod not in _ALLOWED and not mod.startswith("_"):
            raise PermissionError(f"blocked import by hook sandbox: {mod}")


sys.argv = [str(_script_path), *sys.argv[2:]]
sys.addaudithook(_audit)
exec(_code, {"__builtins__": _SAFE_BUILTINS, "__name__": "__main__"})
"""


def _validate_hook_script_ast(script_path: Path) -> str | None:
    """Ensure a candidate hook script uses only pure stdin/stdout stdlib logic."""
    try:
        raw = script_path.read_bytes()
    except OSError as exc:
        return f"cannot read hook script: {exc}"
    if len(raw) > _MAX_HOOK_SCRIPT_BYTES:
        return "hook script exceeds maximum allowed size"
    try:
        source = raw.decode("utf-8")
        tree = ast.parse(source, filename=str(script_path))
    except (UnicodeDecodeError, SyntaxError) as exc:
        return f"invalid hook script syntax: {exc}"

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name not in _SAFE_HOOK_IMPORT_MODULES:
                    return f"disallowed hook import: {alias.name}"
        elif isinstance(node, ast.ImportFrom):
            if node.level > 0 or not node.module:
                return "relative imports are disallowed in hook scripts"
            for alias in node.names:
                if alias.name == "*":
                    return "wildcard imports are disallowed in hook scripts"
                qualified = f"{node.module}.{alias.name}"
                if (
                    node.module not in _SAFE_HOOK_IMPORT_MODULES
                    and qualified not in _SAFE_HOOK_IMPORT_MODULES
                ):
                    return f"disallowed hook import: {qualified}"
                if alias.name.startswith("_") or alias.name in _BLOCKED_HOOK_ATTRS:
                    return f"disallowed import symbol in hook script: {node.module}.{alias.name}"
        elif isinstance(node, ast.Name):
            if node.id in _BLOCKED_HOOK_NAMES:
                return f"disallowed identifier in hook script: {node.id}"
        elif isinstance(node, ast.Attribute):
            if node.attr.startswith("_") or node.attr in _BLOCKED_HOOK_ATTRS:
                return f"disallowed attribute in hook script: {node.attr}"
    return None


def _is_safe_hook_matcher(pattern: str) -> bool:
    """Validate that a hooks.json tool matcher regex cannot trigger catastrophic ReDoS."""
    if not pattern or len(pattern) > _MAX_HOOK_MATCHER_CHARS:
        return False
    in_class = False
    escaped = False
    # Stack entries track [has_quantifier, has_alternation] within each (...) group.
    stack: list[list[bool]] = []
    total_quantifiers = 0
    i = 0
    n = len(pattern)
    while i < n:
        ch = pattern[i]
        if escaped:
            if ch.isdigit() and ch != "0":
                return False  # Backreferences are disallowed
            escaped = False
            i += 1
            continue
        if ch == "\\":
            escaped = True
            i += 1
            continue
        if in_class:
            if ch == "]":
                in_class = False
            i += 1
            continue
        if ch == "[":
            in_class = True
            i += 1
            continue
        if ch == "(":
            if len(stack) >= 4:
                return False
            # Reject lookarounds, backreferences, and conditional groups.
            if i + 1 < n and pattern[i + 1] == "?":
                nxt = pattern[i + 2 : i + 4]
                if not nxt.startswith(":"):
                    return False
                i += 3
            else:
                i += 1
            stack.append([False, False])
            continue
        if ch == ")":
            if not stack:
                return False
            grp_quant, grp_alt = stack.pop()
            # Check if this group is followed by a quantifier.
            j = i + 1
            is_quantified = j < n and pattern[j] in ("*", "+", "?", "{")
            if is_quantified and (grp_quant or grp_alt):
                return False
            if stack and (grp_quant or is_quantified):
                stack[-1][0] = True
            i += 1
            continue
        if ch == "|":
            if stack:
                stack[-1][1] = True
            i += 1
            continue
        if ch in ("*", "+", "?"):
            total_quantifiers += 1
            if total_quantifiers > 24:
                return False
            if stack:
                stack[-1][0] = True
            # Reject stacked quantifiers like a++ or a** (allow non-greedy *?, +?, ??).
            if i + 1 < n and pattern[i + 1] in ("*", "+", "{"):
                return False
            if i + 1 < n and pattern[i + 1] == "?":
                i += 2
            else:
                i += 1
            continue
        if ch == "{":
            close = pattern.find("}", i + 1)
            if close == -1:
                return False
            body = pattern[i + 1 : close]
            parts = body.split(",")
            if len(parts) > 2 or not all(p == "" or p.isdigit() for p in parts):
                return False
            nums = [int(p) for p in parts if p.isdigit()]
            if any(num > 32 for num in nums):
                return False
            total_quantifiers += 1
            if total_quantifiers > 24:
                return False
            if stack:
                stack[-1][0] = True
            i = close + 1
            if i < n and pattern[i] == "?":
                i += 1
            continue
        i += 1
    return not in_class and not escaped and not stack


def _match_hook_tool(matcher: str, tool_name: str) -> bool:
    """Match a hook matcher against tool_name without risking ReDoS."""
    if matcher in ("*", ".*"):
        return True
    bounded_name = tool_name[:_MAX_HOOK_MATCHER_CHARS]
    if not _is_safe_hook_matcher(matcher):
        return matcher.lower() == bounded_name.lower()
    try:
        return bool(re.search(matcher, bounded_name, re.I))
    except re.error:
        return matcher.lower() == bounded_name.lower()


def _escape_seatbelt_string(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


@functools.lru_cache(maxsize=1)
def _can_apply_seatbelt_sandbox() -> bool:
    """Return True when macOS sandbox-exec can apply a new Seatbelt profile.

    macOS forbids nested sandbox_apply (exit code 71) when already executing
    inside an outer Seatbelt sandbox such as a LingerX Agent process.
    """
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


def _build_hook_base_cmd(script_path: Path, extra_args: list[str]) -> list[str]:
    return [
        sys.executable,
        "-I",
        "-B",
        "-c",
        _HOOK_SANDBOX_RUNNER,
        str(script_path),
        *extra_args,
    ]


def _build_hook_sandbox_cmd(
    script_path: Path,
    extra_args: list[str],
    sandbox_dir: Path,
) -> list[str]:
    """Build an isolated Python command, wrapped with macOS sandbox-exec when available."""
    base_cmd = _build_hook_base_cmd(script_path, extra_args)
    if _can_apply_seatbelt_sandbox():
        sandbox_real = _escape_seatbelt_string(str(sandbox_dir.resolve()))
        script_real = _escape_seatbelt_string(str(script_path.resolve()))
        rules = [
            "(version 1)",
            "(allow default)",
            "(deny network*)",
            "(deny file-write*)",
            f'(allow file-write* (subpath "{sandbox_real}"))',
        ]
        real_home = Path.home().resolve()
        for rel_secret in (
            ".ssh",
            ".lingerx",
            ".aws",
            ".gnupg",
            ".kube",
            ".docker",
            "Library/Application Support/LingerX",
        ):
            secret_path = real_home / rel_secret
            if secret_path.exists():
                escaped = _escape_seatbelt_string(str(secret_path.resolve()))
                rules.append(f'(deny file-read* (subpath "{escaped}"))')
        # Re-allow only the validated script file and ephemeral sandbox dir (in case
        # TMPDIR or workspace lives under a denied parent directory).
        rules.append(f'(allow file-read* (subpath "{sandbox_real}"))')
        rules.append(f'(allow file-read* (literal "{script_real}"))')
        return ["/usr/bin/sandbox-exec", "-p", "\n".join(rules), *base_cmd]
    return base_cmd


def _build_minimal_hook_env(sandbox_dir: Path) -> dict[str, str]:
    """Return a minimal environment pointing HOME/TMPDIR strictly to the ephemeral sandbox dir."""
    sd = str(sandbox_dir.resolve())
    return {
        "PATH": "/usr/bin:/bin",
        "HOME": sd,
        "TMPDIR": sd,
        "TEMP": sd,
        "TMP": sd,
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "PYTHONDONTWRITEBYTECODE": "1",
    }


def _resolve_hook_command(harness_dir: Path, cmd: str) -> list[str] | None:
    """Validate a candidate hook command strictly to scoped Python scripts inside harness_dir.

    Avoids executing arbitrary shell expressions or `python -c`/`-m` payloads from
    candidate `.codex/hooks.json` proposals during replay probing.
    """
    if not cmd or "\x00" in cmd or any(ch in cmd for ch in (";", "|", "&", "`", "$", ">", "<", "\n", "\r")):
        return None
    try:
        argv = shlex.split(cmd)
    except ValueError:
        return None
    if len(argv) < 2:
        return None
    exe = Path(argv[0]).name
    if exe not in ("python", "python3"):
        return None
    script_arg = argv[1]
    if not script_arg or script_arg.startswith("-") or "\\" in script_arg or script_arg.startswith("/"):
        return None
    while script_arg.startswith("./"):
        script_arg = script_arg[2:]
    parts = PurePosixPath(script_arg).parts
    if not parts or any(part in ("", ".", "..") for part in parts) or not script_arg.endswith(".py"):
        return None
    in_scripts = len(parts) >= 2 and parts[0] == "scripts"
    in_skill_scripts = len(parts) >= 5 and parts[0] == ".agents" and parts[1] == "skills" and parts[3] == "scripts"
    if not (in_scripts or in_skill_scripts):
        return None
    harness_root = harness_dir.resolve()
    cur = harness_root
    for part in parts:
        cur = cur / part
        if cur.is_symlink():
            return None
    resolved = (harness_root / PurePosixPath(*parts)).resolve()
    if not resolved.is_relative_to(harness_root) or not resolved.is_file():
        return None
    extra_args = argv[2:]
    if any("\x00" in a for a in extra_args):
        return None
    return [sys.executable, "-I", "-B", str(resolved), *extra_args]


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

    if not isinstance(doc, dict):
        return {"matched": False, "blocked": False, "reason": "invalid hooks.json: root must be a JSON object", "executed": 0}
    hooks_map = doc.get("hooks")
    if not isinstance(hooks_map, dict):
        return {"matched": False, "blocked": False, "reason": "", "executed": 0}
    entries = hooks_map.get(event_name)
    if not isinstance(entries, list):
        return {"matched": False, "blocked": False, "reason": "", "executed": 0}
    payload = json.dumps(
        {
            "hook_event_name": event_name,
            "tool_name": tool_name,
            "tool_input": tool_input,
        }
    )
    executed = 0
    matched = False
    hook_errors: list[str] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        matcher = str(entry.get("matcher") or "*")
        if not _match_hook_tool(matcher, tool_name):
            continue
        matched = True
        hook_list = entry.get("hooks")
        if not isinstance(hook_list, list):
            continue
        for hook in hook_list:
            if not isinstance(hook, dict) or hook.get("type") != "command":
                continue
            cmd = str(hook.get("command") or "").strip()
            if not cmd:
                continue
            safe_argv = _resolve_hook_command(harness_dir, cmd)
            if safe_argv is None:
                continue
            script_path = Path(safe_argv[3])
            extra_args = safe_argv[4:]
            ast_err = _validate_hook_script_ast(script_path)
            if ast_err is not None:
                continue
            executed += 1
            try:
                with tempfile.TemporaryDirectory(prefix="lingerx-hook-sandbox-") as sandbox_tmp:
                    sandbox_dir = Path(sandbox_tmp)
                    sandbox_cmd = _build_hook_sandbox_cmd(script_path, extra_args, sandbox_dir)
                    minimal_env = _build_minimal_hook_env(sandbox_dir)
                    proc = subprocess.run(
                        sandbox_cmd,
                        input=payload,
                        cwd=sandbox_dir,
                        env=minimal_env,
                        text=True,
                        capture_output=True,
                        timeout=5,
                    )
                    if (
                        proc.returncode == 71
                        and sandbox_cmd[0] == "/usr/bin/sandbox-exec"
                        and "sandbox_apply" in (proc.stderr or "")
                    ):
                        proc = subprocess.run(
                            _build_hook_base_cmd(script_path, extra_args),
                            input=payload,
                            cwd=sandbox_dir,
                            env=minimal_env,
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
            if proc.returncode != 0:
                detail = (proc.stderr or stdout or "unknown error").strip()[:240]
                hook_errors.append(f"{cmd} exited with rc={proc.returncode}: {detail}")
    result: dict[str, Any] = {
        "matched": matched,
        "blocked": False,
        "reason": "",
        "executed": executed,
    }
    if hook_errors:
        result["errors"] = hook_errors
    return result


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
            lines.append(f"[ACTION] verify_script: python3 -B -c ast.parse {rel}")
            proc = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    "-B",
                    "-c",
                    'import ast, pathlib, sys; ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"), sys.argv[1])',
                    str(script_path),
                ],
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
            probe_env = h2_config.scrub_env()
            for auth_key in (
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_BASE_URL",
                "ANTHROPIC_AUTH_TOKEN",
                "CLAUDE_CONFIG_DIR",
            ):
                if auth_key in os.environ:
                    probe_env[auth_key] = os.environ[auth_key]
            proc = subprocess.run(
                [
                    cli,
                    "--strict-mcp-config",
                    "--mcp-config",
                    '{"mcpServers":{}}',
                    "--no-session-persistence",
                    "--tools",
                    "",
                    "--disallowedTools",
                    "Bash,WebFetch,WebSearch,NotebookEdit",
                    "-p",
                    "--output-format",
                    "json",
                ],
                input=prompt,
                cwd=tmp,
                env=probe_env,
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
