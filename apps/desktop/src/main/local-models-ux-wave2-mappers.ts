import type {
  LocalModelPresetBounds,
  OmlxCacheClearData,
  OmlxCacheProbeData,
  OmlxDownloadModelData,
  OmlxHfRecommendationItem,
  OmlxHfRecommendationsData,
  OmlxMoeOffloadFitData,
} from "../shared/local-models-ux-api.js";

export function mapPresetBounds(raw: unknown): LocalModelPresetBounds {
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

function asFiniteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function asOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asOptionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function asOptionalStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const filtered = value.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return filtered.length > 0 ? filtered : undefined;
}

function mapOmlxHfRecommendationItem(
  raw: unknown,
): OmlxHfRecommendationItem | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const data = raw as Record<string, unknown>;
  const id = asOptionalNonEmptyString(data.id);
  if (!id) return undefined;
  const repoId = asOptionalNonEmptyString(data.repo_id);
  const catalogModelId = asOptionalNonEmptyString(data.catalog_model_id);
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
    ...(repoId ? { repoId } : {}),
    ...(catalogModelId ? { catalogModelId } : {}),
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

export function mapOmlxHfRecommendationsData(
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

export function mapOmlxMoeOffloadFitData(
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

export function mapOmlxCacheClearData(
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

export function mapOmlxCacheProbeData(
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

export function mapOmlxDownloadModelData(
  data: Record<string, unknown>,
  fallbackModelId: string,
): OmlxDownloadModelData {
  const reason = asOptionalNonEmptyString(data.reason);
  const modelId = asOptionalNonEmptyString(data.model_id) ?? fallbackModelId;
  const selectedFiles = asOptionalStringList(data.selected_files);
  const weightsDir = asOptionalNonEmptyString(data.weights_dir);
  return {
    supported: data.supported === true,
    ...(reason ? { reason } : {}),
    modelId,
    accepted: data.accepted === true,
    ...(selectedFiles ? { selectedFiles } : {}),
    ...(weightsDir ? { weightsDir } : {}),
  };
}
