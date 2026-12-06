# 24 GB Apple Silicon Local Model & Pi Harness Benchmark Suite (Phase 3)

This package implements the Go-side deterministic stress and telemetry benchmarks
for 24 GiB Apple Silicon unified-memory governance, multimodal arbitration, and
oMLX backend health and prefix warm-up behavior.

## What Is Verified

1. **10-Round 24 GiB Multimodal Arbitration Stress (`Test24GBMultimodalArbitration10RoundStress`)**:
   - Drives real `multimodal.MemoryArbiter`, `multimodal.OMLXLLMController`,
     `multimodal.MFluxAdapter`, and `multimodal.WanVideoAdapter` across 10
     consecutive cycles of:
     - Resident chat LLM (`gpt-oss-20b-MXFP4-Q8` 13.7 GiB or `Qwen3.5-9B-oQ4e` 7.5 GiB) + pinned retrieval models (1.3 GiB)
     - `mflux` local image generation (`flux2-klein-4b` via `SoftYield`, `z-image-turbo` via `Coexist`)
     - Managed sidecar idle teardown and Metal RAM reclamation (`DefaultMFluxIdleTTL = 60s`)
     - LLM reload recovery via oMLX SSD KV prefix cache
     - Explicit rejection of 14B-class OOM video models (`wan2.1-t2v-14b`, `wan2.2-14b`, `hunyuanvideo`, `skyreels-14b`) without unloading the active LLM
     - `Wan2.1-T2V-1.3B` exclusive short-clip rendering (`ExclusiveLease`)
   - Asserts zero deadlocks, zero breaches of the 15.5 GiB safe unified-memory
     ceiling (`Default24GBSafeBudgetBytes`), and collects SoftYield / recovery /
     exclusive-lease latency statistics.
2. **Concurrent Contention Safety (`Test24GBMultimodalConcurrentContentionZeroDeadlock`)**:
   - Verifies FIFO serialization, zero deadlocks, and strict budget enforcement
     under `-race` across concurrent image and video lease requests.
3. **oMLX Prefix Warm-Up & Two-Level Stall Detection (`TestOMLXWarmupTelemetryAndTwoLevelStallDetection`)**:
   - Verifies standard `max_tokens=1` prefix warm-up without `strata_pin` and
     without `X-oMLX-Cache-Store: off`, `MicroProbe` with `X-oMLX-Cache-Store: off`,
     `/admin/api/stats` sanitization, and `/admin/api/activity` stall detection
     even when `/health` continues returning HTTP 200.
4. **<= 24 GiB Unified Memory Warm-Up Policy (`Test24GBUnifiedMemoryWarmupPolicyAndGuardrails`)**:
   - Verifies `<= 24 GiB` unified-memory hosts warm only `linger-meta` (vs.
     `linger-meta` + `linger-alter-ego` on 64 GiB hosts), enforce the 15 GiB
     safe LLM ceiling, and select conservative adaptive oMLX guard limits.

## Running Locally

```bash
# Run Go stress and telemetry suite with race detector
cd apps/computer/local-daemon
go test -race -v ./internal/localmodels/benchmark/...
go test -bench=. ./internal/localmodels/benchmark

# Verify cross-platform Windows compilation
GOOS=windows GOARCH=amd64 go test -c ./internal/localmodels/benchmark -o /tmp/benchmark.test.exe

# Run the 20-case Pi multi-turn Tool Calling regression suite
pnpm --filter @linger/computer check

# Run offline CI mock benchmark report (Markdown + JSON)
node scripts/bench-local-pi-omlx.mjs --mock

# Run live hardware benchmark against a local oMLX instance on 24 GB Mac
node scripts/bench-local-pi-omlx.mjs --endpoint http://127.0.0.1:8000 --model Qwen3.5-9B-oQ4e
```
