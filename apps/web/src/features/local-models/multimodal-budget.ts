import type {
  LocalModelsView,
  LocalMultimodalEngineView,
  LocalMultimodalModelView,
  LocalMultimodalStatusView,
} from "./local-models-queries";
import {
  isOnnxRetrievalModelId,
  PINNED_RETRIEVAL_RESERVE_BYTES,
  type PinnedRetrievalFootprint,
  resolvePinnedRetrievalFootprint,
} from "./retrieval-memory-footprint";

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;

/** Matches Go `multimodal.Default24GBSafeBudgetBytes` (15.5 GiB on 24 GiB Mac). */
export const DEFAULT_24GB_SAFE_CEILING_BYTES = 15 * GIB + 512 * MIB;
/** Matches Go `multimodal.DefaultPinnedReserveBytes` (~1.3 GiB for Qwen3 Embed + Rerank 0.6B 8-bit). */
export const PINNED_RETRIEVAL_BYTES = PINNED_RETRIEVAL_RESERVE_BYTES;
/** Peak unified memory footprints of curated Apache-2.0 MLX multimodal presets. */
export const FLUX2_KLEIN_4B_PEAK_BYTES = 10 * GIB + 512 * MIB;
export const Z_IMAGE_TURBO_PEAK_BYTES = 5 * GIB + 512 * MIB;
export const WAN21_T2V_1_3B_PEAK_BYTES = 6 * GIB + 512 * MIB;

const UNIFIED_16GB_THRESHOLD = 16 * GIB + 512 * MIB;
const UNIFIED_24GB_THRESHOLD = 24 * GIB + 512 * MIB;

export type MultimodalSchedulingStrategy =
  | "coexist"
  | "soft_yield"
  | "exclusive_lease"
  | "over_budget";

export interface MultimodalPresetBudget {
  readonly id: string;
  readonly name: string;
  readonly quant: string;
  readonly peakBytes: number;
  readonly strategy: MultimodalSchedulingStrategy;
  readonly installed?: boolean;
  readonly running?: boolean;
}

export interface MultimodalRuntimeLiveState {
  readonly installed: boolean;
  readonly running: boolean;
  readonly activeModel: string | null;
}

export interface UnifiedMultimodalBudget {
  readonly totalBytes: number;
  readonly safeCeilingBytes: number;
  readonly hostReserveBytes: number;
  readonly pinnedBytes: number;
  readonly loadedLlmBytes: number;
  readonly loadedLlmNames: readonly string[];
  readonly onnxResidentBytes: number;
  readonly audioResidentBytes: number;
  readonly onnxActiveModels: readonly string[];
  readonly audioActiveModels: readonly string[];
  readonly residentMemoryEstimated: boolean;
  readonly activeMultimodalBytes: number;
  readonly activeModelBytes: number;
  readonly headroomBytes: number;
  readonly nearSafeCeiling: boolean;
  readonly overSafeCeiling: boolean;
  readonly safeCeilingPercent: number;
  readonly pinnedPercent: number;
  readonly llmPercent: number;
  readonly onnxPercent: number;
  readonly audioPercent: number;
  readonly multimodalPercent: number;
  readonly hostReservePercent: number;
  readonly liveConnected: boolean;
  readonly managementAvailable: boolean;
  readonly platformSupported: boolean;
  readonly retrievalActive: boolean;
  readonly retrievalEstimatedBytes: number;
  readonly retrievalFootprint: PinnedRetrievalFootprint;
  readonly activeLeases: number;
  readonly exclusiveActive: boolean;
  readonly queuedWaiters: number;
  readonly yieldedToModality: string | null;
  readonly yieldedModels: readonly string[];
  readonly imageRuntime: MultimodalRuntimeLiveState | null;
  readonly videoRuntime: MultimodalRuntimeLiveState | null;
  readonly enginesById: Readonly<
    Partial<Record<LocalMultimodalEngineView["id"], LocalMultimodalEngineView>>
  >;
  readonly modelsById: Readonly<Record<string, LocalMultimodalModelView>>;
  readonly retrievalModels: readonly LocalMultimodalModelView[];
  readonly imagePresets: readonly [
    MultimodalPresetBudget,
    MultimodalPresetBudget,
  ];
  readonly videoPreset: MultimodalPresetBudget;
}

function objectEntries<T>(entries: readonly T[] | null | undefined): T[] {
  return Array.isArray(entries)
    ? entries.filter(
        (entry): entry is T =>
          entry !== null && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
}

/** Returns true when a Computer exposes a unified memory pool or MLX/oMLX runtime. */
export function hasUnifiedMultimodalHost(view: LocalModelsView): boolean {
  if (!view?.available) return false;
  const pools = objectEntries(view.pools);
  const models = objectEntries(view.models);
  const hasUnifiedPool = pools.some((pool) => pool.kind === "unified");
  const hasMlxModel = models.some(
    (entry) => entry.model?.engine === "omlx" || entry.model?.engine === "mlx",
  );
  return hasUnifiedPool || hasMlxModel;
}

function deriveSafeCeilingBytes(
  hostTotalBytes: number,
  unifiedPoolTotalBytes: number,
): number {
  if (hostTotalBytes <= UNIFIED_16GB_THRESHOLD) {
    const cap = 10 * GIB;
    return unifiedPoolTotalBytes > 0
      ? Math.min(cap, unifiedPoolTotalBytes)
      : cap;
  }
  if (hostTotalBytes <= UNIFIED_24GB_THRESHOLD) {
    return DEFAULT_24GB_SAFE_CEILING_BYTES;
  }
  const headroomCap = Math.max(
    DEFAULT_24GB_SAFE_CEILING_BYTES,
    hostTotalBytes - 8 * GIB,
  );
  if (
    unifiedPoolTotalBytes > 0 &&
    unifiedPoolTotalBytes < hostTotalBytes &&
    unifiedPoolTotalBytes < headroomCap
  ) {
    return unifiedPoolTotalBytes;
  }
  return headroomCap;
}

function evaluateOnDemandStrategy(
  pinnedBytes: number,
  loadedLlmBytes: number,
  peakBytes: number,
  safeCeilingBytes: number,
): MultimodalSchedulingStrategy {
  if (pinnedBytes + loadedLlmBytes + peakBytes <= safeCeilingBytes) {
    return "coexist";
  }
  if (pinnedBytes + peakBytes <= safeCeilingBytes) {
    return "soft_yield";
  }
  return "over_budget";
}

function evaluateExclusiveStrategy(
  pinnedBytes: number,
  peakBytes: number,
  safeCeilingBytes: number,
): MultimodalSchedulingStrategy {
  return pinnedBytes + peakBytes <= safeCeilingBytes
    ? "exclusive_lease"
    : "over_budget";
}

/**
 * Computes the live unified-memory multimodal budget and per-modality
 * scheduling strategies (`coexist` / `soft_yield` / `exclusive_lease`) for
 * Apple Silicon and unified-memory Computers. Returns `null` on discrete-GPU
 * hosts without a unified pool or oMLX/MLX runtime.
 */
export function computeUnifiedMultimodalBudget(
  view: LocalModelsView,
  liveStatus?: LocalMultimodalStatusView | null,
): UnifiedMultimodalBudget | null {
  if (!hasUnifiedMultimodalHost(view)) {
    return null;
  }

  const pools = objectEntries(view.pools);
  const models = objectEntries(view.models);
  const unifiedPool = pools.find((pool) => pool.kind === "unified");
  const liveConnected = Boolean(liveStatus?.online && liveStatus?.available);
  const liveArbiter = liveConnected ? liveStatus?.arbiter : undefined;
  const liveImage = liveConnected ? liveStatus?.image : undefined;
  const liveVideo = liveConnected ? liveStatus?.video : undefined;
  const managementAvailable = Boolean(
    liveConnected && liveStatus?.management_available,
  );
  const platformSupported = liveConnected
    ? (liveStatus?.platform_supported ?? true)
    : true;

  const enginesById: Partial<
    Record<LocalMultimodalEngineView["id"], LocalMultimodalEngineView>
  > = {};
  if (liveConnected) {
    for (const eng of objectEntries(liveStatus?.engines)) {
      if (typeof eng.id === "string" && eng.id.length > 0) {
        enginesById[eng.id] = eng;
      }
    }
  }
  const modelsById: Record<string, LocalMultimodalModelView> = {};
  const retrievalModels: LocalMultimodalModelView[] = [];
  if (liveConnected) {
    for (const mdl of objectEntries(liveStatus?.models)) {
      if (typeof mdl.id !== "string" || mdl.id.length === 0) continue;
      modelsById[mdl.id] = mdl;
      if (mdl.modality === "retrieval" && mdl.engine === "omlx") {
        retrievalModels.push(mdl);
      }
    }
  }

  const hostRamBytes = view.computer?.host?.ram_total_bytes ?? 0;
  const poolTotalBytes = unifiedPool?.total_bytes ?? 0;
  const liveHostTotalBytes = liveArbiter?.host_total_memory_bytes ?? 0;
  const totalBytes =
    (liveHostTotalBytes > 0
      ? liveHostTotalBytes
      : Math.max(hostRamBytes, poolTotalBytes)) || 24 * GIB;
  const liveSafeCeilingBytes = liveArbiter?.safe_budget_bytes ?? 0;
  const safeCeilingBytes =
    liveSafeCeilingBytes > 0
      ? liveSafeCeilingBytes
      : deriveSafeCeilingBytes(totalBytes, poolTotalBytes);
  const hostReserveBytes = Math.max(0, totalBytes - safeCeilingBytes);

  const poolHolders = objectEntries(unifiedPool?.holders);

  const retrievalFootprint = resolvePinnedRetrievalFootprint({
    defaultReserveBytes: PINNED_RETRIEVAL_BYTES,
    includeOnnxRetrieval: true,
    liveStatus,
    poolHolders,
  });
  const retrievalActive =
    retrievalFootprint.kind === "measured_resident" ||
    retrievalFootprint.kind === "estimated_resident";
  const pinnedBytes = retrievalActive ? retrievalFootprint.residentBytes : 0;
  const plannedPinnedBytes = retrievalFootprint.reservedBytes;
  const rawArbiterPinnedBytes = liveArbiter?.pinned_bytes;
  const validatedArbiterPinnedBytes =
    typeof rawArbiterPinnedBytes === "number" &&
    Number.isFinite(rawArbiterPinnedBytes) &&
    rawArbiterPinnedBytes >= 0
      ? rawArbiterPinnedBytes
      : null;
  // MemoryArbiter admission evaluates coexistence/soft-yield/exclusive lease
  // strictly against its static pinned_bytes reserve (including explicit 0),
  // falling back to configured reserve only when pinned_bytes is absent.
  // Live resident retrieval bytes remain strictly for current usage display.
  const planningPinnedBytes =
    validatedArbiterPinnedBytes !== null
      ? validatedArbiterPinnedBytes
      : plannedPinnedBytes;

  const loadedModels = models.filter(
    (entry) => entry?.model?.state === "loaded",
  );
  const loadedLlmBytesFromModels = loadedModels.reduce(
    (sum, entry) => sum + Math.max(0, entry.model.memory_bytes),
    0,
  );
  const loadedLlmBytesFromPool = poolHolders
    .filter((holder) => holder.kind === "model")
    .reduce(
      (sum, holder) =>
        sum +
        (typeof holder.bytes === "number" && Number.isFinite(holder.bytes)
          ? Math.max(0, holder.bytes)
          : 0),
      0,
    );
  const snapshotLlmBytes =
    loadedLlmBytesFromModels > 0
      ? loadedLlmBytesFromModels
      : loadedLlmBytesFromPool;
  const yieldedToModality =
    typeof liveArbiter?.yielded_to_modality === "string"
      ? liveArbiter.yielded_to_modality.trim() || null
      : null;
  const yieldedModels = Array.isArray(liveArbiter?.yielded_models)
    ? liveArbiter.yielded_models
    : [];
  const loadedLlmBytes =
    liveArbiter &&
    (liveArbiter.loaded_llm_bytes > 0 || Boolean(yieldedToModality))
      ? Math.max(0, liveArbiter.loaded_llm_bytes)
      : snapshotLlmBytes;
  const loadedLlmNames =
    yieldedToModality && loadedLlmBytes === 0
      ? []
      : loadedModels.map((entry) => entry.model.name);

  const rawOnnxResidentBytes = Math.max(
    0,
    liveArbiter?.onnx_resident_bytes ?? 0,
  );
  const onnxRetrievalOverlapBytes = Math.min(
    rawOnnxResidentBytes,
    Math.max(0, retrievalFootprint.onnxOverlapBytes),
  );
  const onnxResidentBytes = Math.max(
    0,
    rawOnnxResidentBytes - onnxRetrievalOverlapBytes,
  );
  const rawAudioResidentBytes = Math.max(
    0,
    liveArbiter?.audio_resident_bytes ?? 0,
  );
  const rawOnnxActiveModels = Array.isArray(liveArbiter?.onnx_active_models)
    ? liveArbiter.onnx_active_models
    : [];
  const onnxActiveModels =
    onnxRetrievalOverlapBytes > 0
      ? rawOnnxActiveModels.filter((id) => !isOnnxRetrievalModelId(id))
      : rawOnnxActiveModels;
  const audioActiveModels = Array.isArray(liveArbiter?.audio_active_models)
    ? liveArbiter.audio_active_models
    : [];
  const rawActiveMultimodalBytes = Math.max(
    0,
    liveArbiter?.active_multimodal_bytes ?? 0,
  );
  // Prevent MLX Audio double counting when an active audio arbiter lease
  // overlaps with the dedicated audio resident memory bucket.
  const activeLeaseIsAudio =
    (typeof liveArbiter?.active_modality === "string"
      ? liveArbiter.active_modality
      : ""
    ).toLowerCase() === "audio";
  const audioResidentBytes = activeLeaseIsAudio
    ? Math.max(rawAudioResidentBytes, rawActiveMultimodalBytes)
    : rawAudioResidentBytes;
  const activeMultimodalBytes = activeLeaseIsAudio
    ? 0
    : rawActiveMultimodalBytes;
  const activeModelBytes =
    pinnedBytes +
    loadedLlmBytes +
    onnxResidentBytes +
    audioResidentBytes +
    activeMultimodalBytes;
  const headroomBytes = Math.max(0, safeCeilingBytes - activeModelBytes);
  const overSafeCeiling = activeModelBytes > safeCeilingBytes;
  const nearSafeCeiling =
    !overSafeCeiling && activeModelBytes >= safeCeilingBytes * 0.85;

  const toPct = (bytes: number) =>
    totalBytes > 0 ? Math.min(100, Math.max(0, (bytes / totalBytes) * 100)) : 0;

  const pinnedPercent = toPct(pinnedBytes);
  const llmPercent = Math.min(100 - pinnedPercent, toPct(loadedLlmBytes));
  const onnxPercent = Math.min(
    Math.max(0, 100 - pinnedPercent - llmPercent),
    toPct(onnxResidentBytes),
  );
  const audioPercent = Math.min(
    Math.max(0, 100 - pinnedPercent - llmPercent - onnxPercent),
    toPct(audioResidentBytes),
  );
  const multimodalPercent = Math.min(
    Math.max(0, 100 - pinnedPercent - llmPercent - onnxPercent - audioPercent),
    toPct(activeMultimodalBytes),
  );
  const safeCeilingPercent = toPct(safeCeilingBytes);
  const hostReservePercent = Math.max(0, 100 - safeCeilingPercent);

  const presetInstalled = (presetId: string): boolean | undefined => {
    if (!liveImage) return undefined;
    if (
      liveImage.preset_availability &&
      Object.prototype.hasOwnProperty.call(
        liveImage.preset_availability,
        presetId,
      )
    ) {
      return Boolean(liveImage.preset_availability[presetId]);
    }
    return liveImage.installed;
  };
  const presetRunning = (presetId: string): boolean | undefined => {
    if (!liveImage) return undefined;
    return Boolean(liveImage.running && liveImage.active_model === presetId);
  };

  const imagePresets: readonly [
    MultimodalPresetBudget,
    MultimodalPresetBudget,
  ] = [
    {
      id: "flux2-klein-4b",
      name: "FLUX.2 Klein 4B",
      quant: "4-bit MLX",
      peakBytes: FLUX2_KLEIN_4B_PEAK_BYTES,
      strategy: evaluateOnDemandStrategy(
        planningPinnedBytes,
        loadedLlmBytes,
        FLUX2_KLEIN_4B_PEAK_BYTES,
        safeCeilingBytes,
      ),
      installed: presetInstalled("flux2-klein-4b"),
      running: presetRunning("flux2-klein-4b"),
    },
    {
      id: "z-image-turbo",
      name: "Z-Image-Turbo",
      quant: "4-bit MLX",
      peakBytes: Z_IMAGE_TURBO_PEAK_BYTES,
      strategy: evaluateOnDemandStrategy(
        planningPinnedBytes,
        loadedLlmBytes,
        Z_IMAGE_TURBO_PEAK_BYTES,
        safeCeilingBytes,
      ),
      installed: presetInstalled("z-image-turbo"),
      running: presetRunning("z-image-turbo"),
    },
  ];

  const videoPreset: MultimodalPresetBudget = {
    id: "wan2.1-t2v-1.3b",
    name: "Wan2.1-T2V-1.3B",
    quant: "MLX staged",
    peakBytes: WAN21_T2V_1_3B_PEAK_BYTES,
    strategy: evaluateExclusiveStrategy(
      planningPinnedBytes,
      WAN21_T2V_1_3B_PEAK_BYTES,
      safeCeilingBytes,
    ),
    installed: liveVideo ? liveVideo.installed : undefined,
    running: liveVideo ? liveVideo.running : undefined,
  };

  return {
    totalBytes,
    safeCeilingBytes,
    hostReserveBytes,
    pinnedBytes,
    loadedLlmBytes,
    loadedLlmNames,
    onnxResidentBytes,
    audioResidentBytes,
    onnxActiveModels,
    audioActiveModels,
    residentMemoryEstimated: Boolean(liveArbiter?.resident_memory_estimated),
    activeMultimodalBytes,
    activeModelBytes,
    headroomBytes,
    nearSafeCeiling,
    overSafeCeiling,
    safeCeilingPercent,
    pinnedPercent,
    llmPercent,
    onnxPercent,
    audioPercent,
    multimodalPercent,
    hostReservePercent,
    liveConnected,
    managementAvailable,
    platformSupported,
    retrievalActive,
    retrievalEstimatedBytes: plannedPinnedBytes,
    retrievalFootprint,
    activeLeases: liveArbiter?.active_leases ?? 0,
    exclusiveActive: Boolean(liveArbiter?.exclusive_active),
    queuedWaiters: liveArbiter?.queued_waiters ?? 0,
    yieldedToModality,
    yieldedModels,
    imageRuntime: liveImage
      ? {
          installed: liveImage.installed,
          running: liveImage.running,
          activeModel: liveImage.active_model?.trim() || null,
        }
      : null,
    videoRuntime: liveVideo
      ? {
          installed: liveVideo.installed,
          running: liveVideo.running,
          activeModel: liveVideo.active_model?.trim() || null,
        }
      : null,
    enginesById,
    modelsById,
    retrievalModels,
    imagePresets,
    videoPreset,
  };
}
