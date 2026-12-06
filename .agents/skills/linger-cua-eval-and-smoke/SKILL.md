---
name: linger-cua-eval-and-smoke
description: >-
  Run Linger's V5 Computer-Use and Browser-Use evaluation suite and real-machine
  macOS core-path smoke checks. Use when optimizing, benchmarking, or verifying
  Computer-Use, Browser-Use, QuickJS ui_exec, cua-driver, or Chrome extension
  changes.
---

# Linger CUA & Browser-Use Eval and macOS Smoke

Run runners under `apps/computer/benchmarks/real-app-eval/runners/` (`run_ab.mjs`, `run_small_model.mjs`, `summarize_3os.mjs`) and `apps/computer/benchmarks/ui-benchmark/run_ab.py`, writing all artifacts to `LINGER_EVAL_OUT_DIR` outside the repo.

## Discipline & Safety

- Fix runtime, coordinate, AX parsing, focus, and API ergonomics for all model tiers instead of adding small-model prompt bloat.
- Assert real observable outcomes (`element_count > 0`, files on disk, live OS/DOM state)—never treat `err == nil` alone as a pass (it can mask stale `ax_window_unresolved`).
- Never click physical printer `Send` / `Print plate` buttons; dry-stop on preview/confirmation dialogs.
- Never solve or bypass CAPTCHAs or login walls; keep live SaaS canaries opt-in and excluded from release gates.
- Run macOS smoke checks in an isolated temporary `HOME` (never touch `~/.linger` or everyday Chrome): verify `element_count > 0`, native ScreenCaptureKit menubar indicator with no purple border, Chrome Native Messaging pairing/revoke recovery, and zero-CDP `bot.sannysoft.com` without disturbing everyday Chrome.
