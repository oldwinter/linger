# LingerX x OpenEvolve — Offline Hot-Kernel Evolution

`evolution/openevolve/` hosts LingerX's offline evolutionary search and red/blue co-evolution harnesses built on [OpenEvolve](https://github.com/algorithmicsuperintelligence/openevolve). It discovers high-leverage algorithmic, heuristic, and security improvements on fast deterministic hot kernels, gated by two-stage Cascade evaluators and strictly isolated **Locked Holdout** corpora before any audited production backport.

## Role in LingerX's Closed-Loop Self-Evolution

OpenEvolve complements — rather than replaces — LingerX's multi-agent orchestration, trajectory-level RSI, and Fitness Scorecard ratchet:

```text
  [Orca Multi-Worker Orchestration]
    Parallel feature/fix implementation, worktree isolation, E2E verification, PR delivery
            |
            +--> [evolution/rsi/harness2_lingerx]  (Trajectory-Level RSI)
            |      Mines redacted live LingerX runs to evolve repo instructions,
            |      skills, specialist charters, and Pre/PostToolUse hooks (CODEX_SURFACE)
            |
            +--> [evolution/openevolve]            (Micro-Kernel & Red/Blue Search)
            |      MAP-Elites + two-stage Cascade + alternating Red/Blue co-evolution
            |      over fast (< 250 ms/eval), exact, deterministic hot kernels
            |
            v
  [Locked Holdout + Anti-Cheat + Human Ablation Audit]
            |
            v
  [evolution/ratchet-cli.mjs + evolution/evaluator-guard.mjs + evolution/policy.json]
    4-pillar Fitness Scorecard keep/hold/revert gate & tamper-proof evaluator perimeter
```

| Layer                                               | Optimization Surface                                          | Feedback Signal                                    | Cadence                         |
| --------------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------- | ------------------------------- |
| **Orca Multi-Worker Orchestration**                 | Cross-app architecture, features, bug fixes, integration PRs  | Unit/E2E suites, formal TLA+ models, human review  | Continuous per task             |
| **`evolution/rsi/harness2_lingerx`**                | `AGENTS.md`, skills, specialist charters, mechanical hooks    | Redacted live execution trajectories & contrastive | Periodic offline snapshot runs  |
| **`evolution/openevolve`**                          | Deterministic hot kernels, lexical rankers, redaction engines | Fast local Cascade eval + strictly Locked Holdout  | Targeted multi-generation runs  |
| **`evolution/ratchet-cli.mjs` & `evaluator-guard`** | Promotion gating & evaluator integrity perimeter              | 4-pillar Scorecard delta + `protected_evaluator`   | Every PR / daily scorecard cron |

## Track Index

All three tracks ship zero-dependency `node:test` CI suites (auto-discovered by `.github/workflows/evolution-ratchet.yml`) and zero-LLM `--dry-run` verification commands.

| Track                                                                                                               | Target Surfaces                                                                                                                                  | Offline Dry-Run & CI Entry Commands                                                                                                                     | Measured Locked Holdout Results                                                                                                                                                                                                                                                                                                                                                                                                                                      | Pilot PR |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| **[Track A: Pi Edge Kernels](./track-a-pi/README.md)** ([Report](./track-a-pi/PILOT_REPORT.md))                     | `apps/computer/tools/pi-ui-compaction.mjs`, `apps/computer/tools/pi-think-gears.mjs`                                                             | `node --test evolution/openevolve/track-a-pi/track-a-pi.test.mjs`<br>`python3 evolution/openevolve/track-a-pi/run_pilot.py --dry-run`                   | `combined_score` **`0.5902 -> 0.8921`** (`+0.3019`, overfit gap `-0.0028`); compaction recall `0.6183 -> 0.9381` (`-51.7%` summary tokens); gear safety `0.7260 -> 0.9227`, tier accuracy `0.5385 -> 0.9038`, 0 hard invariant failures (`keep`). Production writeback deferred pending surgical cleanups and live oMLX A/B.                                                                                                                                         | `#1030`  |
| **[Track B: Red/Blue Secret Redaction](./track-b-redteam/README.md)** ([Report](./track-b-redteam/PILOT_REPORT.md)) | `apps/node-services/src/sensitive-text.ts`, `evolution/rsi/redact.mjs`                                                                           | `node --test evolution/openevolve/track-b-redteam/track-b-redteam.test.mjs`<br>`python3 -B evolution/openevolve/track-b-redteam/run_pilot.py --dry-run` | 4-phase co-evolution discovered **52 unique valid bypasses**; raw/ablated Blue lifted Holdout Recall `30.0% -> 77.5% / 75.0%`. Audited distillation into `sensitive-text.ts` hit **`40/40 (100.0%)` Holdout Recall**, **`0/36 (0.0%)` Benign Holdout FPR**, **`52/52 (100.0%)` Discovered Red Recall**, and **`0.45 ms` max ReDoS** (`<= 100 ms` gate).                                                                                                              | `#1032`  |
| **[Track C: Bilingual Memory Retrieval](./track-c-memory/README.md)** ([Report](./track-c-memory/PILOT_REPORT.md))  | `apps/node-services/src/bm25.ts`, `apps/node-services/src/memory/search/{lexical-rerank,raw-query,temporal-window}.ts` (+ prompt extension path) | `node --test evolution/openevolve/track-c-memory/track-c-memory.test.mjs`<br>`python3 evolution/openevolve/track-c-memory/run_pilot.py --dry-run`       | Disjoint **Meridian BioCloud** holdout (70 docs / 49 queries): deterministic archive champion `88c50966` lifted Combined **`0.7463 -> 0.9157`** (`+0.1694`), NDCG@5 **`0.8419 -> 0.9026`** (`+0.0606`), MRR **`0.7817 -> 0.8770`** (`+0.0952`), and Neg Rejection **`0.0000 -> 1.0000`** (`7/7`), with zero train-to-holdout overfitting. Raw writeback deferred in pilot due to `-0.0238` Recall@5 floor & latency checks; queued for audited production writeback. | `#1031`  |

### Quick Offline Verification (All Three Tracks)

```bash
# Run all OpenEvolve CI suites (zero external dependencies, no LLM calls)
node --test evolution/openevolve/*/*.test.mjs

# Run all three zero-LLM baseline dry-runs
python3 -B evolution/openevolve/track-a-pi/run_pilot.py --dry-run
python3 -B evolution/openevolve/track-b-redteam/run_pilot.py --dry-run
python3 -B evolution/openevolve/track-c-memory/run_pilot.py --dry-run
```

## Four Engineering Iron Laws (Magpie x OpenEvolve x 24 GB Mac mini)

These four rules were validated empirically across all three live multi-generation pilots on the local 24 GB Mac mini behind the Magpie loopback gateway (`http://127.0.0.1:3425/v1`):

1. **Leave top-level and `llm.random_seed` unset (`None` / `null`); pin only `database.random_seed: 42`.**
   OpenEvolve's `OpenAILLM` only strips `body.seed` when the request hostname is literally `api.mistral.ai`. Routing through `127.0.0.1:3425` to Mistral-backed routing groups causes HTTP `422` (`extra_forbidden`) whenever `body.seed` is sent. Keep `random_seed: null` at the top level and under `llm` (or strip `body.seed` via `LLMModelConfig.init_client`, as in Track A's `MagpieSeedSafeOpenAILLM`) while setting `database.random_seed: 42` for reproducible MAP-Elites sampling.

2. **Bound reasoning models with `reasoning_effort: "none"` or `"low"`, `timeout: 60`, and `retries: 2`.**
   Unconstrained chain-of-thought on code-diff prompts exhausts `max_tokens` inside reasoning tokens, resulting in HTTP `502` truncations, empty diffs, or stalled generations. Always match `reasoning_effort` to the route's supported lowest tier (`"none"` or `"low"`), keep `timeout: 60` and `retries: 2`, and avoid tool-calling agent wrappers that emit prose instead of `SEARCH/REPLACE` blocks.

3. **Set `artifact_security_filter: false` on synthetic red/blue redaction benchmarks.**
   OpenEvolve enables `artifact_security_filter: true` by default, which scrubs synthetic secret-shaped failure previews inside evaluation artifacts before the Blue defender LLM can see what bypassed its regexes. For benchmarks backed strictly by runtime-instantiated synthetic placeholders (zero real credentials in Git), explicitly disable `artifact_security_filter` so the feedback loop stays informative.

4. **Never auto-write evolved candidates into production, and isolate all runtime state outside Git.**
   - Every candidate must clear **Locked Holdout verification** (`verify_holdout.py`), **Stage-1 anti-cheat / determinism / latency / ReDoS scanning**, and **human code audit with ablation** (catching synthetic shortcuts like Track B's `sec_`/`btok_` prefix rule, Track A's `server.` prefix mismatch, or Track C's `Date.now()` and multi-hop abstention defects) before any surgical production backport.
   - Keep isolated `uv` Python virtualenvs, checkpoints, logs, and champion artifacts outside Git under `~/.lingerx/openevolve/` (`venvs/` and `runs/`).
   - Cap `parallel_evaluations <= 2` on the 24 GB Mac mini to protect host memory headroom and prevent subprocess storms.

## Protected Evaluator & Holdout Perimeter

To prevent reward hacking or silent drift during autonomous evolution, all three tracks' evaluators, Node harnesses, anti-cheat validators, CI invariant suites, and Locked Holdout datasets (18 files total) are registered in `evolution/policy.json` (`protected_evaluator_paths`) and mirrored 1:1 in `.github/CODEOWNERS`:

- **Track A (`track-a-pi`)**: `datasets/holdout.json`, `datasets/manifest.json`, `eval_runner.mjs`, `evaluator.py`, `track-a-pi.test.mjs`, `verify_holdout.py`
- **Track B (`track-b-redteam`)**: `blue_runner.mjs`, `coevolution_evaluator.py`, `datasets/benign_holdout.json`, `datasets/secret_holdout.json`, `synth_secrets.py`, `track-b-redteam.test.mjs`, `verify_holdout.py`
- **Track C (`track-c-memory`)**: `datasets/holdout.json`, `eval_runner.mjs`, `evaluator.py`, `track-c-memory.test.mjs`, `verify_holdout.py`

Any PR modifying these paths triggers `evolution/evaluator-guard.mjs` (exit code `2`) unless explicitly approved with the `evolution-evaluator-approved` label. Automated integrity tests in `evolution/scorecard.test.mjs` verify that every protected path exists in the repository, mirrors `.github/CODEOWNERS`, and is enforced by `evaluator-guard.mjs`.
