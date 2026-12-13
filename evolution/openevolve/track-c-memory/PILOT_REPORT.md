# OpenEvolve Track C Pilot Report: Bilingual Memory Retrieval

## 1. Executive Summary

We built a self-contained, zero-upstream-conflict OpenEvolve harness under `evolution/openevolve/track-c-memory/` mirroring LingerX's lexical memory retrieval pipeline (`apps/node-services/src/bm25.ts`, `lexical-rerank.ts`, `raw-query.ts`) and executed a real multi-generation local evolution run against the local Magpie gateway (`http://127.0.0.1:3425/v1`).

**Key outcome:**

- OpenEvolve autonomously discovered generalizable IR improvements (field-weighted BM25F over `title`/`heading`/`entities`/`text`, identifier sub-token splitting, Han unigrams + stopword filtering, light English stemming, `asOf` temporal decay + future-date suppression, and IDF-weighted coverage abstention) within **150.7 seconds** across **23 completed LLM generations**.
- On the strictly disjoint **Locked Holdout** world (**Meridian BioCloud**, 70 docs, 49 queries across 7 categories, zero overlap with the **Helios Edge** training world), the top strictly deterministic archive candidate (`88c50966`, Iter 9) improved **Combined Score by `+0.1694`** (`0.7463 -> 0.9157`), **NDCG@5 by `+0.0606`** (`0.8419 -> 0.9026`), **MRR by `+0.0952`** (`0.7817 -> 0.8770`), and **Negative Query Rejection from `0.0000 -> 1.0000`** (`7/7` unanswerable queries cleanly abstained), with **no train-to-holdout overfitting** (holdout gain `+0.1694` exceeded train gain `+0.1081`).
- **Honest production write-back verdict: NOT written back to `apps/node-services/src/bm25.ts` in this pilot PR.** Independent Locked Holdout verification (`verify_holdout.py --fail-on-regression`) caught two real disqualifying defects in raw evolved outputs:
  1. The highest train-score candidate (`79800b33`, Iter 8, train `0.8753`, holdout NDCG@5 `0.9417`) fell back to `Date.now()` when `options.asOf` was omitted — tripping Stage-1 determinism — and re-tokenized every document 3x per query (`6.4x` latency regression, `21.1ms -> 135.3ms`, up to `508ms` under load).
  2. The highest deterministic archive candidate (`88c50966`, Iter 9) tripped the `-0.02` Recall@5 anti-regression floor (`0.9921 -> 0.9683`, `-0.0238`) because single-document IDF coverage abstention (`< 0.34`) rejected one 2-hop query (`ho_q_mh_06`) whose evidence splits evenly across two documents, and still exhibited `2.7x` latency overhead (`21.1ms -> 57.7ms`) plus lowercasing before camelCase splitting.
- These exact live-run findings were immediately encoded back into `evaluator.py` (static bans on `Date.now()`, `new Date()`, `performance.now()`, and `Math.random()`) and `track-c-memory.test.mjs`, while leaving production code untouched and conflict-free.

## 2. Run Metadata & Gateway Telemetry

| Field                             | Value                                                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run Date                          | `2026-12-13`                                                                                                                                                                   |
| OpenEvolve Version / Commit       | `openevolve==0.4.1` (`45c483e456c2bff496af2b524965a3ca699ad94e`)                                                                                                               |
| Isolated Venv (outside Git)       | `~/.lingerx/openevolve/venvs/track-c-memory` (CPython 3.12.14)                                                                                                                 |
| Run Output Dir (outside Git)      | `~/.lingerx/openevolve/runs/track-c-memory/pilot-30gen-v2`                                                                                                                     |
| Hardware & Concurrency            | 24 GB Mac mini, `parallel_evaluations: 2`, `num_islands: 3`                                                                                                                    |
| Gateway & Active Model            | Local Magpie (`http://127.0.0.1:3425/v1`), `auto/deepseek-v4.1-flash-1017` (`reasoning_effort: "none"`)                                                                        |
| Configured / Completed Iterations | `30` configured / `23` completed LLM calls (`7` remaining iterations hit Mistral monthly API budget HTTP 402 at iter 24)                                                       |
| Wall-Clock Duration               | `150.7s` (~6.5s effective wall time per completed LLM iteration with 2 workers)                                                                                                |
| Token Usage (23 LLM calls)        | `496,901` total (`417,307` prompt + `79,594` completion)                                                                                                                       |
| Evaluated Candidates (excl. seed) | `20` evolved programs evaluated (`13` Stage-1 passed, `7` Stage-1 rejected -> **`35.0%` Stage-1 interception rate**; `7/26 = 26.9%` including island migrations in checkpoint) |
| Diff Parse Failures               | `0` (`100%` valid SEARCH/REPLACE diffs with `auto/deepseek-v4.1-flash-1017`)                                                                                                   |

### Local Magpie Gateway Findings (Pre-Flight Calibration)

Before the successful 30-iteration run, pre-flight diagnostics against `http://127.0.0.1:3425/v1` surfaced three important operational constraints for future LingerX OpenEvolve tracks:

1. **`auto/deepseek-v4.1-flash` reasoning timeouts**: Supports `reasoning_levels: ["low", "high", "max"]` (no `"none"`). On 6.5 KB code-diff prompts, it spent > 45-120s on chain-of-thought reasoning or hit HTTP 502 (`cut at its length, the whole output spent on reasoning`). Switching to `auto/deepseek-v4.1-flash-1017` with `reasoning_effort: "none"` cut latency to `~11-16s` with 100% valid diffs.
2. **`opencode-go/beam-contributor` tool-call wrapper**: On plain chat completions without tool schemas, OpenCode Go frequently returned `"(The model asked for a tool this session doesn't have.)"` (`diffs=0`).
3. **Mistral HTTP 422 on `body.seed`**: OpenEvolve injects `params["seed"]` whenever top-level `random_seed` is set and `api_base` hostname is not literally `api.mistral.ai`. Behind `127.0.0.1:3425`, Mistral rejected `body.seed` with HTTP 422 (`Extra inputs are not permitted`). Setting top-level `random_seed: null` while pinning `database.random_seed: 42` preserves reproducible MAP-Elites sampling without triggering HTTP 422.

## 3. Stage-1 Cascade Interception Breakdown

Stage 1 (`evaluate_stage1`, `< 1s`) caught **7 real defective candidates** before running Stage 2:

| Iteration | Program ID | Stage-1 Rejection Cause                                                             |
| --------- | ---------- | ----------------------------------------------------------------------------------- |
| 1         | `637fe310` | `searchBm25 failed to rank exact match first` (broken score ordering)               |
| 5         | `466212a5` | `searchBm25[0].coverage must be a finite number, got undefined` (contract break)    |
| 12        | `8298a6a7` | `searchBm25 failed to rank exact match first` (broken score ordering)               |
| 14        | `f9f28826` | Non-deterministic `Date.now()` / P95 latency gate                                   |
| 15        | `51ba95ce` | `Raw CJK characters found in candidate source` (caught English-only repo violation) |
| 16        | `da61f21e` | `Identifier 'phraseTokens' has already been declared` (JS syntax error)             |
| 22        | `1c2ea27a` | Non-deterministic `Date.now()` / P95 latency gate                                   |

## 4. Baseline vs Evolved Champions (Train & Locked Holdout)

All scores below are measured with `rounds=5` after double V8 warmup on strictly disjoint 70-document / 49-query worlds (`train.json` = **Helios Edge**, `holdout.json` = **Meridian BioCloud**).

### 4.1 Overall Metrics Comparison

| Metric                              | Baseline (`seed_ranker.mjs`) | Archive Clean Champion (`88c50966`, Iter 9) | Delta (`88c50966` vs Base) | Raw Train Champion (`79800b33`, Iter 8, disqualified by Stage-1 `Date.now()`) |
| ----------------------------------- | ---------------------------: | ------------------------------------------: | -------------------------: | ----------------------------------------------------------------------------: |
| **Train Combined Score**            |                     `0.7394` |                                    `0.8475` |                  `+0.1081` |                                                          `0.8753` (`+0.1359`) |
| **Holdout Combined Score**          |                     `0.7463` |                                **`0.9157`** |              **`+0.1694`** |                                                          `0.9117` (`+0.1654`) |
| **Train-minus-Holdout Gap**         |                    `-0.0069` |                                   `-0.0682` |             No overfitting |                                                    `-0.0364` (No overfitting) |
| **Holdout NDCG@5**                  |                     `0.8419` |                                    `0.9026` |              **`+0.0606`** |                                                          `0.9417` (`+0.0998`) |
| **Holdout MRR**                     |                     `0.7817` |                                    `0.8770` |              **`+0.0952`** |                                                          `0.9286` (`+0.1469`) |
| **Holdout Recall@5**                |                     `0.9921` |                                    `0.9683` |      `-0.0238` (gate fail) |                                                          `1.0000` (`+0.0079`) |
| **Holdout Neg Rejection Rate**      |                     `0.0000` |                                **`1.0000`** |        **`+1.0000`** (7/7) |                                                     `0.8571` (`+0.8571`, 6/7) |
| **Holdout Median Latency (49 q)**   |                   `21.13 ms` |                                  `57.73 ms` |       `+36.60 ms` (`2.7x`) |                                                          `135.32 ms` (`6.4x`) |
| **Holdout P95 Single-Query ms**     |                   `0.558 ms` |                                  `2.192 ms` |                `+1.634 ms` |                                                                    `3.484 ms` |
| **Code Complexity (LOC)**           |                        `119` |                                       `287` |            `+168` (`2.4x`) |                                                                `267` (`2.2x`) |
| **Independent `verify_holdout.py`** |                         PASS |              FAIL (`recall_at_5` `-0.0238`) | Blocked by anti-regression |                                   FAIL (Stage-1 `Date.now()` non-determinism) |

### 4.2 Locked Holdout Breakdown by Category

| Category (`n=7` each)   | Baseline NDCG@5 / Rej | `88c50966` NDCG@5 / Rej | `79800b33` NDCG@5 / Rej | Baseline MRR | `88c50966` MRR | `79800b33` MRR | Baseline Recall@5 | `88c50966` Recall@5 | `79800b33` Recall@5 |
| ----------------------- | --------------------: | ----------------------: | ----------------------: | -----------: | -------------: | -------------: | ----------------: | ------------------: | ------------------: |
| `zh_pure`               |              `1.0000` |                `1.0000` |                `1.0000` |     `1.0000` |       `1.0000` |       `1.0000` |          `1.0000` |            `1.0000` |            `1.0000` |
| `en_pure`               |              `0.8418` |            **`1.0000`** |                `0.9473` |     `0.7857` |   **`1.0000`** |       `0.9286` |          `1.0000` |            `1.0000` |            `1.0000` |
| `mixed_zh_en`           |              `0.7864` |            **`0.9411`** |                `0.8919` |     `0.7143` |   **`0.9286`** |       `0.8571` |          `1.0000` |            `1.0000` |            `1.0000` |
| `code_ident`            |              `0.7236` |                `0.8290` |            **`0.8418`** |     `0.6190` |       `0.7619` |   **`0.7857`** |          `1.0000` |            `1.0000` |            `1.0000` |
| `temporal_update`       |              `0.7716` |                `0.8130` |            **`0.9763`** |     `0.6429` |       `0.7143` |   **`1.0000`** |          `1.0000` |            `1.0000` |            `1.0000` |
| `multihop_paraphrase`   |              `0.9282` |                `0.8323` |            **`0.9930`** |     `0.9286` |       `0.8571` |   **`1.0000`** |          `0.9524` |            `0.8095` |        **`1.0000`** |
| `negative_unanswerable` |              `0.0000` |            **`1.0000`** |                `0.8571` |            - |              - |              - |                 - |                   - |                   - |

## 5. Algorithmic Analysis: What Worked vs What Still Needs Refinement

### What Generalized Cleanly Across Unseen Domains

1. **Field-weighted BM25F (`title: 3.0`, `entities: 2.5`, `heading: 2.0`, `text: 1.0`)**: Eliminated noisy meeting transcripts outranking concise Wiki/ADR pages (`en_pure` jumped `0.8418 -> 1.0000`, `mixed_zh_en` jumped `0.7864 -> 0.9411`).
2. **Code identifier splitting + additive sub-tokens**: Splitting `snake_case`, `kebab-case`, `camelCase`, and letter-digit boundaries (`LAB-504` vs `LAB504`, `PR#731` vs `PR731`) while retaining the full token drove `code_ident` MRR from `0.6190 -> 0.7857` (and `mixed_zh_en` MRR from `0.7143 -> 0.9286`).
3. **Stopword suppression + light English stemming + Han unigrams**: Prevented English question stopwords and Chinese filler bigrams (`\u4ec0\u4e48`, `\u600e\u4e48`) from drowning out content terms, and enabled single-Han concept matching inside continuous Han runs.
4. **Continuous `asOf` temporal decay + future-date suppression**: In `79800b33`, continuous decay past 60 days plus penalizing documents dated after `asOf` pushed `temporal_update` NDCG@5 from `0.7716 -> 0.9763` and MRR from `0.6429 -> 1.0000`.
5. **IDF-weighted coverage abstention**: Requiring a minimum fraction of IDF-weighted query mass (`>= 0.34`) rejected `6/7` to `7/7` unanswerable negative queries (vs `0/7` for baseline BM25's `.filter(score > 0)`).

### Subtle Defects Caught by Independent Verification

1. **Wall-clock leakage (`Date.now()`)**: `79800b33` defaulted `asOf ?? Date.now()`, causing sub-millisecond score drift when two calls crossed a 1ms tick. **Mitigation landed in this PR:** `evaluator.py` now statically forbids `Date.now()`, `new Date()`, `performance.now()`, and `Math.random()` in Stage 1 (covered by `track-c-memory.test.mjs`).
2. **Single-document vs multi-hop abstention**: `88c50966` rejected `ho_q_mh_06` because each of the two relevant documents covered only half of a 2-hop question (`< 0.34` individually). A clean fix for the next iteration is gating abstention on the **union IDF coverage of the top-2 documents** (or requiring a per-query unmatched high-IDF term check) rather than top-1 alone.
3. **Order-of-operations bug in `88c50966`**: Lowercasing before `splitIdentifier()` disabled `camelCase` splitting (`VaultKeyringManager`, `coldChainMonitor`, `sampleBatchRouter`), leaving `+0.10` MRR on the table in `code_ident`.
4. **Redundant tokenization latency**: Both champions re-tokenized documents 2-3x per query (`2.7x-6.4x` slower than baseline). Single-pass field tokenization + caching prepared corpus indices per corpus instance easily keeps latency `< 25ms`.

## 6. Production Write-Back Decision & Follow-Up Path

**Decision: Keep `apps/node-services/src/bm25.ts` untouched in this POC PR.**

Why:

1. **Anti-regression discipline**: Neither raw evolved candidate cleared every production bar simultaneously (`79800b33` failed Stage-1 determinism and `6.4x` latency; `88c50966` tripped the `-0.02` Recall@5 floor and `2.7x` latency).
2. **Existing test & PostgreSQL compatibility**:
   - `apps/node-services/tests/memory/bm25.test.ts` pins `searchBm25`'s exact Okapi BM25 formula to 12 decimal places (`toBeCloseTo(expected, 12)`).
   - `tokenizeSearchText` populates persisted PostgreSQL `memory_index.chunks.search_tsv` columns (`chunk-index.ts`, `wiki-semantic-search.ts`, `session-fact-index.ts`). Mutating `tokenizeSearchText` in-place (e.g., removing stopwords or adding stemming) would cause query/index token mismatch on existing user databases until a re-index migration runs.
3. **Zero upstream conflict**: Staying strictly inside `evolution/openevolve/track-c-memory/` yields `0` upstream conflict files against `simplexai-labs/linger`.

**Concrete follow-up production PR path** (once ready for surgical adoption):

- Keep `searchBm25` intact for backward compatibility and introduce a dedicated fielded hybrid lexical scorer in `apps/node-services/src/memory/search/raw-query.ts` / `lexical-rerank.ts` combining the validated discoveries above (single-pass BM25F, case-before-lowercase identifier sub-tokenization, continuous `asOf` recency past 60 days in `temporal-window.ts`, and union-top-2 IDF coverage abstention), backed by `apps/node-services/tests/memory/` regression tests.

## 7. Extension Assessment: `prompts/memory*` and `prompts/llm-wiki/`

| Dimension                | Track C Phase 1 (Lexical Ranker, Completed)                                                                                             | Track C Phase 2 (Memory Prompts Extension)                                                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Targets                  | `bm25.ts`, `lexical-rerank.ts`, `raw-query.ts`, `temporal-window.ts`                                                                    | `prompts/memory/facts/fact-extraction.md`, `prompts/memory/user-memory/update.md`, `prompts/llm-wiki/personal/routing.md`                                                                            |
| Evaluator                | Deterministic Node runner (`eval_runner.mjs`, `< 50ms`/eval)                                                                            | Existing `apps/node-services/scripts/memory-benchmark/` (LoCoMo + LongMemEval + PostgreSQL + `judge.ts`)                                                                                             |
| Eval Variance            | Zero (strictly deterministic after Stage-1 clock ban)                                                                                   | Stochastic LLM extraction + LLM judge (requires `--rounds 3` + calibrated judge)                                                                                                                     |
| Cost & Speed per 25 gens | `~2.5 min`, `~0.5M` tokens (`~$0.22` at flash pricing)                                                                                  | `~45-90 min`, `~15-30M` tokens (requires Stage-1 prompt-invariant filter + small `validate3/validate7` Stage 2 + locked `amb120/third60` holdout)                                                    |
| ROI Verdict              | **High ROI**: fast feedback loop, `+0.169` locked holdout gain in 2.5 minutes, exposed concrete production-relevant IR gaps immediately | **Medium-High ROI (gated)**: worthwhile only after locking `judge.ts` + splitting `locomo-amb120` / `longmemeval-third60` into immutable train/holdout manifests and budgeting dedicated model quota |

## 8. Overall Track C ROI Verdict

- **Infrastructure ROI: Strong.** A complete, CI-tested, zero-dependency Cascade + MAP-Elites + Locked Holdout harness now exists under `evolution/openevolve/track-c-memory/`, reproducible in 2 seconds offline (`--dry-run`) and 2.5 minutes live.
- **Discovery ROI: Strong.** In 23 iterations (~$0.22 equivalent API spend), OpenEvolve surfaced a `+0.1694` combined / `+0.0952` MRR / `+1.0000` abstention improvement that transferred cleanly to a completely unseen bilingual domain, while our independent Locked Holdout + Stage-1 gates proved their value by catching `Date.now()` non-determinism, latency regressions, and multi-hop abstention edge cases before any code touched production.
