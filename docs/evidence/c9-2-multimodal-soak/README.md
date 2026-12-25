# C9-2 Local Multimodal Gateway 24 GiB Soak & Recovery Lighthouse

This directory documents the repeatable soak harness (`scripts/local-multimodal-soak.mjs`)
and verification ledger for Round 9 challenge **C9-2** on a 24 GiB Apple Silicon Mac.

## Scope & Hard Metric Gates

| Gate | Threshold | Purpose |
| --- | --- | --- |
| Warm Chat TTFT (P50) | `<= 1000 ms` | Keep multi-turn local chat responsive under mixed load |
| Chat Decode Throughput | `>= 1.0 tok/s` | Detect stalled or thrashing decode loops |
| Chat Mid-Stream Cancel | `0` leaked slots | Ensure client disconnects release gateway concurrency gates cleanly |
| Embeddings / TTS Error Rate | `<= 2%` | Exclude intentional crash-window probes |
| Local OCR Quality (CER) | `<= 0.10` (`>= 90%` accuracy) | Matches `#43` local annotation studio OCR bar |
| Local ASR Quality (WER) | `<= 0.15` (CJK-aware) | Matches `#43` local video subtitle seek bar |
| Peak RSS & OOM Events | `<= 15.5 GiB` & `0` OOM | Matches `multimodal.Default24GBSafeBudgetBytes` on 24 GiB Macs |
| `SIGKILL` Crash Self-Heal | `<= 3` attempts + epoch fencing | Verifies `#2011` bounded exponential backoff and stale-epoch rejection |
| Post-Exit Orphan Processes | `=== 0` | Verifies clean process-group teardown on exit |

## `#1995` Hardware Fit Stop-Loss Calibration (`<= 24 GiB` Hosts)

When `local-multimodal-soak.mjs` observes either of the following on a `<= 24 GiB` host,
it emits `tier24GiB: "exclusive_only"` (`demoteFromDefaultResident: true`) in
`hardwareFitFeedback` so `#1995` hardware fit selectors do not recommend keeping that
modality resident alongside the primary LLM:

1. Cold-start latency `> 30,000 ms`, or
2. Primary LLM eviction rate `> 0.25` during mixed multimodal rotation.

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

### 2. Full 4-Hour Live 24 GiB Apple Silicon Hardware Soak

Run against a dedicated non-production Local Computer Daemon Unified Gateway loopback
endpoint (never point at a production `/Applications/LingerX.app` instance):

```bash
export LINGER_GATEWAY_API_KEY="sk-lx-..."
node scripts/local-multimodal-soak.mjs \
  --mode live \
  --gateway-url http://127.0.0.1:18789 \
  --duration-sec 14400 \
  --sigkill-count 3 \
  --json-out ./soak-24gb-4h.json \
  --markdown-out ./soak-24gb-4h.md
```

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
  - **Rounds**: `102` (510 multimodal calls + `34` mid-stream Chat cancels)
  - **Warm Chat TTFT**: P50 `0.7 ms` / P95 `1.6 ms` · Decode avg `112.91 tok/s`
  - **Embeddings / ASR / TTS / OCR**: `102/102` each · OCR CER `0.0000` · ASR WER `0.0000`
  - **Crash Recovery**: `3/3` recovered (`epoch=4`, `staleRejected=3`) · **Peak RSS**: `0.097 GiB` · **OOM**: `0` · **Orphans**: `0`
- **Full 4-Hour Live Real-Weight Run Status**: Ready for execution on a dedicated non-production 24 GiB test daemon with installed oMLX/ONNX/ASR/TTS weights using the live command above.
