import {
  isExternalGatewayPiModel,
  isLocalLibraryPiModel,
  type LocalGatewayModel,
} from "@/features/local-models/local-gateway-queries";
import {
  classifyModelFluency,
  type ModelFluencyAssessment,
} from "@/features/local-models/locmodel-ux-lingerx/fluency-rating";
import {
  containsSimpleModeJargon,
  formatSimpleModelName,
} from "@/features/local-models/locmodel-ux-lingerx/simple-mode-copy";
import type {
  LocalModel,
  LocalModelsView,
} from "@/features/local-models/local-models-queries";
import {
  hasMemoryFitShortfall,
  isStandbyNoRoomModel,
  modelStatus,
} from "@/features/local-models/local-models-rules";
import type { CapabilitySlotId } from "@/features/local-models/viz/capability-matrix";

import type { LocalComputer } from "../agent-move-target";

type AgentModel = LocalComputer["runtimes"][number]["models"][number];

export type ModelDetailSourceKind = "local" | "cloud" | "gateway";
export type ModelDetailFitTone = "green" | "amber" | "red";
export type ModelDetailFitKind = "comfortable" | "tight" | "too_large";
export type ModelDetailReadinessKind =
  | "ready"
  | "starting"
  | "downloading"
  | "needs_download"
  | "needs_attention"
  | "unavailable"
  | "cloud"
  | "gateway"
  | "offline";

export interface ModelDetailMetadata {
  readonly id: string;
  readonly simpleName?: string;
  readonly expertName: string;
  readonly sourceKind: ModelDetailSourceKind;
  readonly offline: boolean;
  readonly fitTone?: ModelDetailFitTone;
  readonly fitKind?: ModelDetailFitKind;
  readonly readinessKind: ModelDetailReadinessKind;
  readonly capabilities: readonly CapabilitySlotId[];
  readonly hasCapabilityInfo: boolean;
  readonly vision: boolean;
  readonly bestForHost: boolean;
  readonly fluency?: ModelFluencyAssessment | null;

  // Expert-only telemetry (omitted when unknown; never fabricated)
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly parameters?: string;
  readonly activeParameters?: string;
  readonly architecture?: LocalModel["architecture"];
  readonly effectivePosture?: LocalModel["effective_posture"];
  readonly quant?: string;
  readonly quantFidelity?: LocalModel["quant_fidelity"];
  readonly bitsPerWeight?: number;
  readonly engineDisplayName?: string;
  readonly memoryBytes?: number;
  readonly hostRamBytes?: number;
  readonly totalHostRamBytes?: number;
  readonly offloadMode?: LocalModel["offload_mode"];
  readonly degraded?: boolean;
  readonly memoryPressureLevel?: "soft" | "high";
  readonly fitsNow?: boolean;
  readonly measuredTokPerSec?: number;
  readonly estimatedTokPerSec?: number;
  readonly link?: AgentModel["link"];
  readonly localBackend?: string;
  readonly ownedBy?: string;
  readonly reasoningEfforts?: readonly string[];
  readonly defaultReasoningEffort?: string;
  readonly reasoningSupported?: boolean;
}

export interface ResolveModelDetailInput {
  readonly agentModel?: AgentModel;
  readonly computerOffline?: boolean;
  readonly fallbackName: string;
  readonly gatewayModel?: LocalGatewayModel;
  readonly localModel?: LocalModel;
  readonly localModelsView?: LocalModelsView;
  readonly rawId: string;
}

function positiveFinite(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

const SIMPLE_TITLE_FALLBACK_SENTINEL = "__lingerx_simple_fallback__";

/**
 * Produces a jargon-free title for Everyday (Simple) mode across local,
 * cloud, and Magpie gateway models. Returns `undefined` when stripping leaves
 * nothing usable so callers render a localized fallback label.
 */
export function resolveSimpleModelTitle(
  fallbackName: string,
  localModel: LocalModel | undefined,
): string | undefined {
  if (localModel) {
    const cleaned = formatSimpleModelName(
      localModel,
      SIMPLE_TITLE_FALLBACK_SENTINEL,
    );
    if (
      !cleaned ||
      cleaned === SIMPLE_TITLE_FALLBACK_SENTINEL ||
      containsSimpleModeJargon(cleaned)
    ) {
      return undefined;
    }
    return cleaned;
  }

  const candidate = typeof fallbackName === "string" ? fallbackName.trim() : "";
  if (!candidate) return undefined;

  // Reuse formatSimpleModelName's stripping pipeline on a synthetic record so
  // any cloud/gateway label containing raw quant/engine tokens is sanitized.
  const synthetic: Pick<
    LocalModel,
    "display_name" | "engine" | "engine_display_name" | "id" | "name" | "quant"
  > = {
    display_name: candidate,
    id: candidate,
    name: candidate,
    quant: "",
  };
  const cleaned = formatSimpleModelName(
    synthetic,
    SIMPLE_TITLE_FALLBACK_SENTINEL,
  );
  if (
    !cleaned ||
    cleaned === SIMPLE_TITLE_FALLBACK_SENTINEL ||
    containsSimpleModeJargon(cleaned)
  ) {
    return undefined;
  }
  return cleaned;
}

function resolveFit(
  localModel: LocalModel,
  fluency: ModelFluencyAssessment | null,
): {
  readonly fitTone: ModelDetailFitTone;
  readonly fitKind: ModelDetailFitKind;
} {
  if (
    localModel.fit === "none" ||
    hasMemoryFitShortfall(localModel) ||
    fluency?.tier === "too_large"
  ) {
    return { fitKind: "too_large", fitTone: "red" };
  }
  if (
    localModel.fit === "system" ||
    Boolean(localModel.degraded) ||
    localModel.offload_mode === "hybrid_gpu_ram" ||
    localModel.offload_mode === "cpu" ||
    localModel.fits_now === false ||
    localModel.memory_pressure_warning !== undefined ||
    fluency?.tier === "strained" ||
    isStandbyNoRoomModel(localModel)
  ) {
    return { fitKind: "tight", fitTone: "amber" };
  }
  return { fitKind: "comfortable", fitTone: "green" };
}

function resolveReadiness(
  localModel: LocalModel | undefined,
  sourceKind: ModelDetailSourceKind,
  offline: boolean,
): ModelDetailReadinessKind {
  if (offline) return "offline";
  if (localModel) {
    const status = modelStatus(localModel);
    switch (status) {
      case "loaded":
      case "idle":
        return "ready";
      case "loading":
        return "starting";
      case "downloading":
        return "downloading";
      case "available":
        return "needs_download";
      case "failed":
        return "needs_attention";
      case "unavailable":
        return "unavailable";
    }
  }
  if (sourceKind === "gateway") return "gateway";
  if (sourceKind === "local") return "ready";
  return "cloud";
}

function resolveCapabilities(
  agentModel: AgentModel | undefined,
  gatewayModel: LocalGatewayModel | undefined,
  localModel: LocalModel | undefined,
): {
  readonly capabilities: readonly CapabilitySlotId[];
  readonly hasCapabilityInfo: boolean;
  readonly vision: boolean;
} {
  const set = new Set<CapabilitySlotId>();
  let hasCapabilityInfo = false;

  if (localModel) {
    if (
      Array.isArray(localModel.capabilities) &&
      localModel.capabilities.length > 0
    ) {
      for (const cap of localModel.capabilities) {
        if (typeof cap !== "string") continue;
        hasCapabilityInfo = true;
        set.add(cap);
      }
    }
    if (localModel.vision) {
      hasCapabilityInfo = true;
      set.add("vision");
    }
  }

  if (gatewayModel) {
    if (
      Array.isArray(gatewayModel.modalities) &&
      gatewayModel.modalities.length > 0
    ) {
      for (const modality of gatewayModel.modalities) {
        if (typeof modality !== "string") continue;
        const lower = modality.trim().toLowerCase();
        if (!lower) continue;
        hasCapabilityInfo = true;
        if (lower === "image" || lower === "vision" || lower === "video") {
          set.add("vision");
        }
      }
    }
    if (gatewayModel.reasoning) {
      hasCapabilityInfo = true;
      set.add("reasoning");
    }
    if (
      Array.isArray(gatewayModel.reasoning_levels) &&
      gatewayModel.reasoning_levels.some(
        (entry) => typeof entry === "string" && entry.trim().length > 0,
      )
    ) {
      hasCapabilityInfo = true;
      set.add("reasoning");
    }
  }

  const allowedEfforts = Array.isArray(agentModel?.allowed_reasoning_effort)
    ? agentModel.allowed_reasoning_effort.filter(
        (entry) => typeof entry === "string" && entry.trim().length > 0,
      )
    : [];
  if (allowedEfforts.length >= 2) {
    hasCapabilityInfo = true;
    set.add("reasoning");
  }

  const ordered: CapabilitySlotId[] = [];
  for (const slot of [
    "vision",
    "tool_use",
    "reasoning",
    "coding",
    "multilingual",
  ] as const) {
    if (set.has(slot)) ordered.push(slot);
  }

  return {
    capabilities: ordered,
    hasCapabilityInfo,
    vision: set.has("vision"),
  };
}

function resolveTotalHostRamBytes(
  localModelsView: LocalModelsView | undefined,
  localModel: LocalModel | undefined,
): number | undefined {
  const hostRam = positiveFinite(
    localModelsView?.computer?.host?.ram_total_bytes,
  );
  if (hostRam !== undefined) return hostRam;
  if (!localModel?.pool || !Array.isArray(localModelsView?.pools)) {
    return undefined;
  }
  const pool = localModelsView.pools.find(
    (item) => item.id === localModel.pool,
  );
  return positiveFinite(pool?.total_bytes);
}

/**
 * Synchronously resolves hover/focus model detail metadata strictly from
 * existing Query caches and props. Performs ZERO network requests and omits
 * unknown fields honestly instead of inventing placeholder values.
 */
export function resolveModelDetailMetadata({
  agentModel,
  computerOffline = false,
  fallbackName,
  gatewayModel,
  localModel,
  localModelsView,
  rawId,
}: ResolveModelDetailInput): ModelDetailMetadata {
  const isGateway = isExternalGatewayPiModel(rawId);
  const sourceKind: ModelDetailSourceKind =
    localModel || gatewayModel?.is_local_hint || isLocalLibraryPiModel(rawId)
      ? "local"
      : isGateway
        ? "gateway"
        : "cloud";

  const fluency =
    localModel && localModelsView
      ? classifyModelFluency(
          { model: localModel, status: modelStatus(localModel), used_by: [] },
          localModelsView,
        )
      : localModel
        ? classifyModelFluency(
            { model: localModel, status: modelStatus(localModel), used_by: [] },
            {
              available: true,
              models: [],
              pools: [],
            } as unknown as LocalModelsView,
          )
        : null;

  const fit = localModel ? resolveFit(localModel, fluency) : undefined;
  const readinessKind = resolveReadiness(
    localModel,
    sourceKind,
    computerOffline,
  );
  const { capabilities, hasCapabilityInfo, vision } = resolveCapabilities(
    agentModel,
    gatewayModel,
    localModel,
  );

  const contextWindow =
    positiveFinite(localModel?.context_tokens) ??
    positiveFinite(gatewayModel?.context_window) ??
    positiveFinite(agentModel?.context_window);
  const maxOutputTokens = positiveFinite(gatewayModel?.max_output_tokens);

  const agentEfforts = Array.isArray(agentModel?.allowed_reasoning_effort)
    ? agentModel.allowed_reasoning_effort.filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim().length > 0,
      )
    : [];
  const gatewayEfforts = Array.isArray(gatewayModel?.reasoning_levels)
    ? gatewayModel.reasoning_levels.filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim().length > 0,
      )
    : [];
  const rawEfforts =
    agentEfforts.length > 0
      ? agentEfforts
      : gatewayEfforts.length > 0
        ? gatewayEfforts
        : undefined;

  const expertName =
    nonEmptyString(localModel?.display_name) ??
    nonEmptyString(gatewayModel?.display_name) ??
    nonEmptyString(fallbackName) ??
    (typeof rawId === "string" ? rawId : "");
  const simpleName = resolveSimpleModelTitle(fallbackName, localModel);

  return {
    activeParameters: nonEmptyString(localModel?.active_parameters),
    architecture: localModel?.architecture,
    bestForHost: Boolean(localModel?.best_for_host),
    bitsPerWeight: positiveFinite(localModel?.bits_per_weight),
    capabilities,
    contextWindow,
    defaultReasoningEffort: nonEmptyString(
      agentModel?.default_reasoning_effort,
    ),
    degraded: localModel?.degraded ? true : undefined,
    effectivePosture: localModel?.effective_posture,
    engineDisplayName:
      nonEmptyString(localModel?.engine_display_name) ??
      nonEmptyString(localModel?.engine_label),
    estimatedTokPerSec: positiveFinite(localModel?.estimated_tokens_per_second),
    expertName,
    fitKind: fit?.fitKind,
    fitTone: fit?.fitTone,
    fitsNow: localModel?.fits_now,
    fluency,
    hasCapabilityInfo,
    hostRamBytes: positiveFinite(localModel?.host_ram_bytes),
    id: rawId,
    link: agentModel?.link,
    localBackend: nonEmptyString(gatewayModel?.local_backend),
    maxOutputTokens,
    measuredTokPerSec: positiveFinite(localModel?.tokens_per_second),
    memoryBytes: positiveFinite(localModel?.memory_bytes),
    memoryPressureLevel: localModel?.memory_pressure_warning?.level,
    offloadMode: localModel?.offload_mode,
    offline: computerOffline,
    ownedBy: nonEmptyString(gatewayModel?.owned_by),
    parameters: nonEmptyString(localModel?.parameters),
    quant: nonEmptyString(localModel?.quant),
    quantFidelity: localModel?.quant_fidelity,
    readinessKind,
    reasoningEfforts: rawEfforts,
    reasoningSupported:
      Boolean(gatewayModel?.reasoning) ||
      Boolean(rawEfforts && rawEfforts.length > 0) ||
      capabilities.includes("reasoning"),
    simpleName,
    sourceKind,
    totalHostRamBytes: resolveTotalHostRamBytes(localModelsView, localModel),
    vision,
  };
}

/**
 * Builds a prototype-safe lookup Map of `LocalGatewayModel` entries keyed by
 * lowercased trimmed `id`.
 */
export function indexLocalGatewayModels(
  models: readonly LocalGatewayModel[] | undefined,
): ReadonlyMap<string, LocalGatewayModel> {
  const byId = new Map<string, LocalGatewayModel>();
  if (!Array.isArray(models)) return byId;
  for (const entry of models) {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string") {
      continue;
    }
    const key = entry.id.trim().toLowerCase();
    if (key) {
      byId.set(key, entry);
    }
  }
  return byId;
}

/** Formats token counts cleanly (e.g. `32768` -> `32K`, `200000` -> `200K`, `1048576` -> `1M`). */
export function formatCompactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    const rounded =
      Math.abs(millions - Math.round(millions)) < 0.08
        ? String(Math.round(millions))
        : millions.toFixed(1).replace(/\.0$/, "");
    return `${rounded}M`;
  }
  if (tokens >= 1_000) {
    // Handle exact binary powers (32768 -> 32K, 65536 -> 64K, 131072 -> 128K, 262144 -> 256K).
    if (tokens % 1024 === 0 && tokens >= 4096) {
      return `${tokens / 1024}K`;
    }
    const thousands = tokens / 1_000;
    const rounded =
      Math.abs(thousands - Math.round(thousands)) < 0.05
        ? String(Math.round(thousands))
        : thousands.toFixed(1).replace(/\.0$/, "");
    return `${rounded}K`;
  }
  return String(Math.round(tokens));
}
