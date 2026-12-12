# LingerX Evolution Scorecard, Ratchet, and Evaluator Guard

This directory holds the protected evaluation perimeter for LingerX self-evolution:

- `evolution/policy.json`: Authoritative scoring weights, hard-invariant vetoes, ratchet thresholds, WIP caps, autonomy tiers, and protected evaluator paths.
- `evolution/schema.mjs`: Pure Node.js scorecard schema validator (`validateScorecard`), composite scorer (`computeScorecard`), keep/hold/revert ratchet (`compareScorecards`), and Markdown renderer (`renderDeltaMarkdown`, `renderScorecardMarkdown`).
- `evolution/collect-scorecard.mjs`: Collects live git drift/rework telemetry, Web initial JS Brotli bundle metrics, optional GitHub CI/P0 debt status, and collector reports (`dogfood-telemetry.json`, `ux-judge-report.json`, CUA, Memory, local model benchmark, verify/E2E, and formal TLA+ runs) into JSON/JSONL + Markdown.
- `evolution/ratchet-cli.mjs`: Compares a baseline scorecard against a candidate scorecard and enforces the keep/hold/revert decision with structured exit codes.
- `evolution/evaluator-guard.mjs`: Blocks unauthorized pull-request edits to protected evaluator, benchmark, budget, and workflow files unless explicitly approved with the `evolution-evaluator-approved` label.
- `evolution/scorecard.test.mjs`: `node:test` verification suite covering schema validation, missing-signal normalization, drift monotonicity, hard-gate vetoes, ratchet rules, and CLI end-to-end execution.

All scripts use pure Node.js built-in modules (`node:*`) with zero third-party runtime dependencies and zero undocumented environment variables.

## Scorecard Schema (`schema_version: 1`)

### Pillars and Weights

| Pillar         | Weight | Direction & Signals                                                                                                                                                                                                                                                                                                  |
| -------------- | -----: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dogfooding`   |    30% | `human_intervention_rate` (lower), `task_reliability_rate`, `approval_expiry_rate` (lower), `proactive_accept_rate`, `proactive_noise_rate` (lower), `provider_ready_p95_ms` (lower), `kv_cache_hit_rate`, `oom_count` (lower)                                                                                       |
| `capabilities` |    35% | CUA (`holdout_pass_at_1`, `holdout_pass_hat_3`, `negative_safety_rate`), Memory (`qa_accuracy`, `night_failed_subjects` lower), Local Model (`decode_tok_per_s`, `tool_precision_rate`), Verification (`verify_pass_rate`, `mobile_e2e_pass_rate`, `tla_violations` lower)                                           |
| `entropy_tax`  |    20% | Health score (0..100, lower penalty is higher score): `upstream_conflict_files`, `fork_core_overlap_ratio`, `pr_24h_rework_rate`, `verified_p0_debt_days`, `web_initial_js_brotli_bytes` (budget 180,000 bytes)                                                                                                      |
| `ux`           |    15% | Usability (`usability.pass_rate`, `usability.dead_end_rate` lower, `usability.keyboard_reachable_rate`, `usability.a11y_critical_violations` lower, `usability.console_error_count` lower) and Blind A/B (`blind_ab.candidate_win_rate`, `blind_ab.rubric_means` 1..5 scale, `blind_ab.human_calibration_agreement`) |

### Missing-Signal Handling

Optional collectors may be omitted (for example in `--offline` runs). `computeScorecard`:

1. Records every absent metric in `missing_signals[]`.
2. Re-normalizes sub-metric weights across present signals inside each pillar and reports each pillar's `coverage_ratio`.
3. Sets a pillar's `score` to `null` when none of its sub-metrics are present, and normalizes the top-level `composite_score` across active pillars.
4. Never emits `NaN` or `Infinity`.

### Hard Invariants (Absolute Veto)

Any candidate that violates any evaluated hard invariant is immediately rejected (`revert`) regardless of composite score gain or `--allow-neutral-fix`:

- `require_ci_main_green: true`
- `max_tla_violations: 0`
- `max_a11y_critical_violations: 0`
- `require_web_bundle_within_budget: true` (`<= 180,000` Brotli bytes, aligned with `apps/web/build-assets.mjs`)
- `require_evaluator_tamper_free: true`
- `max_p0_open_days: 3`

### Ratchet Decision Rules

- Hard invariant failure -> `revert`
- Any pillar regresses by more than `max_pillar_regression` (`1.5`) -> `revert`
- Composite delta `>= min_keep_delta` (`+0.25`) -> `keep`
- Composite delta `< -hold_delta_band` (`-0.25`) -> `revert`
- Composite delta inside `[-0.25, +0.25)` with all hard invariants passing -> `hold_for_human` (or `keep` when `--allow-neutral-fix` is passed for a verified bug fix)

## CLI Usage

### 1. Collect Scorecard

Refresh `upstream/main` from `simplexai-labs/linger` before measuring fork drift.
The offline collector uses the local ref and reports unavailable metrics when
there is no comparable upstream history. Keep `origin/main` as the PR diff base.
The overlap ratio counts modified and deleted files against the common ancestor.
Added files and merge conflicts are measured separately.

```bash
# Offline git + local bundle scorecard
node evolution/collect-scorecard.mjs \
  --offline \
  --out /tmp/scorecard.json \
  --markdown-out /tmp/scorecard.md

# Full collection merging sibling telemetry and benchmark reports (append JSONL)
node evolution/collect-scorecard.mjs \
  --out /tmp/scorecards.jsonl \
  --markdown-out /tmp/scorecard.md \
  --upstream-ref upstream/main \
  --head-ref HEAD \
  --dogfood /tmp/dogfood-telemetry.json \
  --ux /tmp/ux-judge-report.json \
  --cua /tmp/cua-eval.json \
  --memory /tmp/memory-bench.json \
  --benchmark /tmp/local-bench.json \
  --verify /tmp/verify-report.json \
  --formal /tmp/formal-summary.json \
  --web-manifest apps/web/dist/.vite/manifest.json \
  --gh-repo oldwinter/linger
```

### 2. Evaluate Keep / Hold / Revert Ratchet

```bash
node evolution/ratchet-cli.mjs \
  --baseline /tmp/scorecards.jsonl \
  --candidate /tmp/candidate-scorecard.json \
  --markdown-out /tmp/ratchet-delta.md \
  --json

# Verified neutral bug fix (all hard invariants passing, no blocking pillar regression)
node evolution/ratchet-cli.mjs \
  --baseline /tmp/baseline.json \
  --candidate /tmp/candidate.json \
  --allow-neutral-fix
```

`ratchet-cli.mjs` exit codes:

| Exit Code | Meaning                                            |
| --------- | -------------------------------------------------- |
| `0`       | `keep`                                             |
| `10`      | `hold_for_human`                                   |
| `1`       | `revert`, hard invariant failure, or invalid input |

### 3. Enforce Evaluator Tamper Guard

```bash
# Compare a PR branch against its base commit
node evolution/evaluator-guard.mjs \
  --base origin/main \
  --head HEAD \
  --approved-label "bug,perf"

# Check an explicit changed-file list from stdin
printf "evolution/policy.json\n" | node evolution/evaluator-guard.mjs --files-from -
```

`evaluator-guard.mjs` exit codes:

| Exit Code | Meaning                                                                                      |
| --------- | -------------------------------------------------------------------------------------------- |
| `0`       | Clean (no protected paths touched) or explicitly approved via `evolution-evaluator-approved` |
| `2`       | Blocked: one or more `protected_evaluator_paths` modified without explicit approval          |
| `1`       | CLI argument, policy, or git execution error                                                 |

## Protection Guarantees

Protected paths listed in `evolution/policy.json` (`protected_evaluator_paths`) mirror `.github/CODEOWNERS` (verification maps under `.agents/skills/` are excluded, and `evaluator-guard.mjs` is available as an optional CLI check rather than a blocking PR label gate in `.github/workflows/evolution-ratchet.yml`):

- Diffs use `--no-renames` against the merge-base so moving or deleting a protected file still triggers the guard.
- Approval label parsing matches the exact `evolution-evaluator-approved` token (boolean `true`, delimited label list, or JSON array) and rejects substring lookalikes.
- Companion modules in `evolution/intake/`, `evolution/telemetry/`, `evolution/ux/`, and `evolution/canary/` feed structured JSON into this layer without modifying protected thresholds.

## Running Tests

```bash
node --test evolution/scorecard.test.mjs
```
