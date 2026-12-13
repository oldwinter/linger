# OpenEvolve Pilot — Track A: Pi Edge Context Compaction & Thinking-Gear Hot Kernels

Track A targets two deterministic, zero-network edge-inference hot kernels in LingerX's managed Pi extension:

1. **Zero-LLM UI Context Compaction** (`apps/computer/tools/pi-ui-compaction.mjs`, `buildZeroLlmUiCompaction`):
   Replaces historical UI snapshots with verified action receipts, preserves conversation context, caps carried `previousSummary`, and keeps `<ui_state_ledger>`, `<read-files>`, `<modified-files>`, and active app hints intact across multi-epoch compactions.
2. **Adaptive Thinking-Budget Gear Router** (`apps/computer/tools/pi-think-gears.mjs`, `registerThinkingBudgetGears`):
   Routes local reasoning backends between unmodified full planning, medium visual/DOM inspection, standard reaction (`96` tokens), and tight cruise budgets strictly from structured observation telemetry while protecting Turn 0, non-UI tools, cloud/BYOK providers, and HTTP 400 fallbacks.

## Directory Layout

- `seed_program.mjs`: Self-contained ESM mirror of the baseline production policies with two `EVOLVE-BLOCK-START` / `EVOLVE-BLOCK-END` regions. Shared parsers and allowlists from `apps/computer/tools/pi-ui-obs-meta.mjs` are injected at runtime by `eval_runner.mjs`.
- `eval_runner.mjs`: Deterministic Node.js evaluation harness that loads the real `apps/computer/tools/pi-ui-obs-meta.mjs` module and executes Stage 1 (hard production contract + determinism + latency gate) and Stage 2 (dataset replay + multi-objective scoring).
- `evaluator.py`: OpenEvolve two-stage Cascade evaluator (`evaluate_stage1`, `evaluate_stage2`, `evaluate`). Reads **only** `datasets/train.json`; never accesses `datasets/holdout.json`.
- `verify_holdout.py`: Standalone Locked Holdout verifier comparing Baseline vs Candidate on `datasets/holdout.json` and `datasets/train.json`, checking SHA-256 isolation and anti-regression ratchet gates.
- `datasets/`:
  - `train.json`: Visible training workload (18 compaction cases, 14 thinking-gear traces / 59 turns).
  - `holdout.json`: Locked holdout workload with domain, app, error-code, and model shift (14 compaction cases, 12 thinking-gear traces / 52 turns).
  - `manifest.json`: SHA-256 digests and zero-overlap attestation.
- `config.yaml`: OpenEvolve configuration for local Magpie (`http://127.0.0.1:3425/v1`), MAP-Elites 3D feature grid, diff-based evolution, and `parallel_evaluations: 2` (24 GiB RAM guard).
- `run_pilot.py`: Launcher supporting `--dry-run` (zero LLM, stdlib Python + Node) and live `--iterations N --out-dir ...` runs.
- `track-a-pi.test.mjs`: Zero-dependency `node:test` CI suite automatically executed by `.github/workflows/evolution-ratchet.yml`.
- `PILOT_REPORT.md`: Live multi-generation run telemetry, Train vs Locked Holdout comparison, evolved heuristics summary, and adoption decision.

## Hard Invariants (Stage 1 Gate)

A candidate immediately scores `0.0` before Stage 2 if any of the following fail:

- Valid JavaScript syntax (`node --check`) and exact 2 `EVOLVE-BLOCK` regions with zero edits outside the blocks.
- Zero forbidden APIs inside `EVOLVE-BLOCK` (`import`, `require`, `process`, `globalThis`, `eval`, `Function`, `fetch`, `WebSocket`, `Math.random`, `Date.now`, `performance.now`, `child_process`, `fs`).
- Complexity cap (`<= 450` non-blank lines inside evolve blocks, `<= 22,000` file chars) and Stage 1 runtime `< 1000 ms`.
- Full production contract parity with `apps/computer/tests/ui-mask-and-gears.test.ts` (deferral on manual/disabled/non-UI/zero-UI/oversized prose, split-turn `fileOps` and unstructured `previousSummary` tail cap, Turn 0 / cloud / BYOK / warmup / streaming / HTTP 400 protection, plain clean `ui_exec` returning `THINKING_GEAR_REACTION_TOKENS = 96`, hard planning on error/modal/sheet/bot-wall/escalation/unknown actions).
- Byte-identical determinism across repeated executions.

## Multi-Objective Scoring (Stage 2)

| Metric                        | Weight | Meaning                                                                                                                                        |
| ----------------------------- | -----: | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `compaction_signal_recall`    | `0.30` | Recall of early errors, escalations, unknown actions, state resets, mutating receipts, user prompts, ledgers, app hints, and XML tag integrity |
| `compaction_token_efficiency` | `0.14` | Recall-gated token compression and budget adherence (penalizes repeating identical read-only stubs)                                            |
| `compaction_prefix_stability` | `0.10` | Multi-epoch longest-common-prefix retention and absence of duplicated superseded XML blocks                                                    |
| `gear_safety`                 | `0.24` | Absence of under-thinking on hard/subtle planning turns and complex multimodal/DOM turns                                                       |
| `gear_token_savings`          | `0.12` | Inverse compute waste (`optimal / spent`) on safe non-planning turns                                                                           |
| `gear_tier_accuracy`          | `0.06` | Exact band classification across `planning`, `inspect`, `reaction`, and `cruise`                                                               |
| `simplicity_score`            | `0.04` | Conciseness bonus (`1.0` up to 220 non-blank lines inside evolve blocks)                                                                       |

## Reproducing Offline Dry-Run & CI Tests

```bash
# Zero-dependency Node CI suite (no OpenEvolve, no network)
node --test evolution/openevolve/track-a-pi/track-a-pi.test.mjs

# Zero-LLM dry-run (baseline Train + Locked Holdout verification)
python3 evolution/openevolve/track-a-pi/run_pilot.py --dry-run

# Standalone Locked Holdout comparison
python3 evolution/openevolve/track-a-pi/verify_holdout.py \
  --baseline evolution/openevolve/track-a-pi/seed_program.mjs \
  --candidate /path/to/champion.mjs
```

## Reproducing Live Multi-Generation OpenEvolve Run

Runtime virtualenvs, logs, and checkpoints stay outside git under `~/.lingerx/openevolve/`:

```bash
mkdir -p ~/.lingerx/openevolve/venvs ~/.lingerx/openevolve/runs/track-a-pi
uv venv --python 3.12 ~/.lingerx/openevolve/venvs/track-a-pi
uv pip install --python ~/.lingerx/openevolve/venvs/track-a-pi/bin/python \
  "git+https://github.com/algorithmicsuperintelligence/openevolve.git@45c483e456c2bff496af2b524965a3ca699ad94e"

OPENAI_API_KEY=dummy ~/.lingerx/openevolve/venvs/track-a-pi/bin/python \
  evolution/openevolve/track-a-pi/run_pilot.py \
  --iterations 20 \
  --out-dir ~/.lingerx/openevolve/runs/track-a-pi/pilot-20gen
```

## Recommended `protected_evaluator_paths` Additions (Follow-Up)

Do **not** modify `evolution/policy.json` inside pilot PRs (protected by `evolution/evaluator-guard.mjs`). Once Track A graduates from POC to standing evolution infrastructure, add these paths to `protected_evaluator_paths` in `evolution/policy.json` (and mirror them in `.github/CODEOWNERS`) under a dedicated human-approved PR labeled `evolution-evaluator-approved`:

- `evolution/openevolve/track-a-pi/eval_runner.mjs`
- `evolution/openevolve/track-a-pi/evaluator.py`
- `evolution/openevolve/track-a-pi/verify_holdout.py`
- `evolution/openevolve/track-a-pi/datasets/holdout.json`
- `evolution/openevolve/track-a-pi/datasets/manifest.json`
- `evolution/openevolve/track-a-pi/track-a-pi.test.mjs`

## Pilot Summary

Live multi-generation OpenEvolve results (20 generations, 3 islands, `101.14 s`, `auto/deepseek-v4.1-flash` + `auto/deepseek-v4.1-flash-1017` via local Magpie gateway):

- **Train `combined_score`**: `0.6062 -> 0.9053` (`+0.2991`)
- **Locked Holdout `combined_score`**: `0.5902 -> 0.8921` (`+0.3019`, overfit gap `-0.0028`, verdict `keep`)
- **Locked Holdout compaction**: signal recall `0.6183 -> 0.9381` (`+0.3198`), summary tokens `8,404 -> 4,062` (`-51.7%`), prefix stability `0.2450 -> 0.8411`
- **Locked Holdout thinking gears**: safety `0.7260 -> 0.9227` (`+0.1967`), tier accuracy `0.5385 -> 0.9038` (`+0.3653`), zero hard invariant violations
- **Production code writeback**: Deferred (production files untouched) because both target modules are actively maintained upstream files (`WHI-1402`) and two surgical cleanups were identified during champion code audit.

See [`PILOT_REPORT.md`](./PILOT_REPORT.md) for full telemetry across both pilot runs, evolved heuristic diffs, operational findings, and ROI analysis.
