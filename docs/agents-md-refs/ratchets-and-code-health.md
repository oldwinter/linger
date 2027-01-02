# One-Way Ratchets & Code Health

LingerX uses **one-way mechanical ratchets** to stop entropy from growing without forcing disruptive rewrites of untouched legacy code.

## Core Philosophy

1. **Freeze legacy debt, block new debt**: Existing violations are recorded in checked-in JSON baselines so unrelated PRs stay unblocked, while any newly introduced violation fails immediately.
2. **Monotonic downward-only**: Baselines may shrink or drop entries, never grow silently. Raising a baseline limit requires an explicit, reviewed override and written architectural justification.
3. **Fast, deterministic, zero-drama**: Ratchets run in seconds with pure Node.js built-ins so both local preflight and lightweight CI runners enforce the exact same rules.

## Active Ratchets & Hygiene Gates

| Gate / Tool                                                                           | What It Enforces                                                                                                                                                                                                                                                                   | Command                                                                             |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Unified code-health & diff ratchets (`scripts/ratchets/run-ratchets.mjs`)             | Orchestrates file-size, sync-IO, vague-name, code-health, diff anti-slop (`scripts/ratchets/diff-guards.mjs`), and `perf-scan.mjs` checks on GitHub-hosted `ubuntu-slim` (`.github/workflows/code-ratchets.yml`, check name `Code Ratchets`).                                      | `node scripts/ratchets/run-ratchets.mjs --check --base oldwinter/main`              |
| Production file-size ratchet (`scripts/file-size-ratchet.mjs`)                        | Caps new production `.go`/`.ts`/`.tsx` files under `apps/` and `packages/` at 500 LOC and bounds legacy monoliths (`scripts/file-size-ratchet-baseline.json`, `+50` margin).                                                                                                       | `node scripts/file-size-ratchet.mjs --check`                                        |
| Static performance scanner (`.agents/skills/linger-perf-audit/scripts/perf-scan.mjs`) | Diff-scoped (`<250ms`) scanner for unbounded Go reads, `time.Tick`, loop `time.After`, timeout-less HTTP clients, tx external I/O, SQL index/FK regressions, hot sync I/O, unbounded base64 regexes, `fs.watch` leaks, heavy Web imports, unthrottled polling, and CI cache drift. | `node .agents/skills/linger-perf-audit/scripts/perf-scan.mjs --base oldwinter/main` |
| Agent context budget (`scripts/ci/check-agent-context-budget.mjs`)                    | Keeps root `AGENTS.md <= 3,200 B`, `CLAUDE.md` as `@AGENTS.md`, nested `AGENTS.md` bounded, `.agents/skills/*/SKILL.md` descriptions budgeted, and `.claude/rules/*.md` path-scoped.                                                                                               | `node scripts/ci/check-agent-context-budget.mjs`                                    |
| Root cleanliness & PR media guard (`scripts/ci/check-root-cleanliness.mjs`)           | Enforces the top-level `ALLOWED_ROOT_ENTRIES` allowlist and blocks newly committed binary media under `docs/evidence/` or `docs/pr-assets/`.                                                                                                                                       | `node scripts/ci/check-root-cleanliness.mjs`                                        |
| Doc links & backtick path drift (`scripts/check-doc-links.mjs`)                       | Validates Markdown links across all tracked docs and inline backtick repo paths across `AGENTS.md`, `.claude/rules/*.md`, `docs/architecture/**/*.md`, `docs/agents-md-refs/*.md`, and `.agents/skills/*/{SKILL.md,references/*.md}`.                                              | `node scripts/check-doc-links.mjs`                                                  |
| Evolution scorecard ratchet (`evolution/ratchet-cli.mjs`)                             | Enforces hard invariants (CI green, 0 TLA+ violations, 0 critical a11y issues, Web Brotli budget) and 4-pillar keep/hold/revert decisions (`evolution/policy.json`).                                                                                                               | `node evolution/ratchet-cli.mjs --baseline <base> --candidate <cand>`               |

## Unified Code-Health & Diff Ratchets (`scripts/ratchets/run-ratchets.mjs`)

`node scripts/ratchets/run-ratchets.mjs` runs all one-way ratchets in a single pass and powers the `Code Ratchets` workflow (`.github/workflows/code-ratchets.yml` on `ubuntu-slim`):

- **Runtime sync I/O ratchet (`scripts/ratchets/sync-io-ratchet.mjs`)**: Freezes existing synchronous filesystem/process calls (`scripts/ratchets/sync-io-baseline.json`) and blocks new `execFileSync`/`spawnSync`/`execSync` calls in `apps/desktop/src/main` and `apps/node-services/src`.
- **Vague filename ratchet (`scripts/ratchets/vague-names-ratchet.mjs`)**: Freezes existing `*utils*`/`*helpers*`/`*misc*`/`*common*` production files (`scripts/ratchets/vague-names-baseline.json`, exempting the product module `apps/web/src/features/helpers`) and blocks new catch-all filenames.
- **Escape-hatch & store-subscription ratchet (`scripts/ratchets/code-health-ratchet.mjs`)**: Freezes `eslint-disable`, Go `//nolint`, `as any`/`: any`, `@ts-ignore`/`@ts-expect-error`, unfiltered zero-arg `useXxxStore()` calls, and `dangerouslySetInnerHTML` (`scripts/ratchets/code-health-baseline.json`).
- **Diff-only anti-slop guards (`scripts/ratchets/diff-guards.mjs`)**: Inspects `--base <ref>..HEAD` (with `-M` rename detection) to block newly added oversized functions (`> 120 LOC`) and newly added anti-slop test patterns (real sleeps without fake timers, Go `time.Sleep`, `>= 5` `vi.mock()` stubs, wall-clock `< N ms` assertions).

### PR-Scoped `--base` Mode, `--strict-all`, & Escape Hatches

- **PR-scoped mode (`--base <ref>`)**: Computes PR-touched files via fail-closed `git diff -M` (invalid refs exit 1). Violations in PR-touched files fail with exit 1; untouched baseline drift from concurrent `main` merges emits non-blocking `[WARN]` entries in stdout, `--json`, and `$GITHUB_STEP_SUMMARY` (live ratchet tests mirror this scope automatically when `GITHUB_BASE_REF` is set in PR CI).
- **Strict full-repo mode**: Omitting `--base` or passing `--strict-all` enforces every baseline strictly across the entire repository (exit 1 on any drift).
- **Operational notes**: Renaming a frozen monolith (`git mv`) requires renaming its key in the baseline JSON in the same PR (otherwise the new path counts as a new `> 500` LOC file). Touching an already-drifted file places it in the PR-touched set, so the PR must bring that file back within its limit.
- **Inline escape hatches**: Legitimate `scripts/ratchets/diff-guards.mjs` exceptions use a comment-only `// ratchet-ok: <reason>` marker (non-placeholder technical reason required); `perf-scan.mjs` exceptions use `// perf-scan-ignore: <rule-id> (<reason>)` on the same or immediately preceding line.

## `--prune` Tightening Discipline

- Whenever a refactor shrinks a baselined file below its frozen count, splits a monolith under the ceiling, deletes a baselined file, or removes a legacy suppression, tighten the baselines in the same PR (or a dedicated housekeeping PR).
- Run `node scripts/ratchets/run-ratchets.mjs --prune` to tighten all four baselines downward together (or `node scripts/file-size-ratchet.mjs --prune` / `--update` for file sizes alone). `--prune` only lowers or removes entries and refuses baseline increases.
