import path from "node:path";

import type {
  DesktopLocalModelsUxApi,
  LocalModelEngineLogsRequest,
  LocalModelEngineLogsResponse,
  LocalModelKVCacheCompression,
  LocalModelLogSourceId,
  LocalModelLogSourceInfo,
  LocalModelPresetBounds,
  LocalModelPresetCapabilities,
  LocalModelPresetDeleteData,
  LocalModelPresetDeleteRequest,
  LocalModelPresetGetRequest,
  LocalModelPresetResult,
  LocalModelPresetSaveData,
  LocalModelPresetSaveRequest,
  LocalModelPresetView,
  LocalModelRelocatePreflight,
  LocalModelRelocationPhase,
  LocalModelRelocationStatus,
  LocalModelResetDefaultsRequest,
  LocalModelResetDefaultsResult,
  LocalModelRuntimePreset,
  LocalModelSpeculativeDecoding,
  LocalModelStorageResult,
  LocalModelStorageSnapshot,
  LocalModelTrashDeleteData,
  LocalModelTrashDeleteRequest,
  OmlxCacheClearData,
  OmlxCacheProbeData,
  OmlxCacheProbeRequest,
  OmlxHfRecommendationItem,
  OmlxHfRecommendationsData,
  OmlxMoeOffloadFitData,
  OmlxMoeOffloadFitRequest,
  OmlxWave2Result,
} from "../shared/local-models-ux-api.js";
import { redactLocalModelLogLine } from "./local-models-log-privacy.js";
import type { DaemonControlRequester } from "./local-vaults.js";
import { readSanitizedLogTail } from "./v2-service-logs.js";

const ALLOWED_LOG_SOURCES: readonly LocalModelLogSourceId[] = [
  "omlx",
  "llama-server",
  "polystrata",
  "local-daemon",
];

const CANONICAL_SOURCE_LABELS: Readonly<Record<LocalModelLogSourceId, string>> =
  {
    omlx: "oMLX",
    "llama-server": "llama-server",
    polystrata: "PolyStrata",
    "local-daemon": "Local Daemon",
  };

/** Covers 35s oMLX restart + 15s model reload + daemon handshake headroom. */
export const RESET_DEFAULTS_CONTROL_TIMEOUT_MS = 60_000;

interface ControlEnvelope<T = unknown> {
  readonly ok?: boolean;
  readonly data?: T;
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
  };
}

interface RawLogSource {
  readonly id?: unknown;
  readonly label?: unknown;
  readonly available?: unknown;
  readonly size_bytes?: unknown;
}

interface RawLogsData {
  readonly available?: unknown;
  readonly source?: unknown;
  readonly sources?: readonly RawLogSource[];
  readonly lines?: readonly unknown[];
  readonly truncated?: unknown;
  readonly updated_at?: unknown;
}

interface RawResetDefaultsData {
  readonly restored_keys?: readonly unknown[];
  readonly restarted_omlx?: unknown;
  readonly reloaded_model_id?: unknown;
  readonly noop?: unknown;
  readonly summary?: unknown;
}

function isAllowedSource(value: unknown): value is LocalModelLogSourceId {
  return (
    typeof value === "string" &&
    (ALLOWED_LOG_SOURCES as readonly string[]).includes(value)
  );
}

function defaultSources(): LocalModelLogSourceInfo[] {
  return ALLOWED_LOG_SOURCES.map((id) => ({
    id,
    label: CANONICAL_SOURCE_LABELS[id],
    available: false,
  }));
}

function mapLogSources(
  raw: readonly RawLogSource[] | undefined,
): LocalModelLogSourceInfo[] {
  if (!Array.isArray(raw) || raw.length === 0) return defaultSources();
  const byId = new Map<LocalModelLogSourceId, LocalModelLogSourceInfo>();
  for (const item of raw) {
    const sourceId = item?.id;
    if (!isAllowedSource(sourceId)) continue;
    const sizeBytes =
      typeof item.size_bytes === "number" &&
      Number.isFinite(item.size_bytes) &&
      item.size_bytes >= 0
        ? item.size_bytes
        : undefined;
    byId.set(sourceId, {
      id: sourceId,
      // Always use canonical source labels keyed by allowlisted ID so a
      // backend/file mismatch can never mislabel one engine as another.
      label: CANONICAL_SOURCE_LABELS[sourceId],
      available: item.available === true,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    });
  }
  if (byId.size === 0) return defaultSources();
  return ALLOWED_LOG_SOURCES.map(
    (id) =>
      byId.get(id) ?? {
        id,
        label: CANONICAL_SOURCE_LABELS[id],
        available: false,
      },
  );
}

export interface LocalModelsUxBridgeOptions {
  readonly requestDaemon: DaemonControlRequester;
  readonly userDataDir: string;
  /** Native folder picker (Electron dialog in production wiring). */
  readonly pickDirectory?: () => Promise<string | undefined>;
}

const RELOCATION_PHASES: readonly LocalModelRelocationPhase[] = [
  "preflight",
  "copying",
  "verifying",
  "switching",
  "cleaning",
  "done",
  "failed",
  "cancelled",
];

function asOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asOptionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asOptionalKVCacheCompression(
  value: unknown,
): LocalModelKVCacheCompression | undefined {
  if (
    value === "" ||
    value === "off" ||
    value === "affine8" ||
    value === "affine4"
  ) {
    return value;
  }
  return undefined;
}

function asOptionalSpeculativeDecoding(
  value: unknown,
): LocalModelSpeculativeDecoding | undefined {
  if (
    value === "" ||
    value === "off" ||
    value === "dflash" ||
    value === "mtp"
  ) {
    return value;
  }
  return undefined;
}

function asOptionalNullableInt(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === "number" && Number.isFinite(value)
    ? Math.trunc(value)
    : undefined;
}

function mapRuntimePreset(raw: unknown): LocalModelRuntimePreset {
  const data = (raw ?? {}) as Record<string, unknown>;
  const contextLength = asOptionalFiniteNumber(data.context_length);
  const temperature = asOptionalFiniteNumber(data.temperature);
  const maxTokens = asOptionalFiniteNumber(data.max_tokens);
  const memoryGuardGb = asOptionalFiniteNumber(data.memory_guard_gb);
  const hotCacheMaxSize = asOptionalNonEmptyString(data.hot_cache_max_size);
  const pagedSsdCacheMaxSize = asOptionalNonEmptyString(
    data.paged_ssd_cache_max_size,
  );
  const kvCacheCompression = asOptionalKVCacheCompression(
    data.kv_cache_compression,
  );
  const skipVisionEncoder =
    typeof data.skip_vision_encoder === "boolean"
      ? data.skip_vision_encoder
      : undefined;
  const gpuPowerLimitW = asOptionalNullableInt(data.gpu_power_limit_w);
  const thinkingBudgetTokens = asOptionalNullableInt(
    data.thinking_budget_tokens,
  );
  const speculativeDecoding = asOptionalSpeculativeDecoding(
    data.speculative_decoding,
  );
  const speculativeDrafter = asOptionalNonEmptyString(data.speculative_drafter);
  const loraAdapter = asOptionalNonEmptyString(data.lora_adapter);
  const moeOffloadEnabled =
    typeof data.moe_offload_enabled === "boolean"
      ? data.moe_offload_enabled
      : undefined;
  const updatedAt = asOptionalNonEmptyString(data.updated_at);
  return {
    ...(contextLength !== undefined
      ? { contextLength: Math.trunc(contextLength) }
      : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { maxTokens: Math.trunc(maxTokens) } : {}),
    ...(memoryGuardGb !== undefined
      ? { memoryGuardGb: Math.trunc(memoryGuardGb) }
      : {}),
    ...(hotCacheMaxSize ? { hotCacheMaxSize } : {}),
    ...(pagedSsdCacheMaxSize ? { pagedSsdCacheMaxSize } : {}),
    ...(kvCacheCompression !== undefined ? { kvCacheCompression } : {}),
    ...(skipVisionEncoder !== undefined ? { skipVisionEncoder } : {}),
    ...(gpuPowerLimitW !== undefined ? { gpuPowerLimitW } : {}),
    ...(thinkingBudgetTokens !== undefined ? { thinkingBudgetTokens } : {}),
    ...(speculativeDecoding !== undefined ? { speculativeDecoding } : {}),
    ...(speculativeDrafter ? { speculativeDrafter } : {}),
    ...(loraAdapter ? { loraAdapter } : {}),
    ...(moeOffloadEnabled !== undefined ? { moeOffloadEnabled } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function mapPresetBounds(raw: unknown): LocalModelPresetBounds {
  const data = (raw ?? {}) as Record<string, unknown>;
  const memoryGuardGbMin = asOptionalFiniteNumber(data.memory_guard_gb_min);
  const memoryGuardGbMax = asOptionalFiniteNumber(data.memory_guard_gb_max);
  const hotCacheMaxMbMin = asOptionalFiniteNumber(data.hot_cache_max_mb_min);
  const hotCacheMaxMbMax = asOptionalFiniteNumber(data.hot_cache_max_mb_max);
  const pagedSsdCacheMaxGbMin = asOptionalFiniteNumber(
    data.paged_ssd_cache_max_gb_min,
  );
  const pagedSsdCacheMaxGbMax = asOptionalFiniteNumber(
    data.paged_ssd_cache_max_gb_max,
  );
  const gpuPowerLimitWMin = asOptionalFiniteNumber(data.gpu_power_limit_w_min);
  const gpuPowerLimitWMax = asOptionalFiniteNumber(data.gpu_power_limit_w_max);
  const thinkingBudgetTokensMin = asOptionalFiniteNumber(
    data.thinking_budget_tokens_min,
  );
  const thinkingBudgetTokensMax = asOptionalFiniteNumber(
    data.thinking_budget_tokens_max,
  );
  return {
    contextLengthMin: Math.trunc(
      asOptionalFiniteNumber(data.context_length_min) ?? 512,
    ),
    contextLengthMax: Math.trunc(
      asOptionalFiniteNumber(data.context_length_max) ?? 262_144,
    ),
    temperatureMin: asOptionalFiniteNumber(data.temperature_min) ?? 0,
    temperatureMax: asOptionalFiniteNumber(data.temperature_max) ?? 2,
    maxTokensMin: Math.trunc(asOptionalFiniteNumber(data.max_tokens_min) ?? 64),
    maxTokensMax: Math.trunc(
      asOptionalFiniteNumber(data.max_tokens_max) ?? 131_072,
    ),
    ...(memoryGuardGbMin !== undefined
      ? { memoryGuardGbMin: Math.trunc(memoryGuardGbMin) }
      : {}),
    ...(memoryGuardGbMax !== undefined
      ? { memoryGuardGbMax: Math.trunc(memoryGuardGbMax) }
      : {}),
    ...(hotCacheMaxMbMin !== undefined
      ? { hotCacheMaxMbMin: Math.trunc(hotCacheMaxMbMin) }
      : {}),
    ...(hotCacheMaxMbMax !== undefined
      ? { hotCacheMaxMbMax: Math.trunc(hotCacheMaxMbMax) }
      : {}),
    ...(pagedSsdCacheMaxGbMin !== undefined
      ? { pagedSsdCacheMaxGbMin: Math.trunc(pagedSsdCacheMaxGbMin) }
      : {}),
    ...(pagedSsdCacheMaxGbMax !== undefined
      ? { pagedSsdCacheMaxGbMax: Math.trunc(pagedSsdCacheMaxGbMax) }
      : {}),
    ...(gpuPowerLimitWMin !== undefined
      ? { gpuPowerLimitWMin: Math.trunc(gpuPowerLimitWMin) }
      : {}),
    ...(gpuPowerLimitWMax !== undefined
      ? { gpuPowerLimitWMax: Math.trunc(gpuPowerLimitWMax) }
      : {}),
    ...(thinkingBudgetTokensMin !== undefined
      ? { thinkingBudgetTokensMin: Math.trunc(thinkingBudgetTokensMin) }
      : {}),
    ...(thinkingBudgetTokensMax !== undefined
      ? { thinkingBudgetTokensMax: Math.trunc(thinkingBudgetTokensMax) }
      : {}),
  };
}

function mapPresetCapabilities(raw: unknown): LocalModelPresetCapabilities {
  const data = (raw ?? {}) as Record<string, unknown>;
  const referenceConfig = asOptionalNonEmptyString(data.reference_config);
  const referenceConfigHint = asOptionalNonEmptyString(
    data.reference_config_hint,
  );
  const kvCacheCompressionNote = asOptionalNonEmptyString(
    data.kv_cache_compression_note,
  );
  return {
    engine: typeof data.engine === "string" ? data.engine : "",
    managed: data.managed === true,
    readOnly: data.read_only === true,
    isVlm: data.is_vlm === true,
    supportsCommonParams: data.supports_common_params === true,
    supportsContext: data.supports_context === true,
    supportsTemperature: data.supports_temperature === true,
    supportsMaxTokens: data.supports_max_tokens === true,
    supportsMemoryGuard: data.supports_memory_guard === true,
    supportsHotCache: data.supports_hot_cache === true,
    supportsSsdCache: data.supports_ssd_cache === true,
    supportsKvCacheCompression: data.supports_kv_cache_compression === true,
    supportsSkipVisionEncoder: data.supports_skip_vision_encoder === true,
    supportsGpuPowerLimit: data.supports_gpu_power_limit === true,
    supportsThinkingBudget: data.supports_thinking_budget === true,
    supportsSpeculativeDecoding: data.supports_speculative_decoding === true,
    ...(data.has_active_lora === true ? { hasActiveLora: true } : {}),
    ...(data.moe_offload_enabled === true ? { moeOffloadEnabled: true } : {}),
    supportsReloadApply: data.supports_reload_apply === true,
    ...(data.kv_cache_compression_requires_reload === true
      ? { kvCacheCompressionRequiresReload: true }
      : {}),
    ...(data.kv_cache_compression_invalidates_legacy_prefix_cache === true
      ? { kvCacheCompressionInvalidatesLegacyPrefixCache: true }
      : {}),
    ...(kvCacheCompressionNote ? { kvCacheCompressionNote } : {}),
    bounds: mapPresetBounds(data.bounds),
    ...(referenceConfig ? { referenceConfig } : {}),
    ...(referenceConfigHint ? { referenceConfigHint } : {}),
  };
}

function asOptionalStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const filtered = value.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return filtered.length > 0 ? filtered : undefined;
}

function mapPresetView(
  data: Record<string, unknown>,
  fallbackModelId: string,
): LocalModelPresetView {
  const clampedFields = asOptionalStringList(data.clamped_fields);
  const degradedCapabilities = asOptionalStringList(data.degraded_capabilities);
  const unsupportedFields = asOptionalStringList(data.unsupported_fields);
  const kvCacheCompressionNotice = asOptionalNonEmptyString(
    data.kv_cache_compression_notice,
  );
  return {
    modelId:
      typeof data.model_id === "string" && data.model_id
        ? data.model_id
        : fallbackModelId,
    modelState:
      typeof data.model_state === "string" && data.model_state
        ? data.model_state
        : "idle",
    hasCustomPreset: data.has_custom_preset === true,
    ...(data.preset && typeof data.preset === "object"
      ? { preset: mapRuntimePreset(data.preset) }
      : {}),
    defaults: mapRuntimePreset(data.defaults),
    effective: mapRuntimePreset(data.effective),
    capabilities: mapPresetCapabilities(data.capabilities),
    ...(clampedFields ? { clampedFields } : {}),
    ...(degradedCapabilities ? { degradedCapabilities } : {}),
    ...(unsupportedFields ? { unsupportedFields } : {}),
    ...(kvCacheCompressionNotice ? { kvCacheCompressionNotice } : {}),
    ...(data.kv_cache_compression_requires_reload === true
      ? { kvCacheCompressionRequiresReload: true }
      : {}),
    ...(data.legacy_prefix_cache_invalidated === true
      ? { legacyPrefixCacheInvalidated: true }
      : {}),
  };
}

function serializePresetPayload(
  preset: LocalModelRuntimePreset,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (
    typeof preset.contextLength === "number" &&
    Number.isFinite(preset.contextLength)
  ) {
    out.context_length = Math.trunc(preset.contextLength);
  }
  if (
    typeof preset.temperature === "number" &&
    Number.isFinite(preset.temperature)
  ) {
    out.temperature = preset.temperature;
  }
  if (
    typeof preset.maxTokens === "number" &&
    Number.isFinite(preset.maxTokens)
  ) {
    out.max_tokens = Math.trunc(preset.maxTokens);
  }
  if (
    typeof preset.memoryGuardGb === "number" &&
    Number.isFinite(preset.memoryGuardGb)
  ) {
    out.memory_guard_gb = Math.trunc(preset.memoryGuardGb);
  }
  if (typeof preset.hotCacheMaxSize === "string" && preset.hotCacheMaxSize) {
    out.hot_cache_max_size = preset.hotCacheMaxSize.trim();
  }
  if (
    typeof preset.pagedSsdCacheMaxSize === "string" &&
    preset.pagedSsdCacheMaxSize
  ) {
    out.paged_ssd_cache_max_size = preset.pagedSsdCacheMaxSize.trim();
  }
  if (typeof preset.kvCacheCompression === "string") {
    out.kv_cache_compression = preset.kvCacheCompression;
  }
  if (typeof preset.skipVisionEncoder === "boolean") {
    out.skip_vision_encoder = preset.skipVisionEncoder;
  }
  if (preset.gpuPowerLimitW === null) {
    out.gpu_power_limit_w = null;
  } else if (
    typeof preset.gpuPowerLimitW === "number" &&
    Number.isFinite(preset.gpuPowerLimitW)
  ) {
    out.gpu_power_limit_w = Math.trunc(preset.gpuPowerLimitW);
  }
  if (preset.thinkingBudgetTokens === null) {
    out.thinking_budget_tokens = null;
  } else if (
    typeof preset.thinkingBudgetTokens === "number" &&
    Number.isFinite(preset.thinkingBudgetTokens)
  ) {
    out.thinking_budget_tokens = Math.trunc(preset.thinkingBudgetTokens);
  }
  if (typeof preset.speculativeDecoding === "string") {
    out.speculative_decoding = preset.speculativeDecoding;
  }
  if (typeof preset.speculativeDrafter === "string") {
    out.speculative_drafter = preset.speculativeDrafter;
  }
  if (typeof preset.loraAdapter === "string") {
    out.lora_adapter = preset.loraAdapter;
  }
  if (typeof preset.moeOffloadEnabled === "boolean") {
    out.moe_offload_enabled = preset.moeOffloadEnabled;
  }
  return out;
}

function mapOmlxHfRecommendationItem(
  raw: unknown,
): OmlxHfRecommendationItem | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const data = raw as Record<string, unknown>;
  const id = asOptionalNonEmptyString(data.id);
  if (!id) return undefined;
  const name = asOptionalNonEmptyString(data.name);
  const category = asOptionalNonEmptyString(data.category);
  const quantization = asOptionalNonEmptyString(data.quantization);
  const estimatedTokS = asOptionalFiniteNumber(data.estimated_tok_s);
  const estimatedMemoryGb = asOptionalFiniteNumber(data.estimated_memory_gb);
  const estimatedDiskGb = asOptionalFiniteNumber(data.estimated_disk_gb);
  const fitTier = asOptionalNonEmptyString(data.fit_tier);
  const selectedFiles = asOptionalStringList(data.selected_files);
  const reason = asOptionalNonEmptyString(data.reason);
  return {
    id,
    ...(name ? { name } : {}),
    ...(category ? { category } : {}),
    ...(quantization ? { quantization } : {}),
    ...(estimatedTokS !== undefined ? { estimatedTokS } : {}),
    ...(estimatedMemoryGb !== undefined ? { estimatedMemoryGb } : {}),
    ...(estimatedDiskGb !== undefined ? { estimatedDiskGb } : {}),
    ...(fitTier ? { fitTier } : {}),
    ...(data.moe_offload_supported === true
      ? { moeOffloadSupported: true }
      : {}),
    ...(selectedFiles ? { selectedFiles } : {}),
    ...(reason ? { reason } : {}),
  };
}

function mapOmlxHfRecommendationsData(
  data: Record<string, unknown>,
): OmlxHfRecommendationsData {
  const rawList = Array.isArray(data.recommendations)
    ? data.recommendations
    : [];
  const recommendations: OmlxHfRecommendationItem[] = [];
  for (const entry of rawList) {
    const mapped = mapOmlxHfRecommendationItem(entry);
    if (mapped) recommendations.push(mapped);
  }
  const reason = asOptionalNonEmptyString(data.reason);
  const chipGeneration = asOptionalNonEmptyString(data.chip_generation);
  const totalMemoryGb = asOptionalFiniteNumber(data.total_memory_gb);
  const memoryBandwidthGbps = asOptionalFiniteNumber(
    data.memory_bandwidth_gbps,
  );
  const metalBudgetGb = asOptionalFiniteNumber(data.metal_budget_gb);
  const hardwareTier = asOptionalNonEmptyString(data.hardware_tier);
  const observedAt = asOptionalNonEmptyString(data.observed_at);
  return {
    supported: data.supported === true,
    ...(reason ? { reason } : {}),
    ...(chipGeneration ? { chipGeneration } : {}),
    ...(totalMemoryGb !== undefined ? { totalMemoryGb } : {}),
    ...(memoryBandwidthGbps !== undefined ? { memoryBandwidthGbps } : {}),
    ...(metalBudgetGb !== undefined ? { metalBudgetGb } : {}),
    ...(hardwareTier ? { hardwareTier } : {}),
    recommendations,
    ...(data.truncated === true ? { truncated: true } : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

function mapOmlxMoeOffloadFitData(
  data: Record<string, unknown>,
  fallbackModelId: string,
): OmlxMoeOffloadFitData {
  const reason = asOptionalNonEmptyString(data.reason);
  const modelId = asOptionalNonEmptyString(data.model_id) ?? fallbackModelId;
  const activeMemoryGb = asOptionalFiniteNumber(data.active_memory_gb);
  const totalModelSizeGb = asOptionalFiniteNumber(data.total_model_size_gb);
  const residentMemoryGb = asOptionalFiniteNumber(data.resident_memory_gb);
  const offloadedMemoryGb = asOptionalFiniteNumber(data.offloaded_memory_gb);
  const availableMemoryGb = asOptionalFiniteNumber(data.available_memory_gb);
  const estimatedDecodeTokS = asOptionalFiniteNumber(
    data.estimated_decode_tok_s,
  );
  const recommendedCacheSizeGb = asOptionalFiniteNumber(
    data.recommended_cache_size_gb,
  );
  const summary = asOptionalNonEmptyString(data.summary);
  const observedAt = asOptionalNonEmptyString(data.observed_at);
  return {
    supported: data.supported === true,
    ...(reason ? { reason } : {}),
    ...(modelId ? { modelId } : {}),
    isMoe: data.is_moe === true,
    fitsInMemory: data.fits_in_memory === true,
    ssdOffloadFeasible: data.ssd_offload_feasible === true,
    offloadRecommended: data.offload_recommended === true,
    expertResidentRatio: asFiniteNumber(data.expert_resident_ratio),
    ...(activeMemoryGb !== undefined ? { activeMemoryGb } : {}),
    ...(totalModelSizeGb !== undefined ? { totalModelSizeGb } : {}),
    ...(residentMemoryGb !== undefined ? { residentMemoryGb } : {}),
    ...(offloadedMemoryGb !== undefined ? { offloadedMemoryGb } : {}),
    ...(availableMemoryGb !== undefined ? { availableMemoryGb } : {}),
    ...(estimatedDecodeTokS !== undefined ? { estimatedDecodeTokS } : {}),
    ...(recommendedCacheSizeGb !== undefined ? { recommendedCacheSizeGb } : {}),
    ...(summary ? { summary } : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

function mapOmlxCacheClearData(
  data: Record<string, unknown>,
  fallbackScope: "hot" | "ssd",
): OmlxCacheClearData {
  const reason = asOptionalNonEmptyString(data.reason);
  const message = asOptionalNonEmptyString(data.message);
  const observedAt = asOptionalNonEmptyString(data.observed_at);
  return {
    supported: data.supported === true,
    cleared: data.cleared === true,
    scope:
      data.scope === "ssd" || data.scope === "hot" ? data.scope : fallbackScope,
    ...(reason ? { reason } : {}),
    freedBytes: asFiniteNumber(data.freed_bytes),
    clearedEntries: Math.trunc(asFiniteNumber(data.cleared_entries)),
    ...(message ? { message } : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

function mapOmlxCacheProbeData(
  data: Record<string, unknown>,
  fallbackModelId?: string,
): OmlxCacheProbeData {
  const reason = asOptionalNonEmptyString(data.reason);
  const modelId = asOptionalNonEmptyString(data.model_id) ?? fallbackModelId;
  const observedAt = asOptionalNonEmptyString(data.observed_at);
  return {
    supported: data.supported === true,
    ...(reason ? { reason } : {}),
    ...(modelId ? { modelId } : {}),
    totalTokens: Math.trunc(asFiniteNumber(data.total_tokens)),
    totalBlocks: Math.trunc(asFiniteNumber(data.total_blocks)),
    hotRamBlocks: Math.trunc(asFiniteNumber(data.hot_ram_blocks)),
    hotRamTokens: Math.trunc(asFiniteNumber(data.hot_ram_tokens)),
    hotRamRatio: asFiniteNumber(data.hot_ram_ratio),
    coldSsdBlocks: Math.trunc(asFiniteNumber(data.cold_ssd_blocks)),
    coldSsdTokens: Math.trunc(asFiniteNumber(data.cold_ssd_tokens)),
    coldSsdRatio: asFiniteNumber(data.cold_ssd_ratio),
    missBlocks: Math.trunc(asFiniteNumber(data.miss_blocks)),
    missTokens: Math.trunc(asFiniteNumber(data.miss_tokens)),
    missRatio: asFiniteNumber(data.miss_ratio),
    cacheHitRatio: asFiniteNumber(data.cache_hit_ratio),
    ...(observedAt ? { observedAt } : {}),
  };
}

function asFiniteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function mapRelocationStatus(raw: unknown): LocalModelRelocationStatus {
  const data = (raw ?? {}) as Record<string, unknown>;
  const phase = RELOCATION_PHASES.includes(
    data.phase as LocalModelRelocationPhase,
  )
    ? (data.phase as LocalModelRelocationPhase)
    : "preflight";
  return {
    phase,
    ...(typeof data.source_dir === "string" && data.source_dir
      ? { sourceDir: data.source_dir }
      : {}),
    ...(typeof data.target_dir === "string" && data.target_dir
      ? { targetDir: data.target_dir }
      : {}),
    filesTotal: Math.trunc(asFiniteNumber(data.files_total)),
    filesCopied: Math.trunc(asFiniteNumber(data.files_copied)),
    bytesTotal: asFiniteNumber(data.bytes_total),
    bytesCopied: asFiniteNumber(data.bytes_copied),
    ...(typeof data.current_file === "string" && data.current_file
      ? { currentFile: data.current_file }
      : {}),
    speedBps: asFiniteNumber(data.speed_bps),
    sameFilesystem: data.same_filesystem === true,
    ...(typeof data.warning === "string" && data.warning
      ? { warning: data.warning }
      : {}),
    ...(typeof data.error_code === "string" && data.error_code
      ? { errorCode: data.error_code }
      : {}),
    ...(typeof data.error_message === "string" && data.error_message
      ? { errorMessage: data.error_message }
      : {}),
  };
}

/**
 * Main-process bridge exposing read-only sanitized local-model engine logs
 * (`/v1/local-models/logs`) and one-click tuning default reset
 * (`/v1/local-models/reset-defaults`) over the owner-only Daemon control.sock.
 */
function isIndeterminateTransportError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const kind = (error as { readonly kind?: unknown }).kind;
  return (
    kind === "timeout" || kind === "aborted" || kind === "connection_reset"
  );
}

export class LocalModelsUxBridge implements DesktopLocalModelsUxApi {
  readonly #requestDaemon: DaemonControlRequester;
  readonly #daemonLogPath: string;
  readonly #pickDirectory?: () => Promise<string | undefined>;

  constructor(options: LocalModelsUxBridgeOptions) {
    this.#pickDirectory = options.pickDirectory;
    this.#requestDaemon = options.requestDaemon;
    this.#daemonLogPath = path.join(
      options.userDataDir,
      "logs",
      "computer-daemon.log",
    );
  }

  async getEngineLogs(
    request: LocalModelEngineLogsRequest = {},
  ): Promise<LocalModelEngineLogsResponse> {
    const explicitSource = isAllowedSource(request.source)
      ? request.source
      : undefined;
    const lines = Math.max(
      20,
      Math.min(1000, Math.trunc(request.lines ?? 250)),
    );
    const query = explicitSource
      ? `/v1/local-models/logs?source=${encodeURIComponent(explicitSource)}&lines=${lines}`
      : `/v1/local-models/logs?lines=${lines}`;

    try {
      const res = await this.#requestDaemon("GET", query);
      const env = res.body as ControlEnvelope<RawLogsData> | null;
      if (
        res.status >= 200 &&
        res.status < 300 &&
        env?.ok === true &&
        env.data
      ) {
        const data = env.data;
        const resolvedSource: LocalModelLogSourceId = isAllowedSource(
          data.source,
        )
          ? data.source
          : (explicitSource ?? "omlx");
        let mappedSources = mapLogSources(data.sources);
        let mappedLines = Array.isArray(data.lines)
          ? data.lines.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : [];
        let available = data.available === true;

        // Only attach Desktop's allowlisted computer-daemon.log to the
        // `local-daemon` source — NEVER substitute daemon logs under an
        // inference engine tab (omlx / llama-server / polystrata).
        const daemonInfo = mappedSources.find(
          (item) => item.id === "local-daemon",
        );
        if (!daemonInfo?.available) {
          const fallbackTail = await readSanitizedLogTail(this.#daemonLogPath, {
            maxBytes: 128 * 1024,
            maxLines: lines,
            maxChars: 128 * 1024,
            maskPartialLines: true,
          });
          if (fallbackTail) {
            mappedSources = mappedSources.map((item) =>
              item.id === "local-daemon" ? { ...item, available: true } : item,
            );
            if (resolvedSource === "local-daemon" && mappedLines.length === 0) {
              mappedLines = fallbackTail.split("\n");
              available = true;
            }
          }
        }
        return {
          available,
          source: resolvedSource,
          sources: mappedSources,
          lines: mappedLines.map(redactLocalModelLogLine),
          truncated: data.truncated === true,
          redacted: true,
          updatedAt:
            typeof data.updated_at === "string" && data.updated_at
              ? data.updated_at
              : new Date().toISOString(),
        };
      }
    } catch {
      // Fall through to safe local-daemon fallback when daemon control.sock is temporarily down.
    }

    const fallbackTail = await readSanitizedLogTail(this.#daemonLogPath, {
      maxBytes: 128 * 1024,
      maxLines: lines,
      maxChars: 128 * 1024,
      maskPartialLines: true,
    });
    const fallbackLines = fallbackTail ? fallbackTail.split("\n") : [];
    const daemonAvailable = fallbackLines.length > 0;
    const sources = defaultSources().map((item) =>
      item.id === "local-daemon" && daemonAvailable
        ? { ...item, available: true }
        : item,
    );

    // If caller explicitly requested a specific inference engine while the
    // daemon socket is unreachable, never return local-daemon lines under that
    // engine's label.
    if (explicitSource && explicitSource !== "local-daemon") {
      return {
        available: false,
        source: explicitSource,
        sources,
        lines: [],
        truncated: false,
        redacted: true,
        updatedAt: new Date().toISOString(),
        error: "daemon_unavailable",
      };
    }

    return {
      available: daemonAvailable,
      source:
        explicitSource === "local-daemon" || daemonAvailable
          ? "local-daemon"
          : "omlx",
      sources,
      lines: fallbackLines.map(redactLocalModelLogLine),
      truncated: false,
      redacted: true,
      updatedAt: new Date().toISOString(),
    };
  }

  async resetDefaults(
    request: LocalModelResetDefaultsRequest = {},
  ): Promise<LocalModelResetDefaultsResult> {
    const modelId =
      typeof request.modelId === "string" ? request.modelId.trim() : "";
    try {
      const res = await this.#requestDaemon(
        "POST",
        "/v1/local-models/reset-defaults",
        modelId ? { model_id: modelId } : {},
        { timeoutMs: RESET_DEFAULTS_CONTROL_TIMEOUT_MS },
      );
      const env = res.body as ControlEnvelope<RawResetDefaultsData> | null;
      if (
        res.status >= 200 &&
        res.status < 300 &&
        env?.ok === true &&
        env.data
      ) {
        const restoredKeys = Array.isArray(env.data.restored_keys)
          ? env.data.restored_keys.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : [];
        const reloadedModelId =
          typeof env.data.reloaded_model_id === "string" &&
          env.data.reloaded_model_id
            ? env.data.reloaded_model_id
            : undefined;
        const restartedOmlx = env.data.restarted_omlx === true;
        const noop =
          env.data.noop === true ||
          (restoredKeys.length === 0 && !restartedOmlx && !reloadedModelId);
        return {
          ok: true,
          data: {
            restoredKeys,
            restartedOmlx,
            ...(reloadedModelId ? { reloadedModelId } : {}),
            noop,
            summary:
              typeof env.data.summary === "string" && env.data.summary
                ? env.data.summary
                : noop
                  ? "Already at default parameters; no reset needed."
                  : "Restored local model parameters to defaults.",
          },
        };
      }
      return {
        ok: false,
        code:
          typeof env?.error?.code === "string" && env.error.code
            ? env.error.code
            : "RESET_DEFAULTS_FAILED",
        message:
          typeof env?.error?.message === "string" && env.error.message
            ? env.error.message
            : "Could not restore default local model parameters.",
      };
    } catch (error) {
      return {
        ok: false,
        code: "DAEMON_UNAVAILABLE",
        message:
          error instanceof Error
            ? error.message
            : "Local Computer Daemon is unavailable.",
      };
    }
  }

  async #controlCall<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    route: string,
    body: Record<string, unknown> | undefined,
    map: (data: Record<string, unknown>) => T,
    fallbackCode: string,
    timeoutMs = 120_000,
    unconfirmedOnIndeterminate = false,
  ): Promise<LocalModelStorageResult<T>> {
    try {
      const res = await this.#requestDaemon(method, route, body, {
        timeoutMs,
      });
      const env = res.body as ControlEnvelope<Record<string, unknown>> | null;
      if (
        res.status >= 200 &&
        res.status < 300 &&
        env?.ok === true &&
        env.data
      ) {
        return { ok: true, data: map(env.data) };
      }
      return {
        ok: false,
        code:
          typeof env?.error?.code === "string" && env.error.code
            ? env.error.code
            : fallbackCode,
        message:
          typeof env?.error?.message === "string" && env.error.message
            ? env.error.message
            : "Local model storage request failed.",
      };
    } catch (error) {
      if (unconfirmedOnIndeterminate && isIndeterminateTransportError(error)) {
        return {
          ok: false,
          code: "DELETE_OUTCOME_UNCONFIRMED",
          message:
            "The delete outcome is unconfirmed. Verify the model state before retrying.",
        };
      }
      return {
        ok: false,
        code: "DAEMON_UNAVAILABLE",
        message:
          error instanceof Error
            ? error.message
            : "Local Computer Daemon is unavailable.",
      };
    }
  }

  async getModelPreset(
    request: LocalModelPresetGetRequest,
  ): Promise<LocalModelPresetResult<LocalModelPresetView>> {
    const modelId = request.modelId.trim();
    const params = new URLSearchParams({ model_id: modelId });
    if (request.engine?.trim()) {
      params.set("engine", request.engine.trim());
    }
    return this.#controlCall<LocalModelPresetView>(
      "GET",
      `/v1/local-models/presets?${params.toString()}`,
      undefined,
      (data) => mapPresetView(data, modelId),
      "PRESET_READ_FAILED",
      15_000,
    );
  }

  async saveModelPreset(
    request: LocalModelPresetSaveRequest,
  ): Promise<LocalModelPresetResult<LocalModelPresetSaveData>> {
    const modelId = request.modelId.trim();
    const body: Record<string, unknown> = {
      model_id: modelId,
      apply_now: request.applyNow === true,
      preset: serializePresetPayload(request.preset),
      ...(request.engine?.trim() ? { engine: request.engine.trim() } : {}),
    };
    return this.#controlCall<LocalModelPresetSaveData>(
      "PUT",
      "/v1/local-models/presets",
      body,
      (data) => {
        const view = mapPresetView(data, modelId);
        const reloadedModelId = asOptionalNonEmptyString(
          data.reloaded_model_id,
        );
        return {
          ...view,
          appliedMode:
            data.applied_mode === "reloaded" ? "reloaded" : "next_load",
          restartedOmlx: data.restarted_omlx === true,
          ...(reloadedModelId ? { reloadedModelId } : {}),
        };
      },
      "PRESET_SAVE_FAILED",
      request.applyNow ? RESET_DEFAULTS_CONTROL_TIMEOUT_MS : 15_000,
    );
  }

  async deleteModelPreset(
    request: LocalModelPresetDeleteRequest = {},
  ): Promise<LocalModelPresetResult<LocalModelPresetDeleteData>> {
    const modelId = request.modelId?.trim() ?? "";
    const params = new URLSearchParams();
    if (modelId) {
      params.set("model_id", modelId);
    }
    if (request.engine?.trim()) {
      params.set("engine", request.engine.trim());
    }
    if (request.applyNow) {
      params.set("apply_now", "true");
    }
    const query = params.toString();
    const route = query
      ? `/v1/local-models/presets?${query}`
      : "/v1/local-models/presets";
    return this.#controlCall<LocalModelPresetDeleteData>(
      "DELETE",
      route,
      undefined,
      (data) => {
        const reloadedModelId = asOptionalNonEmptyString(
          data.reloaded_model_id,
        );
        const resolvedModelId =
          asOptionalNonEmptyString(data.model_id) ?? (modelId || undefined);
        return {
          ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
          deleted: data.deleted === true,
          appliedMode:
            data.applied_mode === "reloaded" ? "reloaded" : "next_load",
          restartedOmlx: data.restarted_omlx === true,
          ...(reloadedModelId ? { reloadedModelId } : {}),
          defaults: mapRuntimePreset(data.defaults),
          capabilities: mapPresetCapabilities(data.capabilities),
        };
      },
      "PRESET_DELETE_FAILED",
      request.applyNow ? RESET_DEFAULTS_CONTROL_TIMEOUT_MS : 15_000,
    );
  }

  async getOmlxHfRecommendations(): Promise<
    OmlxWave2Result<OmlxHfRecommendationsData>
  > {
    return this.#controlCall<OmlxHfRecommendationsData>(
      "GET",
      "/v1/local-models/omlx/hf-recommendations",
      undefined,
      mapOmlxHfRecommendationsData,
      "OMLX_RECOMMENDATIONS_FAILED",
      10_000,
    );
  }

  async getOmlxMoeOffloadFit(
    request: OmlxMoeOffloadFitRequest,
  ): Promise<OmlxWave2Result<OmlxMoeOffloadFitData>> {
    const modelId = request.modelId.trim();
    const params = new URLSearchParams({ model_id: modelId });
    return this.#controlCall<OmlxMoeOffloadFitData>(
      "GET",
      `/v1/local-models/omlx/moe-offload-fit?${params.toString()}`,
      undefined,
      (data) => mapOmlxMoeOffloadFitData(data, modelId),
      "OMLX_MOE_OFFLOAD_FIT_FAILED",
      10_000,
    );
  }

  async clearOmlxHotCache(): Promise<OmlxWave2Result<OmlxCacheClearData>> {
    return this.#controlCall<OmlxCacheClearData>(
      "POST",
      "/v1/local-models/omlx/hot-cache/clear",
      {},
      (data) => mapOmlxCacheClearData(data, "hot"),
      "OMLX_CACHE_CLEAR_FAILED",
      10_000,
    );
  }

  async clearOmlxSsdCache(): Promise<OmlxWave2Result<OmlxCacheClearData>> {
    return this.#controlCall<OmlxCacheClearData>(
      "POST",
      "/v1/local-models/omlx/ssd-cache/clear",
      {},
      (data) => mapOmlxCacheClearData(data, "ssd"),
      "OMLX_CACHE_CLEAR_FAILED",
      10_000,
    );
  }

  async probeOmlxCache(
    request: OmlxCacheProbeRequest,
  ): Promise<OmlxWave2Result<OmlxCacheProbeData>> {
    const modelId = request.modelId?.trim();
    const body: Record<string, unknown> = {
      prompt: request.prompt,
      ...(modelId ? { model_id: modelId } : {}),
    };
    return this.#controlCall<OmlxCacheProbeData>(
      "POST",
      "/v1/local-models/omlx/cache/probe",
      body,
      (data) => mapOmlxCacheProbeData(data, modelId),
      "OMLX_CACHE_PROBE_FAILED",
      10_000,
    );
  }

  async getModelStorage(): Promise<
    LocalModelStorageResult<LocalModelStorageSnapshot>
  > {
    return this.#controlCall<LocalModelStorageSnapshot>(
      "GET",
      "/v1/local-models/storage",
      undefined,
      (data) => ({
        modelsDir: typeof data.models_dir === "string" ? data.models_dir : "",
        ...(typeof data.base_dir === "string" && data.base_dir
          ? { baseDir: data.base_dir }
          : {}),
        totalBytes: asFiniteNumber(data.total_bytes),
        freeBytes: asFiniteNumber(data.free_bytes),
        busy: data.busy === true,
        ...(typeof data.busy_detail === "string" && data.busy_detail
          ? { busyDetail: data.busy_detail }
          : {}),
        relocation: mapRelocationStatus(data.relocation),
      }),
      "STORAGE_UNAVAILABLE",
    );
  }

  async preflightRelocate(request: {
    readonly targetDir: string;
  }): Promise<LocalModelStorageResult<LocalModelRelocatePreflight>> {
    return this.#controlCall<LocalModelRelocatePreflight>(
      "POST",
      "/v1/local-models/storage/relocate/preflight",
      { target_dir: request.targetDir },
      (data) => ({
        sourceDir: typeof data.source_dir === "string" ? data.source_dir : "",
        targetDir: typeof data.target_dir === "string" ? data.target_dir : "",
        filesTotal: Math.trunc(asFiniteNumber(data.files_total)),
        bytesTotal: asFiniteNumber(data.bytes_total),
        freeBytes: asFiniteNumber(data.free_bytes),
        sameFilesystem: data.same_filesystem === true,
        requiresCopy: data.requires_copy === true,
      }),
      "PREFLIGHT_FAILED",
    );
  }

  async relocateModels(request: {
    readonly targetDir: string;
  }): Promise<
    LocalModelStorageResult<{ readonly relocation: LocalModelRelocationStatus }>
  > {
    return this.#controlCall<{ relocation: LocalModelRelocationStatus }>(
      "POST",
      "/v1/local-models/storage/relocate",
      { target_dir: request.targetDir },
      (data) => ({ relocation: mapRelocationStatus(data.relocation) }),
      "RELOCATE_FAILED",
    );
  }

  async cancelRelocateModels(): Promise<
    LocalModelStorageResult<{
      readonly cancelled: boolean;
      readonly relocation: LocalModelRelocationStatus;
    }>
  > {
    return this.#controlCall<{
      cancelled: boolean;
      relocation: LocalModelRelocationStatus;
    }>(
      "POST",
      "/v1/local-models/storage/relocate/cancel",
      {},
      (data) => ({
        cancelled: data.cancelled === true,
        relocation: mapRelocationStatus(data.relocation),
      }),
      "CANCEL_FAILED",
    );
  }

  async trashDeleteModel(
    request: LocalModelTrashDeleteRequest,
  ): Promise<LocalModelStorageResult<LocalModelTrashDeleteData>> {
    return this.#controlCall<LocalModelTrashDeleteData>(
      "POST",
      "/v1/local-models/trash-delete",
      { model_id: request.modelId, permanent: request.permanent },
      (data) => ({
        modelId:
          typeof data.model_id === "string" ? data.model_id : request.modelId,
        permanent: data.permanent === true,
        trashed: data.trashed === true,
        freedBytes: asFiniteNumber(data.freed_bytes),
        ...(typeof data.warning === "string" && data.warning
          ? { warning: data.warning }
          : {}),
      }),
      "TRASH_DELETE_FAILED",
      // Exceeds the daemon's 3-minute permanent-delete deadline so an
      // unconfirmed outcome surfaces as DELETE_OUTCOME_UNCONFIRMED (504)
      // instead of a generic transport timeout; if the transport still
      // times out indeterminately, map it to the same unconfirmed code.
      210_000,
      true,
    );
  }

  async pickModelsDir(): Promise<{ readonly path: string | null }> {
    if (!this.#pickDirectory) return { path: null };
    try {
      const picked = await this.#pickDirectory();
      return { path: picked && picked.trim() ? picked : null };
    } catch {
      return { path: null };
    }
  }
}
