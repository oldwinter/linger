# LingerX Self-Evolution Architecture & Operations Guide

LingerX uses its own collaboration primitives — specialist Rooms coordinated by
`team.md`, background Task delegation, Proactive rules and mandates, and
disciplined [Upstream Sync](upstream-sync.md) — to improve itself continuously
while keeping
human oversight bounded to **<= 5 minutes per day** plus a **weekly 5-pair UX
calibration**.

Agent-facing execution recipes and per-role charters live in the project skill:

- Playbook: [.agents/skills/lingerx-self-evolution/SKILL.md](../.agents/skills/lingerx-self-evolution/SKILL.md)
- Specialist charters: [.agents/skills/lingerx-self-evolution/references/role-prompts.md](../.agents/skills/lingerx-self-evolution/references/role-prompts.md)

## 1. Design Principle: Dogfooding With a Hard Ratchet

Autonomous coding loops fail in three predictable ways: agents report bugs only
in chat so fixes vanish, agents game their own evaluators (Goodhart's law), or
unchecked parallel PRs drown `main` in merge conflicts and rework.

LingerX prevents all three structurally:

1. **Structured Intake Bus**: Every bug, audit finding, formal counterexample, or
   Canary rollback enters GitHub Issues as a deterministic SHA-256 deduplicated
   `schema_version: 1` Finding (`evolution/intake/`).
2. **Locked Evaluator Perimeter**: Scoring weights, hard invariants, UX journey
   definitions, TLA+ formal models, verification harnesses, bundle budgets, and
   CI ratchet workflows are protected by `.github/CODEOWNERS` (`@oldwinter`) and
   enforced on every PR by `evolution/evaluator-guard.mjs`. Ordinary agent PRs
   cannot touch them.
3. **Objective Keep/Revert Ratchet + WIP Caps**: Every candidate PR is measured
   against a 4-pillar Fitness Scorecard (`evolution/collect-scorecard.mjs`,
   `evolution/ratchet-cli.mjs`) under strict WIP caps (`max_concurrent_prs: 3`,
   `max_concurrent_yellow: 1`) and a Red-Main Circuit Breaker.
4. **Unattended Overnight Recovery**: TeamHub's periodic `QuotaWatchdog`
   (`apps/teamhub/internal/taskexecution/quota_watchdog.go`) sweeps stalled
   `wake_source = 'quota_reset'` idle Tasks once their reset window and grace
   period pass, resuming them transactionally up to `MaxAutoQuotaResumes` (`6`)
   before escalating chronically exhausted accounts cleanly to human attention.

## 2. Five-Stage Closed Loop & Component Map

```text
  [1. Sense]                      [2. Structured Intake]
  dogfood-metrics.mjs             finding-schema.mjs (SHA-256 ID)
  blind-judge.mjs (8 journeys) -> ingest-findings.mjs -> GitHub Issues
  real-app-eval / memory / TLA+                          (evolution:intake)
              ^                                                 |
              |                                                 v
  [5. Canary & Feedback]          [4. Ratchet & Queue]   [3. WIP Dispatch]
  self-upgrade.mjs                evaluator-guard.mjs    dispatch-planner.mjs
  health probes -> promote     <- collect-scorecard.mjs  <- max 3 PRs, P0 aging
  fail -> rollback + p0 Finding   ratchet-cli.mjs        -> Green auto / Digest
                                  GitHub Merge Queue
```

| Layer                | Path                                                           | Responsibility                                                                                                                                                                                  |
| -------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Policy & Ratchet     | `evolution/policy.json`, `evolution/schema.mjs`                | Scoring weights (`0.30/0.35/0.20/0.15`), hard invariants, WIP caps, `compareScorecards` ratchet.                                                                                                |
| Scorecard CLI        | `evolution/collect-scorecard.mjs`, `evolution/ratchet-cli.mjs` | Collects git drift/rework, bundle size, telemetry, UX & benchmark outputs; exits `0`/`10`/`1`.                                                                                                  |
| Evaluator Guard      | `evolution/evaluator-guard.mjs`, `.github/CODEOWNERS`          | Optional CLI check for `protected_evaluator_paths` (not enforced as a blocking PR label gate in CI; verification skill maps under `.agents/skills/` are excluded).                              |
| Structured Intake    | `evolution/intake/finding-schema.mjs`, `ingest-findings.mjs`   | Validates `schema_version: 1` findings, deduplicates by SHA-256 ID, syncs labeled GitHub Issues.                                                                                                |
| Dispatch & Digest    | `evolution/intake/dispatch-planner.mjs`                        | Enforces WIP caps, P0 aging, Red-Main Circuit Breaker; generates Daily 5-Minute Human Batch Digest.                                                                                             |
| Dogfood Telemetry    | `evolution/telemetry/dogfood-metrics.mjs`                      | Read-only TeamHub SQL (`SET TRANSACTION READ ONLY`) or JSON export of dogfooding North-Star metrics.                                                                                            |
| UX Blind A/B Harness | `evolution/ux/journeys.json`, `evolution/ux/blind-judge.mjs`   | 8 locked core journeys, usability proxies, seeded Pairwise Blind A/B judge, Cohen's kappa tracker.                                                                                              |
| Canary Self-Upgrade  | `evolution/canary/self-upgrade.mjs`                            | Semver + SHA-256 staged upgrade, health probes, automatic rollback to `last_known_good` + P0 filing.                                                                                            |
| Runtime Rolling Loop | `evolution/runtime/rolling-upgrade.mjs`, `launchd-setup.mjs`   | Read-only `main` worktree guard, change-tier rolling upgrades (`web_only`/`node_services`/`teamhub`/`daemon`/`full`), Daemon drain fence, macOS LaunchAgents, and auto-rollback P0 filing.      |
| Harness2 RSI Loop    | `evolution/rsi/` ([guide](../evolution/rsi/README.md))         | Redacted raw trajectory export (TeamHub PG + Antigravity/Pi/Codex + daemon logs), failure clustering, and Google Harness2 dual-level RSI (`Propose-Probe-Compose` + Domain Experience Library). |
| CI Automation        | `.github/workflows/evolution-ratchet.yml`                      | Runs `evaluator-guard`, `evolution/**/*.test.mjs`, and daily scheduled scorecard summary + artifact.                                                                                            |
| Quota Watchdog       | `apps/teamhub/internal/taskexecution/quota_watchdog.go`        | Recovers stalled quota-waiting Tasks automatically with bounded `MaxAutoQuotaResumes` dead-lettering.                                                                                           |

## 3. Fitness Scorecard & Autonomy Tiers

### Four Pillars & Hard-Invariant Vetoes

A candidate PR fails immediately (`revert`, exit `1`) if any hard invariant is
violated: red `main` CI, any TLA+ violation (`> 0`), any critical accessibility
violation (`> 0`), Web initial JS Brotli size exceeding `apps/web/build-assets.mjs`
(`180000` bytes), unauthorized evaluator tampering, or open verified `p0` debt
older than `3` days.

Otherwise, `evolution/schema.mjs` computes a 0-100 weighted composite score:

- **Dogfooding (`0.30`)**: `human_intervention_rate` (North Star — lower is
  better), `task_reliability_rate`, `approval_expiry_rate`,
  `proactive_accept_rate`, `proactive_noise_rate`, `provider_ready_p95_ms`,
  `kv_cache_hit_rate`, and `oom_count`.
- **Capabilities (`0.35`)**: CUA `real-app-eval` (`holdout_pass_at_1`,
  `holdout_pass_hat_3`, `negative_safety_rate`), Memory benchmark (`qa_accuracy`,
  `night_failed_subjects`), Local model (`decode_tok_per_s`, `tool_precision_rate`;
  see [Local Inference](local-inference.md)), E2E (`verify_pass_rate`,
  `mobile_e2e_pass_rate`), and `tla_violations`.
- **Entropy Tax (`0.20`)**: `upstream_conflict_files`, `fork_core_overlap_ratio`,
  `pr_24h_rework_rate`, `verified_p0_debt_days`, and `web_initial_js_brotli_bytes`.
- **UX (`0.15`)**: Deterministic usability proxies across the 8 locked journeys
  in `evolution/ux/journeys.json`, Pairwise Blind A/B win rate & 5-dimension
  rubric means, and weekly human calibration agreement (drift alert if Cohen's
  kappa `< 0.75`).

`evolution/ratchet-cli.mjs` compares baseline vs candidate scorecards:

- `exit 0` (`keep`): delta `>= +0.25` (or neutral `[-0.25, +0.25)` with
  `--allow-neutral-fix` for a repro-backed bug fix), no hard-gate failure, and
  no pillar regression `> 1.5`.
- `exit 10` (`hold_for_human`): all hard gates pass and delta lies within the
  neutral band `[-0.25, +0.25)` without `--allow-neutral-fix`.
- `exit 1` (`revert`): hard-gate failure, pillar regression `> 1.5`, or delta
  `< -0.25`.

### Autonomy Tiers

- **Green (Zero-Human Auto-Merge)**: Repro-backed bug fixes, stability/perf
  improvements, and Canary rollback fixes with low/medium upstream touch risk.
  Dispatched automatically within `max_concurrent_prs: 3` and merged via GitHub
  Merge Queue once CI and the ratchet return `keep`.
- **Yellow (5-Minute Daily Batch)**: Feature ideation, high upstream overlap,
  architectural refactors, and multi-screen UI proposals. Held in the daily
  digest for `Approve / Defer / Reject` and capped at `max_concurrent_yellow: 1`.
- **Red (Mandatory Human Review)**: Security/auth/permission boundaries,
  database migrations/breaking contracts, and edits to `protected_evaluator_paths`
  listed in `evolution/policy.json` (tracked via `.github/CODEOWNERS` `@oldwinter`;
  no blocking `evolution-evaluator-approved` CI label gate is enforced).

## 4. One-Time GitHub Setup on `oldwinter/linger`

Configure `oldwinter/linger` once so Green PRs can land unattended while
evaluators and upstream merge history stay protected.

### 4.1 Branch Ruleset & Merge Queue on `main`

In GitHub **Settings -> Rules -> Rulesets** (target branch: `main`):

1. **Require a pull request before merging**:
   - Enable **Require review from Code Owners** so `.github/CODEOWNERS` locks all
     12 evaluator/invariant paths to `@oldwinter`.
   - Enable **Dismiss stale pull request approvals when new commits are pushed**.
2. **Require status checks to pass**:
   - Require `evaluator-guard` and `evolution-tests` (from
     `.github/workflows/evolution-ratchet.yml`) alongside existing repository CI
     checks.
3. **Require merge queue**:
   - Enable **GitHub Merge Queue** on `main` (`evolution-ratchet.yml` already
     listens on `merge_group: [checks_requested]`).
   - Set **Merge method** to **Merge commit** (do **not** force squash-only or
     rebase-only; [Upstream Sync](upstream-sync.md) requires regular merge
     commits to preserve the `upstream/main` parent).
4. **Block force pushes and branch deletions** on `main`.
5. In **Settings -> General -> Pull Requests**, enable **Allow auto-merge** and
   **Allow merge commits** so Green PRs that pass CI and the ratchet enter the
   Merge Queue automatically.

### 4.2 Intake & Guard Labels

Create the structured labels once using the GitHub CLI:

```bash
for spec in \
  "evolution:intake:0e8a16:Structured self-evolution finding" \
  "evolution-evaluator-approved:b60205:Human-approved change to protected evaluator paths" \
  "severity:p0:b60205:Critical invariant, CI, security, or rollback defect" \
  "severity:p1:d93f0b:High-priority regression or reliability defect" \
  "severity:p2:fbca04:Medium-priority improvement" \
  "severity:p3:c2e0c6:Low-priority backlog item" \
  "tier:green:0e8a16:Zero-human ratchet auto-merge tier" \
  "tier:yellow:fbca04:Daily 5-minute human batch review tier" \
  "tier:red:b60205:Mandatory human review and CODEOWNERS tier"; do
  IFS=: read -r name color desc <<< "$spec"
  gh label create "$name" --repo oldwinter/linger --color "$color" --description "$desc" --force
done

for role in coordinator evolver upstream-sync security-auditor ux-auditor \
  perf-engineer local-models-expert mobile-expert architect feature-ideation; do
  gh label create "owner:$role" --repo oldwinter/linger --color "1d76db" \
    --description "Self-evolution specialist owner: $role" --force
done

for src in formal-verify verify-map security-audit ux-audit perf-audit \
  dogfood-probe ci-failure upstream-sync canary-rollback; do
  gh label create "source:$src" --repo oldwinter/linger --color "5319e7" \
    --description "Self-evolution finding source: $src" --force
done
```

## 5. Wiring the Daily Scorecard, Dispatch, and Canary Cycle

Recommended daily cadence (all times Asia/Shanghai; UTC equivalents noted):

| Time (CST) | UTC     | Job / Owner                                            | What Runs                                                                                               |
| ---------- | ------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `22:00`    | `14:00` | `upstream-sync` Room                                   | Merges `upstream/main` per [docs/upstream-sync.md](upstream-sync.md) if new commits exist.              |
| `23:00`    | `15:00` | `.github/workflows/evolution-ratchet.yml` (`schedule`) | Runs `evolution/**/*.test.mjs` and `collect-scorecard.mjs --offline`, uploading the daily artifact.     |
| `23:15`    | `15:15` | `coordinator` Room (local machine)                     | Extracts 24h read-only TeamHub dogfood metrics, updates local scorecard history, runs dispatch planner. |
| `23:30`    | `15:30` | `coordinator` Canary cycle                             | Runs `evolution/canary/self-upgrade.mjs run-cycle`; promotes healthy build or rolls back + files `p0`.  |
| `08:30`    | `00:30` | Human Operator (<= 5 min)                              | Reviews `daily-human-digest.md` (`Red` mandatory + `Yellow` Approve/Defer/Reject).                      |

### Local Scheduled Commands (Control Center)

Run the daily telemetry, dispatch, and Canary dry-run rehearsal from the repo
root (keep state and artifacts outside git):

```bash
OUT="$HOME/.lingerx/evolution/$(date +%F)"
mkdir -p "$OUT"

# 1. Extract 24h dogfooding North-Star metrics (read-only SQL transaction)
node evolution/telemetry/dogfood-metrics.mjs \
  --psql-url "$TEAMHUB_DATABASE_URL" \
  --window-hours 24 \
  --out "$OUT/dogfood-telemetry.json"

# 2. Append today's scorecard to the persistent local ledger
node evolution/collect-scorecard.mjs \
  --offline \
  --upstream-ref upstream/main \
  --dogfood "$OUT/dogfood-telemetry.json" \
  --out "$HOME/.lingerx/evolution/scorecard-history.jsonl" \
  --markdown-out "$OUT/scorecard.md"

# 3. Generate dispatch plan & <= 5-minute Daily Human Batch Digest
gh issue list --repo oldwinter/linger --state open --label evolution:intake \
  --json number,title,body,labels,createdAt > "$OUT/open-issues.json"
gh pr list --repo oldwinter/linger --state open \
  --json number,title,labels,headRefName > "$OUT/active-prs.json"

node evolution/intake/dispatch-planner.mjs \
  --issues "$OUT/open-issues.json" \
  --active-prs "$OUT/active-prs.json" \
  --main-ci-status green \
  --max-wip 3 \
  --max-yellow-wip 1 \
  --out-plan "$OUT/dispatch-plan.json" \
  --out-digest "$OUT/daily-human-digest.md"

# 4. Rehearse Canary self-upgrade cycle safely (drop --dry-run when ready to promote live builds)
node evolution/canary/self-upgrade.mjs run-cycle \
  --state-file "$HOME/.lingerx/canary-state.json" \
  --candidate-version "$CANDIDATE_VERSION" \
  --artifact "$CANDIDATE_ARTIFACT" \
  --sha256 "$CANDIDATE_SHA256" \
  --finding-out "$OUT/canary-rollback-finding.json" \
  --dry-run
```

If a live Canary upgrade fails health verification (`/healthz`, `/readyz`,
daemon `gateway_state !== "connected"`, crash count `> 0`, or startup latency
budget), `self-upgrade.mjs` automatically restores `last_known_good` and emits a
`p0` `canary-rollback` Finding JSON that `coordinator` ingests immediately via
`evolution/intake/ingest-findings.mjs`.

### Local Read-Only `main` Runtime Worktree & External Rolling Self-Upgrade

For continuous local dogfooding and rapid self-evolution without rebuilding
signed desktop installers on every commit, run LingerX from a **dedicated,
read-only `main` runtime worktree** supervised by external macOS LaunchAgents
(`evolution/runtime/`). Specialist agents always edit isolated worker worktrees
and merge into `origin/main`; only the external upgrader fast-forwards the
runtime worktree:

```bash
# 1. Initialize dedicated read-only main worktree and ~/.lingerx/runtime
node evolution/runtime/launchd-setup.mjs init-worktree \
  --repo "$PWD" --worktree "$HOME/linger-runtime" \
  --runtime-dir "$HOME/.lingerx/runtime"

# 2. Preview (or install) secret-free LaunchAgents: teamhub, node-services, web, upgrader
node evolution/runtime/launchd-setup.mjs render \
  --worktree "$HOME/linger-runtime" --runtime-dir "$HOME/.lingerx/runtime" \
  --interval 180 --keep-awake --ingest-repo oldwinter/linger
# Install live LaunchAgents when ready:
# node evolution/runtime/launchd-setup.mjs install \
#   --worktree "$HOME/linger-runtime" --runtime-dir "$HOME/.lingerx/runtime" \
#   --interval 180 --keep-awake --ingest-repo oldwinter/linger

# 3. Run the Local Computer Daemon independently via OS supervision
linger-computer service install --keep-awake

# 4. Inspect or rehearse a change-aware rolling upgrade manually
node evolution/runtime/rolling-upgrade.mjs plan --worktree "$HOME/linger-runtime"
node evolution/runtime/rolling-upgrade.mjs upgrade \
  --worktree "$HOME/linger-runtime" --runtime-dir "$HOME/.lingerx/runtime" --dry-run
```

`rolling-upgrade.mjs` inspects `git diff --name-only` and applies the minimal
disruption tier after offline prebuilds succeed:

- **`none`** (docs/tests/evolution scripts only): fast-forwards git with zero
  builds or restarts.
- **`web_only`**: builds Web and hot-swaps `apps/web/static-host.mjs` via
  authenticated `POST /__internal/reload-static` with zero backend interruption.
- **`node_services`**: restarts `node-services` via `SIGTERM` while TeamHub
  stays up so in-flight Runs requeue cleanly within 5 seconds.
- **`teamhub`**: backs up PostgreSQL (`pg_dump`) before migrations, stops
  `node-services` first so active Runs requeue while TeamHub is still alive,
  runs migrations, swaps and restarts TeamHub, waits for `/healthz`, then starts
  `node-services`.
- **`daemon` / `full`**: engages the Local Computer Daemon's reversible update
  drain fence (`linger-computer daemon drain --enter --reason update_install`),
  pausing new Run claims in Runner Gateway while active work finishes, then
  atomically swaps and restarts the Daemon.

Any prebuild failure or post-cutover health probe failure automatically resets
the runtime worktree and symlinks to `last_known_good_sha`, records the failing
SHA in `failed_shas` (crash-loop guard), and emits a canonical `p0`
`canary-rollback` Finding JSON for `evolution/intake/ingest-findings.mjs`.

## 6. Human Operator Ritual (<= 5 Minutes/Day + Weekly Calibration)

### Daily Ritual (<= 5 Minutes)

Open `$HOME/.lingerx/evolution/<YYYY-MM-DD>/daily-human-digest.md` (or the
Control Center Room summary):

1. **Check Health Header (30 sec)**: Confirm `main` CI is green, no `p0` debt
   exceeds 3 days, no Canary rollback occurred overnight, and `QuotaWatchdog`
   reported zero dead-lettered Tasks.
2. **Review `Red` Items (2 min, only when present)**: Inspect security, schema,
   or evaluator PRs. For an intentional evaluator update, verify the rationale,
   apply `evolution-evaluator-approved`, and approve as `@oldwinter`.
3. **Batch-Decide `Yellow` Items (2-3 min)**: Each entry shows estimated
   scorecard delta and upstream conflict risk (`low`/`medium`/`high`). Reply
   `Approve`, `Defer`, or `Reject` per item. At most one `Yellow` PR runs at a
   time.
4. **Leave `Green` Alone**: Repro-backed bug fixes and improvements that passed
   CI + Ratchet (`keep`) already auto-merged through GitHub Merge Queue.

### Weekly Ritual (~5 Minutes): 5-Pair UX Calibration

To keep the automated Pairwise Blind A/B UX judge calibrated against real human
taste and prevent Goodhart drift:

1. `ux-auditor` prepares 5 anonymized baseline-vs-candidate screenshot + ARIA
   pairs using `evolution/ux/blind-judge.mjs prepare` (stripped of branch,
   commit, and version metadata).
2. Pick `A`, `B`, or `tie` on each of the 5 pairs and append your 5 decisions to
   `$HOME/.lingerx/evolution/calibration-log.jsonl`.
3. Run `evolution/ux/blind-judge.mjs calibrate` to compute exact agreement and
   Cohen's kappa against the automated judge.
4. If Cohen's kappa drops below `0.75` (`calibration_drift: true`), autonomous
   UX promotions pause automatically until you recalibrate the judge rubric in a
   standalone `Red` PR.

## 7. Operator Safety Overrides

- **Freeze non-critical autonomy immediately**: Pass `--main-ci-status red` to
  `evolution/intake/dispatch-planner.mjs`. All `Yellow` and non-P0 items are
  blocked with `blocked_reason: "red_main_circuit_breaker"`.
- **Force manual Canary rollback**: Run
  `node evolution/canary/self-upgrade.mjs rollback --state-file "$HOME/.lingerx/canary-state.json"`
  to revert cleanly to `last_known_good`.
- **Revise a protected evaluator safely**: Open a dedicated PR containing only
  the evaluator/policy change so feature PRs stay separated from metric
  definitions.
