# One-Way Ratchets & Code Health

LingerX uses **one-way mechanical ratchets** to stop entropy from growing without forcing disruptive rewrites of untouched legacy code.

## Core Philosophy

1. **Freeze legacy debt, block new debt**: Existing violations are recorded in checked-in JSON baselines so unrelated PRs stay unblocked, while any newly introduced violation fails immediately.
2. **Monotonic downward-only**: Baselines may shrink or drop entries, never grow silently. Raising a baseline limit requires an explicit, reviewed override and written architectural justification.
3. **Fast, deterministic, zero-drama**: Ratchets run in seconds with pure Node.js built-ins so both local preflight and lightweight CI runners enforce the exact same rules.

## Active Ratchets & Hygiene Gates

| Gate / Tool                                                                           | What It Enforces                                                                                                                                                                                                                                                                   | Command                                                                             |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Production file-size ratchet (`scripts/file-size-ratchet.mjs`)                        | Caps new production `.go`/`.ts`/`.tsx` files under `apps/` and `packages/` at 1,000 LOC and bounds legacy monoliths (`scripts/file-size-ratchet-baseline.json`, `+50` margin).                                                                                                     | `node scripts/file-size-ratchet.mjs --check`                                        |
| Static performance scanner (`.agents/skills/linger-perf-audit/scripts/perf-scan.mjs`) | Diff-scoped (`<250ms`) scanner for unbounded Go reads, `time.Tick`, loop `time.After`, timeout-less HTTP clients, tx external I/O, SQL index/FK regressions, hot sync I/O, unbounded base64 regexes, `fs.watch` leaks, heavy Web imports, unthrottled polling, and CI cache drift. | `node .agents/skills/linger-perf-audit/scripts/perf-scan.mjs --base oldwinter/main` |
| Agent context budget (`scripts/ci/check-agent-context-budget.mjs`)                    | Keeps root `AGENTS.md <= 3,200 B`, `CLAUDE.md` as `@AGENTS.md`, nested `AGENTS.md` bounded, `.agents/skills/*/SKILL.md` descriptions budgeted, and `.claude/rules/*.md` path-scoped.                                                                                               | `node scripts/ci/check-agent-context-budget.mjs`                                    |
| Root cleanliness & PR media guard (`scripts/ci/check-root-cleanliness.mjs`)           | Enforces the top-level `ALLOWED_ROOT_ENTRIES` allowlist and blocks newly committed binary media under `docs/evidence/` or `docs/pr-assets/`.                                                                                                                                       | `node scripts/ci/check-root-cleanliness.mjs`                                        |
| Doc links & backtick path drift (`scripts/check-doc-links.mjs`)                       | Validates Markdown links across all tracked docs and inline backtick repo paths across `AGENTS.md`, `.claude/rules/*.md`, `docs/architecture/**/*.md`, `docs/agents-md-refs/*.md`, and `.agents/skills/*/{SKILL.md,references/*.md}`.                                              | `node scripts/check-doc-links.mjs`                                                  |
| Evolution scorecard ratchet (`evolution/ratchet-cli.mjs`)                             | Enforces hard invariants (CI green, 0 TLA+ violations, 0 critical a11y issues, Web Brotli budget) and 4-pillar keep/hold/revert decisions (`evolution/policy.json`).                                                                                                               | `node evolution/ratchet-cli.mjs --baseline <base> --candidate <cand>`               |

## Planned Unified Ratchets (`scripts/ratchets/<name>.mjs`)

Upcoming Wave 2 code-health ratchets extend the same monotonic baseline pattern without touching legacy behavior:

- **Runtime sync I/O ratchet**: Freeze existing synchronous filesystem/process calls in runtime code and block new `execFileSync`/`spawnSync` calls in `apps/desktop/src/main` and `apps/node-services/src`.
- **Vague filename ratchet**: Freeze existing `*utils*`/`*helpers*`/`*misc*`/`*common*` production files (exempting the product module `apps/web/src/features/helpers`) and block new catch-all filenames.
- **Escape-hatch & store-subscription ratchet**: Freeze `eslint-disable`, Go `//nolint`, `as any`, `@ts-ignore`/`@ts-expect-error`, unfiltered zero-arg `useXxxStore()` calls, and `dangerouslySetInnerHTML`.
- **Diff-only anti-slop guards**: Block newly added oversized functions (`> 120 LOC`) and newly added anti-slop test patterns (real sleeps without fake timers, `>= 5` `vi.mock()` stubs, wall-clock `< N ms` assertions).

## `--prune` Tightening Discipline

- Whenever a refactor shrinks a baselined file below its frozen count, splits a monolith under the ceiling, deletes a baselined file, or removes a legacy suppression, tighten the baseline in the same PR (or a dedicated housekeeping PR).
- For the file-size ratchet today, run `node scripts/file-size-ratchet.mjs --update` (monotonic downward-only by default; it refuses increases). Unified ratchets under `scripts/ratchets/<name>.mjs` will expose a single `--prune` flag covering all baselines together.
- Inline `perf-scan.mjs` suppressions (`// perf-scan-ignore: <rule-id> (<reason>)`) must cite a concrete technical reason on the same or immediately preceding line; empty or generic reasons are rejected.
