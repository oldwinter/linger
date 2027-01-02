# Testing & Anti-Slop Verification Discipline

Tests exist to catch real product regressions deterministically, not to inflate file counts or mirror implementation details. Follow these rules alongside `docs/agent-verification.md`.

## The 5-Question Anti-Slop Test Gate

Before adding or keeping any test case, verify all five:

1. **Real defect**: Can you name the concrete production bug that would make this test fail? Delete tautologies and redundant coverage that only restates the implementation.
2. **Observable contract**: Does it assert user-visible output, HTTP/wire envelopes, persisted state, or returned errors—never private helper call order, Tailwind/CSS class lists (`toHaveClass`), or weak existence checks (`toBeDefined`, `toBeTruthy`)?
3. **Minimal mocking**: Does it run real collaborators, schemas, and stores? Avoid piling up `vi.mock()` stubs (`>= 5` mocks in a single test file usually signals a missing seam or a test proving only its own mocks).
4. **Deterministic time & isolation**: Does it avoid real-time sleeps, fixed ports, shared temp paths, and host profile state?
5. **Focused scope**: Does it live beside its owning module as a compact, readable regression rather than appending to a multi-thousand-line kitchen-sink test file?

## Prove It Against the Real Artifact

- Reproduce first with the smallest failing example, fix the owning module, and verify against the real runtime, handler, database, or rendered UI—never rely on "it compiles" or a passing mock alone.
- Run focused tests during iteration (`pnpm vitest run <file> --maxWorkers=2`, `go test -race -count=1 ./internal/<pkg>`), then affected checks from `make check BASE=<target-ref>` and `make check-repository-gate BASE=<target-ref>`.
- Use `pnpm verify:quick` after each edit cycle and `pnpm verify:layer <name>` for targeted reruns; run `pnpm verify:full` before handoff when runtime code changes.
- Never weaken assertions, add blind retries, or modify `scripts/verification/accepted-cases.json` or `scripts/verification/playwright-cases.json` without maintainer confirmation showing old and new observable outcomes.

## Fake Clocks & Condition Synchronization

- **TypeScript / Vitest**: Use `vi.useFakeTimers()` with `vi.advanceTimersByTimeAsync(...)` or explicit Promise/event gates. Never introduce wall-clock `setTimeout`, `sleep`, or Playwright `waitForTimeout` delays in new or modified tests.
- **Go**: Synchronize goroutines with channels, `context.Context`, or bounded condition helpers instead of `time.Sleep`. Re-run concurrency fixes with `-race -count=20` (or `-count=50` when triaging flakes).
- **Isolation**: Every process test must allocate a private `mkdtemp` directory and ephemeral `listen(0)` port, and must never mutate global Git config or shared caches (`scripts/AGENTS.md`).

## Operation-Count Performance Contracts

Wall-clock `< N ms` assertions flake on busy CI runners and shared developer hosts. Prefer deterministic **operation-count contracts** for unit and integration tests:

- **Database**: Assert maximum SQL query count and index/query-plan invariants (`EXPLAIN (ANALYZE, BUFFERS)`) rather than wall-clock milliseconds.
- **Frontend**: Assert maximum React render count, zero duplicate network fetches, and Brotli bundle budgets (`apps/web/build-assets.mjs`) rather than frame timing.
- **Backend / Desktop**: Assert bounded IPC/filesystem call counts, memory/FD ceilings, and Go allocation counts (`b.ReportAllocs()`).
- Reserve wall-clock measurements for dedicated repeated benchmarks (`go test -bench=. -benchmem -count=5` with `benchstat`, or isolated Vitest `bench()` suites).

## Background Zero-Focus & Local Concurrency

- **Never steal focus or mutate host state**: Desktop and browser verification must never pop windows into the foreground or touch `~/.lingerx`, `~/LingerX`, `~/.linger`, `~/.simplexai`, or default host ports. Use `LINGER_NO_FOCUS=1`, headless browsers, and isolated temp `HOME` / `LINGER_DESKTOP_USER_DATA` directories.
- **Respect shared-host limits**: Cap local Vitest parallelism (`--maxWorkers=2`) when multiple coding agents share one machine, and avoid unnecessary full-repository builds or test sweeps when focused checks cover the diff.
