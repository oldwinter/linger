import type {
  LocalModelPool,
  LocalMultimodalEngineView,
  LocalMultimodalModelView,
  LocalMultimodalStatusView,
} from "./local-models-queries";

export type LocalModelPoolHolder = LocalModelPool["holders"][number];

/** Matches Go `multimodal.DefaultPinnedReserveBytes` (~1.3 GiB for Qwen3 Embed + Rerank 0.6B 8-bit). */
export const PINNED_RETRIEVAL_RESERVE_BYTES = 1_395_864_371;

export const ONNX_EMBEDDING_MODEL_ID = "qwen3-embedding-0.6b-onnx";
export const ONNX_RERANKER_MODEL_ID = "qwen3-reranker-0.6b-onnx";
const ONNX_EMBEDDING_ESTIMATED_BYTES = 750_000_000;
const ONNX_RERANKER_ESTIMATED_BYTES = 645_864_371;
const PARTIAL_RESERVE_THRESHOLD = 0.75;

const NON_RETRIEVAL_COMPONENT_RE =
  /\b(?:speech|stt|tts|whisper|kokoro|audio|voice|ocr|image|flux|video|wan|mflux)\b/iu;
const RETRIEVAL_COMPONENT_RE =
  /\b(?:embed(?:ding)?s?|rerank(?:er)?s?|retrieval|bge|pinned[-_ ]?retrieval)\b/iu;

export function isOnnxRetrievalModelId(modelId: string): boolean {
  return (
    modelId === ONNX_EMBEDDING_MODEL_ID || modelId === ONNX_RERANKER_MODEL_ID
  );
}

/**
 * Extracts bytes strictly from positively identified retrieval component
 * holders (such as `embedding` / `reranker`) in legacy unified pool snapshots,
 * excluding speech/audio/OCR/image/video/unknown component holders.
 */
export function extractLegacyRetrievalPoolComponentBytes(
  holders: readonly LocalModelPoolHolder[] | null | undefined,
): number {
  if (!Array.isArray(holders) || holders.length === 0) {
    return 0;
  }
  let total = 0;
  for (const holder of holders) {
    if (!holder || holder.kind !== "component") continue;
    if (typeof holder.bytes !== "number" || !Number.isFinite(holder.bytes)) {
      continue;
    }
    if (holder.bytes <= 0) continue;
    const descriptor = `${holder.id ?? ""} ${holder.name ?? ""}`.trim();
    if (!descriptor) continue;
    if (NON_RETRIEVAL_COMPONENT_RE.test(descriptor)) continue;
    if (!RETRIEVAL_COMPONENT_RE.test(descriptor)) continue;
    total += holder.bytes;
  }
  return total;
}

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
      readonly onnxOverlapBytes: 0;
    }
  | {
      readonly kind: "measured_resident";
      readonly residentBytes: number;
      readonly reservedBytes: number;
      readonly activeModels: readonly string[];
      readonly partial: boolean;
      readonly onnxOverlapBytes: 0;
    }
  | {
      readonly kind: "estimated_resident";
      readonly residentBytes: number;
      readonly reservedBytes: number;
      readonly activeModels: readonly string[];
      readonly partial: boolean;
      readonly source: "component_pool" | "mixed" | "omlx" | "onnx";
      readonly onnxOverlapBytes: number;
    }
  | {
      readonly kind: "telemetry_unavailable";
      readonly residentBytes: null;
      readonly reservedBytes: number;
      readonly activeModels?: readonly string[];
      readonly onnxOverlapBytes: 0;
    };

export interface ResolvePinnedRetrievalInput {
  readonly defaultReserveBytes?: number;
  /**
   * Controls whether active ONNX retrieval workers (`qwen3-embedding-0.6b-onnx`,
   * `qwen3-reranker-0.6b-onnx`) are reconciled alongside oMLX retrieval.
   * Defaults to `true` so Topology, Budget Card, and Hardware Monitor share one
   * reconciled total; surfaces displaying a separate ONNX segment deduct
   * `footprint.onnxOverlapBytes` once from general ONNX bytes.
   */
  readonly includeOnnxRetrieval?: boolean;
  readonly liveStatus?: LocalMultimodalStatusView | null;
  readonly poolComponentBytes?: number;
  readonly poolHolders?: readonly LocalModelPoolHolder[] | null;
}

type KnownPinnedResidentBasis = "estimated" | "measured" | "unavailable";

function normalizePinnedResidentBasis(
  raw: unknown,
): KnownPinnedResidentBasis | "invalid" | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "measured" || raw === "estimated" || raw === "unavailable") {
    return raw;
  }
  return "invalid";
}

function normalizeNonNegativeFiniteBytes(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return null;
  }
  return raw;
}

function normalizeModelIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  out.sort();
  return out;
}

function mergeModelIds(
  primary: readonly string[],
  secondary: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [...primary, ...secondary]) {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  out.sort();
  return out;
}

function estimateOnnxRetrievalBytes(
  activeRetrieval: readonly string[],
  allOnnxModels: readonly string[],
  totalOnnxBytes: number,
): number {
  if (totalOnnxBytes <= 0 || activeRetrieval.length === 0) {
    return 0;
  }
  if (activeRetrieval.length === allOnnxModels.length) {
    return totalOnnxBytes;
  }
  let estimated = 0;
  for (const id of activeRetrieval) {
    if (id === ONNX_EMBEDDING_MODEL_ID) {
      estimated += ONNX_EMBEDDING_ESTIMATED_BYTES;
    } else if (id === ONNX_RERANKER_MODEL_ID) {
      estimated += ONNX_RERANKER_ESTIMATED_BYTES;
    }
  }
  return Math.min(totalOnnxBytes, estimated || totalOnnxBytes);
}

function resolveOnnxRetrievalResident(
  liveStatus: LocalMultimodalStatusView | null | undefined,
  excludeModels: readonly string[] = [],
): { readonly activeModels: readonly string[]; readonly bytes: number } | null {
  const arbiter =
    liveStatus?.online && liveStatus?.available
      ? liveStatus.arbiter
      : undefined;
  const onnxBytes = Math.max(
    0,
    normalizeNonNegativeFiniteBytes(arbiter?.onnx_resident_bytes) ?? 0,
  );
  const onnxModels = normalizeModelIds(arbiter?.onnx_active_models);
  if (onnxBytes <= 0 || onnxModels.length === 0) {
    return null;
  }
  const excluded = new Set(excludeModels);
  const activeRetrieval = onnxModels.filter(
    (id) => isOnnxRetrievalModelId(id) && !excluded.has(id),
  );
  if (activeRetrieval.length === 0) {
    return null;
  }
  const bytes = estimateOnnxRetrievalBytes(
    activeRetrieval,
    onnxModels,
    onnxBytes,
  );
  if (bytes <= 0) {
    return null;
  }
  return { activeModels: activeRetrieval, bytes };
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
 * Resolves reconciled live retrieval memory residency across oMLX and ONNX
 * without fabricating active usage from static budget reservations or blindly
 * zeroing measured processes.
 */
export function resolvePinnedRetrievalFootprint({
  defaultReserveBytes = 0,
  includeOnnxRetrieval = true,
  liveStatus,
  poolComponentBytes,
  poolHolders,
}: ResolvePinnedRetrievalInput): PinnedRetrievalFootprint {
  const liveConnected = Boolean(liveStatus?.online && liveStatus?.available);
  const liveArbiter = liveConnected ? liveStatus?.arbiter : undefined;
  const managementAvailable = Boolean(
    liveConnected && liveStatus?.management_available,
  );

  let omlxEngine: LocalMultimodalEngineView | undefined;
  if (liveConnected && Array.isArray(liveStatus?.engines)) {
    omlxEngine = liveStatus.engines.find(
      (eng) => Boolean(eng) && typeof eng === "object" && eng.id === "omlx",
    );
  }

  const omlxRetrievalModels: LocalMultimodalModelView[] = [];
  if (liveConnected && Array.isArray(liveStatus?.models)) {
    for (const mdl of liveStatus.models) {
      if (
        mdl &&
        typeof mdl === "object" &&
        mdl.modality === "retrieval" &&
        mdl.engine === "omlx"
      ) {
        omlxRetrievalModels.push(mdl);
      }
    }
  }
  const installedRetrievalModels = omlxRetrievalModels.filter(
    (mdl) => mdl.installed === true,
  );

  const catalogReserveBytes = omlxRetrievalModels.reduce(
    (sum, mdl) =>
      sum +
      Math.max(
        0,
        normalizeNonNegativeFiniteBytes(mdl.estimated_peak_bytes) ?? 0,
      ),
    0,
  );
  const arbiterReserveBytes = Math.max(
    0,
    normalizeNonNegativeFiniteBytes(liveArbiter?.pinned_bytes) ?? 0,
  );
  const reservedBytes =
    arbiterReserveBytes > 0
      ? arbiterReserveBytes
      : catalogReserveBytes > 0
        ? catalogReserveBytes
        : Math.max(
            0,
            normalizeNonNegativeFiniteBytes(defaultReserveBytes) ?? 0,
          );

  const rawOnnxBytes = Math.max(
    0,
    normalizeNonNegativeFiniteBytes(liveArbiter?.onnx_resident_bytes) ?? 0,
  );
  const explicitOnnxOverlap = normalizeNonNegativeFiniteBytes(
    liveArbiter?.onnx_retrieval_resident_bytes,
  );
  const onnxRetrievalAll = includeOnnxRetrieval
    ? resolveOnnxRetrievalResident(liveStatus)
    : null;

  const makeOnnxOnlyResult = (): PinnedRetrievalFootprint | null =>
    onnxRetrievalAll
      ? {
          activeModels: onnxRetrievalAll.activeModels,
          kind: "estimated_resident",
          onnxOverlapBytes: Math.min(rawOnnxBytes, onnxRetrievalAll.bytes),
          partial: onnxRetrievalAll.activeModels.length < 2,
          reservedBytes,
          residentBytes: onnxRetrievalAll.bytes,
          source: "onnx",
        }
      : null;

  // 1. Authoritative daemon residency telemetry (measured / estimated / unavailable).
  const normalizedBasis = liveArbiter
    ? normalizePinnedResidentBasis(liveArbiter.pinned_resident_basis)
    : undefined;
  const hasExplicitResidentBytes =
    liveArbiter !== undefined &&
    Object.prototype.hasOwnProperty.call(
      liveArbiter,
      "pinned_resident_bytes",
    ) &&
    liveArbiter.pinned_resident_bytes !== undefined;
  if (
    liveArbiter &&
    normalizedBasis === undefined &&
    hasExplicitResidentBytes
  ) {
    const parsedBytes = normalizeNonNegativeFiniteBytes(
      liveArbiter.pinned_resident_bytes,
    );
    if (parsedBytes === null) {
      const activeModels = normalizeModelIds(liveArbiter.pinned_active_models);
      return {
        ...(activeModels.length > 0 ? { activeModels } : {}),
        kind: "telemetry_unavailable",
        onnxOverlapBytes: 0,
        reservedBytes,
        residentBytes: null,
      };
    }
  }
  if (liveArbiter && normalizedBasis !== undefined) {
    const activeModels = normalizeModelIds(liveArbiter.pinned_active_models);
    if (normalizedBasis === "invalid") {
      return {
        ...(activeModels.length > 0 ? { activeModels } : {}),
        kind: "telemetry_unavailable",
        onnxOverlapBytes: 0,
        reservedBytes,
        residentBytes: null,
      };
    }

    if (normalizedBasis === "unavailable") {
      return {
        ...(activeModels.length > 0 ? { activeModels } : {}),
        kind: "telemetry_unavailable",
        onnxOverlapBytes: 0,
        reservedBytes,
        residentBytes: null,
      };
    }

    const parsedBytes = normalizeNonNegativeFiniteBytes(
      liveArbiter.pinned_resident_bytes,
    );
    if (parsedBytes === null) {
      // Missing, null, NaN, or negative bytes with a claimed basis must not
      // collapse into inactive 0 GB.
      return {
        ...(activeModels.length > 0 ? { activeModels } : {}),
        kind: "telemetry_unavailable",
        onnxOverlapBytes: 0,
        reservedBytes,
        residentBytes: null,
      };
    }

    // Reconcile any active ONNX retrieval models not already included in daemon
    // pinned_resident_bytes (for older payloads or mixed-runtime fixtures).
    const daemonAlreadyReconciledOnnx = explicitOnnxOverlap !== null;
    const unreconciledOnnx =
      includeOnnxRetrieval && !daemonAlreadyReconciledOnnx
        ? resolveOnnxRetrievalResident(liveStatus, activeModels)
        : null;

    const totalResidentBytes = parsedBytes + (unreconciledOnnx?.bytes ?? 0);
    const mergedModels = unreconciledOnnx
      ? mergeModelIds(activeModels, unreconciledOnnx.activeModels)
      : activeModels;
    const resolvedOnnxOverlap = includeOnnxRetrieval
      ? Math.min(
          rawOnnxBytes,
          daemonAlreadyReconciledOnnx
            ? explicitOnnxOverlap
            : (unreconciledOnnx?.bytes ?? 0),
        )
      : 0;

    if (totalResidentBytes === 0) {
      return {
        installedCount: installedRetrievalModels.length,
        kind: "inactive",
        onnxOverlapBytes: 0,
        reservedBytes,
        residentBytes: 0,
        totalCount: omlxRetrievalModels.length,
      };
    }

    const hasOnnxContribution =
      resolvedOnnxOverlap > 0 ||
      mergedModels.some((id) => isOnnxRetrievalModelId(id));
    const hasOmlxContribution =
      parsedBytes > resolvedOnnxOverlap ||
      mergedModels.some((id) => !isOnnxRetrievalModelId(id));

    if (normalizedBasis === "measured" && !hasOnnxContribution) {
      return {
        activeModels: mergedModels,
        kind: "measured_resident",
        onnxOverlapBytes: 0,
        partial: isPartialResidency(
          mergedModels,
          totalResidentBytes,
          reservedBytes,
          omlxRetrievalModels.length,
        ),
        reservedBytes,
        residentBytes: totalResidentBytes,
      };
    }

    const source: "mixed" | "omlx" | "onnx" =
      hasOnnxContribution && hasOmlxContribution
        ? "mixed"
        : hasOnnxContribution
          ? "onnx"
          : "omlx";
    return {
      activeModels: mergedModels,
      kind: "estimated_resident",
      onnxOverlapBytes: resolvedOnnxOverlap,
      partial: isPartialResidency(
        mergedModels,
        totalResidentBytes,
        reservedBytes,
        omlxRetrievalModels.length,
      ),
      reservedBytes,
      residentBytes: totalResidentBytes,
      source,
    };
  }

  // 2. Legacy daemon fallback: managed engine + disk inventory probe without explicit basis.
  if (
    managementAvailable &&
    omlxEngine !== undefined &&
    omlxRetrievalModels.length > 0
  ) {
    if (!omlxEngine.running || installedRetrievalModels.length === 0) {
      return (
        makeOnnxOnlyResult() ?? {
          installedCount: installedRetrievalModels.length,
          kind: "inactive",
          onnxOverlapBytes: 0,
          reservedBytes,
          residentBytes: 0,
          totalCount: omlxRetrievalModels.length,
        }
      );
    }
    const installedPeakBytes = installedRetrievalModels.reduce(
      (sum, mdl) =>
        sum +
        Math.max(
          0,
          normalizeNonNegativeFiniteBytes(mdl.estimated_peak_bytes) ?? 0,
        ),
      0,
    );
    const omlxEstBytes =
      reservedBytes > 0
        ? Math.min(reservedBytes, installedPeakBytes || reservedBytes)
        : installedPeakBytes;
    const omlxIds = installedRetrievalModels.map((mdl) => mdl.id);
    const onnxBytes = onnxRetrievalAll?.bytes ?? 0;
    const onnxIds = onnxRetrievalAll?.activeModels ?? [];
    const totalEstBytes = omlxEstBytes + onnxBytes;
    if (totalEstBytes > 0) {
      const merged = mergeModelIds(omlxIds, onnxIds);
      return {
        activeModels: merged,
        kind: "estimated_resident",
        onnxOverlapBytes: Math.min(rawOnnxBytes, onnxBytes),
        partial: isPartialResidency(
          merged,
          totalEstBytes,
          reservedBytes,
          omlxRetrievalModels.length,
        ),
        reservedBytes,
        residentBytes: totalEstBytes,
        source:
          omlxEstBytes > 0 && onnxBytes > 0
            ? "mixed"
            : onnxBytes > 0
              ? "onnx"
              : "omlx",
      };
    }
    return {
      installedCount: installedRetrievalModels.length,
      kind: "inactive",
      onnxOverlapBytes: 0,
      reservedBytes,
      residentBytes: 0,
      totalCount: omlxRetrievalModels.length,
    };
  }

  // 3. Explicit positively identified retrieval component holder in legacy pool snapshot.
  const resolvedPoolBytes =
    poolHolders !== undefined
      ? extractLegacyRetrievalPoolComponentBytes(poolHolders)
      : Math.max(0, normalizeNonNegativeFiniteBytes(poolComponentBytes) ?? 0);
  if (resolvedPoolBytes > 0) {
    const onnxBytes = onnxRetrievalAll?.bytes ?? 0;
    const onnxIds = onnxRetrievalAll?.activeModels ?? [];
    const totalBytes = resolvedPoolBytes + onnxBytes;
    return {
      activeModels: onnxIds,
      kind: "estimated_resident",
      onnxOverlapBytes: Math.min(rawOnnxBytes, onnxBytes),
      partial: false,
      reservedBytes: Math.max(reservedBytes, totalBytes),
      residentBytes: totalBytes,
      source: onnxBytes > 0 ? "mixed" : "component_pool",
    };
  }

  // 4. Live ONNX retrieval fallback or telemetry unavailable.
  return (
    makeOnnxOnlyResult() ?? {
      kind: "telemetry_unavailable",
      onnxOverlapBytes: 0,
      reservedBytes,
      residentBytes: null,
    }
  );
}
