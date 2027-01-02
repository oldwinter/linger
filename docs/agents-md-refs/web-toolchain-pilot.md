# Web Toolchain Pilot: Oxlint, ast-grep, and Knip on `apps/web`

This pilot evaluates three native/fast static-analysis tools — **Oxlint**, **ast-grep**, and **Knip** — side by side with the existing sharded ESLint baseline (`scripts/lint-web.mjs` + `eslint.config.mjs`) on `apps/web`. All pilot configurations live under `scripts/toolchain-pilot/`, run non-destructively in parallel with ESLint, and never modify `apps/web/src/`.

## Why This Pilot Exists

`apps/web` now contains **4,733** JS/TS/TSX source files under `apps/web/src` (**4,766** total lintable files across `scripts/lint-web.mjs` default targets). Because `eslint.config.mjs` enables `@typescript-eslint` `projectService: true`, a single ESLint process exceeds Node's default 4 GiB heap. The repository therefore maintains a 1,527-line shard orchestrator (`scripts/lint-web.mjs`) with `--max-old-space-size=6144`. Even at minimum concurrency (`WEB_LINT_CONCURRENCY=1`), a single ESLint shard peaks above **5.1 GiB RSS** — almost **2x** the **2,816 MiB** cgroup memory limit of the 185 self-hosted CI runners.

## Reproducible Commands

Run the pilot runner or rule test suite from the repository root:

```sh
# Benchmark all 3 pilot tools (2 runs each, wall-clock + kernel peak RSS)
node scripts/toolchain-pilot/run-web-pilot.mjs --tool all --benchmark --runs 2

# Same command via workspace script
pnpm --filter @linger/web run pilot:toolchain -- --tool all --benchmark --runs 2

# Optional side-by-side ESLint baseline using the exact same measurement harness
node scripts/toolchain-pilot/run-web-pilot.mjs --tool eslint --eslint-concurrency 1 --benchmark --runs 2 --json

# Run all ast-grep valid/invalid rule tests (100% deterministic)
pnpm --filter @linger/web exec ast-grep test -c ../../scripts/toolchain-pilot/sgconfig.yml
```

## Hardware, Environment, and Measurement Methodology

- **Host**: `win32/x64` (Windows 11 26200), AMD Ryzen 5 7500F 6-Core Processor (12 logical CPUs), 31.7 GiB physical RAM.
- **Runtime & pinned versions**: Node `v26.15.1`, pnpm `11.7.0`, `oxlint@1.99.0`, `@ast-grep/cli@0.51.4`, `knip@6.58.0`, `eslint@10.5.0`, `typescript-eslint@8.62.0`.
- **Memory & timing collection (`scripts/toolchain-pilot/process-metrics.mjs`)**:
  - **Windows**: Runs each tool in a fresh Win32 Job Object via `System.Diagnostics.Process` (`CreateNoWindow = true`). A `Stopwatch` brackets only `Process.Start()` through `WaitForExit()`, excluding PowerShell startup overhead. Peak physical RSS combines kernel `GetProcessMemoryInfo` (`PeakWorkingSetSize`) with a 40 ms `WorkingSet64` poll across every PID in `JobObjectBasicProcessIdList` (essential for multi-process tools like `scripts/lint-web.mjs`, whose parent coordinator uses only ~50 MiB while child ESLint shards use >5 GiB). `PeakJobMemoryUsed` records kernel-exact peak virtual commit across the job tree.
  - **Linux / macOS**: Uses `/usr/bin/time -o <file> -f %M` (Linux) or `/usr/bin/time -l` (macOS) for kernel `wait4` `ru_maxrss`. **Known limitation**: `wait4` `ru_maxrss` reports the single largest child process's peak RSS, not the concurrent sum across simultaneous worker processes.
  - **Windows commit caveat for Knip**: On Windows, `PeakJobMemoryUsed` reports ~6.7 GiB virtual commit reservation for Knip's Node/oxc-parser runtime, whereas kernel `PeakWorkingSetSize` (`570.5–600.4 MiB`) and Knip's built-in `--memory` profiler (`216.2 MiB` peak V8 `heapUsed`, `553.8 MiB` peak `rss`) confirm physical resident memory stays below 601 MiB. Linux cgroups v2 (`memory.current`) account resident anonymous pages and page cache, not untouched virtual reservations.
- **Work verification**: Every tool's scanned file count is recorded directly from tool output (`oxlint --format json` `number_of_files`) or deterministic target-tree walks (`planShards` for ESLint, matching source extensions for `ast-grep` and `knip`), proving full `apps/web` traversal rather than empty/cached no-ops.

## Benchmark Comparison: ESLint Baseline vs Pilot Toolchain

All runs below executed uncached against the full `apps/web` tree on the same host (shared workstation; Oxlint threads capped at `--threads=2`, ESLint concurrency capped at `WEB_LINT_CONCURRENCY=1` so a single shard's minimum memory floor is measured without swap distortion).

| Tool & Configuration                                                                                                           |                     Scanned Files | Wall-Clock Median (Per-Run Values)                                                                                                                                     | Peak Tree RSS Median (Max)                                        |  Speedup vs ESLint | RSS Reduction vs ESLint | Fits 2,816 MiB Runner?      |
| ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | -----------------: | ----------------------: | --------------------------- |
| **ESLint baseline** (`scripts/lint-web.mjs --max-warnings=0`, 6 shards, `WEB_LINT_CONCURRENCY=1`, `--max-old-space-size=6144`) |                             4,766 | **591.1 s** (`598.2 s`, `584.1 s`; 2 runs)                                                                                                                             | **5,143.3 MiB** (max `5,158.6 MiB`)                               |               1.0x |                    1.0x | **No** (183% of limit)      |
| **Oxlint 1.99.0** (`scripts/toolchain-pilot/web-oxlint.json`, `--threads=2`, 210 rules)                                        |                             4,733 | **6.95 s** warm (`7.44 s`, `6.46 s`); **8.75 s** prior 2-run (`10.70 s`, `6.81 s`); cold-host 3-run median `15.28 s` (`76.96 s` cold-I/O outlier, `15.28 s`, `9.91 s`) | **503.9 MiB** warm / **514.6 MiB** prior (max `518.8 MiB`)        | **68x–85x** (warm) |         **10.0x–10.2x** | **Yes** (~18% of limit)     |
| **ast-grep 0.51.4** (`scripts/toolchain-pilot/sgconfig.yml`, 4 structural rules / 7 TS+TSX docs)                               |             4,750 (`src` + `e2e`) | **2.12 s** (`2.12 s`, `2.11 s`) / **2.39 s** (`2.33 s`, `2.44 s`); cold-host 3-run median `4.16 s` (`3.98–4.69 s`)                                                     | **66.3–68.8 MiB** (max `71.0 MiB`)                                |      **248x–279x** |             **75x–78x** | **Yes** (~2.4% of limit)    |
| **Knip 6.58.0** (`scripts/toolchain-pilot/web-knip.json`, Vite + Vitest + CSS graph)                                           | 4,783 (`src` + `e2e` + `scripts`) | **7.13 s** (`7.42 s`, `6.83 s`) / **8.00 s** (`7.29 s`, `8.71 s`); cold-host 3-run median `10.41 s` (`10.39–13.82 s`)                                                  | **570.5–597.4 MiB** (max `600.4 MiB`; `--memory` RSS `553.8 MiB`) |        **74x–83x** |           **8.6x–9.0x** | **Yes** (~21% of limit)     |
| **Combined 3 pilot tools (sequential)**                                                                                        |                   Full `apps/web` | **16.2–17.3 s** warm combined                                                                                                                                          | **~600 MiB** peak concurrent RSS                                  |        **34x–36x** |                **8.6x** | **Yes** (>2.2 GiB headroom) |

### What Limits Each Tool

- **ESLint baseline**: Bound by single-threaded TypeScript `projectService: true` program construction and type-checker graph retention across 6 separate child processes (~800 files per shard). Even with 6-way sharding, peak heap + AST/checker memory per shard crosses 5.1 GiB RSS.
- **Oxlint**: Bound by cold NTFS file reads on first sweep (Windows Defender / cold page cache caused a 77 s Run 1 outlier on a busy workstation) and drops to 6.5–9.9 s once the file cache is warm, with flat ~505 MiB RSS across 4,733 files.
- **ast-grep**: Native Rust + tree-sitter parallel walker; ~2.1–2.4 s warm and <71 MiB RSS across 4,750 files.
- **Knip**: Bound by TypeScript/oxc module-graph construction and cross-file export resolution (~7.1–8.0 s warm, ~571–600 MiB RSS).

## Signal Audit: True Positives vs False Positives

### 1. Oxlint (`scripts/toolchain-pilot/web-oxlint.json`)

- **Rule coverage**: 210 non-type-aware rules across `typescript`, `react`, `import`, `jsx-a11y`, `oxc`, and `unicorn` (`correctness: "error"`, `suspicious: "warn"`, `perf: "warn"`).
- **Initial noise tuning**: Disabling rules outside Linger's ESLint contract (`jsx-a11y/prefer-tag-over-role` [1,325], `import/no-named-as-default-member` [1,351], `import/default` [109], `import/no-unassigned-import` [147], and unmigrated React Compiler purity rules such as `react/set-state-in-effect` [276] and `react/preserve-manual-memoization` [164]) reduced raw errors from **2,378** to **233** while keeping all core JS/TS/React Hooks/a11y correctness checks active.
- **High-signal true positives found immediately** (missed by current ESLint config):
  - `eslint(no-unused-private-class-members)` (1): dead private field `screens` in `apps/web/src/features/agent-tower-lingerx/crew-director.ts`.
  - `eslint(no-setter-return)` (1): setter returning a value in `apps/web/src/test/setup.ts`.
  - `oxc(double-comparisons)` (1): double comparison in `apps/web/src/features/rooms/chat/chat-ux-lingerx/math-micromark-constructs.ts`.
  - `eslint(no-unsafe-optional-chaining)` (3) and `react-hooks(exhaustive-deps)` (13, e.g., ref `.current` read in cleanup in `apps/web/src/features/rooms/voice-control/use-voice-session-lifecycle.ts`).
  - `jsx-a11y(role-has-required-aria-props)` (46, e.g., `role="switch"` missing `aria-checked`) and `jsx-a11y(no-noninteractive-element-interactions)` (19).
- **Advisory/noisy warnings (4,036 total)**: Dominated by `eslint(no-await-in-loop)` (1,211, mostly sequential async test/setup loops), `unicorn(consistent-function-scoping)` (778), `unicorn(no-array-sort)` (398), `react(exhaustive-effect-dependencies)` (313), and `oxc(no-map-spread)` (268). These should stay advisory or diff-scoped rather than repo-wide blocking.
- **Rules explicitly left on ESLint** (set to `"off"` in `scripts/toolchain-pilot/web-oxlint.json`):
  - All 9 type-aware `@typescript-eslint` rules requiring `projectService: true`: `no-floating-promises`, `no-misused-promises`, `await-thenable`, `only-throw-error`, `prefer-promise-reject-errors`, `no-base-to-string`, `restrict-template-expressions`, `no-unnecessary-type-assertion`, and `no-redundant-type-constituents`.
  - Repo-specific custom ESLint rules: `linger/english-only`, `no-restricted-imports` (icon and collaboration boundaries), `no-restricted-globals` (`fetch` outside `apps/web/src/features/teamhub/`), `no-restricted-syntax` (`process.env` mutation), and `@typescript-eslint/consistent-type-definitions`.

### 2. ast-grep (`scripts/toolchain-pilot/sgconfig.yml` + `scripts/toolchain-pilot/rules/`)

Every hit across all **4,750** files (`apps/web/src` + `apps/web/e2e`) was manually audited (**12 total matches**):

| Rule                                                  | Matches | True Positives |      False Positives | Audit Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------- | ------: | -------------: | -------------------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-repeated-collator` (`TypeScript` + `Tsx`)         |       2 |   **2 (100%)** |                **0** | Caught real O(N log N) `{ numeric: true }` `localeCompare` inside `.sort()` in `apps/web/src/features/rooms/voice-control/speaker-names.ts` (line 60) and `apps/web/src/features/skills/assets-rollback-lingerx/history-drawer.tsx` (line 118). Correctly ignored module-cached `new Intl.Collator("zh-CN-u-co-pinyin")` in `apps/web/src/features/search/command-palette-lingerx/pinyin-matcher.ts`.                                                                                                                                                     |
| `no-dangerously-set-inner-html` (`Tsx`)               |       0 |          **0** |                **0** | Naive text/regex search matches 4 doc comments in `apps/web/src`; structural `jsx_attribute` matching eliminates 100% of comment/string/type false positives while blocking real JSX sinks.                                                                                                                                                                                                                                                                                                                                                               |
| `no-zero-arg-zustand-store` (`TypeScript` + `Tsx`)    |       7 |    **5 (71%)** | **2 (29% semantic)** | Matched the exact 7 production call sites tracked in `scripts/ratchets/code-health-baseline.json` with **0 syntax false positives** (naturally skipped all 3 hook declarations `useDeveloperModeStore`, `useResolvedStore`, `useDeepLinkStore` and all interface/type/class signatures without regex lookbehind). Semantically, 5 hits are whole-store `useSyncExternalStore` calls (`useDeepLinkStore`, `useDeveloperModeStore`), while 2 hits (`useResolvedStore` in `apps/web/src/features/labs/experimental-features-context.tsx`) wrap `useContext`. |
| `no-wait-for-timeout-in-tests` (`TypeScript` + `Tsx`) |       3 |   **3 (100%)** |                **0** | Caught 3 real Playwright fixed sleeps in `apps/web/e2e/room-document-frontmatter.spec.ts` (lines 190, 196) and `apps/web/e2e/room-startup-production.spec.ts` (line 270).                                                                                                                                                                                                                                                                                                                                                                                 |

### 3. Knip (`scripts/toolchain-pilot/web-knip.json`)

After declaring `apps/web` HTML/Vite/Vitest/TEAR/script/E2E entry points and root-hoisted test dependencies (`@playwright/test`, `@anomaly/tear`), Knip produces **0 configuration hints**, **0 unlisted dependency false positives**, **0 unresolved import false positives**, and **0 unused dependency false positives**:

- **Unused files**: **8** — manual `git grep` audit confirmed **8/8 (100% true positives)**: 5 unreferenced feature modules (`simple-settings-guard.tsx`, `capture-quick-notes-query-key.ts`, `micromark-autolink-cjk-boundary.ts` compatibility re-export, `room-watch-link.tsx`, `tool-ui-widgets-panel.tsx`) and 3 unreferenced barrel files (`privacy-router/index.ts`, `voice-companion/index.ts`, `version-rollback-lingerx/index.ts`).
- **Unused exports**: **876** (sampled verification confirmed real unused exports such as `roomDocumentQueryOptions` in `apps/web/src/features/rooms/room-queries.ts` and internal-only exports in `apps/web/src/app/live-atmosphere.ts`).
- **Unused types**: **267**; **Duplicate exports**: **28**.

## 185 Self-Hosted Runner (2,816 MiB cgroup) Feasibility Assessment

- **Current ESLint (`scripts/lint-web.mjs`)**: **Infeasible** on 2,816 MiB runners. Even single-shard execution (`WEB_LINT_CONCURRENCY=1`) peaks at **5,143 MiB RSS** (~1.83x over budget), forcing `web-lint` onto heavy GitHub-hosted or high-RAM runners.
- **Oxlint + ast-grep + Knip**: **Immediately feasible** on 2,816 MiB runners. Running all three sequentially peaks at **~600 MiB RSS** (21% of the 2,816 MiB ceiling, >2.2 GiB spare headroom) and finishes the entire 4,733+ file `apps/web` codebase in **~16–17 s** warm wall-clock without any custom sharding script.

## Next-Stage Adoption Recommendation

| Stage / Lane                                              | Recommended Role                                     | Target Rules & Scope                                                                                                                                                                                                    | Migration Precondition                                                                                                                                                                                         |
| --------------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 2A — Immediate Blocking on 185 Runners**          | Diff-scoped PR gate (`<5 s`, `<600 MiB` RSS)         | `ast-grep` rules `no-dangerously-set-inner-html`, `no-repeated-collator`, `no-wait-for-timeout-in-tests` (after fixing the 2 collator hits and 3 E2E sleeps or scoping to PR-changed files).                            | Wire into `scripts/preflight-changed.mjs` or diff-scoped CI check; keep `scripts/ratchets/code-health-ratchet.mjs` parity for `no-zero-arg-zustand-store` (or narrow naming rule to exclude `*ResolvedStore`). |
| **Phase 2B — Blocking Fast Non-Type-Aware Lint**          | Replace ESLint's non-type-aware pass on 185 Runners  | Oxlint `correctness` subset (excluding `unicorn/no-useless-spread` / `no-useless-fallback-in-spread` until cleaned or baselined) + `react/rules-of-hooks` + `react/exhaustive-deps` + `jsx-a11y` recommended.           | Burn down or baseline the 233 existing `apps/web/src` Oxlint errors (primarily 87 useless spreads, 46 `role="switch"` missing `aria-checked`, 27 fallback spreads, 13 hook deps).                              |
| **Phase 2C — Advisory / Weekly Hygiene Ratchet**          | Non-blocking PR summary or scheduled dead-code audit | Knip unused files/exports/deps + Oxlint `suspicious` / `perf` warnings (`no-await-in-loop`, `no-array-sort`, `jsx-no-constructed-context-values`).                                                                      | Delete the 8 confirmed dead files first so Knip `files` starts at 0 and can become a one-way ratchet; keep `exports`/`types` advisory until legacy backlog (876/267) is pruned or baselined.                   |
| **Retain on ESLint (Heavy Runner or Changed-Files Only)** | Type-aware + custom repository invariants            | The 9 `@typescript-eslint` `projectService: true` rules (`no-floating-promises`, `no-misused-promises`, etc.) plus `linger/english-only`, `no-restricted-imports`, `no-restricted-globals`, and `no-restricted-syntax`. | Re-evaluate once Oxlint's `tsgolint` (`--type-aware`) matures against TypeScript 6.0 and `eslint.config.mjs` custom boundary rules are ported to `ast-grep` or Oxlint JS plugins.                              |
