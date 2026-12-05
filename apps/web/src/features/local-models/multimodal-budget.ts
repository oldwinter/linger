import type { LocalModelsView } from "./local-models-queries";

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;

/** Matches Go `multimodal.Default24GBSafeBudgetBytes` (15.5 GiB on 24 GiB Mac). */
export const DEFAULT_24GB_SAFE_CEILING_BYTES = 15 * GIB + 512 * MIB;
/** Matches Go `multimodal.DefaultPinnedReserveBytes` (~1.3 GiB for Qwen3 Embed + Rerank 0.6B 8-bit). */
export const PINNED_RETRIEVAL_BYTES = 1_395_864_371;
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
}

export interface UnifiedMultimodalBudget {
  readonly totalBytes: number;
  readonly safeCeilingBytes: number;
  readonly hostReserveBytes: number;
  readonly pinnedBytes: number;
  readonly loadedLlmBytes: number;
  readonly loadedLlmNames: readonly string[];
  readonly activeModelBytes: number;
  readonly headroomBytes: number;
  readonly nearSafeCeiling: boolean;
  readonly overSafeCeiling: boolean;
  readonly safeCeilingPercent: number;
  readonly pinnedPercent: number;
  readonly llmPercent: number;
  readonly hostReservePercent: number;
  readonly imagePresets: readonly [
    MultimodalPresetBudget,
    MultimodalPresetBudget,
  ];
  readonly videoPreset: MultimodalPresetBudget;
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
): UnifiedMultimodalBudget | null {
  if (!view.available) return null;

  const unifiedPool = view.pools.find((pool) => pool.kind === "unified");
  const hasMlxModel = view.models.some(
    (entry) => entry.model.engine === "omlx" || entry.model.engine === "mlx",
  );
  if (!unifiedPool && !hasMlxModel) {
    return null;
  }

  const hostRamBytes = view.computer.host?.ram_total_bytes ?? 0;
  const poolTotalBytes = unifiedPool?.total_bytes ?? 0;
  const totalBytes = Math.max(hostRamBytes, poolTotalBytes) || 24 * GIB;
  const safeCeilingBytes = deriveSafeCeilingBytes(totalBytes, poolTotalBytes);
  const hostReserveBytes = Math.max(0, totalBytes - safeCeilingBytes);

  const componentBytes = (unifiedPool?.holders ?? [])
    .filter((holder) => holder.kind === "component")
    .reduce((sum, holder) => sum + Math.max(0, holder.bytes), 0);
  const pinnedBytes = Math.max(PINNED_RETRIEVAL_BYTES, componentBytes);

  const loadedModels = view.models.filter(
    (entry) => entry.model.state === "loaded",
  );
  const loadedLlmBytesFromModels = loadedModels.reduce(
    (sum, entry) => sum + Math.max(0, entry.model.memory_bytes),
    0,
  );
  const loadedLlmBytesFromPool = (unifiedPool?.holders ?? [])
    .filter((holder) => holder.kind === "model")
    .reduce((sum, holder) => sum + Math.max(0, holder.bytes), 0);
  const loadedLlmBytes =
    loadedLlmBytesFromModels > 0
      ? loadedLlmBytesFromModels
      : loadedLlmBytesFromPool;
  const loadedLlmNames = loadedModels.map((entry) => entry.model.name);

  const activeModelBytes = pinnedBytes + loadedLlmBytes;
  const headroomBytes = Math.max(0, safeCeilingBytes - activeModelBytes);
  const overSafeCeiling = activeModelBytes > safeCeilingBytes;
  const nearSafeCeiling =
    !overSafeCeiling && activeModelBytes >= safeCeilingBytes * 0.85;

  const toPct = (bytes: number) =>
    totalBytes > 0 ? Math.min(100, Math.max(0, (bytes / totalBytes) * 100)) : 0;

  const pinnedPercent = toPct(pinnedBytes);
  const llmPercent = Math.min(100 - pinnedPercent, toPct(loadedLlmBytes));
  const safeCeilingPercent = toPct(safeCeilingBytes);
  const hostReservePercent = Math.max(0, 100 - safeCeilingPercent);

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
        pinnedBytes,
        loadedLlmBytes,
        FLUX2_KLEIN_4B_PEAK_BYTES,
        safeCeilingBytes,
      ),
    },
    {
      id: "z-image-turbo",
      name: "Z-Image-Turbo",
      quant: "4-bit MLX",
      peakBytes: Z_IMAGE_TURBO_PEAK_BYTES,
      strategy: evaluateOnDemandStrategy(
        pinnedBytes,
        loadedLlmBytes,
        Z_IMAGE_TURBO_PEAK_BYTES,
        safeCeilingBytes,
      ),
    },
  ];

  const videoPreset: MultimodalPresetBudget = {
    id: "wan2.1-t2v-1.3b",
    name: "Wan2.1-T2V-1.3B",
    quant: "MLX staged",
    peakBytes: WAN21_T2V_1_3B_PEAK_BYTES,
    strategy: evaluateExclusiveStrategy(
      pinnedBytes,
      WAN21_T2V_1_3B_PEAK_BYTES,
      safeCeilingBytes,
    ),
  };

  return {
    totalBytes,
    safeCeilingBytes,
    hostReserveBytes,
    pinnedBytes,
    loadedLlmBytes,
    loadedLlmNames,
    activeModelBytes,
    headroomBytes,
    nearSafeCeiling,
    overSafeCeiling,
    safeCeilingPercent,
    pinnedPercent,
    llmPercent,
    hostReservePercent,
    imagePresets,
    videoPreset,
  };
}
