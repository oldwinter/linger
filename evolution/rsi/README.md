# LingerX x Google Harness2 Recursive Self-Improvement (RSI)

This module extracts all live LingerX execution trajectories into redacted raw
datasets and feeds them into Google's **Harness2** framework
(`google-research/harness2`, arXiv:2610.14224) for dual-level Recursive
Self-Improvement while preserving LingerX's locked evaluator perimeter and
Fitness Scorecard ratchet (`evolution/policy.json`, `evolution/ratchet-cli.mjs`).

## Architecture

```text
  [Live LingerX Sources (Read-Only)]
    - TeamHub PostgreSQL (runs, 200k+ status/tool events, inputs, work_items,
      task_attempts, revisions, messages, decisions, agents, rooms/team.md, skills)
    - Native Runtime Transcripts (Antigravity transcript.jsonl, Pi sessions, Codex rollouts)
    - context-views.sqlite + computer-daemon*.log
            |
            v
  1. evolution/rsi/extract-trajectories.mjs  (+ redact.mjs)
       -> ~/.lingerx/rsi/raw/<snapshot>/
            manifest.json
            raw/{runs,tasks,runtime-transcripts}.jsonl
            raw/daemon-signals.json
            harness-snapshot/codex-surface/   (c1..c8 CODEX_SURFACE baseline)
            harness2-corpus/tasks/<domain>/<task>/{task.md,rollouts/,deliverables/}
            |
            v
  2. evolution/rsi/analyze-trajectories.mjs
       -> analysis/diagnostics.{json,md}      (failure clusters + domain breakdown)
       -> analysis/rsi-candidates.json        (same-domain behavioral contrast pairs)
       -> analysis/intake-findings.jsonl      (schema_version: 1 Stage-2 Intake bus)
            |
            v
  3. evolution/rsi/harness2_lingerx/run_rsi.py  (Google Harness2 Core Engine)
       - Inner Loop (Task-Level):   Propose (INV + DOM) -> Probe -> Compose
       - Outer Loop (Harnessing):   Reflect -> Persistent Domain Library
                                    (library/<mode>/<domain>/INDEX.md + EXPERIENCE.md)
       -> rsi-report.{json,md} + adopted-harness/ + adopted-harness.diff
```

## Mapping LingerX to Harness2's 8 Editable Components (`CODEX_SURFACE`)

| Harness2 Surface Path            | Runtime Role | LingerX Counterpart                                            |
| -------------------------------- | ------------ | -------------------------------------------------------------- |
| `AGENTS.md` (<= 8,000 chars)     | Always-on    | Core invariants, guardrails, durable rules, skill triggers     |
| `.agents/skills/<name>/SKILL.md` | On-demand    | Specialist workflows, verified CLI contracts, repo skills      |
| `sub_agents/<role>/AGENT.md`     | Delegated    | Live LingerX specialist agent charters (`agent_registrations`) |
| `scripts/<name>.py`              | On-demand    | Deterministic helpers and hook validators                      |
| `.codex/hooks.json`              | In-loop      | `PreToolUse` / `PostToolUse` mechanical guardrails             |

## Usage

Keep extracted raw trajectories and RSI run outputs outside git (for example
under `~/.lingerx/rsi/`).

### 1. Extract All LingerX Execution Trajectories

```bash
RAW_DIR="$HOME/.lingerx/rsi/raw/$(date +%F)"
node evolution/rsi/extract-trajectories.mjs --out "$RAW_DIR"
```

All PostgreSQL queries execute inside `BEGIN; SET TRANSACTION READ ONLY;` and
all exported text passes through `evolution/rsi/redact.mjs` to scrub API keys,
Bearer tokens, JWTs, DSN passwords, and private keys.

### 2. Run Contrastive Diagnostics and Emit Stage-2 Intake Findings

```bash
node evolution/rsi/analyze-trajectories.mjs --raw-dir "$RAW_DIR"

# Optional dry-run preview against LingerX's structured intake bus
node evolution/intake/ingest-findings.mjs \
  --input "$RAW_DIR/analysis/intake-findings.jsonl" \
  --repo oldwinter/linger --dry-run --json
```

### 3. Run Google Harness2 Dual-Level RSI

```bash
# Deterministic offline baseline & hook-probe verification (zero API cost)
python3 evolution/rsi/harness2_lingerx/run_rsi.py \
  --raw-dir "$RAW_DIR" \
  --out-dir "$HOME/.lingerx/rsi/runs/deterministic-$(date +%F)" \
  --harness2-path /path/to/google-research/harness2 \
  --mode parallel --k 1 --proposer deterministic --probe replay --max-tasks 5

# Live LLM-backed Propose-Probe-Compose + Experience Reflection via local Magpie / OpenAI-compatible gateway
python3 evolution/rsi/harness2_lingerx/run_rsi.py \
  --raw-dir "$RAW_DIR" \
  --out-dir "$HOME/.lingerx/rsi/runs/live-$(date +%F)" \
  --harness2-path /path/to/google-research/harness2 \
  --mode parallel --k 1 \
  --proposer openai_http \
  --api-base http://127.0.0.1:3425/v1 \
  --model auto/deepseek-v4.1-flash \
  --probe replay --max-tasks 3

# Or use a local agentic CLI proposer (local_claude / local_codex)
python3 evolution/rsi/harness2_lingerx/run_rsi.py \
  --raw-dir "$RAW_DIR" \
  --out-dir "$HOME/.lingerx/rsi/runs/live-cli-$(date +%F)" \
  --harness2-path /path/to/google-research/harness2 \
  --mode parallel --k 1 --proposer local_claude --probe replay --max-tasks 2
```

## Running Tests

```bash
node --test evolution/rsi/rsi.test.mjs
```
