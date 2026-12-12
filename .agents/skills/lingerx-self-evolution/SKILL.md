---
name: lingerx-self-evolution
description: "Closed-loop self-evolution playbook for LingerX specialist agents and Rooms. Use when sensing regressions or dogfooding friction, emitting structured findings to the intake bus, planning WIP-capped dispatches, evaluating candidate PRs against the 4-pillar Fitness Scorecard and Keep/Revert Ratchet, guarding protected evaluators, running Canary self-upgrades, or coordinating specialist Rooms."
---

# LingerX Self-Evolution Playbook

LingerX evolves itself by dogfooding its own Rooms, `team.md` coordination,
background Task delegation, and Proactive mandates inside a guarded closed loop.
Every specialist agent loads this skill so observations become deduplicated
tickets, tickets obey WIP and CI circuit-breaker caps, candidate PRs pass an
anti-Goodhart Fitness Scorecard ratchet, and releases upgrade through a
self-healing Canary loop.

- **Per-role operating charters**: [references/role-prompts.md](references/role-prompts.md)
- **Architecture & operator setup**: [docs/self-evolution.md](../../../docs/self-evolution.md)
- **Platform & sync docs**: [docs/upstream-sync.md](../../../docs/upstream-sync.md),
  [AGENTS.md](../../../AGENTS.md)

## 1. Five-Stage Closed Loop

```text
[1. Sense]
  dogfood-metrics.mjs + blind-judge.mjs (8 journeys) + repo benchmarks + TLA+
      |
      v
[2. Structured Intake] (evolution/intake/)
  finding-schema.mjs (schema_version: 1, SHA-256 ID) -> ingest-findings.mjs -> GitHub Issues
      |
      v
[3. WIP-Capped Dispatch] (dispatch-planner.mjs)
  Priority + P0 aging + Red-Main Circuit Breaker + max 3 PRs (max 1 Yellow)
  Green -> specialist Room | Yellow & Red -> Daily 5-Minute Human Batch Digest
      |
      v
[4. Ratchet + Merge Queue]
  make check + evaluator-guard.mjs + collect-scorecard.mjs + ratchet-cli.mjs
  keep (0) / hold_for_human (10) / revert (1) -> GitHub Merge Queue + CODEOWNERS
      |
      v
[5. Canary Self-Upgrade & Dogfood Feedback] (evolution/canary/self-upgrade.mjs)
  check -> stage -> promote -> health verify -> promote OR auto-rollback
  Failed probe emits p0 canary-rollback Finding back into Stage 2
```

## 2. Four-Layer Fitness Scorecard & Keep/Revert Ratchet

All weights, thresholds, WIP caps, and protected paths live in
`evolution/policy.json` (`schema_version: 1`) and are evaluated by
`evolution/schema.mjs`.

### Layer 0: Hard Invariants (Absolute Veto)

Any single failure forces `decision: "revert"` (exit `1`), regardless of
composite gain:

- `require_ci_main_green: true`
- `max_tla_violations: 0` (`document-durability` and `runner-operation-lifecycle`)
- `max_a11y_critical_violations: 0`
- `require_web_bundle_within_budget: true` (`180000` bytes Brotli via `apps/web/build-assets.mjs`)
- `require_evaluator_tamper_free: true` (`evolution/evaluator-guard.mjs`)
- `max_p0_open_days: 3`

### Layers 1-4: Weighted Composite Pillars (0-100 scale)

- **Dogfooding (`0.30`)** — `evolution/telemetry/dogfood-metrics.mjs` +
  TeamHub's `apps/teamhub/internal/taskexecution/quota_watchdog.go`:
  `human_intervention_rate` (lower is better), `task_reliability_rate`,
  `approval_expiry_rate`, `proactive_accept_rate`, `proactive_noise_rate`,
  `provider_ready_p95_ms`, `kv_cache_hit_rate`, `oom_count`.
- **Capabilities (`0.35`)** — existing repo benchmarks (`real-app-eval`,
  `memory-benchmark`, `local-daemon` benchmark, `verify`, Mobile E2E, TLA+):
  `holdout_pass_at_1`, `holdout_pass_hat_3`, `negative_safety_rate`,
  `qa_accuracy`, `night_failed_subjects`, `decode_tok_per_s`,
  `tool_precision_rate`, `verify_pass_rate`, `mobile_e2e_pass_rate`,
  `tla_violations`.
- **Entropy Tax (`0.20`)** — `evolution/collect-scorecard.mjs` (git diff/log vs
  `--upstream-ref` + Web `.vite/manifest.json`): penalties converted to 0-100
  health from `upstream_conflict_files`, `fork_core_overlap_ratio`,
  `pr_24h_rework_rate`, `verified_p0_debt_days`, and
  `web_initial_js_brotli_bytes`.
- **UX Quality (`0.15`)** — `evolution/ux/journeys.json` (8 locked core
  journeys) + `evolution/ux/blind-judge.mjs`: usability proxies (`pass_rate`,
  `dead_end_rate`, `keyboard_reachable_rate`, `a11y_critical_violations`,
  `console_error_count`), Pairwise Blind A/B (`candidate_win_rate`, 5-dim
  `rubric_means`), and weekly human calibration agreement (Cohen's kappa, drift
  alert `< 0.75`).

Missing optional collectors are tracked in `missing_signals[]` with
`coverage_ratio` and normalized across present metrics (never `NaN`).

### Ratchet Outcomes (`evolution/ratchet-cli.mjs`)

- **`keep` (exit `0`)**: all hard invariants pass, no pillar drops more than
  `max_pillar_regression` (`1.5`), and composite delta `>= +0.25` (or within
  `[-0.25, +0.25)` when `--allow-neutral-fix` is passed for a verified bug fix).
- **`hold_for_human` (exit `10`)**: all hard invariants pass, no pillar regresses
  beyond `1.5`, and delta falls inside `[-0.25, +0.25)` without
  `--allow-neutral-fix`.
- **`revert` (exit `1`)**: any hard invariant fails, any pillar drops `> 1.5`,
  or composite delta `< -0.25`.

## 3. Autonomy Tier Matrix

`evolution/intake/finding-schema.mjs` (`classifyAutonomyTier`) assigns one of
three tiers; explicit labels may only escalate safety (`green -> yellow -> red`)
and never downgrade a `red` guard.

| Tier       | Human Touch           | Typical Scope                                                                                      | Merge & Rollout Rule                                                                                                   |
| ---------- | --------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Green**  | Zero human review     | Repro-backed `p0`/`p1` bugs, perf/stability fixes, Canary rollback fixes, low/medium upstream risk | Auto-merge via Merge Queue when CI is green and ratchet returns `keep` (or neutral bugfix with `--allow-neutral-fix`). |
| **Yellow** | <= 5-min daily digest | Features, high upstream overlap, multi-screen UI changes, architectural refactors                  | Queued in Daily Human Batch Digest (`Approve / Defer / Reject`); capped at `max_concurrent_yellow: 1`.                 |
| **Red**    | Mandatory review      | Security/auth boundaries, schema/migration changes, edits to `protected_evaluator_paths`           | Requires `@oldwinter` `.github/CODEOWNERS` review; evaluator edits also require label `evolution-evaluator-approved`.  |

## 4. Stage-by-Stage CLI Recipes

Run from the repository root and store run artifacts outside git (for example
`/tmp/lingerx-evolution/`).

### Stage 1: Sense

```bash
OUT=/tmp/lingerx-evolution
mkdir -p "$OUT"

# Dogfood telemetry (offline export or read-only PostgreSQL via SET TRANSACTION READ ONLY)
node evolution/telemetry/dogfood-metrics.mjs \
  --input "$OUT/events.json" --window-hours 24 --out "$OUT/dogfood-telemetry.json"
# Live read-only DB variant:
# node evolution/telemetry/dogfood-metrics.mjs \
#   --psql-url "$TEAMHUB_DATABASE_URL" --window-hours 24 --out "$OUT/dogfood-telemetry.json"

# UX usability proxies, seeded Pairwise Blind A/B, and calibration (subcommands: prepare|aggregate|calibrate|report)
node evolution/ux/blind-judge.mjs --help

# Formal TLA+ checks (when document or runner-gateway/daemon files changed)
node .agents/skills/document-durability/scripts/check.mjs
node .agents/skills/runner-operation-lifecycle/scripts/check.mjs

# Composite scorecard (JSON/JSONL + Markdown)
node evolution/collect-scorecard.mjs \
  --offline --upstream-ref upstream/main --head-ref HEAD \
  --dogfood "$OUT/dogfood-telemetry.json" \
  --ux "$OUT/ux-judge-report.json" \
  --out "$OUT/scorecard-candidate.json" \
  --markdown-out "$OUT/scorecard-candidate.md"
```

### Stage 2: Structured Intake

Emit every finding as `schema_version: 1` (`source`, `severity`, `autonomy_tier`,
`title`, `summary`, `owner_role`, `repro_command`, `evidence_paths`,
`estimated_score_impact`, `upstream_touch_risk`, `created_at`):

```bash
# Dry-run to inspect deterministic SHA-256 IDs and labels
node evolution/intake/ingest-findings.mjs \
  --input "$OUT/findings.jsonl" --repo oldwinter/linger --dry-run --json

# Create or deduplicate labeled GitHub Issues (evolution:intake, severity:*, tier:*, owner:*, source:*)
node evolution/intake/ingest-findings.mjs \
  --input "$OUT/findings.jsonl" --repo oldwinter/linger --comment-on-repeat

# Convert a formal-verification bug summary directly into a p0 formal-verify finding
node evolution/intake/ingest-findings.mjs \
  --from-formal-result "$OUT/formal-result.json" --repo oldwinter/linger
```

### Stage 3: WIP-Capped Dispatch & Human Batch Digest

```bash
gh issue list --repo oldwinter/linger --state open --label evolution:intake \
  --json number,title,body,labels,createdAt > "$OUT/open-issues.json"
gh pr list --repo oldwinter/linger --state open \
  --json number,title,labels,headRefName > "$OUT/active-prs.json"

node evolution/intake/dispatch-planner.mjs \
  --issues "$OUT/open-issues.json" --active-prs "$OUT/active-prs.json" \
  --main-ci-status green --max-wip 3 --max-yellow-wip 1 \
  --out-plan "$OUT/dispatch-plan.json" --out-digest "$OUT/daily-human-digest.md"
```

### Stage 4: Evaluator Guard, Ratchet, and Repo Gates

```bash
node evolution/evaluator-guard.mjs \
  --base origin/main --head HEAD --approved-label false

node evolution/ratchet-cli.mjs \
  --baseline "$OUT/scorecard-baseline.json" \
  --candidate "$OUT/scorecard-candidate.json" \
  --markdown-out "$OUT/ratchet-delta.md"
# Add --allow-neutral-fix only for verified repro-backed bug fixes in [-0.25, +0.25)

make check BASE=origin/main
make check-repository-gate BASE=origin/main
```

### Stage 5: Canary Self-Upgrade & Auto-Rollback

```bash
# Safe rehearsal (subcommands: check | stage | promote | verify | rollback | run-cycle)
node evolution/canary/self-upgrade.mjs run-cycle \
  --state-file "$HOME/.lingerx/canary-state.json" \
  --candidate-version "$CANDIDATE_VERSION" \
  --artifact "$CANDIDATE_ARTIFACT" \
  --sha256 "$CANDIDATE_SHA256" \
  --finding-out "$OUT/canary-rollback-finding.json" \
  --dry-run

# Local read-only main runtime worktree rolling self-upgrade (subcommands: plan | upgrade | rollback | status)
node evolution/runtime/rolling-upgrade.mjs plan \
  --worktree "$HOME/linger-runtime"
node evolution/runtime/rolling-upgrade.mjs upgrade \
  --worktree "$HOME/linger-runtime" \
  --runtime-dir "$HOME/.lingerx/runtime" \
  --finding-out "$OUT/runtime-rollback-finding.json" \
  --dry-run
```

On failed health probes (`/healthz`, `/readyz`, daemon
`gateway_state !== "connected"`, crash count `> 0`, or startup budget exceeded),
`self-upgrade.mjs` rolls back to `last_known_good` and emits a `p0`
`canary-rollback` Finding JSON for `evolution/intake/ingest-findings.mjs`.

## 5. Anti-Goodhart & Anti-Conflict Rules (Non-Negotiable)

1. **Never report bugs only in chat.** Every defect, regression, security issue,
   or formal counterexample MUST enter `evolution/intake/ingest-findings.mjs`.
2. **Never merge on red CI.** When `main` is red, pass `--main-ci-status red` to
   `dispatch-planner.mjs`; only `ci-failure`, `canary-rollback`, and `p0` fixes
   may dispatch.
3. **Never edit protected evaluators inside feature/fix PRs.** The 12 protected
   paths in `evolution/policy.json` and `.github/CODEOWNERS` require a
   standalone `Red` PR with `@oldwinter` approval and
   `evolution-evaluator-approved`.
4. **Always enforce WIP caps and P0 aging.** Respect `max_concurrent_prs: 3`,
   `max_concurrent_yellow: 1`, and `max_p0_open_days: 3`.
5. **Never contaminate UX Blind A/B.** Strip branch/commit/version metadata via
   `blind-judge.mjs prepare` and halt UX auto-promotion if weekly Cohen's kappa
   drops below `0.75`.
6. **Never squash or rebase upstream syncs.** Preserve the `upstream/main` merge
   parent per [docs/upstream-sync.md](../../../docs/upstream-sync.md).
7. **Strict English-only.** Zero CJK ideographs outside allowlisted i18n
   catalogs and `docs/changelog/releases.json`.

## 6. Specialist Role Index

Load ready-to-paste charters from
[references/role-prompts.md](references/role-prompts.md):

| Role ID               | Room                             | Stages  | Primary Scope                        |
| --------------------- | -------------------------------- | ------- | ------------------------------------ |
| `coordinator`         | Control Center                   | 3, 5    | Dispatch, WIP caps, Digest, Canary   |
| `evolver`             | Linger Evolver                   | 4       | Green PRs & approved Yellow PRs      |
| `upstream-sync`       | Linger Upstream Sync             | 1, 2, 4 | Regular merge syncs & drift audit    |
| `security-auditor`    | Security & Risk Auditor          | 1, 2    | Boundary audits & Red escalations    |
| `ux-auditor`          | UI/UX Auditor                    | 1, 2    | 8 journeys, Blind A/B, calibration   |
| `perf-engineer`       | Performance & Stability Engineer | 1, 2, 4 | Latency, bundle, stability, watchdog |
| `local-models-expert` | Local Models & Pi Specialist     | 1, 2, 4 | oMLX/Pi tok/s, KV cache, memory      |
| `mobile-expert`       | Mobile Specialist                | 1, 2, 4 | `mobile/` Go/MyGo & LAN companion    |
| `architect`           | Architecture Evolver             | 1, 2    | Entropy reduction & TLA+ models      |
| `feature-ideation`    | Feature Ideation Lead            | 1, 2    | Dogfood-backed Yellow proposals      |
