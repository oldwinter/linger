---
name: linger-perf-audit
description: Audit, optimize, and prevent performance, resource-leak, startup, bundle, database, and CI bottlenecks across oldwinter/linger with functionally lossless changes. Use before optimizing Go/PostgreSQL, Local Daemon, Node Services, Voice Runtime, Web, Desktop, Mobile, or GitHub Actions workflows, when triaging slow CI runs or flaky tests, or before merging high-risk hot-path PRs.
---

# Linger Performance Audit & Optimization

Run from the repository root (`oldwinter/linger`, with `pnpm install` completed). Every performance change must be driven by baseline measurements and source evidence, remain functionally lossless, and lock in an automated regression guard before merging.

## Quick Start

Run the zero-dependency deterministic static scanner before manual profiling:

```bash
# Scan only files changed since origin/main (<250ms)
node .agents/skills/linger-perf-audit/scripts/perf-scan.mjs --base origin/main

# Machine-readable JSON report across the entire repository (<2.5s)
node .agents/skills/linger-perf-audit/scripts/perf-scan.mjs --json

# Inspect registered rules and filter by domain (go, postgres, node-desktop, web, ci)
node .agents/skills/linger-perf-audit/scripts/perf-scan.mjs --list-rules
node .agents/skills/linger-perf-audit/scripts/perf-scan.mjs --rules go,postgres --severity warn
```

Inline suppressions require a concrete rationale on the same or immediately preceding line:

- JS/TS/Go: `// perf-scan-ignore: <rule-id> (<reason>)`
- SQL: `-- perf-scan-ignore: <rule-id> (<reason>)`
- YAML/Makefile: `# perf-scan-ignore: <rule-id> (<reason>)`

## Five-Step Workflow

### 1. Measure (Baseline Evidence)

- Run `perf-scan.mjs --base origin/main` first to catch known static anti-patterns immediately.
- Capture a reproducible before-measurement matched to the subsystem:
  - **Go / PostgreSQL**: `go test -bench=. -benchmem -count=5`, `go tool pprof`, or isolated PostgreSQL 17 `EXPLAIN (ANALYZE, BUFFERS)`.
  - **Daemon / Node / Voice / CLI**: RSS, open FDs, goroutine/handle counts, event-loop lag, or CLI bundle size (`apps/teamhub-cli/dist/teamhub.js`).
  - **Web / Desktop**: `pnpm --filter @linger/web run build:assets`, render counts, cold-start wall clock, or IPC frequency.
  - **CI**: `gh run list` + per-job/step `p50`/`p95` across the last 10 green `main` runs, and GitHub Actions cache footprint.
- Never apply unmeasured micro-optimizations or speculative rewrites.

### 2. Locate (Root Cause & Lossless Grade)

- Open only the matching domain playbook from the **References Index** below.
- Verify the bottleneck directly in source and rule out deliberate protective trade-offs (for example, partial indexes protecting rate-limit queries against flood skew).
- Assign every proposed change a **Lossless Grade** before editing:

| Grade  | Meaning                                                                                                                                                               | Merge Bar                                                                                     |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| **L0** | Strictly lossless: identical external semantics, ordering, error contracts, durability, and security boundaries.                                                      | Default bar; prove with existing + targeted tests and before/after metrics.                   |
| **L1** | Functionally lossless with an explicit operational guardrail (for example, bounding an uncapped stream read, adding a write deadline, or pausing hidden-tab polling). | Verify normal and boundary behavior under unit/race tests; document the cap or timeout.       |
| **L2** | Controlled scope or freshness trade-off (for example, changing retention windows, debounce intervals, or cache TTLs).                                                 | Requires explicit justification, user-impact review, and opt-out/rollback path before coding. |

### 3. Lossless Fix (Minimal & Compatible)

- Keep changes surgical and isolated to the measured bottleneck.
- Preserve wire, API, migration, and client/server backward compatibility per `AGENTS.md`.
- Never weaken correctness, durability, authorization, or `-race` coverage to improve throughput.
- Never edit historical SQL migrations; add forward-only migrations (`max + 1`).

### 4. Prove (Delta & Correctness)

- Re-run the exact baseline measurement command under the same conditions and report concrete before/after deltas (wall-clock `p50`/`p95`, SQL query count/ms, `allocs/op`, chunk count/Brotli kB, MiB freed).
- Run affected verification gates (`go test -race -count=20`, isolated Postgres 17 migration/query tests, `make check-web-build`, `make check BASE=origin/main`).

### 5. Prevent (Guardrails & Playbooks)

- Lock the fix in automation: add or refine a rule in [perf-scan.mjs](scripts/perf-scan.mjs), `.golangci.yml`, `apps/web/build-assets.mjs`, or architecture/conventions tests.
- Add a deterministic regression unit test or micro-benchmark (`func Benchmark*` / Vitest `bench()`).
- Record newly discovered durable patterns in the matching file under `references/`.

## Safety Boundaries

- **Target repository only**: Work in an isolated git worktree of `oldwinter/linger`. Never push to upstream `simplexai-labs/linger`.
- **Host isolation**: Never read, mutate, or restart host LingerX instances, default ports, `~/.lingerx`, `~/LingerX`, `~/.linger`, `~/.simplexai`, `~/.herdr`, or `.linger-runtime/`.
- **Immutable & excluded paths**: Never inspect or modify `evolution/**` or published `skills/builtin/*/*/**` versions. `perf-scan.mjs` hard-skips both paths even when passed explicitly.
- **Dependencies**: Install workspace packages with `pnpm install --frozen-lockfile --prefer-offline` inside the worktree; never symlink `node_modules` across worktrees.

## References Index

Load only the playbook covering the files you are auditing:

- [go-backend-and-postgres.md](references/go-backend-and-postgres.md) — TeamHub, Relay, Companion Cloud, PostgreSQL 17 indexes/queries, River decoupling, SSE backpressure, `pprof`, and `EXPLAIN (ANALYZE, BUFFERS)`.
- [daemon-and-node-runtime.md](references/daemon-and-node-runtime.md) — Local Computer Daemon, Node Services, Voice Runtime, TeamHub CLI, Chrome Extension, Document Model (`Y.Doc`), ReDoS hygiene, and TLA+ cross-checks.
- [web-desktop-and-bundles.md](references/web-desktop-and-bundles.md) — Vite/Rolldown `manualChunks` budgets, `React.memo` streaming stability, polling discipline, Electron main-process lifecycle/cold-start, and Mobile Go/Android/iOS rules.
- [ci-and-benchmarks.md](references/ci-and-benchmarks.md) — `gh run` critical-path timing, parallel CI splitting + `ubuntu-slim` aggregators, Actions `<8.5 GiB` cache governance, `GOCACHE` flag parity, Gradle tuning, flake triage, and Go/Vitest benchmarks.

## Verification Checklist

- [ ] Baseline metric captured before edits; post-fix delta reproduced with the identical command.
- [ ] Lossless Grade (`L0`/`L1`/`L2`) assigned and justified with zero functional or security regressions.
- [ ] `node .agents/skills/linger-perf-audit/scripts/perf-scan.mjs --base origin/main` reports zero new `error` findings.
- [ ] `node scripts/ci/readiness-gates.mjs all` and `bash scripts/ci/check-changed-files.sh origin/main --worktree` pass cleanly.
- [ ] Affected `make check BASE=origin/main` targets pass (including `go test -race` for Go and `make check-web-build` for Web).
- [ ] Isolated worktree and temporary databases cleaned up; host LingerX state and `evolution/**` untouched.
