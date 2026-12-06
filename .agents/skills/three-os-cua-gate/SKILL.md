---
name: three-os-cua-gate
description: >-
  Run the reusable 5-stage concurrent 3-OS Computer-Use & Browser-Use release
  gate workflow via run_workflow across macOS, Windows 11, Linux, Browser-Use
  Pipeline Gate, and repository PR gates.
---

# 3-OS CUA & Browser-Use Release Gate

Run via `run_workflow` with `ScriptPath` set to `apps/computer/benchmarks/ui-benchmark/workflows/three_os_release_gate.py` (see `workflows/workflow.json` for schema and defaults).

## External Lab Prerequisites

- `win_host` (`LINGER_BENCH_WIN_HOST`): unlocked Windows 11 Interactive Session 1 running Codex Desktop.
- `linux_host` (`LINGER_BENCH_LINUX_HOST`): Linux X11/Xvfb host with `openbox`, `xdotool`, `at-spi2-core`, and Codex CLI.
- All 5 stages run read-only in parallel; set `auto_fix: true` only when serialized blocker fixes and re-verification are requested.
