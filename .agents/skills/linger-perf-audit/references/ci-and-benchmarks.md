# CI Pipeline, Cache Governance & Benchmarks Playbook

Use this reference when auditing `.github/workflows/**`, `.github/actions/**`, `Makefile`, `scripts/ci/**`, flaky tests, or adding Go/Vitest micro-benchmarks.

## 1. Measuring True CI Critical Paths

Never guess CI bottlenecks from a single PR run. Measure the last 10 green `main` runs and inspect per-job and per-step `p50`/`p95` durations:

```bash
# List recent green main runs for a workflow
gh run list --repo oldwinter/linger --workflow CI --branch main --status success --limit 10 \
  --json databaseId,headSha,createdAt,updatedAt

# Inspect per-job and per-step timings for a specific run
gh run view <run-id> --repo oldwinter/linger --json jobs \
  --jq '.jobs[] | {name, conclusion, startedAt, completedAt, steps: [.steps[] | {name, startedAt, completedAt}]}'
```

- **Avoid multi-attempt skew**: `run.updatedAt - run.createdAt` inflates wildly when a job is retried hours later. Always compute critical path from per-attempt `startedAt` and `completedAt` of the final attempt's jobs.
- **Prioritize critical-path wall clock**: Speeding up a 40s side job saves 0s wall clock if `check (teamhub)` or `check (web)` defines the 490s critical path.

## 2. Parallel Job Splitting & Required-Check Aggregators (`#422`, `#427`)

- **Pattern**: Split slow monolithic jobs into parallel shard/lane jobs (for example, static checks vs sharded Vitest tests, or Go lint vs race vs non-race packages), then fan into a lightweight `runs-on: ubuntu-slim` aggregator job carrying the **exact** required branch-protection check name (`check (web)`, `check (node-services)`, `check (computer-go)`, `check (teamhub)`).
- **Correctness requirement**: The aggregator job must run with `if: always()` and fail if any upstream shard's `needs.<job>.result` is not `success` (or `skipped` when intentionally gated by `changes`). Never silently swallow `cancelled` or `failure` results.
- **Skip redundant work on non-release paths**: Pass `--skip-precompress` on CI test builds when Brotli/Gzip precompression artifacts are not consumed, while keeping full asset budget checks intact.

## 3. GitHub Actions Cache Governance (`<8.5 GiB` Target)

GitHub Actions evicts caches aggressively once total repository cache size crosses **10 GiB**, triggering cold-build cascades across all concurrent PRs. Target a steady-state ceiling of **`<= 8.5 GiB`** (warn above `7.5 GiB`).

- **Strict restore-only on PRs, save-only on `main` push**:
  - Never use combined `actions/cache@v*` inside PR-triggered jobs or composite actions (every PR writes new multi-hundred-MiB entries that pollute the 10 GiB pool).
  - Split into `actions/cache/restore@v6` (always runs) and `actions/cache/save@v6` gated by `if: github.event_name == 'push' && github.ref == 'refs/heads/main'` (and `steps.<restore>.outputs.cache-hit != 'true'`).
- **Automated pruning**: Keep `scripts/ci/prune-actions-caches.mjs` running on `main` pushes to evict stale non-`main`, merged-branch, and obsolete tag caches while keeping latest `go-teamhub-*`, `go-computer-go-*`, and `pnpm` baselines.
- **Audit live cache footprint**:
  ```bash
  gh api repos/oldwinter/linger/actions/cache/usage
  gh cache list --repo oldwinter/linger --limit 100 --sort size_in_bytes --order desc
  ```

## 4. Go `GOCACHE` Flag Parity & Android Gradle Tuning

### Go `GOCACHE` Alignment (`#437`, `#438`)

- Go hashes build flags (`CGO_ENABLED`, `-trimpath`, `-tags`, toolchain version) into every `GOCACHE` action ID. One job omitting `-trimpath` misses the entire restored cache and recompiles hundreds of packages from scratch.
- **Rule**: Every `go test`, `go run`, and `go build` step inside jobs restoring `go-teamhub-*` or `go-computer-go-*` caches must pass `-trimpath` and align `CGO_ENABLED=0` for non-race builds/tests (`CGO_ENABLED=1 -race -trimpath` for race suites).
- Verify workflow parity with `scripts/ci/node-services-and-hygiene.test.ts` and `perf-scan.mjs --rules ci`.

### Android Gradle Speedups (`mobile-ci.yml`)

- Use `gradle/actions/setup-gradle@v4` with explicit cache read-only on PRs (`cache-read-only: ${{ github.ref != 'refs/heads/main' }}`).
- Keep the Gradle daemon warm across steps in the same job, use a deterministic fixed init-script path (avoid random temp paths that invalidate Gradle configuration cache), and parallelize debug vs release builds when runner capacity allows.

## 5. Non-Evolution Flake Triage Discipline

Never "fix" a flaky test by raising `sleep()` delays or adding retries.

1. **Fetch attempt-1 logs** before reruns overwrite context:
   ```bash
   gh api --allow-escape-sequences repos/oldwinter/linger/actions/jobs/<job-id>/logs > /tmp/job-attempt1.log
   ```
2. **Reproduce deterministically locally**:
   - Go: `CGO_ENABLED=1 go test -race -count=50 -failfast ./internal/<pkg> -run '^TestFlaky$'`
   - Vitest: `pnpm exec vitest run --retry=0 --repeat=20 <path/to/file.test.ts>`
3. **Fix root synchronization**: Replace wall-clock sleeps with condition channels, `Eventually` polling over state transitions, fake timers, isolated `mkdtemp` directories, and ephemeral `listen(0)` ports. Remove shared mutable globals and WaitGroup self-deadlocks.

## 6. Regression Benchmarks & Readiness Gates

### Writing Deterministic Benchmarks

- **Go (`*_test.go`)**:
  - Name `func Benchmark<Subject>(b *testing.B)`, call `b.ReportAllocs()`, initialize fixtures before `b.ResetTimer()`, make zero network calls, and assert invariants outside the timed loop.
  - Compare with `benchstat` across `-count=5` or `-count=10` samples.
- **Vitest (`*.bench.ts`)**:
  - Add targeted `bench()` suites for CPU-heavy transforms (`packages/document-model` reconciliation, `apps/web` markdown/message formatting, `packages/service-kit` regex/ledger operations).
  - Keep fixtures deterministic and self-contained so benchmarks execute cleanly in `<5s`.

### Repository Ratchet & Hygiene Gates

Every new or edited source file must pass the active repository gates:

- **Unified code-health & diff ratchets**: `node scripts/ratchets/run-ratchets.mjs` runs file-size (`<= 500` LOC for new production files under `apps/` and `packages/`, target `< 260` for skill scripts), runtime sync I/O, vague filenames, escape-hatch/store metrics, diff anti-slop guards (`scripts/ratchets/diff-guards.mjs`), and `perf-scan.mjs` in CI via `.github/workflows/code-ratchets.yml` (`Code Ratchets` on `ubuntu-slim`).
  - Passing `--base <ref>` scopes blocking failures to PR-touched files while reporting untouched `main` baseline drift as non-blocking `[WARN]` entries; omitting `--base` or passing `--strict-all` enforces the entire repo strictly. Use `--prune` to tighten baselines monotonically downward.
  - Legitimate `diff-guards.mjs` exceptions require a comment-only `// ratchet-ok: <reason>` annotation. Renaming a frozen monolith (`git mv`) requires updating its baseline key in the same PR, and editing an already-drifted file brings it into the PR-touched set so it must be brought back within cap.
- **Agent context budget**: Root `AGENTS.md`, nested `AGENTS.md`, `.agents/skills/*/SKILL.md` descriptions, and scoped `.claude/rules/*.md` stay within `scripts/ci/check-agent-context-budget.mjs`.
- **Root cleanliness**: Top-level entries and PR binary media additions pass `scripts/ci/check-root-cleanliness.mjs`.
- **Formatting, lint & English-only**: Zero Prettier/ESLint errors and zero CJK ideographs outside allowed locale/changelog/manual paths via `scripts/ci/check-changed-files.sh`.

```bash
node scripts/ratchets/run-ratchets.mjs --check --base origin/main
node scripts/ratchets/run-ratchets.mjs --check --strict-all
node scripts/ci/check-agent-context-budget.mjs
node scripts/ci/check-root-cleanliness.mjs
bash scripts/ci/check-changed-files.sh origin/main --worktree
```
