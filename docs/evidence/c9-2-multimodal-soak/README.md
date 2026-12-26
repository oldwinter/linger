# C9-2 Local Multimodal Gateway 24 GiB Soak & Recovery Lighthouse

This directory documents the repeatable soak harness (`scripts/local-multimodal-soak.mjs`)
and verification ledger for Round 9 challenge **C9-2** on a 24 GiB Apple Silicon Mac.

## Honesty Contract (Zero False-Green Ledgers)

Every gate emits a strict tri-state status: `"pass" | "fail" | "unmeasured"`.

- **`PASS` (exit code `0`)**: all 8 gates were genuinely measured and passed.
- **`FAIL` (exit code `1`)**: one or more measured gates failed.
- **`INCOMPLETE_UNMEASURED` (exit code `2`)**: zero failures, but one or more gates
  lacked live observation inputs (for example `--mode live` run without `--target-pid`
  or `--corpus-dir`, or non-destructive live mode where `crashRecovery` and post-exit
  `orphans` are not triggered). Unmeasured metrics explicitly report `null` / `N/A`
  and `UNMEASURED` rather than fabricating `0.0000` CER/WER or `3/0 PASS`.

## Scope & Hard Metric Gates

| Gate                        | Threshold                       | Purpose                                                                                                                |
| --------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Warm Chat TTFT (P50)        | `<= 1000 ms`                    | Keep multi-turn local chat responsive under mixed load                                                                 |
| Chat Decode Throughput      | `>= 1.0 tok/s`                  | Detect stalled or thrashing decode loops                                                                               |
| Chat Mid-Stream Cancel (Go) | `0` leaked slots                | The Go test checks slot release. The CLI only counts client cancellations.                                             |
| Embeddings / TTS Error Rate | `<= 2%`                         | Exclude intentional crash-window probes                                                                                |
| Local OCR Quality (CER)     | `<= 0.10` (`>= 90%` accuracy)   | Matches `#43` local annotation studio OCR bar (`--corpus-dir` required in live mode)                                   |
| Local ASR Quality (WER)     | `<= 0.15` (CJK-aware)           | Matches `#43` local video subtitle seek bar (`--corpus-dir` required in live mode)                                     |
| Peak RSS & live targets     | `<= 15.5 GiB`, no missing roots | Matches `multimodal.Default24GBSafeBudgetBytes` on 24 GiB Macs (`--target-pid` required in live mode)                  |
| `SIGKILL` Crash Self-Heal   | `<= 3` attempts + epoch fencing | Verifies `#2011` bounded exponential backoff and stale-epoch rejection (`--mode mock` only)                            |
| Post-Exit Orphan Processes  | `=== 0`                         | Verifies clean process-group teardown on exit (`--mode mock`; live mode detects defunct children under `--target-pid`) |

Gates compare unrounded measurements, including RSS bytes, CER and WER.
A disappearing target fails
the gate, while a missed process-tree sample leaves an otherwise healthy gate
unmeasured. Process snapshots cannot identify OOM kills, so live OOM counts stay
`null`. Chat throughput uses completion tokens from usage when available and
nonempty content deltas as an estimate otherwise. A completed stream requires
both content and the terminal `[DONE]` event.

## `#1995` Hardware Fit Stop-Loss Calibration (`<= 24 GiB` Hosts)

When `local-multimodal-soak.mjs` observes either of the following on a `<= 24 GiB` host,
it emits `tier24GiB: "exclusive_only"` (`demoteFromDefaultResident: true`) in
`hardwareFitFeedback` so `#1995` hardware fit selectors do not recommend keeping that
modality resident alongside the primary LLM:

1. Cold-start latency `> 30,000 ms`, or
2. Observed primary LLM eviction rate `> 0.25` (measured via `/v1/models` `linger.state` transitions; when not exposed by a gateway, `llmEvictionMeasured` is `false` and non-demoted auxiliary modalities report `tier24GiB: "unverified"`).

## Repeatable Commands

### 1. Deterministic CI / Multi-Process Mock Soak (All 5 Endpoints + 3x Crash Recovery)

```bash
node scripts/local-multimodal-soak.mjs \
  --mode mock \
  --duration-sec 10 \
  --sigkill-count 3 \
  --json-out ./soak-report.json \
  --markdown-out ./soak-ledger.md
```

### 2. Live 4-Hour 24 GiB Apple Silicon Hardware Soak

Run against a dedicated non-production Local Computer Daemon Unified Gateway loopback
endpoint (never point at a production `/Applications/LingerX.app` instance). Pass
`--target-pid <daemon_pid>` to measure real daemon + oMLX/ONNX process-tree RSS and
`--corpus-dir <dir>` (containing `manifest.json` + labeled PNG/WAV samples) to measure
real OCR CER and ASR WER:

```bash
export LINGER_GATEWAY_API_KEY="sk-lx-..."
node scripts/local-multimodal-soak.mjs \
  --mode live \
  --gateway-url http://127.0.0.1:18789 \
  --target-pid <test_daemon_pid> \
  --corpus-dir ./path/to/labeled-corpus \
  --duration-sec 14400 \
  --json-out ./soak-24gb-4h.json \
  --markdown-out ./soak-24gb-4h.md
```

Without `--corpus-dir`, live mode runs connectivity and latency smoke checks on `/v1/ocr`
and `/v1/audio/transcriptions` (tolerating empty transcripts on synthetic fixtures) and
honestly marks OCR CER and ASR WER as `UNMEASURED`.

### 3. Go `-race` 5-Endpoint Gateway Soak & 24 GiB Arbitration Suite

```bash
cd apps/computer/local-daemon
go test -race -count=1 ./internal/unifiedgateway/...
go test -race -count=1 ./internal/localmodels/benchmark/...
```

## Verified Baseline Ledger (2026-12-25 · 24 GiB Apple Silicon arm64, 12 cores)

All verification below ran inside isolated workspaces without touching `/Applications/LingerX.app`
or downloading external model weights:

- **Go `-race` 5-Endpoint Gateway Soak (`TestMultimodalFiveEndpointMixedSoakAndRecovery`)**:
  `PASS` (Chat SSE + mid-stream cancel, Embeddings, ASR `json` + `verbose_json`, TTS WAV + streaming PCM,
  OCR multipart/JSON/raw + Air-Gap toggle + 3x transient crash recovery; `0` leaked slots, `0` races, `0` secret leaks).
- **Go `-race` 24 GiB Multimodal Arbitration & Warm-Up Suite (`internal/localmodels/benchmark`)**:
  `PASS` (10-round 24 GiB SoftYield/Coexist/ExclusiveLease stress, `<= 15.5 GiB` ceiling enforced, `0` deadlocks).
- **Multi-Process Mock Soak (`node scripts/local-multimodal-soak.mjs --mode mock --duration-sec 6 --sigkill-count 3`)**:
  - **Verdict**: `PASS` (8/8 gates measured and passed, `0` unmeasured)
  - **Warm Chat TTFT / Throughput / Cancels**: all within `< 1000 ms` P50 and `>= 1.0 tok/s` gates with clean mid-stream cancellation
  - **OCR CER / ASR WER**: `0.0000` / `0.0000` against built-in multilingual fixtures
  - **Crash Recovery**: `3/3` recovered (`epoch=4`, `staleRejected=3`) · **OOM**: `0` · **Orphans**: `0`
- **Live Honesty & Corpus Regression Suite (`scripts/local-multimodal-soak.test.ts`)**:
  - Verifies `--mode live` without `--target-pid`/`--corpus-dir` reports `INCOMPLETE_UNMEASURED`, tolerates empty text on blank synthetic fixtures, and never fabricates `0.0000` CER/WER or `3/0 PASS`;
  - Verifies `--mode live` with `--target-pid` + `--corpus-dir` measures real process-tree RSS and CER/WER while blocking symlink escapes and `..` traversal.
- **Full 4-Hour Live Real-Weight Run Status**: Ready for execution on a dedicated non-production 24 GiB test daemon with installed oMLX/ONNX/ASR/TTS weights using the live command above.
