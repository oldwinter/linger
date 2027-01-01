# oMLX Wave 2 Track B -> Track A Contract (`PR-OM3` + `PR-OM4`)

**Status**: Frozen for Wave 2 Track A (Neon Desktop/Web UI)

**Scope**:

- `PR-OM3` (merged, `#3164`): Apple Silicon smart model recommendations, MoE expert offload fit, selective file-list downloads (`OM4`), controlled generation-bound hot/SSD prefix cache clear, privacy-safe 3-state Cache X-Ray probe, DFlash/MTP speculative decoding presets with bidirectional LoRA and MoE SSD offload mutual-exclusion guards (`OM5`), structured HTTP 503 Metal OOM classification (`v0.8.10.dev1 #6937`), and official Homebrew Cask upgrade guidance (`#7004`).
- `PR-OM4` (`OM6` + `OM7` + Contract Freeze): One-click local real-machine micro-benchmark (`/admin/api/bench/*` SSE stream + foreground-chat exclusive lock + cancel), read-only bypass usage history passthrough (`/admin/api/usage` with strict privacy stripping), zero-reload per-request LoRA switching (`oMLX v0.8.8 #6361` / per-adapter SSD prefix cache `#6888`), semantic model aliases (`additional_aliases` + `v0.8.10.dev1 #7056` alias load/unload), and read-only multimodal embedding capability probing (`Jina v5 omni`, `EmbeddingGemma 2`, etc.).

**Storage**: Zero SQL migrations. Persisted exclusively in owner-only `<stateDir>/local-models/model-presets-lingerx.json` (backward-compatible schema version `1`) and existing `<stateDir>/telemetry/local-health.sqlite`.

---

## Authoritative Implementation Files

- Go Wave 2 errors, structured 503 Metal OOM classifier, selective download guards, loopback client, and cache/live-conflict probes:
  - [omlx_wave2_errors_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_errors_lingerx.go)
  - [omlx_wave2_download_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_download_lingerx.go)
  - [omlx_wave2_client_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_client_lingerx.go)
  - [omlx_wave2_probe_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_probe_lingerx.go)
- Go OM6 benchmark SSE coordinator/lock, shared admission gate, SSE parser, and read-only usage passthrough:
  - [omlx_wave2_bench_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_bench_lingerx.go)
  - [omlx_wave2_bench_admission_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_bench_admission_lingerx.go)
  - [omlx_wave2_bench_sse_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_bench_sse_lingerx.go)
  - [omlx_wave2_usage_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_usage_lingerx.go)
- Go OM7 per-request LoRA validation/mutual exclusion, semantic model aliases & alias load/unload, and multimodal embedding capability probe:
  - [omlx_wave2_lora_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_lora_lingerx.go)
  - [omlx_wave2_aliases_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_aliases_lingerx.go)
  - [omlx_wave2_embeddings_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_embeddings_lingerx.go)
- Go Wave 2 control-socket HTTP handlers:
  - [omlx_wave2_http_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_http_lingerx.go)
  - [omlx_wave2_pr4_http_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_pr4_http_lingerx.go)
- Go preset schema, speculative decoding & alias validation, revision-guarded 422 stripping, and bidirectional mutual-exclusion guards:
  - [model_presets_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_lingerx.go)
  - [omlx_presets_v2_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_presets_v2_lingerx.go)
  - [model_presets_http_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_http_lingerx.go)
  - [model_presets_runtime_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_runtime_lingerx.go)
  - [model_presets_store_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_store_lingerx.go)
- Go Gateway envelope schema & generated bindings (`CapabilityLocalModelsExecute.selected_files`):
  - [envelope.schema.json](../contracts/runner-gateway/envelope.schema.json)
  - [wire.gen.go](../contracts/generated/go/runnergateway/wire.gen.go)
  - [local_models.go](../apps/computer/local-daemon/internal/daemon/local_models.go)
- Go Pi structured HTTP 503 `metal_oom` plumbing and per-request LoRA passthrough:
  - [api_error.go](../apps/computer/local-daemon/internal/provider/native/api_error.go)
  - [pi_events.go](../apps/computer/local-daemon/internal/provider/native/pi_events.go)
  - [pi_model_invoke.go](../apps/computer/local-daemon/internal/provider/native/pi_model_invoke.go)
  - [pi_model_session.go](../apps/computer/local-daemon/internal/provider/native/pi_model_session.go)
  - [pi_omlx_sampling.go](../apps/computer/local-daemon/internal/provider/native/pi_omlx_sampling.go)
  - [pi_structured_output.mjs](../apps/computer/local-daemon/internal/provider/native/pi_structured_output.mjs)
- Go `local-health` Homebrew Cask upgrade hint:
  - [omlx_security_rules_lingerx.go](../apps/computer/local-daemon/internal/localhealth/omlx_security_rules_lingerx.go)
- Desktop shared TypeScript API, preload factory, main Zod IPC handlers, control-socket bridges, and mappers:
  - [local-models-ux-api.ts](../apps/desktop/src/shared/local-models-ux-api.ts)
  - [desktop-ipc-local-models-ux.ts](../apps/desktop/src/main/desktop-ipc-local-models-ux.ts)
  - [local-models-ux-bridge.ts](../apps/desktop/src/main/local-models-ux-bridge.ts)
  - [local-models-ux-omlx-bench-bridge.ts](../apps/desktop/src/main/local-models-ux-omlx-bench-bridge.ts)
  - [local-models-ux-wave2-mappers.ts](../apps/desktop/src/main/local-models-ux-wave2-mappers.ts)
  - [local-models-ux-wave2-pr4-mappers.ts](../apps/desktop/src/main/local-models-ux-wave2-pr4-mappers.ts)
  - [index.ts](../apps/desktop/src/preload/index.ts)

---

## 1. Control Socket Endpoints (`control.sock`) & Desktop IPC Surface

All oMLX Wave 2 endpoints enforce direct loopback (`127.0.0.1` / `::1` / `localhost`) HTTP URLs with explicit ports, disabled HTTP 3xx redirects (`502 upstream_redirect_blocked`), Bearer authentication when configured, bounded response caps (`io.LimitReader`), strict `url.PathEscape` path construction, and owned-transport cleanup (`wrapOneShotDirectLoopbackHTTPClient` / `closeOwnedHTTPTransport`) with zero leaked goroutines.

| Wave 2 Item | Control Socket Route                                         | Desktop IPC Channel                                 | Preload Method (`window.lingerDesktop.localModelsUx`) | Upstream / Local Action                           | Access Policy                                                    |
| ----------- | ------------------------------------------------------------ | --------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------- |
| `OM4`       | `GET /v1/local-models/omlx/hf-recommendations`               | `local-models-ux.get-omlx-hf-recommendations`       | `getOmlxHfRecommendations()`                          | `GET /admin/api/hf/recommendations`               | Read-only; graceful `{ supported: false }`                       |
| `OM4`       | `GET /v1/local-models/omlx/moe-offload-fit?model_id=<id>`    | `local-models-ux.get-omlx-moe-offload-fit`          | `getOmlxMoeOffloadFit({ modelId })`                   | `GET /admin/api/models/{id}/moe-offload-fit`      | Read-only; unique oMLX owner; strict `{id}` validation           |
| `OM4`       | `POST /v1/local-models/omlx/download`                        | `local-models-ux.download-omlx-model`               | `downloadOmlxModel({ modelId, selectedFiles? })`      | `Library.Act(ActionDownload)` (Kit & CLI)         | Owner-only; airgap-enforced; symlink-safe weights dir checks     |
| `OM5`       | `POST /v1/local-models/omlx/hot-cache/clear`                 | `local-models-ux.clear-omlx-hot-cache`              | `clearOmlxHotCache()`                                 | `POST /admin/api/hot-cache/clear`                 | Managed / write-authorized loopback only; generation-bound       |
| `OM5`       | `POST /v1/local-models/omlx/ssd-cache/clear`                 | `local-models-ux.clear-omlx-ssd-cache`              | `clearOmlxSsdCache()`                                 | `POST /admin/api/ssd-cache/clear`                 | Managed / write-authorized loopback only; generation-bound       |
| `OM5`       | `POST /v1/local-models/omlx/cache/probe`                     | `local-models-ux.probe-omlx-cache`                  | `probeOmlxCache({ prompt, modelId? })`                | `POST /admin/api/cache/probe`                     | Read-only; `<= 65536` UTF-8 bytes; zero prompt logging           |
| `OM6`       | `POST /v1/local-models/omlx/bench/start`                     | `local-models-ux.start-omlx-bench`                  | `startOmlxBench(request)`                             | `POST /admin/api/bench/start` (SSE / JSON)        | Managed writable only; exclusive lock + foreground-chat guard    |
| `OM6`       | `POST /v1/local-models/omlx/bench/cancel`                    | `local-models-ux.cancel-omlx-bench`                 | `cancelOmlxBench({ benchId? })`                       | `POST /admin/api/bench/cancel`                    | Managed writable only; cancels local stream + releases lock      |
| `OM6`       | SSE event stream push (`Accept: text/event-stream`)          | `local-models-ux.omlx-bench-event` (main->renderer) | `onOmlxBenchEvent(callback)`                          | Streamed bounded `OMLXBenchEvent` frames          | Main-frame listener; auto-stopped on navigate/destroy/dispose    |
| `OM6`       | `GET /v1/local-models/omlx/usage?window=&limit=&model_id=`   | `local-models-ux.get-omlx-usage`                    | `getOmlxUsage({ window?, limit?, modelId? })`         | `GET /admin/api/usage`                            | Read-only (managed & attached); zero prompt/completion text      |
| `OM7`       | `POST /v1/local-models/omlx/models/load`                     | `local-models-ux.load-omlx-model-by-alias`          | `loadOmlxModelByAlias({ alias?, modelId? })`          | `POST /admin/api/models/{url.PathEscape}/load`    | Managed writable only; generation-bound; `url.PathEscape`        |
| `OM7`       | `POST /v1/local-models/omlx/models/unload`                   | `local-models-ux.unload-omlx-model-by-alias`        | `unloadOmlxModelByAlias({ alias?, modelId? })`        | `POST /admin/api/models/{url.PathEscape}/unload`  | Managed writable only; generation-bound; `url.PathEscape`        |
| `OM7`       | `GET /v1/local-models/omlx/embedding-capabilities?model_id=` | `local-models-ux.get-omlx-embedding-capabilities`   | `getOmlxEmbeddingCapabilities({ modelId? })`          | Read-only catalog / `OMLXBackend.EmbeddingModels` | Read-only; smooth text-only fallback for unknown/non-oMLX models |

### 1.1 Universal Graceful Degradation & Ownership Rules

- **Non-`darwin/arm64` hosts** (`linux`, `windows`, Intel macOS): all oMLX Wave 2 routes return HTTP `200` with `{ ok: true, data: { supported: false, reason: "unsupported_platform", ... } }` (empty arrays where applicable, `accepted: false` on downloads/actions) and perform **zero** upstream network I/O or `Library.Act` dispatches.
- **oMLX stopped or unavailable**: returns HTTP `200` with `{ ok: true, data: { supported: false, reason: "omlx_not_running", ... } }`.
- **Older oMLX server (`404` / `405` / `422` / `501`)**: returns HTTP `200` with `{ ok: true, data: { supported: false, reason: "endpoint_unsupported", ... } }`.
- **Upstream admin auth missing/rejected (`401` / `403` on read-only/probe endpoints)**: returns HTTP `200` with `{ ok: true, data: { supported: false, reason: "admin_auth_required", ... } }`.
- **Model-scoped ownership**: non-oMLX models return `{ supported: false, reason: "model_not_omlx" }`; ambiguous multi-owner model IDs return `{ supported: false, reason: "ambiguous_model_owner" }` with zero upstream calls.
- **External read-only attached engine (`!CanAdminWrite()`)**: strictly refuses every mutating route (`hot-cache/clear`, `ssd-cache/clear`, `bench/start`, `bench/cancel`, `models/load`, `models/unload`) with HTTP `403` and `code: "readonly_external_engine"` before constructing any upstream request.
- **Managed process generation change**: in-flight generation-bound mutations interrupted by a same-port restart or exit return HTTP `409` with `code: "omlx_generation_changed"`.

---

## 2. `OM4` & `OM5` Contract Details (`PR-OM3`)

### 2.1 Smart Recommendations, MoE Offload Fit, and Selective Downloads (`OM4`)

- `GET /v1/local-models/omlx/hf-recommendations` preserves `repo_id` (normalized Hugging Face `<owner>/<repo>` slug) and resolves `catalog_model_id` against the fresh local catalog snapshot (`ValidModelID` compliant; omitted when unmapped, non-oMLX, or ambiguous). Callers pass `catalog_model_id` to `POST /v1/local-models/omlx/download`.
- `POST /v1/local-models/omlx/download` and Gateway `CapabilityLocalModelsExecute` validate unique oMLX catalog membership and clean POSIX relative `selected_files` (`1..64` unique entries, `<= 256` chars, no traversal/symlinks/absolute paths), stage downloads into a private sibling directory, verify a complete 1-to-1 regular-file manifest, and atomically place ONLY requested files into the owning model's weights directory.

### 2.2 Cache Maintenance, Privacy-Safe Cache X-Ray, and Speculative Decoding (`OM5`)

- `POST /v1/local-models/omlx/cache/probe` enforces an escape-aware JSON envelope (`6 * 65536 + 4096` bytes, rejecting trailing tokens/whitespace past cap with `413 prompt_too_large`) and an exact `<= 65536` decoded UTF-8 prompt byte limit, returning only numeric 3-state counts/ratios (`hot_ram_*`, `cold_ssd_*`, `miss_*`, `total_tokens`, `cache_hit_ratio`) while never logging, persisting, or echoing raw user prompt text.
- `ModelPreset` (`model-presets-lingerx.json`, schema version `1`) additive fields from `OM5` and `OM7`:

| Control Socket JSON Field | Desktop TS Property   | Type / Enum                         | Bounds & Validation (Fail-Closed)                                                                                            |
| ------------------------- | --------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `speculative_decoding`    | `speculativeDecoding` | `"" \| "off" \| "dflash" \| "mtp"`  | Exact lowercase enum only; managed oMLX only; explicit JSON `null` rejected (`400 invalid_preset`)                           |
| `speculative_drafter`     | `speculativeDrafter`  | `string` (`0..160` ASCII safe id)   | No `..`, whitespace, control chars, or leading `-`/`/`; rejected when mode is `""` or `"off"`                                |
| `lora_adapter`            | `loraAdapter`         | `string` (`0..160` ASCII safe id)   | Optional managed oMLX LoRA adapter identifier; strictly mutually exclusive with `dflash` / `mtp`                             |
| `moe_offload_enabled`     | `moeOffloadEnabled`   | `boolean`                           | Optional managed oMLX MoE SSD offload flag; strictly mutually exclusive with `dflash` / `mtp`                                |
| `additional_aliases`      | `additionalAliases`   | `string[]` (`0..16` unique aliases) | Managed oMLX only; `^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$`; no `..`/`//`/trailing `/`/reserved/dups/self-id; `null` rejected |

### 2.3 `oMLX v0.8.10.dev1` Additions (`#6937` + `#7004`)

- **HTTP 503 Metal OOM Classification (`#6937`)**: Verified local oMLX inference HTTP `503` responses with structured Metal OOM evidence classify as `omlx_metal_oom` (`is_metal_oom: true`, `is_server_crash: false`, `memory_pressure: true`, `retryable: true`) with structured downshift actions (`enable_kv_cache_compression`, `reduce_context_length`, `use_smaller_quantization`) and record `localhealth.IncidentOOMStepdown`. Non-OOM 503 responses classify as `omlx_service_unavailable` (`retryable: false`); HTTP 500 classifies as `omlx_server_error` (`is_server_crash: true`).
- **Homebrew Cask Upgrade Guidance (`#7004`)**: `local-health` rule `omlx_security_version` emits the read-only suggestion `brew install --cask omlx` (`label_code: "local_health.manual.omlx_upgrade_brew"`, `benefit_params.brew_command`) alongside DMG and pip instructions.

---

## 3. `OM6` Contract Details (`PR-OM4`): Local Benchmark SSE & Read-Only Usage

### 3.1 One-Click Local Benchmark (`POST /v1/local-models/omlx/bench/start` & `/cancel`)

#### Request Schema (`POST /v1/local-models/omlx/bench/start`)

```json
{
  "model_id": "qwen3-8b:4bit",
  "prompt_tokens": 512,
  "output_tokens": 128,
  "runs": 3
}
```

- `model_id`: required, strict single path segment (`ValidOMLXServedModelPathSegment`; rejects empty, `..`, `/`, `\`, `%`, `?`, `#`, whitespace, control chars, `> 256` bytes).
- Numeric parameter validation & clamping:
  - Negative values fail closed (`400 invalid_bench_params`).
  - Omitted/`0` values apply defaults; positive values clamp safely on the daemon side (`Desktop Zod` enforces the bounded integer ranges at the IPC boundary):
    - `prompt_tokens`: default `512`, range `32..16384`
    - `output_tokens`: default `128`, range `16..2048`
    - `runs`: default `3`, range `1..10`
- Request body hard cap: `8 KiB`.

#### Foreground-Chat Exclusive Lock Invariant (Hard Security & UX Guarantee)

Before opening upstream `/admin/api/bench/start`, the daemon enforces a two-layer exclusive lock:

1. **Single-bench exclusion**: If another benchmark is already active or preflighting on this `OMLXBackend`, reject immediately with HTTP `409` (`code: "bench_already_running"`).
2. **Foreground-chat exclusion (Shared `Library.mu` Admission Gate + Layer 2 Live Probe)**:
   - Layer 1: Under the same `Library.mu` lock used by `AcquireUseCheckedWithError`, `AcquireAuxiliaryUseCheckedWithError`, and `EnterForegroundChat()`, `StartBench` atomically verifies `activeInferenceLeases == 0 && supplementalForegroundChats == 0` and registers a preemptible `omlxBenchReservation`, then atomically commits dispatch under `Library.mu` right before calling upstream `/admin/api/bench/start`. Any foreground chat lease or supplemental foreground chat session arriving at any point never blocks on benchmarks: it atomically updates foreground occupancy under `Library.mu`, marks the benchmark reservation preempted, and fires its non-blocking cancel handle immediately (`409 busy_active_chat` before dispatch with `0` upstream `bench/start` calls, or immediate bounded `/admin/api/bench/cancel` if already running).
   - Layer 2: Probe loopback `GET /admin/api/activity`. If `active_requests > 0`, `waiting > 0`, `prefilling > 0`, or `generating > 0`, reject immediately with HTTP `409` (`code: "busy_active_chat"`).
   - Foreground chat is **never** interrupted, preempted, queued behind a benchmark, or unloaded.
3. **Cancellation & Lock Release**:
   - `POST /v1/local-models/omlx/bench/cancel` (optional `{"bench_id": "..."}`), foreground-chat preemption, SSE client disconnect / context cancellation / renderer navigation, response-header timeout, or post-dispatch SSE/non-SSE read/parse failure immediately cancels the local stream context, synchronously completes one bounded loopback `POST /admin/api/bench/cancel` (`<= 2s`) before releasing the exclusive lock via `defer`, and tears down all owned HTTP transports (`+0` leaked goroutines). Explicit non-accepting HTTP rejections (`3xx`, `400`, `401`, `403`, `404`, `405`, `409`, `422`, `501`) release the slot without issuing a spurious cancel.

#### SSE Stream & Bounded Event Schema (`Accept: text/event-stream`)

Preflight refusals (`400`/`403`/`409`/`502`) and unsupported degradations (`200 { ok: true, data: { supported: false, reason } }`) return standard JSON envelopes **before** switching to `Content-Type: text/event-stream; charset=utf-8`. Once upstream accepts (`200`), the daemon streams bounded SSE frames (`event: progress`, `event: done`, `event: error`) capped at `64 KiB` per event, `4096` total events, and `5 minutes` max duration:

```json
{
  "bench_id": "bench-a1b2c3d4e5f60708",
  "model_id": "qwen3-8b:4bit",
  "phase": "starting | warmup | prefill | decode | running | completed | cancelled | failed",
  "progress": 0.5,
  "run": 1,
  "total_runs": 3,
  "prefill_tok_s": 820.1,
  "decode_tok_s": 64.25,
  "ttft_ms": 88.0,
  "prompt_tokens": 512,
  "output_tokens": 128,
  "status": "running | completed | cancelled | failed",
  "error_code": "",
  "observed_at": "2026-12-30T00:00:00Z"
}
```

Non-SSE JSON callers receive `{ ok: true, data: OMLXBenchResult }` with aggregated metrics and bounded `events`.

### 3.2 Read-Only Bypass Usage History (`GET /v1/local-models/omlx/usage`)

- Query parameters (strictly allowlisted — any unknown parameter key, duplicate key, or malformed query string fails closed with `400 invalid_usage_query` without echoing parameter values; invalid `model_id` fails closed with `400 invalid_model_id`):
  - `window`: `"1h" | "6h" | "24h" | "7d" | "30d" | "all"` (default `"24h"`)
  - `limit`: integer `1..500` (default `100`)
  - `model_id`: optional strict `ValidOMLXServedModelPathSegment`
- **Privacy Hard Invariant**: The daemon decodes and forwards **only** sanitized aggregate counters (`requests`, `prompt_tokens`, `completion_tokens`, `cached_tokens`), speed/latency averages (`avg_prefill_tok_s`, `avg_decode_tok_s`, `avg_ttft_ms`), timestamps, and sanitized model IDs. Raw `prompt`, `completion`, `messages`, or response text is **never** decoded, persisted, logged, or returned.
- Works read-only on both managed and external attached loopback oMLX instances; older oMLX `404`/`405`/`422`/`501` degrades smoothly to `{ supported: false, reason: "endpoint_unsupported", models: [], buckets: [] }`.

---

## 4. `OM7` Contract Details (`PR-OM4`): Per-Request LoRA, Semantic Aliases & Multimodal Embeddings

### 4.1 Zero-Reload Per-Request LoRA Switching (`oMLX v0.8.8 #6361`)

- Supported across both `localmodels` (`BuildOMLXPerRequestLoRAPayload` / `PostChatCompletionWithLoRA`) and `provider/native` (`PiRequestOptions.LoRAAdapter` -> `pi_structured_output.mjs` `before_provider_request` injection of `payload.lora_adapter` exclusively on verified local loopback oMLX targets, stripped for all cloud/BYOK/external-gateway/non-oMLX models).
- **Strict Security Validation**: Rejects empty, `.`, `..`, path traversal, absolute paths, Windows drive prefixes, leading `-`, double/trailing slashes, whitespace, `?`/`#`/`%`/`\`, control/NUL bytes, and `> 160` bytes. When authorized LoRA root directories are provided, relative paths are resolved through `filepath.EvalSymlinks` and fail closed if the target escapes the canonical root.
- **Mutual-Exclusion Guardrail**: If the active preset or live oMLX settings enable `dflash` or `mtp` speculative decoding, per-request LoRA fails closed with `ErrSpeculativeLoRAConflict` (never silently overriding speculative decoding). Unreadable live conflict state fails closed with `ErrSpeculativeConflictStateUnknown`.
- **Legacy oMLX Degradation**: HTTP `422` (`extra_forbidden` / `value_error.extra` on `lora_adapter`) or `400` unknown/unsupported LoRA error returns structured `OMLXPerRequestLoRADegradation` (`supported: false`, `code: "per_request_lora_unsupported"`, `fallback_allowed: true`) instead of silently dropping LoRA or hanging chat.

### 4.2 Semantic Model Aliases (`additional_aliases` & `v0.8.10.dev1 #7056` Alias Load/Unload)

- Persisted on `ModelPreset.additional_aliases` (managed writable oMLX only; `capabilities.supports_additional_aliases: true`).
- Strict validation (identical in Go and Desktop Zod):
  - At most `16` aliases (`MaxOMLXAdditionalAliases = 16`).
  - Each alias matches `^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$`, forbidding `..`, `//`, trailing `/`, whitespace, control chars, reserved tokens (`default`, `pi-default`, `auto`, `all`, `none`, `off`, `null`, `undefined`, `admin`, `health`, `status`, `models`, `v1`, `system`, `bench`, `usage`, `cache`), case-insensitive duplicates, and collision with the model's canonical `model_id`.
  - Explicit JSON `null` is rejected (`400 invalid_preset`); empty array `[]` clears aliases; omitted preserves existing aliases.
  - Upstream `PUT /admin/api/models/{id}/settings` maps to `{"additional_aliases": [...]}`. On older oMLX HTTP `422 extra_forbidden`, `additional_aliases` is stripped cleanly without breaking sibling preset fields and reported in `degraded_capabilities` / `unsupported_fields`.
- Alias-aware Load / Unload (`POST /v1/local-models/omlx/models/load` and `/unload`):
  - Request body: `{ "alias": "team/coder:v1" }` or `{ "model_id": "qwen3-8b:4bit" }`.
  - Path segment is always escaped via `url.PathEscape(target)` (`/admin/api/models/team%2Fcoder:v1/load` or `/unload`; Go `url.PathEscape` encodes path separators such as `/` as `%2F` while preserving RFC 3986 `pchar` characters such as `:`).
  - Managed writable oMLX only (external read-only engine returns `403 readonly_external_engine`).

### 4.3 Read-Only Multimodal Embedding Capability Probe

- `GET /v1/local-models/omlx/embedding-capabilities` (optional `?model_id=<id>`) returns read-only structured capability profiles discovered from oMLX's model catalog without modifying `internal/localmodels/multimodal/**`:

```json
{
  "ok": true,
  "data": {
    "supported": true,
    "models": [
      {
        "model_id": "jina-embeddings-v5-omni",
        "served_model": "jina-embeddings-v5-omni",
        "state": "loaded",
        "family": "jina-v5-omni",
        "multimodal": true,
        "modalities": ["text", "image", "audio"],
        "capabilities": ["embedding", "multimodal_embedding"],
        "dimensions": 1024,
        "context_length": 32768
      },
      {
        "model_id": "embeddinggemma-2-300m",
        "served_model": "embeddinggemma-2-300m",
        "state": "loaded",
        "family": "embeddinggemma-2",
        "multimodal": true,
        "modalities": ["text", "image"],
        "capabilities": ["embedding", "multimodal_embedding"],
        "dimensions": 768,
        "context_length": 8192
      }
    ],
    "observed_at": "2026-12-30T00:00:00Z"
  }
}
```

- Explicit upstream `modalities` / `supported_modalities` / `input_modalities` / `capabilities` / `embedding_dimensions` take precedence; known Apple Silicon multimodal embedding families (`jina-v5-omni`, `jina-embeddings-v4`/`clip`, `embeddinggemma-2`, `vl-embed`/`siglip`) supply structured defaults when upstream omits them; unknown or text-only models degrade smoothly to `multimodal: false`, `modalities: ["text"]`, `capabilities: ["embedding"]`.

---

## 5. Complete Wave 2 Structured Error Code Enumeration

| HTTP Status | Error Code                                 | Scope / Trigger                                                                                              |
| ----------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `400`       | `invalid_model_id`                         | Model ID or alias failed strict path/character validation.                                                   |
| `400`       | `invalid_bench_params`                     | Negative or malformed benchmark parameters or invalid `bench_id`.                                            |
| `400`       | `invalid_usage_query`                      | Unknown, duplicate, malformed, unsupported `window`, or out-of-range `limit` (`1..500`) on `/omlx/usage`.    |
| `400`       | `invalid_additional_aliases`               | Malformed, reserved, colliding, duplicate, or `> 16` aliases in `additional_aliases`.                        |
| `400`       | `invalid_selected_files`                   | Unsafe, duplicate, non-relative, colliding, or symlink-traversing `selected_files`.                          |
| `400`       | `invalid_preset`                           | Preset schema error or explicit `null` on a non-nullable field.                                              |
| `400`       | `read_only_engine`                         | Preset write/delete attempted on an external or unmanaged engine.                                            |
| `400`       | `unsupported_preset_field`                 | oMLX-only preset field sent to a non-oMLX or unmanaged engine.                                               |
| `403`       | `readonly_external_engine`                 | Mutating oMLX admin action (`cache/clear`, `bench/*`, `models/load` and `models/unload`) on attached engine. |
| `403`       | `airgap_blocked`                           | Model download blocked while Air-Gapped Mode is active.                                                      |
| `409`       | `busy_active_chat`                         | Benchmark refused because a foreground chat or inference request is active.                                  |
| `409`       | `bench_already_running`                    | Concurrent second benchmark refused while one benchmark is already executing.                                |
| `409`       | `omlx_generation_changed`                  | Managed oMLX restarted or stopped while a generation-bound mutation was in flight.                           |
| `409`       | `speculative_lora_conflict`                | Bidirectional conflict between `dflash`/`mtp` and LoRA (preset, live, or per-request).                       |
| `409`       | `speculative_moe_offload_conflict`         | Bidirectional conflict between `dflash`/`mtp` and MoE SSD offload.                                           |
| `409`       | `mutually_exclusive_prerequisite_rejected` | Mandatory disable prerequisite rejected by upstream oMLX; dependent enable aborted.                          |
| `413`       | `prompt_too_large` / `payload_too_large`   | Cache probe prompt `> 65536` UTF-8 bytes or HTTP body exceeded safety cap.                                   |
| `502`       | `upstream_redirect_blocked`                | Upstream loopback oMLX returned an HTTP 3xx redirect (strictly refused).                                     |
| `502`       | `bench_stream_overflow`                    | Upstream benchmark SSE stream exceeded per-event byte (`64 KiB`) or count (`4096`) cap.                      |
| `503`       | `speculative_conflict_check_unavailable`   | Live oMLX settings unreadable/malformed when verifying mutual exclusion (fail-closed).                       |
| `503` (inf) | `omlx_metal_oom`                           | Verified local oMLX inference HTTP 503 Metal memory pressure (`retryable: true`).                            |
| `422` (inf) | `per_request_lora_unsupported`             | Older oMLX rejected per-request `lora_adapter` (`fallback_allowed: true`).                                   |

---

## 6. Neon Wave 2 Track A UI Consumption & Copy Redlines

1. **Everyday Mode Plain Human Language**:
   - **Forbidden jargon** in Everyday Mode UI copy: `Affine4`, `Affine8`, `KV`, `turboquant`, `CVE`, `extra_forbidden`, `custom_kernels`, `Pydantic`, `SSE`, `DFlash`, `MTP`, `LoRA`, `MoE`, `TTFT`, `prefill_tok_s`, `decode_tok_s`, `additional_aliases`.
   - Use plain, calm, outcome-focused descriptions instead:
     - Smart recommendations (`OM4`): "Recommended for your Mac" with plain fit labels (e.g. "Runs smoothly", "Uses SSD assist") and one-click install.
     - Cache maintenance & X-Ray (`OM5`): "Saved conversation speed cache" — "Clear memory cache" / "Clear disk cache", showing simple hit percentage rather than raw block/slab internals.
     - Faster reply mode (`OM5` speculative decoding): "Draft speed boost" with a clear disabled explanation when a style adapter or large-model disk assist is active.
     - One-click speed test (`OM6`): "Test model speed on this Mac" showing simple progress, reading speed, writing speed, and first-reply response time; when `busy_active_chat` occurs, show a calm message: "Finish or pause your active chat before running a speed test."
     - Local usage history (`OM6`): "Local activity summary" showing total conversations/requests and token counts only (never implying prompt storage).
     - Style adapters & short names (`OM7`): "Style add-on" (per-request adapter) and "Short names" (aliases), plus calm modality badges ("Text", "Images", "Audio") for multimodal search/embedding models.
2. **Platform & Engine Visibility Redlines**:
   - On non-`darwin/arm64` hosts or when any endpoint returns `{ supported: false, reason: "unsupported_platform" }`: render **zero** oMLX Wave 2 panels, tabs, badges, or error banners (zero cross-platform noise).
   - When `supported: false` with `reason: "endpoint_unsupported"`, show a quiet inline note suggesting an oMLX update rather than an error toast.
   - For external read-only attached oMLX (`capabilities.readOnly === true` or `readonly_external_engine`), hide or disable mutating buttons (`Clear Cache`, `Run Speed Test`, `Aliases`, `Load/Unload`) while still allowing read-only recommendations, usage summary, cache inspection, and embedding capability badges.
   - **Strict Non-Goals**: Never expose oMLX built-in MCP servers, Web Search, or standalone chat UIs, and never replace Linger's cross-platform `voice-runtime` or `mflux`/`Wan` image/video arbitration layers.
