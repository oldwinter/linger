# oMLX Wave 1 Track B -> Track A Contract (`PR-OM2`)

**Status**: Frozen for Wave 1 Track A (`PR-OM-UI1`, `item:1045`)

**Scope**: Managed oMLX `v0.8.6`–`v0.8.9` runtime preset extensions (`OM2`), deterministic `local-health` security/native-kernel/24 GiB memory rules (`OM3a`), and Desktop Electron IPC/Zod/Preload bridge.

**Storage**: Zero SQL migrations. Persisted in owner-only `<stateDir>/local-models/model-presets-lingerx.json` (schema version `1`, strictly backward compatible) and existing `<stateDir>/telemetry/local-health.sqlite`.

## Authoritative Implementation Files

- Go preset model & validation: [model_presets_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_lingerx.go)
- Go oMLX v0.8.9 settings mapping, 422 degradation & update-check/status probe: [omlx_presets_v2_lingerx.go](../apps/computer/local-daemon/internal/localmodels/omlx_presets_v2_lingerx.go)
- Go control socket HTTP handler: [model_presets_http_lingerx.go](../apps/computer/local-daemon/internal/localmodels/model_presets_http_lingerx.go)
- Go `local-health` oMLX rules: [omlx_security_rules_lingerx.go](../apps/computer/local-daemon/internal/localhealth/omlx_security_rules_lingerx.go)
- Desktop shared TypeScript API: [local-models-ux-api.ts](../apps/desktop/src/shared/local-models-ux-api.ts)
- Desktop main Zod IPC handlers: [desktop-ipc-local-models-ux.ts](../apps/desktop/src/main/desktop-ipc-local-models-ux.ts)
- Desktop main control-socket bridge: [local-models-ux-bridge.ts](../apps/desktop/src/main/local-models-ux-bridge.ts)
- Desktop preload bridge: [index.ts](../apps/desktop/src/preload/index.ts)

---

## 1. Control Socket & Desktop IPC Contract (`OM2`: Managed oMLX Runtime Presets)

All four new preset fields are writable **only** when `capabilities.engine === "omlx" && capabilities.managed === true && capabilities.readOnly === false`. External or unmanaged engines (`omlx_attached`, `ollama`, `lmstudio`, `vllm`, unmanaged `omlx`) fail closed with `read_only_engine`. Non-oMLX managed engines (`llama.cpp`, `polystrata`) reject oMLX-only extension fields fail-closed with `unsupported_preset_field`.

### 1.1 Control Socket Endpoints (`control.sock`)

- `GET /v1/local-models/presets?model_id=<id>` -> `ModelPresetView`
- `PUT /v1/local-models/presets` -> `ModelPresetSaveResponse`
- `DELETE /v1/local-models/presets?model_id=<id>&apply_now=<bool>` -> `ModelPresetDeleteResponse`

#### Extended `ModelPreset` JSON Schema (Backward-Compatible `version: 1`)

`PUT /v1/local-models/presets` uses **field-presence patch semantics**: omitted fields preserve their existing persisted values in `model-presets-lingerx.json`; explicit `null` clears only nullable numeric fields (`gpu_power_limit_w`, `thinking_budget_tokens`); explicit `""` clears `kv_cache_compression`. Non-nullable fields (`skip_vision_encoder`, `kv_cache_compression`) reject explicit JSON `null` fail-closed (`400 invalid_preset`).

| Control Socket JSON Field | Desktop TS Property    | Type / Enum                             | Bounds / Validation (Fail-Closed)                                                            | Clear Semantics                                             |
| ------------------------- | ---------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `kv_cache_compression`    | `kvCacheCompression`   | `"" \| "off" \| "affine8" \| "affine4"` | Exact lowercase enum only (no whitespace/case normalization; `null` rejected `400`)          | `""` clears override; `"off"` explicitly disables           |
| `skip_vision_encoder`     | `skipVisionEncoder`    | `boolean \| undefined`                  | Managed oMLX VLM only (`is_vlm === true`); `null` rejected (`400`); non-VLM rejected (`400`) | `false` re-enables vision; omitted preserves prior value    |
| `gpu_power_limit_w`       | `gpuPowerLimitW`       | `integer \| null \| undefined`          | `10..120` watts inclusive; `9` / `121` / floats rejected                                     | `null` clears cap (`{"gpu_power_limit_w": null}`)           |
| `thinking_budget_tokens`  | `thinkingBudgetTokens` | `integer \| null \| undefined`          | `256..32768` tokens inclusive; `255` / `32769` rejected                                      | `null` clears budget (`{"thinking_budget_enabled": false}`) |

#### `apply_now` Save-Only vs Live Apply Semantics

- `apply_now: false`: Save-only (`applied_mode: "next_load"`). Persists the merged preset to `model-presets-lingerx.json` with zero upstream oMLX HTTP calls.
- `apply_now: true`: Live apply. Genuine upstream failures (HTTP `500`, `401`/`403`, transport/timeout error, or stopped/unavailable managed oMLX backend) are **never** swallowed — the daemon rolls back the disk preset transaction and returns HTTP `500` (`apply_preset_failed`). Only an explicit HTTP `422` (`extra_forbidden` / `value_error.extra`) or `404`/`501` degrades gracefully into a stripped successful response.

#### Upstream oMLX `PUT /admin/api/models/{id}/settings` Wire Mapping

| LingerX Preset Field & Value       | Upstream oMLX JSON Payload                                                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `kv_cache_compression: "affine8"`  | `{"turboquant_kv_enabled": true, "turboquant_kv_scheme": "affine8", "turboquant_kv_bits": 8, "turboquant_skip_last": true}` |
| `kv_cache_compression: "affine4"`  | `{"turboquant_kv_enabled": true, "turboquant_kv_scheme": "affine4", "turboquant_kv_bits": 4, "turboquant_skip_last": true}` |
| `kv_cache_compression: "off"`      | `{"turboquant_kv_enabled": false}`                                                                                          |
| `skip_vision_encoder: true/false`  | `{"skip_vision_encoder": true \| false}`                                                                                    |
| `gpu_power_limit_w: N` (`10..120`) | `{"gpu_power_limit_w": N}`                                                                                                  |
| `gpu_power_limit_w: null`          | `{"gpu_power_limit_w": null}`                                                                                               |
| `thinking_budget_tokens: N`        | `{"thinking_budget_enabled": true, "thinking_budget_tokens": N}`                                                            |
| `thinking_budget_tokens: null`     | `{"thinking_budget_enabled": false}`                                                                                        |

#### Extended `capabilities`, `bounds`, and Degradation Metadata

```json
{
  "ok": true,
  "data": {
    "model_id": "qwen2.5-vl-7b:4bit",
    "model_state": "loaded",
    "has_custom_preset": true,
    "preset": {
      "kv_cache_compression": "affine8",
      "skip_vision_encoder": true
    },
    "defaults": {
      "context_length": 32768,
      "temperature": 0.7,
      "max_tokens": 4096,
      "memory_guard_gb": 15,
      "hot_cache_max_size": "1GB",
      "paged_ssd_cache_max_size": "32GB",
      "kv_cache_compression": "off",
      "skip_vision_encoder": false
    },
    "effective": {
      "context_length": 32768,
      "temperature": 0.7,
      "max_tokens": 4096,
      "memory_guard_gb": 15,
      "hot_cache_max_size": "1GB",
      "paged_ssd_cache_max_size": "32GB",
      "kv_cache_compression": "affine8",
      "skip_vision_encoder": true
    },
    "capabilities": {
      "engine": "omlx",
      "managed": true,
      "read_only": false,
      "is_vlm": true,
      "supports_common_params": true,
      "supports_context": true,
      "supports_temperature": true,
      "supports_max_tokens": true,
      "supports_memory_guard": true,
      "supports_hot_cache": true,
      "supports_ssd_cache": true,
      "supports_kv_cache_compression": true,
      "supports_skip_vision_encoder": true,
      "supports_gpu_power_limit": true,
      "supports_thinking_budget": true,
      "supports_reload_apply": true,
      "kv_cache_compression_requires_reload": true,
      "kv_cache_compression_invalidates_legacy_prefix_cache": true,
      "kv_cache_compression_note": "Changing KV cache compression takes effect on next load/reload and invalidates legacy-format prefix cache.",
      "bounds": {
        "context_length_min": 512,
        "context_length_max": 65536,
        "temperature_min": 0,
        "temperature_max": 2,
        "max_tokens_min": 64,
        "max_tokens_max": 65536,
        "memory_guard_gb_min": 2,
        "memory_guard_gb_max": 20,
        "hot_cache_max_mb_min": 128,
        "hot_cache_max_mb_max": 10240,
        "paged_ssd_cache_max_gb_min": 1,
        "paged_ssd_cache_max_gb_max": 256,
        "gpu_power_limit_w_min": 10,
        "gpu_power_limit_w_max": 120,
        "thinking_budget_tokens_min": 256,
        "thinking_budget_tokens_max": 32768
      }
    },
    "degraded_capabilities": ["gpu_power_limit_w", "thinking_budget_tokens"],
    "unsupported_fields": ["gpu_power_limit_w", "thinking_budget_tokens"],
    "kv_cache_compression_notice": "Changing KV cache compression takes effect on next load/reload and invalidates legacy-format prefix cache.",
    "kv_cache_compression_requires_reload": false,
    "legacy_prefix_cache_invalidated": true,
    "applied_mode": "reloaded",
    "restarted_omlx": false,
    "reloaded_model_id": "qwen2.5-vl-7b:4bit"
  }
}
```

#### Older oMLX (`< v0.8.6`) HTTP `422 extra_forbidden` Graceful Degradation

When `PUT /admin/api/models/{id}/settings` returns HTTP `422` (FastAPI/Pydantic `extra_forbidden` or `value_error.extra`) or `404`/`501`:

1. The daemon extracts rejected upstream keys and maps them back to LingerX preset field names (`kv_cache_compression`, `skip_vision_encoder`, `gpu_power_limit_w`, `thinking_budget_tokens`), or falls back to bounded per-group probing when the `422` payload has no structured `loc` list.
2. Supported fields are retried and applied cleanly; unsupported fields are stripped/rolled back and persisted back to `model-presets-lingerx.json` on both immediate-apply and preload paths so subsequent loads send zero unsupported keys and model loading is **never** wedged.
3. The response returns sorted `degraded_capabilities` and `unsupported_fields` arrays so the UI can surface an honest upgrade hint.

#### Structured Error Codes (`PUT /v1/local-models/presets`)

| HTTP Status | Error Code                    | Meaning                                                                 |
| ----------- | ----------------------------- | ----------------------------------------------------------------------- |
| `400`       | `read_only_engine`            | Target engine is external or unmanaged (`read_only: true`).             |
| `400`       | `non_vlm_skip_vision_encoder` | `skip_vision_encoder` was sent for a text-only (`is_vlm: false`) model. |
| `400`       | `unsupported_preset_field`    | An oMLX-only v0.8.9 field was sent to a non-oMLX managed engine.        |
| `400`       | `invalid_preset`              | Enum or numeric bound failed validation (`9W`, `121W`, `255`, `32769`). |

### 1.2 Desktop IPC Channels & Preload TypeScript Surface

Existing preload methods on `window.lingerDesktop.localModelsUx` carry the extended types with zero breaking channel renames:

- `local-models-ux.get-model-preset` -> `getModelPreset(request)`
- `local-models-ux.save-model-preset` -> `saveModelPreset(request)`
- `local-models-ux.delete-model-preset` -> `deleteModelPreset(request)`

```ts
export type LocalModelKVCacheCompression = "" | "off" | "affine8" | "affine4";

export interface LocalModelRuntimePreset {
  readonly contextLength?: number;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly memoryGuardGb?: number;
  readonly hotCacheMaxSize?: string;
  readonly pagedSsdCacheMaxSize?: string;
  readonly kvCacheCompression?: LocalModelKVCacheCompression;
  readonly skipVisionEncoder?: boolean;
  readonly gpuPowerLimitW?: number | null;
  readonly thinkingBudgetTokens?: number | null;
  readonly updatedAt?: string;
}

export interface LocalModelPresetBounds {
  readonly contextLengthMin: number;
  readonly contextLengthMax: number;
  readonly temperatureMin: number;
  readonly temperatureMax: number;
  readonly maxTokensMin: number;
  readonly maxTokensMax: number;
  readonly memoryGuardGbMin?: number;
  readonly memoryGuardGbMax?: number;
  readonly hotCacheMaxMbMin?: number;
  readonly hotCacheMaxMbMax?: number;
  readonly pagedSsdCacheMaxGbMin?: number;
  readonly pagedSsdCacheMaxGbMax?: number;
  readonly gpuPowerLimitWMin?: number;
  readonly gpuPowerLimitWMax?: number;
  readonly thinkingBudgetTokensMin?: number;
  readonly thinkingBudgetTokensMax?: number;
}

export interface LocalModelPresetCapabilities {
  readonly engine: string;
  readonly managed: boolean;
  readonly readOnly: boolean;
  readonly isVlm: boolean;
  readonly supportsCommonParams: boolean;
  readonly supportsContext: boolean;
  readonly supportsTemperature: boolean;
  readonly supportsMaxTokens: boolean;
  readonly supportsMemoryGuard: boolean;
  readonly supportsHotCache: boolean;
  readonly supportsSsdCache: boolean;
  readonly supportsKvCacheCompression: boolean;
  readonly supportsSkipVisionEncoder: boolean;
  readonly supportsGpuPowerLimit: boolean;
  readonly supportsThinkingBudget: boolean;
  readonly supportsReloadApply: boolean;
  readonly kvCacheCompressionRequiresReload?: boolean;
  readonly kvCacheCompressionInvalidatesLegacyPrefixCache?: boolean;
  readonly kvCacheCompressionNote?: string;
  readonly bounds: LocalModelPresetBounds;
  readonly referenceConfig?: string;
  readonly referenceConfigHint?: string;
}

export interface LocalModelPresetView {
  readonly modelId: string;
  readonly modelState: string;
  readonly hasCustomPreset: boolean;
  readonly preset?: LocalModelRuntimePreset;
  readonly defaults: LocalModelRuntimePreset;
  readonly effective: LocalModelRuntimePreset;
  readonly capabilities: LocalModelPresetCapabilities;
  readonly clampedFields?: readonly string[];
  readonly degradedCapabilities?: readonly string[];
  readonly unsupportedFields?: readonly string[];
  readonly kvCacheCompressionNotice?: string;
  readonly kvCacheCompressionRequiresReload?: boolean;
  readonly legacyPrefixCacheInvalidated?: boolean;
}
```

Desktop main Zod validation in `desktop-ipc-local-models-ux.ts` enforces the exact same bounds (`kvCacheCompression` enum, `gpuPowerLimitW` int `10..120 | null`, `thinkingBudgetTokens` int `256..32768 | null`, `skipVisionEncoder` boolean) before requests cross `control.sock`.

---

## 2. `local-health` Deterministic Rules Contract (`OM3a`)

All three rules emit **zero findings** on non-Mac hosts or when oMLX is not installed, stopped, or unavailable. During production `local-health` input collection, the daemon runs a bounded loopback probe refresh (`RefreshOMLXRuntimeProbeIfStale`) only when oMLX is actively running/available, invalidates cached probes immediately on stop/close/crash, and gates all three rules on an active live runtime signal.

| Rule ID                       | Severity   | Platform / Engine Gate                               | `action_kind`  | `writable` | `requires_reload` | Primary Knob Key                              |
| ----------------------------- | ---------- | ---------------------------------------------------- | -------------- | ---------- | ----------------- | --------------------------------------------- |
| `omlx_security_version`       | `critical` | `darwin` + (`omlx_managed` \| `omlx_attached`)       | `manual_guide` | `false`    | `false`           | `external.omlx.upgrade_version`               |
| `omlx_missing_native_kernels` | `advisory` | `darwin/arm64` + (`omlx_managed` \| `omlx_attached`) | `manual_guide` | `false`    | `false`           | `external.omlx.native_kernels`                |
| `omlx_recommend_kv_affine8`   | `advisory` | `darwin` + `omlx_managed` + `<= 26 GiB` RAM          | `apply_tuning` | `true`     | `true` (`12s`)    | `daemon.omlx.kv_cache_compression:<model_id>` |

### 2.1 `omlx_security_version`

- **Trigger**: Active running/available attached or managed oMLX reports a strict SemVer 2.0.0 version `< 0.8.6` (e.g., `0.8.5`, `v0.8.5`, `0.8.5-rc1`, `0.8.6-rc1`). Leading/trailing whitespace, leading zeros in core or numeric prerelease identifiers, empty segments, multiple `+`, and invalid characters return `ok=false` and never false-alarm; safe versions (`0.8.6`, `0.8.9`, `0.10.0`, `1.0.0`) never trigger.
- **Structured `benefit_params`**:
  - `current_version` (`string`, normalized SemVer without `v`)
  - `min_safe_version` (`"0.8.6"`)
  - `recommended_version` (`"0.8.9"` or newer `latest_version` from read-only loopback `/admin/api/update-check`)
  - `security_fix_count` (`5`)
  - `security_fixes`: `["unauthenticated_admin_key_takeover", "vlm_template_sandbox_escapes_x6", "trace_log_admin_key_leak"]`
  - `download_url` (`https://github.com/jundot/omlx/releases/latest` or validated official release link under `/jundot/omlx/releases/...` with no query, fragment, userinfo, explicit port, or traversal)
  - `update_available` (`boolean`, derived honestly from validated version comparison or `update-check` response; `false` when no validated update is known)
  - `summary` (`string`)
- **Manual Commands** (`manual_commands`):
  1. `label_code: "local_health.manual.omlx_upgrade_dmg"`, `kind: "ui_instruction"`, `command: "https://github.com/jundot/omlx/releases/latest"`
  2. `label_code: "local_health.manual.omlx_upgrade_cli"`, `kind: "shell_command"`, `command: "pip install --upgrade 'omlx>=0.8.9'"`
- **Read-Only Update Check Safety**: Optional loopback `GET /admin/api/update-check` enforces loopback-only host + explicit port, bounded timeout (`<= 3s`), no redirects, and canonical `https://github.com/jundot/omlx/releases/...` URL sanitization (rejecting query strings, fragments, userinfo, ports, traversal, and non-release repo paths). LingerX never auto-downloads or executes unapproved binaries.

### 2.2 `omlx_missing_native_kernels`

- **Trigger**: `darwin/arm64` host with active running/available managed or attached oMLX whose `/api/status` explicitly includes `custom_kernels` with `0` available kernels (`0`, `false`, `[]`, `{}`, or map with all `available: false` / `false`).
- **Anti-False-Alarm Guarantee**: Older oMLX `/api/status` responses that omit `custom_kernels` or set it to `null`, as well as malformed/unknown `custom_kernels` shapes (negative integers such as `-1`, unrecognized nested objects, or arbitrary strings), leave `custom_kernels_reported = false` and never trigger this rule.
- **Structured `benefit_params`**: `custom_kernels_available: 0`, `download_url`, `build_flag: "--with-custom-kernel"`.
- **Manual Commands** (`manual_commands`):
  1. `label_code: "local_health.manual.omlx_install_dmg"`, `kind: "ui_instruction"`, `command: "https://github.com/jundot/omlx/releases/latest"`
  2. `label_code: "local_health.manual.omlx_build_custom_kernel"`, `kind: "shell_command"`, `command: "pip install --force-reinstall --no-binary omlx omlx --config-settings=--with-custom-kernel"`

### 2.3 `omlx_recommend_kv_affine8`

- **Trigger**: macOS (`darwin`) host with unified memory `<= 26 GiB`, `engine_kind === "omlx_managed"`, active model does **not** already have `kv_cache_compression` set to `"affine8"` or `"affine4"`, and telemetry/history records OOM stepdown (`oom_stepdown_24h >= 1`, `oom_stepdown_7d >= 1`, or `forced_overcommit >= 1`) or high memory pressure (`memory_pressure` in `warn|warning|high|critical`, `mem_pressure_hours >= 2`, or `swap_mb >= 4096`).
- **One-Click Tuning Action (2-Phase Saga + 48h Auto-Rollback)**:
  - Reuses existing control actions: `local_health_prepare_apply` -> `local_health_apply_daemon` -> `local_health_finalize_snapshot`, and `local_health_rollback_daemon` (48-hour `window_sec: 172800` auto-rollback guard).
  - Step knob: `daemon.omlx.kv_cache_compression:<model_id>` (`before_value: ""` when originally unset or `"off"` when explicitly `"off"`, `after_value: "affine8"`, `payload: { model_id, kv_cache_compression: "affine8" }`). Target model IDs and served path segments are validated fail-closed (`ValidModelID` + single path segment) before touching the store or issuing HTTP requests.
  - Applying persists `kv_cache_compression: "affine8"` into `model-presets-lingerx.json` and pushes `PUT /admin/api/models/{id}/settings`; if an older oMLX rejects it with HTTP `422`/`404`/`501`, or fails with `5xx`/auth/transport/stopped-backend error, the Daemon rolls back the preset file and fails the Saga cleanly.
  - Saga rollback restores the exact prior persisted value (`""` when originally unset, `"off"` when originally `"off"`) and fails **closed** (rolling back disk state and transitioning the Saga to `failed_needs_reconcile`) on any upstream error (`422`/`404`/`501`, `5xx`, auth, transport, or stopped backend). One-click Reset Defaults independently restores factory unset (`"default"` -> `""`).
- **Structured `benefit_params` / `cost_params`**:
  - `benefit_params`: `{ model, mode: "affine8", total_memory_gb, oom_count }`
  - `cost_params`: `{ model, invalidates_legacy_prefix_cache: true }`

### 2.4 OpenAPI `LocalHealthRuleId` Lockstep Note for Track A (`PR-OM-UI1`)

TeamHub passes Daemon `rule_id` strings through verbatim, and `apps/web` already safely falls back on unrecognized future rule IDs. Because `apps/web/src/features/local-models/health-checkup/checkup-rules.ts` types `SIMPLE_RULE_COPY` and `EXPERT_RULE_COPY` as exhaustive `Record<LocalHealthRuleId, ...>`, Track A (`PR-OM-UI1`) should add `omlx_security_version`, `omlx_missing_native_kernels`, and `omlx_recommend_kv_affine8` to `contracts/openapi/components/local-health.yaml` in the same PR that adds their Everyday/Expert UI copy entries and runs `pnpm contracts:generate`.

---

## 3. UI Copy & Visibility Boundaries (For Track A `PR-OM-UI1`)

1. **Everyday Mode Plain Human Language**:
   - **Forbidden jargon** in Everyday Mode copy: `Affine4`, `Affine8`, `KV`, `turboquant`, `CVE`, `extra_forbidden`, `custom_kernels`, `Pydantic`.
   - Use plain outcome-oriented language instead:
     - Memory saving selector (`kv_cache_compression`): e.g. "Standard" (`off`), "Balanced memory saving" (`affine8`), "Maximum memory saving" (`affine4`), with a calm note that switching reloads the model and rebuilds saved conversation cache.
     - Text-only faster mode (`skip_vision_encoder`): e.g. "Text-only mode (faster, skips image reading)", rendered **only** when `capabilities.isVlm && capabilities.supportsSkipVisionEncoder`.
     - Quiet & cool power cap (`gpu_power_limit_w`): e.g. "Quiet power limit (Watts)", `10–120 W` with "Unlimited" (`null`) default.
     - Thinking length limit (`thinking_budget_tokens`): e.g. "Reasoning length limit", `256–32768` with "Automatic" (`null`) default.
     - Security alert (`omlx_security_version`): Plain explanation that the local model engine needs a security update to version `0.8.9` or newer, with copyable upgrade steps and link to official download (never auto-downloading).
     - Native acceleration notice (`omlx_missing_native_kernels`): Plain explanation that Apple Silicon acceleration is not active on this installation, with official installer guidance.
     - 24 GiB memory recommendation (`omlx_recommend_kv_affine8`): Plain explanation offering one-click "Enable balanced memory saving" with 48-hour automatic safety rollback.
2. **Platform & Engine Visibility Redlines**:
   - Hide all four oMLX preset controls and all three oMLX health cards on non-Mac hosts and on non-oMLX engines.
   - Keep external/attached oMLX (`capabilities.readOnly === true`) strictly read-only with copyable reference configuration; never show writable toggles for external engines.
   - When `degradedCapabilities` / `unsupportedFields` is non-empty, display an inline non-blocking notice telling the user that their current local engine version does not support those specific options yet and recommending an update.
   - Never expose oMLX built-in MCP, Web Search, or standalone chat UIs, and never replace Linger's cross-platform `voice-runtime` or `mflux`/`Wan` pipelines.

---

## 4. Reserved Wave 2 (`OM4`–`OM7`) Additive Extension Slots

The following slots are reserved so Wave 2 can land strictly additively without breaking Wave 1 schemas or IPC channels:

| Wave 2 Item | Reserved Slot Name   | Target Layer                        | Planned Additive Purpose                                                  |
| ----------- | -------------------- | ----------------------------------- | ------------------------------------------------------------------------- |
| `OM4`       | `hf_recommendations` | Control Socket + Desktop IPC        | Hardware-fit Hugging Face / MLX catalog recommendations for Apple Silicon |
| `OM4`/`OM5` | `moe_offload_fit`    | `ModelPresetCapabilities` / Catalog | MoE expert offload sizing & unified-memory fit estimates                  |
| `OM5`       | `cache_probe`        | Control Socket + Desktop IPC        | Read-only prefix / paged SSD cache inspection (hit/occupancy breakdown)   |
| `OM5`       | `cache_clear`        | Control Socket + Desktop IPC        | Explicit owner-confirmed hot/SSD prefix cache flush                       |
| `OM6`       | `bench_stream`       | Control Socket + Desktop IPC        | Streaming prefill/decode micro-benchmark progress & result events         |
| `OM7`       | `lora_adapters`      | `ModelPreset` + Control Socket      | Managed per-model LoRA adapter selection (validated local paths only)     |
| `OM7`       | `additional_aliases` | `ModelPreset` + Control Socket      | Optional extra local model aliases exposed on managed oMLX                |
