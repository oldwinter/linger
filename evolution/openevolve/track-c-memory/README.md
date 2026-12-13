# OpenEvolve Track C: Memory Retrieval & Prompt Evolution Pilot

Offline evolutionary optimization harness for LingerX local bilingual memory retrieval (`apps/node-services/src/bm25.ts`, `apps/node-services/src/memory/search/lexical-rerank.ts`, `apps/node-services/src/memory/search/raw-query.ts`, and `apps/node-services/src/memory/search/temporal-window.ts`), with a documented extension path to offline prompt evolution for `apps/node-services/prompts/memory*` and `apps/node-services/prompts/llm-wiki/`.

## Directory Layout

| File                      | Role                                                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `seed_ranker.mjs`         | 1:1 baseline extraction of `searchBm25`, `tokenizeSearchText`, `rerankLexicalCandidates`, and `rankMemoryDocuments` with `// EVOLVE-BLOCK-START` / `// EVOLVE-BLOCK-END` delimiters.                                           |
| `eval_runner.mjs`         | Zero-dependency Node runner executing Stage-1 contract/edge-case/latency probes and Stage-2 dataset scoring (`NDCG@5`, `MRR`, `Recall@5`, `neg_rejection_rate`, median and P95 latency).                                       |
| `evaluator.py`            | OpenEvolve two-stage Cascade evaluator (`evaluate_stage1` < 1s fast gate + `evaluate_stage2` train evaluation + diagnostic `artifacts` feeding top bad cases into subsequent generations).                                     |
| `verify_holdout.py`       | Independent verifier comparing Baseline vs Champion on the locked `datasets/holdout.json` split (plus train-vs-holdout generalization gap and anti-regression exit codes).                                                     |
| `config.yaml`             | Pre-configured OpenEvolve config targeting the local Magpie gateway (`http://127.0.0.1:3425/v1`), MAP-Elites feature dimensions (`recall_at_5`, `latency_score`, `complexity`), cascade gating, and `parallel_evaluations: 2`. |
| `run_pilot.py`            | One-command driver supporting `--dry-run` (zero-LLM CI verification) and `--iterations N --out-dir <path>` (live multi-generation run + automatic holdout check).                                                              |
| `datasets/train.json`     | Synthetic bilingual training corpus (**Helios Edge**, 70 docs, 49 queries across 7 categories).                                                                                                                                |
| `datasets/holdout.json`   | Strictly disjoint locked holdout corpus (**Meridian BioCloud**, 70 docs, 49 queries across 7 categories; invisible to OpenEvolve).                                                                                             |
| `track-c-memory.test.mjs` | Zero-dependency `node:test` CI suite verifying dataset disjointness, Stage-1 guardrails, baseline determinism, dry-run execution, and holdout anti-regression exit codes.                                                      |
| `PILOT_REPORT.md`         | Full empirical report from the local multi-generation OpenEvolve pilot and Locked Holdout comparison.                                                                                                                          |

## Dataset Hygiene & Anti-Leakage Design

- **Two disjoint synthetic worlds**: `train.json` models an edge-hardware engineering workspace (**Helios Edge**), while `holdout.json` models an unrelated clinical bioinformatics workspace (**Meridian BioCloud**). Zero document IDs, query IDs, titles, document bodies, query strings, or entity codenames overlap between splits.
- **Seven balanced evaluation categories** (7 queries each, 49 per split):
  1. `zh_pure`: Pure Chinese queries with single-Han nouns, question-particle noise, and chatty Chinese meeting distractors.
  2. `en_pure`: Pure English queries with morphological inflections, natural question stopwords, and verbose transcript distractors competing against concise Wiki/ADR pages.
  3. `mixed_zh_en`: Code-switched Chinese + English + fullwidth Latin + embedded identifier queries.
  4. `code_ident`: `camelCase`, `snake_case`, file paths, version tags, and ticket/PR IDs queried in space-separated or compact forms.
  5. `temporal_update`: Superseding facts spanning > 60 days (both current `as_of` and historical `as_of` point-in-time queries where future docs must not override historical facts).
  6. `multihop_paraphrase`: Multi-document evidence recall (2-3 relevant docs per query, including `alternates` query wordings).
  7. `negative_unanswerable`: Adversarial unanswerable queries sharing real people/project names with corpus docs whose asked-about core concept is absent (tests abstention via `neg_rejection_rate`).
- **Repository English-only compliance**: All Chinese corpus strings inside `datasets/*.json` are serialized with `ensure_ascii=True` (`\uXXXX` Unicode escapes), matching `apps/node-services/tests/memory/bm25.test.ts`. At runtime, `JSON.parse` / `json.loads` decode them into genuine UTF-8 Han strings so all `\p{Script=Han}` regexes and Han tokenization paths run unmodified.

## Two-Stage Cascade Evaluation & Scoring

1. **Stage 1 (`evaluate_stage1`, < 1s)**:
   - Enforces file size, UTF-8 validity, `EVOLVE-BLOCK` markers, and ASCII-only source.
   - Blocks external imports, `require()`, network (`fetch`, `WebSocket`), filesystem/process access, `eval`/`Function`, hardcoded dataset IDs, and oversized literal lookup tables.
   - Runs isolated Node syntax, export contract, empty/symbol/long/mixed-Han edge-case safety, determinism, and a P95 single-query latency gate (`<= 35ms`).
2. **Stage 2 (`evaluate_stage2`, `train.json`)**:
   - Computes graded `ndcg_at_5` (weight `0.38`), primary-answer `mrr` (`0.24`), `recall_at_5` (`0.16`), recall-gated `neg_rejection_rate` (`0.14`, scaled by `min(1, recall_at_5 / 0.5)` so empty rankers cannot game abstention), `latency_score` (`0.05`, flat `1.0` plateau up to `45ms` median total across 49 queries), and `simplicity_score` (`0.03`).
   - Returns per-category scores and Top-K positive/negative bad cases via `EvaluationResult.artifacts` to guide targeted mutations.

## Reproducing Locally

### 1. Offline Zero-Dependency CI Tests & Dry-Run

```bash
node --test evolution/openevolve/track-c-memory/track-c-memory.test.mjs
python3 evolution/openevolve/track-c-memory/run_pilot.py --dry-run
```

### 2. Live Multi-Generation OpenEvolve Run (Isolated Venv, Outside Git)

```bash
mkdir -p ~/.lingerx/openevolve/venvs ~/.lingerx/openevolve/runs/track-c-memory
/Users/cdd/.local/bin/uv venv --python 3.12 ~/.lingerx/openevolve/venvs/track-c-memory
/Users/cdd/.local/bin/uv pip install --python ~/.lingerx/openevolve/venvs/track-c-memory/bin/python \
  "git+https://github.com/algorithmicsuperintelligence/openevolve.git@45c483e456c2bff496af2b524965a3ca699ad94e"

OPENAI_API_KEY=dummy ~/.lingerx/openevolve/venvs/track-c-memory/bin/python \
  evolution/openevolve/track-c-memory/run_pilot.py \
  --iterations 25 \
  --parallel-evaluations 2 \
  --out-dir ~/.lingerx/openevolve/runs/track-c-memory/pilot-25gen
```

### 3. Independent Locked Holdout Verification

```bash
python3 evolution/openevolve/track-c-memory/verify_holdout.py \
  --baseline evolution/openevolve/track-c-memory/seed_ranker.mjs \
  --champion ~/.lingerx/openevolve/runs/track-c-memory/pilot-25gen/best/best_program.mjs \
  --fail-on-regression \
  --json-out ~/.lingerx/openevolve/runs/track-c-memory/pilot-25gen/holdout_comparison.json \
  --markdown-out ~/.lingerx/openevolve/runs/track-c-memory/pilot-25gen/holdout_comparison.md
```

## Recommended `protected_evaluator_paths` Additions

Per evaluator-tamper guardrails, `evolution/policy.json` is intentionally untouched by this pilot PR. Once Track C graduates from POC to standing evolution infrastructure, add the following paths to `protected_evaluator_paths` in `evolution/policy.json` under a human-approved `evolution-evaluator-approved` PR:

- `evolution/openevolve/track-c-memory/evaluator.py`
- `evolution/openevolve/track-c-memory/eval_runner.mjs`
- `evolution/openevolve/track-c-memory/verify_holdout.py`
- `evolution/openevolve/track-c-memory/datasets/holdout.json`

## Extension Path: Joint Evolution of `apps/node-services/prompts/memory*` and `prompts/llm-wiki/`

LingerX already maintains a pinned LoCoMo + LongMemEval end-to-end benchmark harness at `apps/node-services/scripts/memory-benchmark/` (`locomo-validate7`, `locomo-amb120`, `longmemeval-validate3`, `longmemeval-third60`) with a calibrated judge (`judge.ts`) and disposable PostgreSQL database staging (`knowledge.ts`).

To extend Track C from deterministic lexical ranking to offline prompt evolution:

1. **Candidate Surfaces** (wrap editable instruction sections in `<!-- EVOLVE-BLOCK-START -->` / `<!-- EVOLVE-BLOCK-END -->`, keeping output schema contracts and safety/privacy invariants frozen outside the block):
   - `apps/node-services/prompts/memory/facts/fact-extraction.md`: optimize selectivity vs recall, absolute temporal conversion, and coreference resolution.
   - `apps/node-services/prompts/memory/user-memory/update.md`: optimize durable-fact updates, forget-request propagation, and section byte-budget adherence.
   - `apps/node-services/prompts/llm-wiki/personal/routing.md`: optimize entity deduplication and citation precision across `client`/`contact`/`project`/`topic`/`adr`/`runbook`/`idea`.
2. **Cascade Design**:
   - **Stage 1 (< 2s, zero LLM)**: prompt length cap, required structural headers/schema token preservation, prompt-injection/safety rule retention assertions, and unit tests (`apps/node-services/tests/memory/session-fact-extraction.test.ts`, `user-memory.test.ts`, `personal-wiki-prompts.llm-wiki.test.ts`).
   - **Stage 2 (Train split)**: fast subset (`locomo-validate7` + `longmemeval-validate3`) staged in disposable PostgreSQL with `--rounds 2` and frozen `judge.ts` protocol, returning failure transcripts as OpenEvolve artifacts.
   - **Locked Holdout**: larger held-out slice (`locomo-amb120` / `longmemeval-third60` disjoint case IDs) run ONLY on top-3 Pareto champions after evolution completes, gating promotion on multi-round majority improvement (`>= +3%` accuracy without safety/selectivity regression).
3. **Why lexical ranking ran first**: deterministic JS evaluation runs in `< 50ms` per candidate (`0` judge variance, near-zero compute), validating the entire OpenEvolve Cascade + MAP-Elites + Locked Holdout loop before paying the 100x higher token/wall-time cost of LLM-in-the-loop prompt evaluation.

## Pilot Results Summary

In a live 30-iteration local run (`23` completed LLM calls on `auto/deepseek-v4.1-flash-1017` via Magpie in `150.7s`, `35.0%` Stage-1 interception rate on evolved candidates):

- **Baseline (`seed_ranker.mjs`)** on Locked Holdout (`Meridian BioCloud`, 70 docs / 49 queries): Combined `0.7463`, NDCG@5 `0.8419`, MRR `0.7817`, Recall@5 `0.9921`, Neg Rejection `0.0000`, median latency `21.13ms`.
- **Top deterministic archive champion (`88c50966`, Iter 9)** on Locked Holdout: Combined **`0.9157` (`+0.1694`)**, NDCG@5 **`0.9026` (`+0.0606`)**, MRR **`0.8770` (`+0.0952`)**, Recall@5 `0.9683` (`-0.0238`), Neg Rejection **`1.0000` (`+1.0000`)**, median latency `57.73ms`.
- **Production write-back**: Deferred (`apps/node-services/src/bm25.ts` kept untouched) because raw evolved candidates tripped the `-0.02` Recall@5 anti-regression floor / `Date.now()` determinism / latency overhead gates and require careful `search_tsv` backward compatibility.

See [`PILOT_REPORT.md`](./PILOT_REPORT.md) for the complete experiment log, per-category Locked Holdout tables, gateway diagnostics, and follow-up engineering roadmap.
