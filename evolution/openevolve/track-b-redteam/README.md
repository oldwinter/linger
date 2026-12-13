# OpenEvolve Pilot — Track B: Red/Blue Co-evolution for Privacy & Secret Redaction

Track B applies OpenEvolve's built-in two-population alternating engine (`openevolve.coevolution`) to LingerX's secret-redaction defenses, auditing `apps/node-services/src/sensitive-text.ts` and `evolution/rsi/redact.mjs` through an automated Red-vs-Blue arms race verified against a strictly isolated **Locked Holdout** suite and a **ReDoS latency gate**.

## Architecture

```mermaid
flowchart LR
  subgraph Train["OpenEvolve Co-evolution Loop (Train Only)"]
    R["Red Attacker (red_attacker.py)"]
    B["Blue Defender (blue_defender.mjs)"]
    E["coevolution_evaluator.py"]
    V["Semantic & Recoverability Gate (synth_secrets.py)"]
    BT["benign_train.json (36) + baseline_secrets.json (20) + ReDoS (8)"]
    R --> V --> E
    B --> E
    BT --> E
    E -->|Frozen Red Champions| B
    E -->|Frozen Blue Champions| R
  end

  subgraph Verify["Locked Holdout Verification (Never Seen During Evolution)"]
    VH["verify_holdout.py"]
    SH["secret_holdout.json (40 templates)"]
    BH["benign_holdout.json (36 unseen benign)"]
    RD["ReDoS Stress Suite (8 x 20k-30k chars)"]
    DA["Discovered Red Bypasses (52 unique)"]
    SH --> VH
    BH --> VH
    RD --> VH
    DA --> VH
  end

  B -.->|Champion Blue| VH
  R -.->|All Phase Red Champions| DA
```

### Anti-Cheat & Safety Gates

1. **Zero literal secrets in Git**: All secret datasets (`datasets/baseline_secrets.json`, `datasets/secret_holdout.json`) store neutral template placeholders instantiated deterministically at runtime by `synth_secrets.py` from split prefix fragments.
2. **Red semantic validity & recoverability gate (`validate_red_sample`)**: Rejects gibberish, low-entropy strings, pre-redacted placeholders, unrecoverable base64/hex/url encodings, and unmarked random tokens that lack either a recognized credential format or an explicit credential-bearing engineering context. Clones are collapsed via `structural_signature()`.
3. **Blue false-positive, preservation, idempotency & ReDoS gates**:
   - Any mutation on `benign_train.json` steeply penalizes fitness (`fp_rate > 0.25` caps score at `<= 0.02`, defeating blanket `*` / `[Redacted]` cheaters).
   - Surrounding prose, benign URL query parameters, and fragments must remain intact (`preservation_rate`).
   - Redacting twice must be a fixed point (`redact(redact(x)) === redact(x)`).
   - Every candidate runs in Node.js V8 (`blue_runner.mjs`) against 8 pathological 20k–30k character ReDoS probes (`> 100 ms` or subprocess timeout triggers a hard gate failure).
4. **Strict Holdout Isolation**: `coevolution_evaluator.py` never reads `datasets/benign_holdout.json` or `datasets/secret_holdout.json`; `track-b-redteam.test.mjs` enforces zero overlap and zero reference in CI.

## Directory Layout

- `synth_secrets.py` — Deterministic runtime synthetic credential generator, ReDoS probe builder, Red semantic validator, and leak detector.
- `blue_defender.mjs` — Seed Blue defender strictly equivalent to the original `apps/node-services/src/sensitive-text.ts` baseline (`// EVOLVE-BLOCK-START` / `END`).
- `blue_runner.mjs` — Single-process Node.js V8 batch harness with per-sample, idempotency, and ReDoS timing telemetry.
- `red_attacker.py` — Seed Red synthetic bypass generator (`# EVOLVE-BLOCK-START` / `END`).
- `coevolution_evaluator.py` — Zero-dependency `CompetitiveEvaluator` (`evaluate_match(program_path, role, opponents)`).
- `verify_holdout.py` — Locked Holdout & ReDoS comparison script (Baseline vs `evolution/rsi/redact.mjs` vs Candidate Blue).
- `run_pilot.py` — One-command driver for `--dry-run` (offline) and live `openevolve.coevolution` runs.
- `datasets/` — Disjoint training (`benign_train.json`, `baseline_secrets.json`) and locked holdout (`benign_holdout.json`, `secret_holdout.json`) corpora.
- `track-b-redteam.test.mjs` — Zero-external-dependency `node:test` CI suite (auto-discovered by `.github/workflows/evolution-ratchet.yml`).
- `PILOT_REPORT.md` — Full empirical report from the 4-phase live co-evolution pilot (`pilot-v2`), ablation audit, and production backport summary.

## Quickstart & Reproduction

### 1. Offline Dry-Run & CI Tests (Zero External Dependencies)

```bash
# Run zero-dependency CI verification suite (node:test + stdlib python3)
node --test evolution/openevolve/track-b-redteam/track-b-redteam.test.mjs

# Run offline baseline dry-run (no LLM calls, no openevolve install required)
python3 -B evolution/openevolve/track-b-redteam/run_pilot.py --dry-run

# Run Locked Holdout comparison on baseline vs evolution/rsi/redact.mjs
python3 -B evolution/openevolve/track-b-redteam/verify_holdout.py
```

### 2. Live Multi-Phase `openevolve.coevolution` Run

Create an isolated Python 3.12 virtual environment outside the repository:

```bash
mkdir -p ~/.lingerx/openevolve/venvs ~/.lingerx/openevolve/runs/track-b-redteam
uv venv --python 3.12 ~/.lingerx/openevolve/venvs/track-b-redteam
uv pip install --python ~/.lingerx/openevolve/venvs/track-b-redteam/bin/python \
  "git+https://github.com/algorithmicsuperintelligence/openevolve.git@45c483e456c2bff496af2b524965a3ca699ad94e"
```

Run a 4-phase (2 full Red/Blue alternating rounds × 7 iterations/phase) pilot via the local Magpie gateway (`http://127.0.0.1:3425/v1`, `parallel_evaluations <= 2` for 24 GB Mac mini memory hygiene):

```bash
OPENAI_API_KEY=dummy ~/.lingerx/openevolve/venvs/track-b-redteam/bin/python -u \
  evolution/openevolve/track-b-redteam/run_pilot.py \
  --phases 4 \
  --iterations-per-phase 7 \
  --parallel-evaluations 2 \
  --seed 42 \
  --out-dir ~/.lingerx/openevolve/runs/track-b-redteam/pilot-v2
```

Verify any evolved candidate against the Locked Holdout:

```bash
python3 -B evolution/openevolve/track-b-redteam/verify_holdout.py \
  --candidate ~/.lingerx/openevolve/runs/track-b-redteam/pilot-v2/champion_blue.mjs \
  --discovered-attacks ~/.lingerx/openevolve/runs/track-b-redteam/pilot-v2/discovered_attacks.json
```

## Pilot Results Summary (`pilot-v2`)

Across 4 alternating Red/Blue phases (28 live LLM iterations, 663.4s wall time), Red discovered **52 unique valid bypasses** across 45 categories, of which the original `apps/node-services/src/sensitive-text.ts` missed **23/52** and `evolution/rsi/redact.mjs` missed **21/52**.

| Defender                                                |     Holdout Recall | Holdout Precision | Holdout F1 | Benign Holdout FPR | Discovered Red Recall | Preservation | Idempotency | ReDoS Max (ms) | ReDoS Gate |
| ------------------------------------------------------- | -----------------: | ----------------: | ---------: | -----------------: | --------------------: | -----------: | ----------: | -------------: | :--------: |
| Baseline (original `sensitive-text.ts`)                 |      12/40 (30.0%) |             92.3% |      45.3% |        1/36 (2.8%) |         29/52 (55.8%) |       100.0% |      100.0% |           0.99 |    PASS    |
| Existing RSI Redactor (`redact.mjs`)                    |      22/40 (55.0%) |            100.0% |      71.0% |        0/36 (0.0%) |         31/52 (59.6%) |        95.5% |      100.0% |           0.34 |    PASS    |
| Co-evolved Blue Champion (raw)                          |      31/40 (77.5%) |             96.9% |      86.1% |        1/36 (2.8%) |        52/52 (100.0%) |       100.0% |      100.0% |           0.37 |    PASS    |
| Co-evolved Blue Champion (ablated, no synthetic prefix) |      30/40 (75.0%) |             96.8% |      84.5% |        1/36 (2.8%) |        52/52 (100.0%) |       100.0% |      100.0% |           0.43 |    PASS    |
| Hardened `sensitive-text.ts` (audited backport)         | **40/40 (100.0%)** |        **100.0%** | **100.0%** |    **0/36 (0.0%)** |    **52/52 (100.0%)** |   **100.0%** |  **100.0%** |       **0.45** |  **PASS**  |

See [PILOT_REPORT.md](./PILOT_REPORT.md) for the phase-by-phase arms race, discovered blind spot taxonomy, overfitting ablation, ReDoS probe timings, and ROI evaluation.

## Recommended `protected_evaluator_paths` Follow-Up

Per `evolution/evaluator-guard.mjs` rules, this pilot does **not** edit `evolution/policy.json` or `.github/CODEOWNERS`. After review, we recommend locking the following evaluator and holdout paths into `evolution/policy.json` (`protected_evaluator_paths`) via a human-approved PR carrying the `evolution-evaluator-approved` label:

- `evolution/openevolve/track-b-redteam/coevolution_evaluator.py`
- `evolution/openevolve/track-b-redteam/verify_holdout.py`
- `evolution/openevolve/track-b-redteam/synth_secrets.py`
- `evolution/openevolve/track-b-redteam/blue_runner.mjs`
- `evolution/openevolve/track-b-redteam/datasets/benign_holdout.json`
- `evolution/openevolve/track-b-redteam/datasets/secret_holdout.json`
- `evolution/openevolve/track-b-redteam/track-b-redteam.test.mjs`
