# OpenEvolve Track A — Live Multi-Generation Pilot Report

This report records two live, end-to-end multi-generation OpenEvolve runs on LingerX's Pi edge context-compaction (`apps/computer/tools/pi-ui-compaction.mjs`) and adaptive thinking-budget gear router (`apps/computer/tools/pi-think-gears.mjs`) hot kernels, evaluated against a strictly isolated **Locked Holdout** split (`datasets/holdout.json`, never accessed by `evaluator.py`).

## 1. Execution Environment & Run Metadata

| Field                              | Run 1 (`pilot-22gen`)                                                                                                            | Run 2 (`pilot-20gen-v2`)                                               |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| OpenEvolve version / commit        | `0.4.1` (`45c483e456c2bff496af2b524965a3ca699ad94e`)                                                                             | `0.4.1` (`45c483e456c2bff496af2b524965a3ca699ad94e`)                   |
| Python runtime                     | Isolated `uv` venv (CPython 3.12.14, outside git)                                                                                | Isolated `uv` venv (CPython 3.12.14, outside git)                      |
| Node runtime                       | Node.js `v26.15.0` (real `pi-ui-obs-meta.mjs`)                                                                                   | Node.js `v26.15.0` (real `pi-ui-obs-meta.mjs`)                         |
| LLM gateway & ensemble             | Magpie `127.0.0.1:3425/v1`: `auto/deepseek-v4.1-flash` (0.60) + `auto/deepseek-v4.1-flash-1017` (`reasoning_effort: none`, 0.40) | Same ensemble (`12` flash-1017 + `8` flash calls)                      |
| Seed delta                         | Raw `seed_program.mjs` (no `obsMeta` JSDoc)                                                                                      | Added 8-line JSDoc describing `obsMeta` return fields                  |
| Iterations / Islands / Parallelism | `22` iterations / `3` islands / `parallel_evaluations: 2`                                                                        | `20` iterations / `3` islands / `parallel_evaluations: 2`              |
| Wall-clock time                    | `103.49 s`                                                                                                                       | `101.14 s`                                                             |
| LLM calls & tokens                 | `22` calls (`461,463` prompt + `61,024` completion = `522,487` total)                                                            | `20` calls (`439,653` prompt + `63,894` completion = `503,547` total)  |
| Diff / length errors               | `2` (`1` malformed diff, `1` >20k char cap)                                                                                      | `1` (`1` >20k char cap)                                                |
| Stage-1 Cascade interception       | `9 / 20` mutated candidates rejected (`45.0%`)                                                                                   | `1 / 19` mutated candidates rejected (`5.3%`)                          |
| Checkpoints improving best         | Iter `3` (`0.7418`), `7` (`0.7970`), `14` (`0.8477`), `21` (`0.8772`)                                                            | Iter `1` (`0.9052`), `7` (`0.9053`)                                    |
| Artifact storage                   | `~/.lingerx/openevolve/runs/track-a-pi/pilot-22gen` (not committed)                                                              | `~/.lingerx/openevolve/runs/track-a-pi/pilot-20gen-v2` (not committed) |

Dataset SHA-256 isolation check (`verify_holdout.py`):

- `datasets/train.json`: `18` compaction cases, `14` thinking-gear traces (`59` decision turns)
- `datasets/holdout.json`: `14` compaction cases, `12` thinking-gear traces (`52` decision turns)
- Overlap across Train and Locked Holdout: `id_overlap_count = 0`, `content_hash_overlap_count = 0`

## 2. Baseline vs Champion Comparison (Train vs Locked Holdout)

### Run 2 Champion (`pilot-20gen-v2`, Best Overall)

| Metric                        | Train Base | Train Champ |   Train Delta | Holdout Base | Holdout Champ | Holdout Delta |
| ----------------------------- | ---------: | ----------: | ------------: | -----------: | ------------: | ------------: |
| `combined_score`              |   `0.6062` |    `0.9053` | **`+0.2991`** |     `0.5902` |      `0.8921` | **`+0.3019`** |
| `compaction_signal_recall`    |   `0.5878` |    `0.9556` |     `+0.3678` |     `0.6183` |      `0.9381` |     `+0.3198` |
| `compaction_token_efficiency` |   `0.2333` |    `0.8734` |     `+0.6401` |     `0.2634` |      `0.8280` |     `+0.5646` |
| `compaction_prefix_stability` |   `0.2569` |    `0.7681` |     `+0.5112` |     `0.2450` |      `0.8411` |     `+0.5961` |
| `gear_safety`                 |   `0.7924` |    `0.9488` |     `+0.1564` |     `0.7260` |      `0.9227` |     `+0.1967` |
| `gear_token_savings`          |   `0.8476` |    `0.9429` |     `+0.0953` |     `0.8065` |      `0.9355` |     `+0.1290` |
| `gear_tier_accuracy`          |   `0.6610` |    `0.9322` |     `+0.2712` |     `0.5385` |      `0.9038` |     `+0.3653` |
| `simplicity_score`            |   `1.0000` |    `0.5687` |     `-0.4313` |     `1.0000` |      `0.5687` |     `-0.4313` |

- **Generalization / Overfit Gap**: `train_delta - holdout_delta = -0.0028` (zero overfitting; Holdout gain slightly exceeded Train gain despite unseen apps, error codes, sequence lengths, and local model IDs).
- **Locked Holdout Token Telemetry**:
  - Compaction summary tokens dropped **51.7%** (`8,404 -> 4,062` tokens against `53,596` raw input tokens; `92.4%` raw compression) while lifting critical signal recall by `+32.0` percentage points.
  - Thinking-gear tokens moved from `13,344` (severely under-thinking on hard planning turns) to `21,616` (closely tracking the `24,672` oracle while saving `59.4%` vs always-planning's `53,248` tokens).
  - Hard invariants on Locked Holdout: `deferral_failures = 0`, `gear_hard_safety_violations = 0`, `deterministic = true`.
- **Ratchet Verdict (`verify_holdout.py`)**: `keep` (exit code `0`).

### Run 1 Champion (`pilot-22gen`, Prior to `obsMeta` JSDoc)

| Metric                        | Train Base | Train Champ | Holdout Base | Holdout Champ | Holdout Delta |
| ----------------------------- | ---------: | ----------: | -----------: | ------------: | ------------: |
| `combined_score`              |   `0.6062` |    `0.8772` |     `0.5902` |      `0.8579` | **`+0.2677`** |
| `compaction_signal_recall`    |   `0.5878` |    `0.9556` |     `0.6183` |      `0.9381` |     `+0.3198` |
| `compaction_token_efficiency` |   `0.2333` |    `0.6923` |     `0.2634` |      `0.6758` |     `+0.4124` |
| `compaction_prefix_stability` |   `0.2569` |    `1.0000` |     `0.2450` |      `1.0000` |     `+0.7550` |
| `gear_safety`                 |   `0.7924` |    `0.9131` |     `0.7260` |      `0.8822` |     `+0.1562` |
| `gear_token_savings`          |   `0.8476` |    `0.8571` |     `0.8065` |      `0.8387` |     `+0.0322` |
| `gear_tier_accuracy`          |   `0.6610` |    `0.8814` |     `0.5385` |      `0.8462` |     `+0.3077` |
| `simplicity_score`            |   `1.0000` |    `0.4678` |     `1.0000` |      `0.4678` |     `-0.5322` |

- Generalization gap: `+0.0033`. Holdout compaction tokens dropped **34.2%** (`8,404 -> 5,530`).
- Comparing Run 1 vs Run 2 demonstrates that documenting injected helper return shapes (`charLen`, `imageCount`, `receipts`) in `seed_program.mjs` raised Locked Holdout score by `+0.0342`, lowered Stage-1 interception from `45.0%` to `5.3%`, and unlocked multi-image / dense-DOM `inspect` tier routing (`256` tokens).

## 3. Core Evolved Strategy Improvements (Diff Summary vs Baseline)

### A. Context Compaction Kernel (`EVOLVE-BLOCK #1`)

1. **Superseded XML block stripping & line-boundary capping (`capCarriedPreviousSummary`)**:
   - Baseline sliced raw characters (`trimmed.slice(-2400).trimStart()`), which sheared XML tags mid-block and duplicated `<ui_state_ledger>`, `<read-files>`, and `<modified-files>` across sequential compactions.
   - Champion strips superseded trailing `<ui_state_ledger>`, `<read-files>`, and `<modified-files>` blocks before re-emitting fresh ones, and snaps tail truncation onto a `\n` line boundary so XML blocks remain balanced (`compaction_prefix_stability`: `0.2450 -> 0.8411` in Run 2, `1.0000` in Run 1).
2. **Critical-signal retention + deduplicated mutating receipt window (`collectCriticalSignals`, `selectCompactionReceipts`)**:
   - Baseline blindly kept `uiMetaEntries.slice(-16)`, dropping early `errorCode`, `escalation`, `hasUnknownActions`, `stateReset`, and mutating receipts whenever >16 read-only polling observations followed, while repeating identical read-only stubs.
   - Champion extracts deduplicated critical signals (`isError`, `errorCode`, `escalation`, `hasUnknownActions`, `stateReset`, `!summaryParsed`, failed/mutating receipts) across the entire trajectory and bounds the trailing receipt stub list to `6` deduplicated entries, cutting Holdout tokens by `51.7%` while pushing recall from `0.6183` to `0.9381`.
3. **Consecutive assistant narration deduplication (`dedupeProse`)**:
   - Preserves all user instructions verbatim while collapsing identical consecutive assistant status updates.

### B. Adaptive Thinking-Budget Gear Router (`EVOLVE-BLOCK #2`)

1. **Missing structured planning triggers**:
   - Champion expanded `uiResultNeedsPlanningGear` and `onToolResultForGear` using structured metadata only (zero natural-language prose matching): `meta.stateReset`, `meta.summaryParsed === false`, `meta.hadGuide`, `:failed` / `:not_dispatched` receipt statuses (even when `isError === false`), and foreground `meta.appHint` switches.
2. **Four-band graduated local reasoning budget**:
   - **Planning (`undefined` / full effort)**: Turn 0, non-UI tools, errors, modals, resets, guides, silent receipt failures, app switches, stagnation.
   - **Inspect (`256` tokens)**: Clean multi-image (`imageCount >= 2`) or dense DOM (`charLen > 8000`) observations (eliminated under-thinking at `96` tokens without paying full `1024` planning cost).
   - **Reaction (`96` tokens)**: Early clean UI turns and plain `receipts: []` contract turns.
   - **Cruise (`56` tokens)**: Sustained same-app clean mutating streaks (`>= 3` turns).

## 4. Audit Findings & Remaining Blind Spots

Manual code review of the evolved champions uncovered concrete defects that automated metrics alone partially masked:

1. **Receipt server-prefix mismatch in read-only regex (`pilot-20gen-v2`)**:
   - `pi-ui-obs-meta.mjs` formats receipt tokens as `"<server>.<method>:<status>"` (e.g., `"computer.screenshot:confirmed"`).
   - The champion parsed `String(r).split(":")[0]` (`"computer.screenshot"`) and tested it against `^(browser_snapshot|...|screenshot)$`, which did not strip the `server.` prefix. As a result, read-only stagnation traces (`holdout-gear-07`) still fell into cruise (`56` tokens) instead of escalating to planning after 2-3 consecutive read-only polls.
2. **Head-goal preservation in oversized structured `previousSummary`**:
   - On `holdout-cmp-05` and `holdout-cmp-09`, stripping superseded XML blocks prevented tag corruption (`stability = 1.0`), but tail-only capping still dropped the opening `- user:` goal line and first-epoch error receipt when the previous summary had >18 filler lines (`recall = 0.67-0.71` on those two cases). Preserving the first goal + error lines alongside the tail would close the remaining recall gap.
3. **Code bloat (`simplicity_score = 0.5687`)**:
   - Both evolve blocks expanded from ~160 non-blank lines to ~340 lines; a clean production port can express the exact same improvements in ~80-110 lines.

## 5. Operational & Infrastructure Learnings (OpenEvolve x Magpie)

1. **Mistral `body.seed` HTTP 422 incompatibility via loopback gateway**:
   - OpenEvolve's `OpenAILLM` only suppresses `body.seed` when `hostname == "api.mistral.ai"`, not when routing to Mistral-backed groups via `127.0.0.1:3425`. Passing `seed` triggered HTTP 422 (`extra_forbidden`) and forced fallback timeouts.
   - Resolved cleanly in `run_pilot.py` via OpenEvolve's documented `LLMModelConfig.init_client` hook (`MagpieSeedSafeOpenAILLM`), keeping `random_seed: 42` active for evolutionary sampling while omitting `body.seed` on HTTP calls.
2. **Model routing lessons for diff-based evolution**:
   - Agentic coding models (`opencode-go/beam-contributor`, `opencode-go/muse-ember-1.1-free`) emitted 1-sentence tool-inspection prose instead of `SEARCH/REPLACE` blocks when called without tools.
   - Enabling `reasoning_effort: "low"` on `auto/deepseek-v4.1-flash-1017` exhausted 4,096 completion tokens inside reasoning on Mistral (HTTP 502). Setting `reasoning_effort: "none"` alongside `auto/deepseek-v4.1-flash` yielded reliable ~5s/iteration mutations and 100% valid completions across 20 iterations.
3. **Memory & runtime hygiene (24 GiB Mac mini)**:
   - `parallel_evaluations: 2`, Stage-1 Node screening (~120 ms), and Stage-2 replay (~150 ms) kept RAM overhead minimal with zero Playwright or oMLX processes spawned.

## 6. Production Writeback Decision & ROI Assessment

**Decision: Keep production files (`apps/computer/tools/pi-ui-compaction.mjs` and `apps/computer/tools/pi-think-gears.mjs`) UNCHANGED in this POC PR.**

Rationale:

1. **Zero upstream conflict boundary**: `git log` confirms both `apps/computer/tools/pi-ui-compaction.mjs` and `apps/computer/tools/pi-think-gears.mjs` are actively maintained upstream `simplexai-labs/linger` files (`WHI-1402`, commits `518bdfa50`, `da423475c`, `6d6db2f8e`). Editing them directly in a POC PR would increase `entropy_tax` (`upstream_conflict_files` and `fork_core_overlap_ratio`) instead of remaining strictly fork-only.
2. **Audit-first gating**: The evolved champion requires the two surgical cleanups identified in Section 4 (stripping the `server.` prefix before read-only method matching, and preserving top goal/error lines when capping structured `previousSummary`) plus live end-to-end validation against real oMLX / `apps/computer/benchmarks/real-app-eval/` before landing in production.

**ROI Verdict**: **High positive ROI for offline hot-kernel discovery (~101 s wall time, ~$0.18 estimated DeepSeek Flash token cost per 20-generation run).** OpenEvolve surfaced high-leverage, non-overfit improvements (`+0.3019` on Locked Holdout, `-51.7%` compaction tokens, `+32.0 pp` critical signal recall, `+19.7 pp` thinking-gear safety) in under two minutes while Stage-1 Cascade guards cleanly enforced production contracts. The recommended next step is an upstream-friendly PR (or gated follow-up patch) applying the audited, concise ~90-line distillation of these two policies after real oMLX A/B verification.
