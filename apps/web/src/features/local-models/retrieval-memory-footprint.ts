import type {
  LocalMultimodalEngineView,
  LocalMultimodalModelView,
  LocalMultimodalStatusView,
} from "./local-models-queries";

/** Matches Go `multimodal.DefaultPinnedReserveBytes` (~1.3 GiB for Qwen3 Embed + Rerank 0.6B 8-bit). */
export const PINNED_RETRIEVAL_RESERVE_BYTES = 1_395_864_371;

const ONNX_EMBEDDING_MODEL_ID = "qwen3-embedding-0.6b-onnx";
const ONNX_RERANKER_MODEL_ID = "qwen3-reranker-0.6b-onnx";
const ONNX_EMBEDDING_ESTIMATED_BYTES = 750_000_000;
const ONNX_RERANKER_ESTIMATED_BYTES = 645_864_371;
const PARTIAL_RESERVE_THRESHOLD = 0.75;

/**
 * Discriminated footprint state separating live measured/estimated resident
 * retrieval memory from static arbiter budget reserves and missing telemetry.
 */
export type PinnedRetrievalFootprint =
  | {
      readonly kind: "inactive";
      readonly residentBytes: 0;
      readonly reservedBytes: number;
      readonly installedCount: number;
      readonly totalCount: number;
    }
  | {
      readonly kind: "measured_resident";
      readonly residentBytes: number;
      readonly reservedBytes: number;
      readonly activeModels: readonly string[];
      readonly partial: boolean;
    }
  | {
      readonly kind: "estimated_resident";
      readonly residentBytes: number;
      readonly reservedBytes: number;
      readonly activeModels: readonly string[];
      readonly partial: boolean;
      readonly source: "component_pool" | "omlx" | "onnx";
    }
  | {
      readonly kind: "telemetry_unavailable";
      readonly residentBytes: null;
      readonly reservedBytes: number;
    };

export interface ResolvePinnedRetrievalInput {
  readonly defaultReserveBytes?: number;
  /**
   * When true, active ONNX retrieval workers (`qwen3-embedding-0.6b-onnx`,
   * `qwen3-reranker-0.6b-onnx`) are surfaced as estimated resident retrieval
   * memory when oMLX retrieval is inactive. Keep false on surfaces that
   * already render a separate ONNX runtime memory segment so bytes are never
   * double-counted.
   */
  readonly includeOnnxRetrieval?: boolean;
  readonly liveStatus?: LocalMultimodalStatusView | null;
  readonly poolComponentBytes?: number;
}

function resolveOnnxRetrievalResident(
  liveStatus: LocalMultimodalStatusView | null | undefined,
): { readonly activeModels: readonly string[]; readonly bytes: number } | null {
  const arbiter =
    liveStatus?.online && liveStatus?.available
      ? liveStatus.arbiter
      : undefined;
  const onnxBytes = Math.max(0, arbiter?.onnx_resident_bytes ?? 0);
  const onnxModels = Array.isArray(arbiter?.onnx_active_models)
    ? arbiter.onnx_active_models
    : [];
  if (onnxBytes <= 0 || onnxModels.length === 0) {
    return null;
  }
  const activeRetrieval = onnxModels.filter(
    (id) => id === ONNX_EMBEDDING_MODEL_ID || id === ONNX_RERANKER_MODEL_ID,
  );
  if (activeRetrieval.length === 0) {
    return null;
  }
  if (activeRetrieval.length === onnxModels.length) {
    return { activeModels: activeRetrieval, bytes: onnxBytes };
  }
  let estimated = 0;
  for (const id of activeRetrieval) {
    if (id === ONNX_EMBEDDING_MODEL_ID) {
      estimated += ONNX_EMBEDDING_ESTIMATED_BYTES;
    } else if (id === ONNX_RERANKER_MODEL_ID) {
      estimated += ONNX_RERANKER_ESTIMATED_BYTES;
    }
  }
  return {
    activeModels: activeRetrieval,
    bytes: Math.min(onnxBytes, estimated || onnxBytes),
  };
}

function isPartialResidency(
  activeModels: readonly string[],
  residentBytes: number,
  reservedBytes: number,
  expectedModelCount: number,
): boolean {
  const expected = expectedModelCount > 0 ? expectedModelCount : 2;
  if (activeModels.length > 0 && activeModels.length < expected) {
    return true;
  }
  if (
    activeModels.length === 0 &&
    reservedBytes > 0 &&
    residentBytes > 0 &&
    residentBytes < reservedBytes * PARTIAL_RESERVE_THRESHOLD
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves live retrieval memory residency without fabricating active usage
 * from static budget reservations or blindly zeroing measured processes.
 */
export function resolvePinnedRetrievalFootprint({
  defaultReserveBytes = 0,
  includeOnnxRetrieval = false,
  liveStatus,
  poolComponentBytes = 0,
}: ResolvePinnedRetrievalInput): PinnedRetrievalFootprint {
  const liveConnected = Boolean(liveStatus?.online && liveStatus?.available);
  const liveArbiter = liveConnected ? liveStatus?.arbiter : undefined;
  const managementAvailable = Boolean(
    liveConnected && liveStatus?.management_available,
  );

  let omlxEngine: LocalMultimodalEngineView | undefined;
  if (liveConnected && Array.isArray(liveStatus?.engines)) {
    omlxEngine = liveStatus.engines.find((eng) => eng.id === "omlx");
  }

  const omlxRetrievalModels: LocalMultimodalModelView[] = [];
  if (liveConnected && Array.isArray(liveStatus?.models)) {
    for (const mdl of liveStatus.models) {
      if (mdl.modality === "retrieval" && mdl.engine === "omlx") {
        omlxRetrievalModels.push(mdl);
      }
    }
  }
  const installedRetrievalModels = omlxRetrievalModels.filter(
    (mdl) => mdl.installed,
  );

  const catalogReserveBytes = omlxRetrievalModels.reduce(
    (sum, mdl) => sum + Math.max(0, mdl.estimated_peak_bytes),
    0,
  );
  const arbiterReserveBytes = Math.max(0, liveArbiter?.pinned_bytes ?? 0);
  const reservedBytes =
    arbiterReserveBytes > 0
      ? arbiterReserveBytes
      : catalogReserveBytes > 0
        ? catalogReserveBytes
        : Math.max(0, defaultReserveBytes);

  const onnxRetrieval = includeOnnxRetrieval
    ? resolveOnnxRetrievalResident(liveStatus)
    : null;
  const makeOnnxFallback = (): PinnedRetrievalFootprint | null =>
    onnxRetrieval
      ? {
          activeModels: onnxRetrieval.activeModels,
          kind: "estimated_resident",
          partial: onnxRetrieval.activeModels.length < 2,
          reservedBytes,
          residentBytes: onnxRetrieval.bytes,
          source: "onnx",
        }
      : null;

  // 1. Authoritative daemon residency telemetry (measured / estimated / unavailable).
  const basis = liveArbiter?.pinned_resident_basis;
  if (liveArbiter && basis !== undefined) {
    const activeModels = Array.isArray(liveArbiter.pinned_active_models)
      ? liveArbiter.pinned_active_models
      : [];
    const residentBytes = Math.max(0, liveArbiter.pinned_resident_bytes ?? 0);

    switch (basis) {
      case "measured":
        if (residentBytes > 0) {
          return {
            activeModels,
            kind: "measured_resident",
            partial: isPartialResidency(
              activeModels,
              residentBytes,
              reservedBytes,
              omlxRetrievalModels.length,
            ),
            reservedBytes,
            residentBytes,
          };
        }
        return (
          makeOnnxFallback() ?? {
            installedCount: installedRetrievalModels.length,
            kind: "inactive",
            reservedBytes,
            residentBytes: 0,
            totalCount: omlxRetrievalModels.length,
          }
        );

      case "estimated":
        if (residentBytes > 0) {
          return {
            activeModels,
            kind: "estimated_resident",
            partial: isPartialResidency(
              activeModels,
              residentBytes,
              reservedBytes,
              omlxRetrievalModels.length,
            ),
            reservedBytes,
            residentBytes,
            source: "omlx",
          };
        }
        return (
          makeOnnxFallback() ?? {
            installedCount: installedRetrievalModels.length,
            kind: "inactive",
            reservedBytes,
            residentBytes: 0,
            totalCount: omlxRetrievalModels.length,
          }
        );

      case "unavailable":
        return (
          makeOnnxFallback() ?? {
            kind: "telemetry_unavailable",
            reservedBytes,
            residentBytes: null,
          }
        );

      default: {
        const _exhaustive: never = basis;
        return _exhaustive;
      }
    }
  }

  // 2. Legacy daemon fallback: managed engine + disk inventory probe without explicit basis.
  if (
    managementAvailable &&
    omlxEngine !== undefined &&
    omlxRetrievalModels.length > 0
  ) {
    if (!omlxEngine.running || installedRetrievalModels.length === 0) {
      return (
        makeOnnxFallback() ?? {
          installedCount: installedRetrievalModels.length,
          kind: "inactive",
          reservedBytes,
          residentBytes: 0,
          totalCount: omlxRetrievalModels.length,
        }
      );
    }
    const installedPeakBytes = installedRetrievalModels.reduce(
      (sum, mdl) => sum + Math.max(0, mdl.estimated_peak_bytes),
      0,
    );
    const estBytes =
      reservedBytes > 0
        ? Math.min(reservedBytes, installedPeakBytes || reservedBytes)
        : installedPeakBytes;
    if (estBytes > 0) {
      return {
        activeModels: installedRetrievalModels.map((mdl) => mdl.id),
        kind: "estimated_resident",
        partial: installedRetrievalModels.length < omlxRetrievalModels.length,
        reservedBytes,
        residentBytes: estBytes,
        source: "omlx",
      };
    }
    return {
      installedCount: installedRetrievalModels.length,
      kind: "inactive",
      reservedBytes,
      residentBytes: 0,
      totalCount: omlxRetrievalModels.length,
    };
  }

  // 3. Explicit component holder reported inside the unified memory pool snapshot.
  if (poolComponentBytes > 0) {
    return {
      activeModels: [],
      kind: "estimated_resident",
      partial: false,
      reservedBytes: Math.max(reservedBytes, poolComponentBytes),
      residentBytes: poolComponentBytes,
      source: "component_pool",
    };
  }

  // 4. Live ONNX retrieval fallback (when caller opts in) or telemetry unavailable.
  return (
    makeOnnxFallback() ?? {
      kind: "telemetry_unavailable",
      reservedBytes,
      residentBytes: null,
    }
  );
}
