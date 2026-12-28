# oMLX Wave 2 Track B -> Track A Contract (`PR-OM3` Draft)

**Status**: Draft for `PR-OM3` (`OM4` + `OM5` + `oMLX v0.8.10.dev1` additions; final Wave 2 freeze completes in `PR-OM4`)

**Scope**: Apple Silicon smart model recommendations, MoE offload fit, and selective file-list downloads (`OM4`), controlled generation-bound hot/SSD prefix cache clear, privacy-safe 3-state Cache X-Ray probe, DFlash/MTP speculative decoding presets with bidirectional LoRA and MoE SSD offload mutual-exclusion guards (`OM5`), structured HTTP 503 Metal OOM classification (`#6937`), and official Homebrew Cask upgrade guidance (`#7004`).

**Storage**: Zero SQL migrations. Persisted in owner-only `<stateDir>/local-models/model-presets-lingerx.json` (backward-compatible schema version `1`) and existing `<stateDir>/telemetry/local-health.sqlite`.

## Authoritative Implementation Files

- Go Wave 2 errors, structured 503 Metal OOM classifier, selective download guards, loopback client, and cache/live-conflict probes: [omlx_wave2_errors_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_errors_lingerx.go), [omlx_wave2_download_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_download_lingerx.go), [omlx_wave2_client_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_client_lingerx.go), [omlx_wave2_probe_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_probe_lingerx.go)
- Go Wave 2 control-socket HTTP handler: [omlx_wave2_http_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_wave2_http_lingerx.go)
- Go preset schema, speculative decoding validation, revision-guarded 422 stripping, generation-bound conflict revalidation, and bidirectional mutual-exclusion guards: [model_presets_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_lingerx.go), [omlx_presets_v2_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_presets_v2_lingerx.go), [model_presets_http_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_http_lingerx.go), [model_presets_runtime_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_runtime_lingerx.go), [model_presets_store_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_store_lingerx.go)
- Go Gateway envelope schema & generated bindings (`CapabilityLocalModelsExecute.selected_files`): [envelope.schema.json](../contracts/runner-gateway/envelope.schema.json), [wire.gen.go](../contracts/generated/go/runnergateway/wire.gen.go), [local_models.go](../apps/computer/local-daemon/internal/daemon/local_models.go)
- Go Pi structured HTTP 503 `metal_oom` plumbing: [api_error.go](../apps/computer/local-daemon/internal/provider/native/api_error.go), [pi_events.go](../apps/computer/local-daemon/internal/provider/native/pi_events.go)
- Go `local-health` Homebrew Cask upgrade hint: [omlx_security_rules_lingerx.go](../apps/computer/local-daemon/internal/localhealth/omlx_security_rules_lingerx.go)
- Desktop shared TypeScript API: [local-models-ux-api.ts](../apps/desktop/src/shared/local-models-ux-api.ts)
- Desktop main Zod IPC handlers: [desktop-ipc-local-models-ux.ts](../apps/desktop/src/main/desktop-ipc-local-models-ux.ts)
- Desktop main control-socket bridge & Wave 2 mappers: [local-models-ux-bridge.ts](../apps/desktop/src/main/local-models-ux-bridge.ts), [local-models-ux-wave2-mappers.ts](../apps/desktop/src/main/local-models-ux-wave2-mappers.ts)
- Desktop preload bridge: [index.ts](../apps/desktop/src/preload/index.ts)

---

## 1. Control Socket Endpoints (`control.sock`) & Desktop IPC

All oMLX Wave 2 endpoints enforce direct loopback (`127.0.0.1` / `::1`) URLs with explicit ports, disabled 3xx redirects, Bearer authentication when configured, short bounded timeouts, `io.LimitReader` response caps, and owned-transport cleanup (`wrapOneShotDirectLoopbackHTTPClient` / `closeOwnedHTTPTransport`).

| Control Socket Route                                      | Desktop IPC Channel                           | Preload Method (`window.lingerDesktop.localModelsUx`) | Upstream / Local Action                      | Access Policy                                                |
| --------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------ |
| `GET /v1/local-models/omlx/hf-recommendations`            | `local-models-ux.get-omlx-hf-recommendations` | `getOmlxHfRecommendations()`                          | `GET /admin/api/hf/recommendations`          | Read-only; graceful `{ supported: false }`                   |
| `GET /v1/local-models/omlx/moe-offload-fit?model_id=<id>` | `local-models-ux.get-omlx-moe-offload-fit`    | `getOmlxMoeOffloadFit({ modelId })`                   | `GET /admin/api/models/{id}/moe-offload-fit` | Read-only; unique oMLX owner; strict `{id}` validation       |
| `POST /v1/local-models/omlx/hot-cache/clear`              | `local-models-ux.clear-omlx-hot-cache`        | `clearOmlxHotCache()`                                 | `POST /admin/api/hot-cache/clear`            | Managed / write-authorized loopback only; generation-bound   |
| `POST /v1/local-models/omlx/ssd-cache/clear`              | `local-models-ux.clear-omlx-ssd-cache`        | `clearOmlxSsdCache()`                                 | `POST /admin/api/ssd-cache/clear`            | Managed / write-authorized loopback only; generation-bound   |
| `POST /v1/local-models/omlx/cache/probe`                  | `local-models-ux.probe-omlx-cache`            | `probeOmlxCache({ prompt, modelId? })`                | `POST /admin/api/cache/probe`                | Read-only; `<= 65536` UTF-8 bytes; zero prompt logging       |
| `POST /v1/local-models/omlx/download`                     | `local-models-ux.download-omlx-model`         | `downloadOmlxModel({ modelId, selectedFiles? })`      | `Library.Act(ActionDownload)` (Kit & CLI)    | Owner-only; airgap-enforced; symlink-safe weights dir checks |

### Graceful Degradation & Ownership Rules

- On non-`darwin/arm64` hosts: all six oMLX Wave 2 routes (including `POST /v1/local-models/omlx/download`) return HTTP `200` with `{ supported: false, reason: "unsupported_platform" }` (and `accepted: false` on download) and perform zero upstream network I/O or `Library.Act` dispatches.
- When oMLX is not running or stopped: returns HTTP `200` with `{ supported: false, reason: "omlx_not_running" }`.
- When an older oMLX returns HTTP `404` / `405` / `422` / `501` (or `401` / `403` on read-only endpoints): returns HTTP `200` with `{ supported: false, reason: "endpoint_unsupported" | "admin_auth_required" }`.
- On model-scoped endpoints (`moe-offload-fit` and model-scoped `cache/probe`), a non-oMLX model returns `{ supported: false, reason: "model_not_omlx" }` and an ambiguous multi-owner model ID returns `{ supported: false, reason: "ambiguous_model_owner" }` with zero upstream calls.
- When `hot-cache/clear` or `ssd-cache/clear` targets an external read-only attached engine (`!CanAdminWrite()`): strictly refuses with HTTP `403` and `code: "readonly_external_engine"` before constructing any upstream request.
- When a managed oMLX process restarts or exits on the same port while `hot-cache/clear` or `ssd-cache/clear` is in flight: the generation-bound request is cancelled and rejected with HTTP `409` and `code: "omlx_generation_changed"`.

### Recommendation-to-Download Catalog Resolution & Selective File-List Downloads

Each item returned by `GET /v1/local-models/omlx/hf-recommendations` preserves `repo_id` (normalized Hugging Face `<owner>/<repo>` slug) and exposes `catalog_model_id` resolved against the live local model catalog snapshot (`ValidModelID` compliant; omitted when unmapped or ambiguous). Callers pass `catalog_model_id` (never raw Hugging Face `owner/repo` slugs) to `POST /v1/local-models/omlx/download`.

`POST /v1/local-models/omlx/download` verifies unique catalog membership and oMLX-owner eligibility pre-dispatch (returning HTTP `400` with zero `Library.Act` calls for raw slash slugs, syntactically valid unknown/stale IDs, non-oMLX-owned IDs, or ambiguous IDs). `POST /v1/local-models/omlx/download` and Gateway `CapabilityLocalModelsExecute` (`decodeGatewayCommand` rejects any `selected_files` key on non-download actions including `[]`/`null`, and on `download` requires `minItems: 1`, `maxItems: 64`, strict `uniqueItems: true`, string entries, and clean POSIX relative paths while keeping omitted `selected_files` backward-compatible) stage selective downloads into a private sibling directory (`staging_dir` for Kit `POST /v1/library/actions`, `--base-dir <stageDir> --file <relpath>` for CLI). Before committing, production `Library` verifies a complete 1-to-1 regular-file manifest under a unique owning stage root (failing closed on partial staging, ignored `staging_dir`, foreign/ambiguous subdirectories, or symlinks) and atomically places ONLY the requested files into the model's dedicated subdirectory inside the existing weights directory (`ResolveSelectiveDownloadModelDir` + `PlaceSelectedDownloadFileAtomic`), preventing cross-model overwrites with zero duplicate weights store.

### Cache Probe Privacy & Escape-Aware Budget

`POST /v1/local-models/omlx/cache/probe` uses a bounded escape-aware JSON envelope (`6 * 65536 + 4096` bytes, rejecting trailing tokens or trailing whitespace past the raw envelope cap with `413 prompt_too_large`) and enforces an exact `<= 65536` decoded UTF-8 prompt byte cap (`413 prompt_too_large`), returns only numeric 3-state counts/ratios (`hot_ram_*`, `cold_ssd_*`, `miss_*`, `total_tokens`, `cache_hit_ratio`) without double-counting block vs top-level tokens, and **never** logs, traces, persists, or echoes raw user prompt text in logs or errors.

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

| HTTP Status | Error Code                                 | Meaning                                                                                                                                                                                                          |
| ----------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `409`       | `speculative_lora_conflict`                | Bidirectional conflict between `dflash` / `mtp` and an active LoRA adapter (saved preset, capability, or live oMLX settings).                                                                                    |
| `409`       | `speculative_moe_offload_conflict`         | Bidirectional conflict between `dflash` / `mtp` and MoE SSD offload (saved preset, capability, or live oMLX settings).                                                                                           |
| `409`       | `mutually_exclusive_prerequisite_rejected` | Upstream oMLX rejected a mandatory disable prerequisite (for example `speculative_decoding: "off"`), so dependent enable fields were aborted.                                                                    |
| `503`       | `speculative_conflict_check_unavailable`   | Live oMLX settings could not be verified reliably (HTTP error, auth failure, explicit `null` on boolean conflict flags, invalid/empty `lora_adapters` entries like `[{}]`, non-canonical types, or unreachable). |

Upstream `PUT /admin/api/models/{id}/settings` maps `speculative_decoding` + `speculative_drafter` to `{"speculative_decoding", "speculative_enabled", "speculative_drafter"}` and degrades gracefully on older oMLX HTTP `422` (`extra_forbidden` / `value_error.extra`) or `404`/`405`/`501`, stripping unsupported optional fields (such as `speculative_drafter` when turning speculative decoding `off`) without ever dropping a mandatory disable prerequisite to send a conflicting enable alone, and stripping persisted fields only when the revision under store lock still matches the attempted load. Conflict probe `GET` and settings `PUT` are bound to an explicit runtime process generation token: stable saves issue strictly 1 `GET`, while any recovery or memory/cache tuning restart that advances the runtime generation forces live conflict revalidation against the new generation before any `PUT` is issued (and preload converges tuning, conflict validation, `PUT`, and the frozen active preset atomically on one revision without A-tuning + B-preset split-brain).

---

## 3. `oMLX v0.8.10.dev1` Additions (`#6937` + `#7004`)

1. **HTTP 503 Metal OOM Classification (`#6937`)**:
   - Local oMLX HTTP `503` responses are classified as `omlx_metal_oom` (`is_metal_oom: true`, `is_server_crash: false`, `memory_pressure: true`, `retryable: true`) with structured downshift actions (`enable_kv_cache_compression`, `reduce_context_length`, `use_smaller_quantization`) **only** when both verified oMLX inference provenance (`omlx` / `omlx_attached`, never generic `mlx` or admin/proxy ops) and consistent outer transport HTTP `503` + structured Metal OOM error evidence (`metal_oom`, `omlx_metal_oom`, `out_of_memory`, `memory_limit_exceeded`, `kv_cache_oom`, etc.) are present; conflicting outer non-503 transport statuses (such as HTTP `500` with a nested `error.status: 503`) never promote to `omlx_metal_oom`, and non-OOM 503 responses classify as `omlx_service_unavailable` (`retryable: false`), distinct from HTTP `500` (`omlx_server_error`, `is_server_crash: true`, `retryable: false`).
   - Native Pi error parsing (`api_error.go` / `pi_events.go`) preserves strictly allowlisted structured `503` + Metal OOM codes through `RuntimeFailureDiagnostics` into `daemon/operations.go`, which resolves the operation's actual local engine binding once and uses it consistently for both wire-compatible retryable failure payloads and `localhealth.IncidentOOMStepdown` recording.
2. **Official Homebrew Cask Upgrade Hint (`#7004`)**:
   - `local-health` rule `omlx_security_version` emits a strictly read-only shell suggestion `brew install --cask omlx` (`label_code: "local_health.manual.omlx_upgrade_brew"`, `benefit_params.brew_command`) alongside the official GitHub DMG releases link and pip command.
