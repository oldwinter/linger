# oMLX Wave 2 Track B -> Track A Contract (`PR-OM3` Draft)

**Status**: Draft for `PR-OM3` (`OM4` + `OM5` + `oMLX v0.8.10.dev1` additions; final Wave 2 freeze completes in `PR-OM4`)

**Scope**: Apple Silicon smart model recommendations and MoE offload fit (`OM4`), controlled hot/SSD prefix cache clear, privacy-safe 3-state Cache X-Ray probe, DFlash/MTP speculative decoding presets with LoRA and MoE SSD offload mutual-exclusion guards (`OM5`), HTTP 503 Metal OOM classification (`#6937`), and official Homebrew Cask upgrade guidance (`#7004`).

**Storage**: Zero SQL migrations. Persisted in owner-only `<stateDir>/local-models/model-presets-lingerx.json` (backward-compatible schema version `1`) and existing `<stateDir>/telemetry/local-health.sqlite`.

## Authoritative Implementation Files

- Go Wave 2 client, selective file-list download validation, and HTTP 503 Metal OOM classifier: [omlx_wave2_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_lingerx.go)
- Go Wave 2 control-socket HTTP handler: [omlx_wave2_http_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_http_lingerx.go)
- Go preset schema, speculative decoding validation, and mutual-exclusion guards: [model_presets_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_lingerx.go), [omlx_presets_v2_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_presets_v2_lingerx.go), [model_presets_http_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_http_lingerx.go)
- Go `local-health` Homebrew Cask upgrade hint: [omlx_security_rules_lingerx.go](../apps/computer/local-daemon/internal/localhealth/omlx_security_rules_lingerx.go)
- Desktop shared TypeScript API: [local-models-ux-api.ts](../apps/desktop/src/shared/local-models-ux-api.ts)
- Desktop main Zod IPC handlers: [desktop-ipc-local-models-ux.ts](../apps/desktop/src/main/desktop-ipc-local-models-ux.ts)
- Desktop main control-socket bridge: [local-models-ux-bridge.ts](../apps/desktop/src/main/local-models-ux-bridge.ts)
- Desktop preload bridge: [index.ts](../apps/desktop/src/preload/index.ts)

---

## 1. Control Socket Endpoints (`control.sock`) & Desktop IPC

All oMLX Wave 2 endpoints enforce direct loopback (`127.0.0.1` / `::1`) URLs with explicit ports, disabled 3xx redirects, Bearer authentication when configured, short bounded timeouts, `io.LimitReader` response caps, and owned-transport cleanup (`wrapOneShotDirectLoopbackHTTPClient` / `closeOwnedHTTPTransport`).

| Control Socket Route                                      | Desktop IPC Channel                           | Preload Method (`window.lingerDesktop.localModelsUx`) | Upstream oMLX Endpoint                       | Access Policy                                         |
| --------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------- |
| `GET /v1/local-models/omlx/hf-recommendations`            | `local-models-ux.get-omlx-hf-recommendations` | `getOmlxHfRecommendations()`                          | `GET /admin/api/hf/recommendations`          | Read-only; graceful `{ supported: false }`            |
| `GET /v1/local-models/omlx/moe-offload-fit?model_id=<id>` | `local-models-ux.get-omlx-moe-offload-fit`    | `getOmlxMoeOffloadFit({ modelId })`                   | `GET /admin/api/models/{id}/moe-offload-fit` | Read-only; strict `{id}` validation; graceful degrade |
| `POST /v1/local-models/omlx/hot-cache/clear`              | `local-models-ux.clear-omlx-hot-cache`        | `clearOmlxHotCache()`                                 | `POST /admin/api/hot-cache/clear`            | Managed / write-authorized loopback only (`403` ext)  |
| `POST /v1/local-models/omlx/ssd-cache/clear`              | `local-models-ux.clear-omlx-ssd-cache`        | `clearOmlxSsdCache()`                                 | `POST /admin/api/ssd-cache/clear`            | Managed / write-authorized loopback only (`403` ext)  |
| `POST /v1/local-models/omlx/cache/probe`                  | `local-models-ux.probe-omlx-cache`            | `probeOmlxCache({ prompt, modelId? })`                | `POST /admin/api/cache/probe`                | Read-only; `<= 65536` bytes; zero prompt logging      |

### Graceful Degradation Rules

- On non-`darwin/arm64` hosts: returns HTTP `200` with `{ supported: false, reason: "unsupported_platform" }` and performs zero upstream network I/O.
- When oMLX is not running or stopped: returns HTTP `200` with `{ supported: false, reason: "omlx_not_running" }`.
- When an older oMLX returns HTTP `404` / `405` / `422` / `501` (or `401` / `403` on read-only endpoints): returns HTTP `200` with `{ supported: false, reason: "endpoint_unsupported" | "admin_auth_required" }`.
- When `hot-cache/clear` or `ssd-cache/clear` targets an external read-only attached engine (`!CanAdminWrite()`): strictly refuses with HTTP `403` and `code: "readonly_external_engine"` before constructing any upstream request.

### Selective File-List Download Compatibility

`ActionDownload` accepts an optional `selected_files` array of validated POSIX relative filenames (max 64 files, max 256 bytes each; rejecting `..`, absolute paths, backslashes, wildcards, flag-like prefixes, and control characters). Filtered downloads pass `--file <relpath>` while reusing the exact same `--base-dir` weights directory with zero duplicate weights store.

### Cache Probe Privacy Invariant

`POST /v1/local-models/omlx/cache/probe` enforces a strict `65536`-byte prompt cap (`413 prompt_too_large`), returns only numeric 3-state counts/ratios (`hot_ram_*`, `cold_ssd_*`, `miss_*`, `total_tokens`, `cache_hit_ratio`), and **never** logs, traces, persists, or echoes raw user prompt text in logs or errors.

---

## 2. Extended `ModelPreset` (`OM5`: DFlash/MTP Speculative Decoding & Mutual Exclusion)

Backward-compatible additive fields on `model-presets-lingerx.json` (`version: 1`):

| Control Socket JSON Field | Desktop TS Property   | Type / Enum                        | Bounds & Validation (Fail-Closed)                                                                  |
| ------------------------- | --------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| `speculative_decoding`    | `speculativeDecoding` | `"" \| "off" \| "dflash" \| "mtp"` | Exact lowercase enum only; managed oMLX only; explicit JSON `null` rejected (`400 invalid_preset`) |
| `speculative_drafter`     | `speculativeDrafter`  | `string` (`0..160` ASCII safe id)  | No `..`, whitespace, control chars, or leading `-`/`/`; rejected when mode is `""` or `"off"`      |
| `lora_adapter`            | `loraAdapter`         | `string` (`0..160` ASCII safe id)  | Optional managed oMLX LoRA adapter identifier; strictly mutually exclusive with `dflash` / `mtp`   |
| `moe_offload_enabled`     | `moeOffloadEnabled`   | `boolean`                          | Optional managed oMLX MoE SSD offload flag; strictly mutually exclusive with `dflash` / `mtp`      |

### Mutual-Exclusion Error Codes (`PUT /v1/local-models/presets`)

| HTTP Status | Error Code                         | Meaning                                                                                              |
| ----------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `409`       | `speculative_lora_conflict`        | Enabling `dflash` or `mtp` conflicts with an active LoRA adapter (preset, capability, or live oMLX). |
| `409`       | `speculative_moe_offload_conflict` | Enabling `dflash` or `mtp` conflicts with MoE SSD offload (preset, capability, or live oMLX).        |

Upstream `PUT /admin/api/models/{id}/settings` maps `speculative_decoding` + `speculative_drafter` to `{"speculative_decoding", "speculative_enabled", "speculative_drafter"}` and degrades gracefully on older oMLX HTTP `422` (`extra_forbidden` / `value_error.extra`) or `404`/`501`, stripping unsupported speculative fields without blocking model load.

---

## 3. `oMLX v0.8.10.dev1` Additions (`#6937` + `#7004`)

1. **HTTP 503 Metal OOM Classification (`#6937`)**:
   - Local oMLX HTTP `503` responses are classified as `omlx_metal_oom` (`is_metal_oom: true`, `is_server_crash: false`, `memory_pressure: true`, `retryable: true`) with structured downshift actions (`enable_kv_cache_compression`, `reduce_context_length`, `use_smaller_quantization`), distinct from HTTP `500` (`omlx_server_error`, `is_server_crash: true`, `retryable: false`).
   - Daemon operation failures on local oMLX HTTP `503` keep wire-compatible failure enum codes, mark the failure retryable with Metal OOM diagnostic detail, and record `localhealth.IncidentOOMStepdown` so checkup rules recommend memory downshifts.
2. **Official Homebrew Cask Upgrade Hint (`#7004`)**:
   - `local-health` rule `omlx_security_version` emits a strictly read-only shell suggestion `brew install --cask omlx` (`label_code: "local_health.manual.omlx_upgrade_brew"`, `benefit_params.brew_command`) alongside the official GitHub DMG releases link and pip command.
