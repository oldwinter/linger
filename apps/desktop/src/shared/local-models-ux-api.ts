export const LOCAL_MODELS_UX_IPC = {
  localModelsUxGetEngineLogs: "local-models-ux.get-engine-logs",
  localModelsUxResetDefaults: "local-models-ux.reset-defaults",
  localModelsUxGetModelPreset: "local-models-ux.get-model-preset",
  localModelsUxSaveModelPreset: "local-models-ux.save-model-preset",
  localModelsUxDeleteModelPreset: "local-models-ux.delete-model-preset",
  localModelsUxGetOmlxHfRecommendations:
    "local-models-ux.get-omlx-hf-recommendations",
  localModelsUxGetOmlxMoeOffloadFit: "local-models-ux.get-omlx-moe-offload-fit",
  localModelsUxClearOmlxHotCache: "local-models-ux.clear-omlx-hot-cache",
  localModelsUxClearOmlxSsdCache: "local-models-ux.clear-omlx-ssd-cache",
  localModelsUxProbeOmlxCache: "local-models-ux.probe-omlx-cache",
  localModelsUxDownloadOmlxModel: "local-models-ux.download-omlx-model",
  localModelsUxGetModelStorage: "local-models-ux.get-model-storage",
  localModelsUxPreflightRelocate: "local-models-ux.preflight-relocate",
  localModelsUxRelocateModels: "local-models-ux.relocate-models",
  localModelsUxCancelRelocate: "local-models-ux.cancel-relocate",
  localModelsUxTrashDeleteModel: "local-models-ux.trash-delete-model",
  localModelsUxPickModelsDir: "local-models-ux.pick-models-dir",
} as const;

export type LocalModelLogSourceId =
  | "llama-server"
  | "omlx"
  | "polystrata"
  | "local-daemon";

export interface LocalModelLogSourceInfo {
  readonly id: LocalModelLogSourceId;
  readonly label: string;
  readonly available: boolean;
  readonly sizeBytes?: number;
}

export interface LocalModelEngineLogsRequest {
  readonly source?: LocalModelLogSourceId;
  readonly lines?: number;
}

export interface LocalModelEngineLogsResponse {
  readonly available: boolean;
  readonly source: LocalModelLogSourceId;
  readonly sources: readonly LocalModelLogSourceInfo[];
  readonly lines: readonly string[];
  readonly truncated: boolean;
  readonly redacted: true;
  readonly updatedAt: string;
  readonly error?: string;
}

export interface LocalModelResetDefaultsRequest {
  readonly modelId?: string;
}

export interface LocalModelResetDefaultsData {
  readonly restoredKeys: readonly string[];
  readonly restartedOmlx: boolean;
  readonly reloadedModelId?: string;
  readonly noop: boolean;
  readonly summary: string;
}

export type LocalModelResetDefaultsResult =
  | { readonly ok: true; readonly data: LocalModelResetDefaultsData }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type LocalModelKVCacheCompression = "" | "off" | "affine8" | "affine4";

export type LocalModelSpeculativeDecoding = "" | "off" | "dflash" | "mtp";

export const LOCAL_MODEL_PRESET_GPU_POWER_LIMIT_W_MIN = 10;
export const LOCAL_MODEL_PRESET_GPU_POWER_LIMIT_W_MAX = 120;
export const LOCAL_MODEL_PRESET_THINKING_BUDGET_TOKENS_MIN = 256;
export const LOCAL_MODEL_PRESET_THINKING_BUDGET_TOKENS_MAX = 32_768;
export const LOCAL_MODEL_PRESET_SPECULATIVE_DRAFTER_MAX_LEN = 160;
export const LOCAL_MODEL_PRESET_LORA_ADAPTER_MAX_LEN = 160;
export const LOCAL_MODEL_OMLX_CACHE_PROBE_MAX_PROMPT_BYTES = 65_536;
export const LOCAL_MODEL_OMLX_SELECTED_FILES_MAX_COUNT = 64;
export const LOCAL_MODEL_OMLX_SELECTED_FILE_MAX_LEN = 256;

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
  readonly speculativeDecoding?: LocalModelSpeculativeDecoding;
  readonly speculativeDrafter?: string;
  readonly loraAdapter?: string;
  readonly moeOffloadEnabled?: boolean;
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
  readonly supportsSpeculativeDecoding: boolean;
  readonly hasActiveLora?: boolean;
  readonly moeOffloadEnabled?: boolean;
  readonly hasActiveSpeculative?: boolean;
  readonly liveConflictsUnknown?: boolean;
  readonly liveConflictsUnknownReason?: string;
  readonly supportsReloadApply: boolean;
  readonly kvCacheCompressionRequiresReload?: boolean;
  readonly kvCacheCompressionInvalidatesLegacyPrefixCache?: boolean;
  readonly kvCacheCompressionNote?: string;
  readonly bounds: LocalModelPresetBounds;
  readonly referenceConfig?: string;
  readonly referenceConfigHint?: string;
}

export interface LocalModelPresetGetRequest {
  readonly modelId: string;
  readonly engine?: string;
  readonly managed?: boolean;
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

export interface LocalModelPresetSaveRequest {
  readonly modelId: string;
  readonly engine?: string;
  readonly managed?: boolean;
  readonly applyNow?: boolean;
  readonly preset: LocalModelRuntimePreset;
}

export interface LocalModelPresetSaveData extends LocalModelPresetView {
  readonly appliedMode: "next_load" | "reloaded";
  readonly restartedOmlx: boolean;
  readonly reloadedModelId?: string;
}

export interface LocalModelPresetDeleteRequest {
  readonly modelId?: string;
  readonly engine?: string;
  readonly managed?: boolean;
  readonly applyNow?: boolean;
}

export interface LocalModelPresetDeleteData {
  readonly modelId?: string;
  readonly deleted: boolean;
  readonly appliedMode: "next_load" | "reloaded";
  readonly restartedOmlx: boolean;
  readonly reloadedModelId?: string;
  readonly defaults: LocalModelRuntimePreset;
  readonly capabilities: LocalModelPresetCapabilities;
}

export type LocalModelPresetResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface OmlxHfRecommendationItem {
  readonly id: string;
  readonly repoId?: string;
  readonly catalogModelId?: string;
  readonly name?: string;
  readonly category?: string;
  readonly quantization?: string;
  readonly estimatedTokS?: number;
  readonly estimatedMemoryGb?: number;
  readonly estimatedDiskGb?: number;
  readonly fitTier?: string;
  readonly moeOffloadSupported?: boolean;
  readonly selectedFiles?: readonly string[];
  readonly reason?: string;
}

export interface OmlxHfRecommendationsData {
  readonly supported: boolean;
  readonly reason?: string;
  readonly chipGeneration?: string;
  readonly totalMemoryGb?: number;
  readonly memoryBandwidthGbps?: number;
  readonly metalBudgetGb?: number;
  readonly hardwareTier?: string;
  readonly recommendations: readonly OmlxHfRecommendationItem[];
  readonly truncated?: boolean;
  readonly observedAt?: string;
}

export interface OmlxMoeOffloadFitRequest {
  readonly modelId: string;
}

export interface OmlxMoeOffloadFitData {
  readonly supported: boolean;
  readonly reason?: string;
  readonly modelId?: string;
  readonly isMoe: boolean;
  readonly fitsInMemory: boolean;
  readonly ssdOffloadFeasible: boolean;
  readonly offloadRecommended: boolean;
  readonly expertResidentRatio: number;
  readonly activeMemoryGb?: number;
  readonly totalModelSizeGb?: number;
  readonly residentMemoryGb?: number;
  readonly offloadedMemoryGb?: number;
  readonly availableMemoryGb?: number;
  readonly estimatedDecodeTokS?: number;
  readonly recommendedCacheSizeGb?: number;
  readonly summary?: string;
  readonly observedAt?: string;
}

export interface OmlxCacheClearData {
  readonly supported: boolean;
  readonly cleared: boolean;
  readonly scope: "hot" | "ssd";
  readonly reason?: string;
  readonly freedBytes: number;
  readonly clearedEntries: number;
  readonly message?: string;
  readonly observedAt?: string;
}

export interface OmlxCacheProbeRequest {
  readonly prompt: string;
  readonly modelId?: string;
}

export interface OmlxCacheProbeData {
  readonly supported: boolean;
  readonly reason?: string;
  readonly modelId?: string;
  readonly totalTokens: number;
  readonly totalBlocks: number;
  readonly hotRamBlocks: number;
  readonly hotRamTokens: number;
  readonly hotRamRatio: number;
  readonly coldSsdBlocks: number;
  readonly coldSsdTokens: number;
  readonly coldSsdRatio: number;
  readonly missBlocks: number;
  readonly missTokens: number;
  readonly missRatio: number;
  readonly cacheHitRatio: number;
  readonly observedAt?: string;
}

export interface OmlxDownloadModelRequest {
  readonly modelId: string;
  readonly selectedFiles?: readonly string[];
}

export interface OmlxDownloadModelData {
  readonly supported: boolean;
  readonly reason?: string;
  readonly modelId: string;
  readonly accepted: boolean;
  readonly selectedFiles?: readonly string[];
  readonly weightsDir?: string;
}

export type OmlxWave2Result<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type LocalModelRelocationPhase =
  | "preflight"
  | "copying"
  | "verifying"
  | "switching"
  | "cleaning"
  | "done"
  | "failed"
  | "cancelled";

export interface LocalModelRelocationStatus {
  readonly phase: LocalModelRelocationPhase;
  readonly sourceDir?: string;
  readonly targetDir?: string;
  readonly filesTotal: number;
  readonly filesCopied: number;
  readonly bytesTotal: number;
  readonly bytesCopied: number;
  readonly currentFile?: string;
  readonly speedBps: number;
  readonly sameFilesystem: boolean;
  readonly warning?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface LocalModelStorageSnapshot {
  readonly modelsDir: string;
  readonly baseDir?: string;
  readonly totalBytes: number;
  readonly freeBytes: number;
  readonly busy: boolean;
  readonly busyDetail?: string;
  readonly relocation: LocalModelRelocationStatus;
}

export interface LocalModelRelocatePreflight {
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly filesTotal: number;
  readonly bytesTotal: number;
  readonly freeBytes: number;
  readonly sameFilesystem: boolean;
  readonly requiresCopy: boolean;
}

export interface LocalModelTrashDeleteRequest {
  readonly modelId: string;
  readonly permanent: boolean;
}

export interface LocalModelTrashDeleteData {
  readonly modelId: string;
  readonly permanent: boolean;
  readonly trashed: boolean;
  readonly freedBytes: number;
  readonly warning?: string;
}

export type LocalModelStorageResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface DesktopLocalModelsUxApi {
  getEngineLogs(
    request?: LocalModelEngineLogsRequest,
  ): Promise<LocalModelEngineLogsResponse>;
  resetDefaults(
    request?: LocalModelResetDefaultsRequest,
  ): Promise<LocalModelResetDefaultsResult>;
  getModelPreset(
    request: LocalModelPresetGetRequest,
  ): Promise<LocalModelPresetResult<LocalModelPresetView>>;
  saveModelPreset(
    request: LocalModelPresetSaveRequest,
  ): Promise<LocalModelPresetResult<LocalModelPresetSaveData>>;
  deleteModelPreset(
    request?: LocalModelPresetDeleteRequest,
  ): Promise<LocalModelPresetResult<LocalModelPresetDeleteData>>;
  getOmlxHfRecommendations(): Promise<
    OmlxWave2Result<OmlxHfRecommendationsData>
  >;
  getOmlxMoeOffloadFit(
    request: OmlxMoeOffloadFitRequest,
  ): Promise<OmlxWave2Result<OmlxMoeOffloadFitData>>;
  clearOmlxHotCache(): Promise<OmlxWave2Result<OmlxCacheClearData>>;
  clearOmlxSsdCache(): Promise<OmlxWave2Result<OmlxCacheClearData>>;
  probeOmlxCache(
    request: OmlxCacheProbeRequest,
  ): Promise<OmlxWave2Result<OmlxCacheProbeData>>;
  downloadOmlxModel(
    request: OmlxDownloadModelRequest,
  ): Promise<OmlxWave2Result<OmlxDownloadModelData>>;
  getModelStorage(): Promise<
    LocalModelStorageResult<LocalModelStorageSnapshot>
  >;
  preflightRelocate(request: {
    readonly targetDir: string;
  }): Promise<LocalModelStorageResult<LocalModelRelocatePreflight>>;
  relocateModels(request: {
    readonly targetDir: string;
  }): Promise<
    LocalModelStorageResult<{ readonly relocation: LocalModelRelocationStatus }>
  >;
  cancelRelocateModels(): Promise<
    LocalModelStorageResult<{
      readonly cancelled: boolean;
      readonly relocation: LocalModelRelocationStatus;
    }>
  >;
  trashDeleteModel(
    request: LocalModelTrashDeleteRequest,
  ): Promise<LocalModelStorageResult<LocalModelTrashDeleteData>>;
  pickModelsDir(): Promise<{ readonly path: string | null }>;
}
