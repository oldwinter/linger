import { normalizeLocalPiModel } from "@linger/service-kit/local-pi-model";
import type {
  LocalModelsSnapshot,
  ModelInvoke,
} from "@linger/wire-contracts/runner-gateway/types";

import { loadedLocalPiModels } from "./agent/runner-gateway/standby-policy.js";
import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
} from "./airgap-runtime.js";
import type { HybridRouterRuntimeBridge } from "./hybrid-router/runtime-bridge.js";
import {
  evaluateTaskTierPolicy,
  isRoutableTaskKind,
  type RoutableTaskKind,
  type TaskCallerPolicy,
  type TaskTierClassificationInput,
  type TaskTierRoutingDecision,
} from "./hybrid-router/task-tier-policy.js";
import { normalizeHybridReasoningEffort } from "./hybrid-router/types.js";
import type { ModelCallKind } from "./model-tasks.js";
import {
  backgroundBreakerKey,
  buildBackgroundBreakerFingerprint,
  defaultRuntimeModel,
  inferModelFamily,
  isAddressableLocalPiModel,
  isBackgroundBreakerOpen,
  isLocalPiModel,
  type BackgroundBreakerEntry,
  type StandbyRuntimeModelInfo,
} from "./runtime-model-call-standby.js";
import type {
  LocalRuntimeType,
  SystemWorkloadKind,
} from "./runtime-model-call-teamhub.js";

export type HybridRouterBridgeProvider =
  | HybridRouterRuntimeBridge
  | (() => HybridRouterRuntimeBridge | undefined)
  | undefined;

export function resolveHybridRouterBridge(
  provider: HybridRouterBridgeProvider,
): HybridRouterRuntimeBridge | undefined {
  return typeof provider === "function" ? provider() : provider;
}

export function checkPromptOptimizeStrictBlock(
  provider?: HybridRouterBridgeProvider,
): { readonly status: 403 | 503; readonly code: string } | undefined {
  if (
    !isLocalRuntimeYielded(provider) &&
    !isLocalRuntimeExplicitlyUnavailable(provider)
  ) {
    return undefined;
  }
  const strict = isStrictPrivacyOrAirgapActive(provider);
  return {
    status: strict ? 403 : 503,
    code: strict ? "AIRGAP_BLOCKED" : "LOCAL_MODEL_UNAVAILABLE",
  };
}

export function isPromptOptimizeTargetPermitted(
  target: { readonly local: boolean } | undefined,
  provider?: HybridRouterBridgeProvider,
): boolean {
  if (!target) return false;
  if (!target.local) return true;
  return (
    !isLocalRuntimeYielded(provider) &&
    !isLocalRuntimeExplicitlyUnavailable(provider)
  );
}

/**
 * Reports whether outbound cloud fallback is forbidden process-wide by
 * Air-Gapped Mode or Strict Privacy Airlock posture on the live bridge.
 */
export function isStrictPrivacyOrAirgapActive(
  provider?: HybridRouterBridgeProvider,
): boolean {
  if (isNodeAirgapBlockingOutbound()) return true;
  const posture = resolveHybridRouterBridge(provider)?.getPrivacyPosture();
  if (!posture) return false;
  return (
    posture.airGapped ||
    (posture.privacyAirlockMode === "strict" &&
      posture.privacyAirlockEnabled !== false)
  );
}

/**
 * Reports whether live local oMLX inference is currently yielded by
 * MemoryArbiter (`<100ms` push / signal-file / in-process state).
 */
export function isLocalRuntimeYielded(
  provider?: HybridRouterBridgeProvider,
): boolean {
  return (
    resolveHybridRouterBridge(provider)?.getAvailability()
      .memoryArbiterYielded === true
  );
}

/**
 * Reports whether local oMLX inference has been explicitly marked unavailable
 * on the live Hybrid Router bridge.
 */
export function isLocalRuntimeExplicitlyUnavailable(
  provider?: HybridRouterBridgeProvider,
): boolean {
  const bridge = resolveHybridRouterBridge(provider);
  if (!bridge) return false;
  return bridge.getAvailability().localModelAvailable === false;
}

/**
 * Subscribes to live Air-Gapped Mode and Strict Privacy Airlock transitions so
 * active cloud requests abort fail-closed in `<100ms` when outbound egress
 * becomes forbidden. Always invoke the returned disposer on completion.
 */
export function onHybridPrivacyBlockChange(
  provider: HybridRouterBridgeProvider,
  onBlocked: () => void,
): () => void {
  const unsubAirgap = onNodeAirgapChange((blocked) => {
    if (blocked) onBlocked();
  });
  const bridge = resolveHybridRouterBridge(provider);
  const unsubBridge = bridge?.onAvailabilityEvent((result) => {
    if (!result.applied) return;
    if (isStrictPrivacyOrAirgapActive(bridge)) {
      onBlocked();
    }
  });
  return () => {
    unsubAirgap();
    unsubBridge?.();
  };
}

/**
 * Conservative lower-bound token estimate (4 UTF-16 code units per token) used
 * only to avoid offloading oversized prompts onto small-window local models.
 */
export function estimateConservativePromptTokens(
  instructions: string | undefined,
  input: string,
): number {
  const chars = (instructions?.length ?? 0) + input.length;
  return chars <= 0 ? 0 : Math.ceil(chars / 4);
}

export const CLOUD_FALLBACK_RUNTIME_ORDER: readonly ModelInvoke["runtime_type"][] =
  [
    "claude",
    "codex",
    "antigravity",
    "gemini",
    "cursor",
    "opencode",
    "hermes",
    "dsh",
  ];

export interface TaskTierGatewayView<
  TModel extends StandbyRuntimeModelInfo = StandbyRuntimeModelInfo,
> {
  supportsModelInvoke(
    computerId: string,
    runtimeType: LocalRuntimeType,
  ): boolean;
  supportsModelInvokeModel?(computerId: string): boolean;
  runtimeModels(
    computerId: string,
    runtimeType: LocalRuntimeType,
  ): readonly TModel[] | undefined;
  localModelsSnapshot?(computerId: string): LocalModelsSnapshot | undefined;
}

function matchesActiveLocalModelId(
  entry: StandbyRuntimeModelInfo,
  activeId: string | null | undefined,
): boolean {
  const trimmed = activeId?.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  const normalizedActive = normalizeLocalPiModel(trimmed);
  for (const raw of [entry.runtimeModel, entry.id]) {
    const candidate = raw?.trim();
    if (!candidate) continue;
    const candidateLower = candidate.toLowerCase();
    if (
      candidateLower === lower ||
      candidateLower.endsWith(`/${lower}`) ||
      candidateLower.endsWith(`:${lower}`) ||
      (normalizedActive.length > 0 &&
        normalizeLocalPiModel(candidate) === normalizedActive)
    ) {
      return true;
    }
  }
  return false;
}

export function selectReadyLocalPiModel<
  TModel extends StandbyRuntimeModelInfo,
>(options: {
  readonly gateway: TaskTierGatewayView<TModel>;
  readonly computerId: string;
  readonly activeLocalModelId?: string | null;
  readonly avoidFamily?: string;
  readonly requiresWorkspaceTools?: boolean;
  readonly estimatedInputTokens?: number;
}): {
  readonly model?: TModel;
  readonly hasLoadedCandidateBeforeConstraints: boolean;
} {
  const { gateway, computerId } = options;
  if (!gateway.supportsModelInvoke(computerId, "pi")) {
    return { hasLoadedCandidateBeforeConstraints: false };
  }
  if (
    gateway.supportsModelInvokeModel &&
    !gateway.supportsModelInvokeModel(computerId)
  ) {
    return { hasLoadedCandidateBeforeConstraints: false };
  }
  const piModels = (gateway.runtimeModels(computerId, "pi") ?? []).filter(
    isAddressableLocalPiModel,
  );
  if (piModels.length === 0) {
    return { hasLoadedCandidateBeforeConstraints: false };
  }

  const snapshot = gateway.localModelsSnapshot?.(computerId);
  let loadedCandidates: TModel[];
  if (snapshot !== undefined) {
    if (!snapshot.available) {
      return { hasLoadedCandidateBeforeConstraints: false };
    }
    const loadedIds = loadedLocalPiModels(snapshot);
    if (loadedIds.length === 0) {
      return { hasLoadedCandidateBeforeConstraints: false };
    }
    const loadedSet = new Set(loadedIds.map((id) => normalizeLocalPiModel(id)));
    loadedCandidates = piModels.filter((model) =>
      loadedSet.has(normalizeLocalPiModel(model.runtimeModel ?? model.id)),
    );
  } else if (
    gateway.localModelsSnapshot === undefined ||
    Boolean(options.activeLocalModelId?.trim())
  ) {
    loadedCandidates = [...piModels];
  } else {
    loadedCandidates = [];
  }

  if (loadedCandidates.length === 0) {
    return { hasLoadedCandidateBeforeConstraints: false };
  }
  if (options.requiresWorkspaceTools) {
    return { hasLoadedCandidateBeforeConstraints: true };
  }

  const estimated = options.estimatedInputTokens ?? 0;
  const fitting =
    estimated > 0
      ? loadedCandidates.filter(
          (model) =>
            model.contextWindow === undefined ||
            model.contextWindow <= 0 ||
            estimated <= model.contextWindow,
        )
      : loadedCandidates;
  if (fitting.length === 0) {
    return { hasLoadedCandidateBeforeConstraints: true };
  }

  let pool = fitting;
  if (options.avoidFamily) {
    const differentFamily = pool.filter((model) => {
      const family =
        inferModelFamily("pi", model.id) ??
        inferModelFamily("pi", model.runtimeModel);
      return family !== undefined && family !== options.avoidFamily;
    });
    if (differentFamily.length > 0) {
      pool = differentFamily;
    }
  }

  const activeMatch = pool.find((model) =>
    matchesActiveLocalModelId(model, options.activeLocalModelId),
  );
  const picked =
    activeMatch ?? pool.find((model) => model.isDefault) ?? pool[0];
  return {
    ...(picked ? { model: picked } : {}),
    hasLoadedCandidateBeforeConstraints: true,
  };
}

export function selectReadyCloudFallbackTarget<
  TModel extends StandbyRuntimeModelInfo,
>(options: {
  readonly gateway: TaskTierGatewayView<TModel>;
  readonly computerId: string;
  readonly breakers?: ReadonlyMap<string, BackgroundBreakerEntry>;
  readonly now?: () => number;
  readonly avoidFamily?: string;
}):
  | {
      readonly runtimeType: ModelInvoke["runtime_type"];
      readonly model?: TModel;
      readonly wireModel?: string;
    }
  | undefined {
  const { gateway, computerId } = options;
  const snapshot = gateway.localModelsSnapshot?.(computerId);
  const nowMs = options.now ? options.now() : Date.now();
  const candidates: Array<{
    readonly runtimeType: ModelInvoke["runtime_type"];
    readonly model?: TModel;
    readonly wireModel?: string;
  }> = [];

  for (const runtimeType of CLOUD_FALLBACK_RUNTIME_ORDER) {
    if (!gateway.supportsModelInvoke(computerId, runtimeType)) continue;
    const models = gateway.runtimeModels(computerId, runtimeType);
    if (models === undefined) continue;
    const model = defaultRuntimeModel(models);
    const wireModel = model?.runtimeModel;
    if (options.breakers) {
      const key = backgroundBreakerKey(computerId, runtimeType);
      const fp = buildBackgroundBreakerFingerprint(
        snapshot,
        runtimeType,
        wireModel,
        models,
      );
      if (isBackgroundBreakerOpen(options.breakers, nowMs, key, fp)) {
        continue;
      }
    }
    candidates.push({
      runtimeType,
      ...(model ? { model } : {}),
      ...(wireModel ? { wireModel } : {}),
    });
  }

  // Secondary fallback: addressable non-local BYOK model on Pi when no CLI runtime is ready.
  if (
    candidates.length === 0 &&
    gateway.supportsModelInvoke(computerId, "pi") &&
    (!gateway.supportsModelInvokeModel ||
      gateway.supportsModelInvokeModel(computerId))
  ) {
    const piByokModels = (gateway.runtimeModels(computerId, "pi") ?? []).filter(
      (entry) => !isLocalPiModel(entry) && Boolean(entry.runtimeModel?.trim()),
    );
    const pickedByok =
      piByokModels.find((entry) => entry.isDefault) ?? piByokModels[0];
    if (pickedByok?.runtimeModel) {
      candidates.push({
        runtimeType: "pi",
        model: pickedByok,
        wireModel: pickedByok.runtimeModel.trim(),
      });
    }
  }

  if (candidates.length === 0) return undefined;
  if (options.avoidFamily) {
    const heterogeneous = candidates.find((candidate) => {
      const family =
        inferModelFamily(candidate.runtimeType, candidate.model?.id) ??
        inferModelFamily(candidate.runtimeType, candidate.wireModel);
      return family !== undefined && family !== options.avoidFamily;
    });
    if (heterogeneous) return heterogeneous;
  }
  return candidates[0];
}

function buildTaskSelector(options: {
  readonly taskTier?: RoutableTaskKind;
  readonly workloadKind?: SystemWorkloadKind;
  readonly modelCallKind?: ModelCallKind;
  readonly effort?: string;
}): TaskTierClassificationInput {
  const normalizedEffort = normalizeHybridReasoningEffort(options.effort);
  const withEffort = normalizedEffort ? { effort: normalizedEffort } : {};
  if (options.taskTier !== undefined && isRoutableTaskKind(options.taskTier)) {
    return { task: options.taskTier, ...withEffort };
  }
  if (
    options.workloadKind !== undefined &&
    isRoutableTaskKind(options.workloadKind)
  ) {
    return { task: options.workloadKind, ...withEffort };
  }
  if (options.modelCallKind !== undefined) {
    return { modelCallKind: options.modelCallKind, ...withEffort };
  }
  return withEffort;
}

export type ModelCallTaskTierOutcome<
  TModel extends StandbyRuntimeModelInfo = StandbyRuntimeModelInfo,
> =
  | {
      readonly kind: "keep_resolved";
      readonly decision?: TaskTierRoutingDecision;
    }
  | {
      readonly kind: "use_local";
      readonly decision: TaskTierRoutingDecision;
      readonly model: TModel;
      readonly wireModel: string;
      readonly offloadedFromCloud: boolean;
    }
  | {
      readonly kind: "use_cloud_fallback";
      readonly decision: TaskTierRoutingDecision;
      readonly runtimeType: ModelInvoke["runtime_type"];
      readonly model?: TModel;
      readonly wireModel?: string;
    }
  | {
      readonly kind: "blocked";
      readonly decision: TaskTierRoutingDecision;
      readonly errorKind: "runtime_unavailable" | "local_model_standby";
      readonly message: string;
    };

/**
 * Evaluates Seam 4B deterministic task-tier routing and live `<100ms`
 * `memoryArbiterYielded` state for a `RuntimeModelCall` execution or
 * `contextWindow` query.
 */
export function evaluateModelCallTaskTier<
  TModel extends StandbyRuntimeModelInfo,
>(options: {
  readonly gateway: TaskTierGatewayView<TModel>;
  readonly computerId: string;
  readonly bridgeProvider?: HybridRouterBridgeProvider;
  readonly breakers?: ReadonlyMap<string, BackgroundBreakerEntry>;
  readonly now?: () => number;
  readonly placementRuntimeType: LocalRuntimeType;
  readonly resolvedRuntimeType: ModelInvoke["runtime_type"];
  readonly resolvedModel?: TModel;
  readonly resolvedWireModel?: string;
  readonly overridden: boolean;
  readonly explicitCloudOverride: boolean;
  readonly localOnlyConstraint: boolean;
  readonly explicitCrossRuntimeHeterogeneity?: boolean;
  readonly avoidFamily?: string;
  readonly modelCallKind?: ModelCallKind;
  readonly workloadKind?: SystemWorkloadKind;
  readonly taskTier?: RoutableTaskKind;
  readonly explicitCallerPolicy?: TaskCallerPolicy;
  readonly effort?: string;
  readonly requiresWorkspaceTools?: boolean;
  readonly estimatedInputTokens?: number;
}): ModelCallTaskTierOutcome<TModel> {
  const bridge = resolveHybridRouterBridge(options.bridgeProvider);
  const bridgeAvailability = bridge?.getAvailability();
  const bridgePrivacy = bridge?.getPrivacyPosture();
  const airGapped =
    isNodeAirgapBlockingOutbound() || bridgePrivacy?.airGapped === true;
  const privacyAirlockEnabled = bridgePrivacy?.privacyAirlockEnabled;
  const privacyAirlockMode = bridgePrivacy?.privacyAirlockMode;
  const memoryArbiterYielded =
    bridgeAvailability?.memoryArbiterYielded === true;
  const snapshot = options.gateway.localModelsSnapshot?.(options.computerId);
  const hasSnapshotLoadedModels = loadedLocalPiModels(snapshot).length > 0;

  // Preserve 100% zero-touch behavior for standalone unit harnesses without
  // hybridRouterBridge, loaded local snapshots, airgap, or task-tier selectors.
  if (
    !bridge &&
    !airGapped &&
    !options.localOnlyConstraint &&
    options.explicitCallerPolicy === undefined &&
    options.taskTier === undefined &&
    !hasSnapshotLoadedModels
  ) {
    return { kind: "keep_resolved" };
  }

  const strictPrivacyScope =
    airGapped ||
    (privacyAirlockMode === "strict" && privacyAirlockEnabled !== false) ||
    options.localOnlyConstraint;

  const resolvedTargetsLocalPi =
    options.resolvedRuntimeType === "pi" &&
    (options.resolvedModel
      ? isLocalPiModel(options.resolvedModel)
      : options.placementRuntimeType === "pi");

  const callerPolicy: TaskCallerPolicy =
    options.explicitCallerPolicy ??
    (options.overridden
      ? options.explicitCloudOverride
        ? "force_cloud"
        : "force_local"
      : resolvedTargetsLocalPi
        ? "prefer_local"
        : "auto");

  const localSelection = selectReadyLocalPiModel({
    gateway: options.gateway,
    computerId: options.computerId,
    activeLocalModelId: bridgeAvailability?.activeLocalModelId,
    ...(options.avoidFamily ? { avoidFamily: options.avoidFamily } : {}),
    ...(options.requiresWorkspaceTools ? { requiresWorkspaceTools: true } : {}),
    ...(options.estimatedInputTokens !== undefined
      ? { estimatedInputTokens: options.estimatedInputTokens }
      : {}),
  });
  const localCandidate = localSelection.model;

  // When already targeting local Pi on healthy standby (state="idle") with
  // memoryArbiterYielded=false and no workspace tools requirement, defer to
  // RuntimeModelCall's native standby policy (wake-on-demand vs fallback_route).
  if (
    resolvedTargetsLocalPi &&
    !localCandidate &&
    !memoryArbiterYielded &&
    !options.requiresWorkspaceTools &&
    (bridgeAvailability === undefined ||
      bridgeAvailability.localModelAvailable !== false)
  ) {
    if (!strictPrivacyScope || Boolean(options.resolvedWireModel?.trim())) {
      return { kind: "keep_resolved" };
    }
  }

  // Respect explicit cross-runtime heterogeneity (`preferHeterogeneousFrom.localOnly === false`)
  // when the only loaded local model belongs to the avoided compiler family.
  if (
    options.explicitCrossRuntimeHeterogeneity &&
    !strictPrivacyScope &&
    callerPolicy === "auto" &&
    options.avoidFamily &&
    localCandidate
  ) {
    const localFamily =
      inferModelFamily("pi", localCandidate.id) ??
      inferModelFamily("pi", localCandidate.runtimeModel);
    if (!localFamily || localFamily === options.avoidFamily) {
      return { kind: "keep_resolved" };
    }
  }

  const localModelAvailable =
    localCandidate !== undefined &&
    (bridgeAvailability ? bridgeAvailability.localModelAvailable : true);

  const decision = evaluateTaskTierPolicy({
    ...buildTaskSelector({
      ...(options.taskTier ? { taskTier: options.taskTier } : {}),
      ...(options.workloadKind ? { workloadKind: options.workloadKind } : {}),
      ...(options.modelCallKind
        ? { modelCallKind: options.modelCallKind }
        : {}),
      ...(options.effort ? { effort: options.effort } : {}),
    }),
    callerPolicy,
    localModelAvailable,
    memoryArbiterYielded,
    activeLocalModelId:
      localCandidate?.runtimeModel ??
      bridgeAvailability?.activeLocalModelId ??
      null,
    ...(privacyAirlockEnabled !== undefined ? { privacyAirlockEnabled } : {}),
    ...(privacyAirlockMode !== undefined ? { privacyAirlockMode } : {}),
    airGapped,
    containsPrivateData: options.localOnlyConstraint,
  });

  if (decision.selectedTarget === "blocked") {
    return {
      kind: "blocked",
      decision,
      errorKind: "runtime_unavailable",
      message: memoryArbiterYielded
        ? `Local model execution is yielded by MemoryArbiter and cloud fallback is forbidden (${decision.reason})`
        : `Local-only model routing is blocked because no ready local model is available (${decision.reason})`,
    };
  }

  if (decision.selectedTarget === "local") {
    if (resolvedTargetsLocalPi && Boolean(options.resolvedWireModel?.trim())) {
      return { kind: "keep_resolved", decision };
    }
    const wireModel = localCandidate?.runtimeModel?.trim();
    if (!localCandidate || !wireModel) {
      return { kind: "keep_resolved", decision };
    }
    return {
      kind: "use_local",
      decision,
      model: localCandidate,
      wireModel,
      offloadedFromCloud: !resolvedTargetsLocalPi,
    };
  }

  // decision.selectedTarget === "cloud"
  if (resolvedTargetsLocalPi) {
    const cloudFallback = selectReadyCloudFallbackTarget({
      gateway: options.gateway,
      computerId: options.computerId,
      ...(options.breakers ? { breakers: options.breakers } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.avoidFamily ? { avoidFamily: options.avoidFamily } : {}),
    });
    if (cloudFallback) {
      return {
        kind: "use_cloud_fallback",
        decision,
        ...cloudFallback,
      };
    }
    if (memoryArbiterYielded) {
      return {
        kind: "blocked",
        decision,
        errorKind: "local_model_standby",
        message:
          "Local model is yielded by MemoryArbiter and no cloud fallback runtime is ready",
      };
    }
  }

  return { kind: "keep_resolved", decision };
}
