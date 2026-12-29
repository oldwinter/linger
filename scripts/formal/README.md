# Formal verification gate

Run the repository-owned gate with `pnpm formal:check`.
Run the full non-vacuity mutation suite across all TLC models with
`node scripts/formal/formal-gate.mjs --mutate`.
Run real-code trace-replay conformance (`crosscheck`) across all
TLC models with `node scripts/formal/formal-gate.mjs --crosscheck`.

## Architecture

The gate runs two layers with bounded parallelism (`Math.min(3, os.availableParallelism())`):

1. **Shared strict TLC runner** ([tlc-rules.mjs](./tlc-rules.mjs) + [tlc-runner.mjs](./tlc-runner.mjs)):
   - Thin skill entrypoints under `.agents/skills/document-durability/scripts/check.mjs`,
     `.agents/skills/runner-operation-lifecycle/scripts/check.mjs`, and
     `.agents/skills/run-communication-safety/scripts/check.mjs` delegate to
     `tlc-runner.mjs` with pinned TLC v1.7.4 (`tla2tools.jar`, SHA-256 verified,
     cached under `~/.cache/linger-formal-verification/`) and a private
     `java.io.tmpdir` per invocation.
   - Runs a **single-pass combined BFS** per model (`CHECK_DEADLOCK TRUE` plus
     every `INVARIANT` and `PROPERTY` in `.cfg`, with `-coverage 0`). If a
     counterexample occurs, the runner automatically falls back to per-check
     isolation runs so every violated check prints its own `FAIL` and compact
     state-diff trace.
   - **Fail-closed 4-way verdicts** (`PASS` | `COUNTEREXAMPLE` | `UNCHECKED` | `ERROR`):
     `PASS` (exit `0`) requires a valid `.cfg` (no unclosed comments/strings,
     no leading garbage, no invalid/duplicate `CHECK_DEADLOCK`), the exact TLC
     completion line, parsed state counts with `distinct >= 1` and
     `leftOnQueue === 0`, exit code `0`, zero hard error lines or SANY parse
     errors, no simulation (`-simulate`) or depth-first (`-dfid`) modes, no
     symmetry/constraint liveness soundness gaps, and a non-empty config.
     `COUNTEREXAMPLE` runs per-check isolation and exits `1`; `UNCHECKED` and
     `ERROR` fail closed with exit `2`.
   - **Action-reachability & pinned inventory gate**: parses TLC `-coverage 0`
     top-level action hit counts, rejects count-less or malformed action
     headers, enforces an exact match against each model's pinned
     `expectedActions` array in [formal-gate.manifest.json](./formal-gate.manifest.json),
     and fails closed if any unlisted top-level action has `0` transition hits
     (top-level action reachability only; sub-expression branch coverage inside
     actions is audited separately via [ATTACKING_RUBRIC.md](./ATTACKING_RUBRIC.md)).
   - **Declarative non-vacuity mutations** (`mutations.json`): supports
     `--counterexample` (default counterexample check) and `--mutate` (runs all
     mutations in isolated temp copies and requires each to produce
     `COUNTEREXAMPLE` on its exact expected violation). Default
     `pnpm formal:check` also runs the fast `document-durability` and
     `run-communication-safety` mutation suites.
   - **Real-code trace-replay `crosscheck`** ([crosscheck-runner.mjs](./crosscheck-runner.mjs)):
     invoked via `node scripts/formal/formal-gate.mjs --crosscheck` (or per-skill
     `.agents/skills/<model>/crosscheck/replay.mjs`). Drives dedicated Vitest
     recorders (`LINGER_FORMAL_CROSSCHECK_DIR=<tmp>`) and Go `-tags formal_trace`
     recorders (`RUN_COMM_FORMAL_TRACE_DIR=<tmp>`) so default unit tests remain
     fast and Java-free, generates temporary `TraceData.tla` and
     `MCTrace.cfg` in isolated `mkdtemp` workspaces without mutating tracked
     `.tla` files, and replays every JSONL trace through TLC v1.7.4 using
     fail-closed verdict inversion (`COUNTEREXAMPLE` strictly on
     `TraceUnfinished` -> `AGREES`; exhaustive `PASS` with `leftOnQueue === 0`
     -> `DISAGREES`, exit `1`; `UNCHECKED`/`ERROR`/wrong-check violation ->
     `ERROR`, exit `2`). Each model manifest enforces `minTraces >= 30`,
     includes built-in anti-vacuity negative probes that must return
     `DISAGREES` while their untampered prefixes (`untamperedPrefixSteps` or
     `steps[0..-2]`) must return `AGREES`, and optionally enforces fail-closed
     `requiredActions` and `minDistinctActionsCovered` coverage across
     agreeing real traces.
2. **TLA-ts models**: Five repo-owned TLA-ts models cover host pressure
   cooldown and progress, T029 cooldown recovery, tenant library drops, and
   retry dismissal using `-noTE`, `-frame`, seed `20261219`, and fingerprint
   polynomial `29`.

## Review Rubric & Attribution

- Use [ATTACKING_RUBRIC.md](./ATTACKING_RUBRIC.md) for self-audits and blind
  reviews of formal specs and diffs.
- See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for MIT / Apache-2.0
  methodology provenance and out-of-process verifier notices.

## Manifest & Reports

The manifest ([formal-gate.manifest.json](./formal-gate.manifest.json)) pins
TLC `1.7.4` and TLA-ts `0.0.22`. The root workspace explicitly allows this exact
TLA-ts release through the existing minimum-release-age exception because the
formal gate depends on the current model-checker release.

Output includes checker versions, seeds, distinct and generated state counts,
queue emptiness (`left=0`), action coverage, mutation results, and a
backward-compatible `FORMAL_GATE_REPORT` JSON line. Set
`FORMAL_GATE_REPORT=path/to/report.json` or pass `--report path/to/report.json`
to retain the report as a CI artifact.
