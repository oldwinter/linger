import type { ModelInvoke } from "@linger/wire-contracts/runner-gateway/types";

import { loadedLocalPiModels } from "./standby-policy.js";
import { isNodeAirgapBlockingOutbound } from "../../airgap-runtime.js";
import {
  evaluateTaskTierPolicy,
  normalizeHybridReasoningEffort,
  type TaskCallerPolicy,
  type TaskTierRoutingDecision,
} from "../../hybrid-router/index.js";
import {
  defaultRuntimeModel,
  isLocalPiModel,
} from "../../runtime-model-call-standby.js";
import type { LocalRuntimeType } from "../../runtime-model-call-teamhub.js";
import {
  CLOUD_FALLBACK_RUNTIME_ORDER,
  resolveHybridRouterBridge,
  selectReadyLocalPiModel,
  type HybridRouterBridgeProvider,
  type TaskTierGatewayView,
} from "../../task-tier-routing.js";

export type LookAroundTaskTierOutcome =
  | {
      readonly kind: "keep";
    }
  | {
      readonly kind: "offload_local";
      readonly modelId: string;
      readonly decision: TaskTierRoutingDecision;
    }
  | {
      readonly kind: "failover_cloud";
      readonly runtimeType: ModelInvoke["runtime_type"];
      readonly modelId: string;
      readonly decision: TaskTierRoutingDecision;
    }
  | {
      readonly kind: "blocked";
      readonly code:
        | "LOOK_AROUND_PRIVACY_BLOCKED"
        | "LOOK_AROUND_LOCAL_YIELDED";
      readonly message: string;
      readonly retryable: boolean;
      readonly decision: TaskTierRoutingDecision;
    };

/**
 * Evaluates Seam 4B task-tier policy (`task: "look_around"` -> `trivial_background`)
 * and `<100ms` `memoryArbiterYielded` failover for autonomous Look Around sweeps.
 */
export function resolveLookAroundTaskTierRoute(options: {
  readonly gateway: TaskTierGatewayView;
  readonly computerId: string;
  readonly bridgeProvider?: HybridRouterBridgeProvider;
  readonly runtimeType: LocalRuntimeType;
  readonly modelId: string;
  readonly runtimeOverride?: LocalRuntimeType;
  readonly modelOverride?: string;
  readonly reasoningEffort?: string;
  readonly supportsReadOnlySweep: (runtimeType: LocalRuntimeType) => boolean;
}): LookAroundTaskTierOutcome {
  const bridge = resolveHybridRouterBridge(options.bridgeProvider);
  const bridgeAvailability = bridge?.getAvailability();
  const bridgePrivacy = bridge?.getPrivacyPosture();
  const airGapped =
    isNodeAirgapBlockingOutbound() || bridgePrivacy?.airGapped === true;
  const snapshot = options.gateway.localModelsSnapshot?.(options.computerId);
  const hasSnapshotLoadedModels = loadedLocalPiModels(snapshot).length > 0;

  if (!bridge && !airGapped && !hasSnapshotLoadedModels) {
    return { kind: "keep" };
  }

  const effectiveRuntime = options.runtimeOverride ?? options.runtimeType;
  const effectiveModel = options.modelOverride ?? options.modelId;
  const hasExplicitOverride =
    options.runtimeOverride !== undefined ||
    Boolean(options.modelOverride?.trim());

  const piCatalog =
    options.gateway.runtimeModels(options.computerId, "pi") ?? [];
  const matchedPi =
    effectiveRuntime === "pi"
      ? piCatalog.find(
          (m) => m.id === effectiveModel || m.runtimeModel === effectiveModel,
        )
      : undefined;
  const targetsLocalPi =
    effectiveRuntime === "pi" &&
    (matchedPi ? isLocalPiModel(matchedPi) : !effectiveModel.includes("byok"));

  const callerPolicy: TaskCallerPolicy = hasExplicitOverride
    ? targetsLocalPi
      ? "force_local"
      : "force_cloud"
    : targetsLocalPi
      ? "prefer_local"
      : "auto";

  const localSelection = options.supportsReadOnlySweep("pi")
    ? selectReadyLocalPiModel({
        gateway: options.gateway,
        computerId: options.computerId,
        activeLocalModelId: bridgeAvailability?.activeLocalModelId,
      })
    : { hasLoadedCandidateBeforeConstraints: false };
  const localCandidate = localSelection.model;
  const memoryArbiterYielded =
    bridgeAvailability?.memoryArbiterYielded === true;
  const localModelAvailable =
    localCandidate !== undefined &&
    (bridgeAvailability ? bridgeAvailability.localModelAvailable : true);

  const normalizedEffort = normalizeHybridReasoningEffort(
    options.reasoningEffort,
  );
  const decision = evaluateTaskTierPolicy({
    task: "look_around",
    ...(normalizedEffort ? { effort: normalizedEffort } : {}),
    callerPolicy,
    localModelAvailable,
    memoryArbiterYielded,
    activeLocalModelId:
      localCandidate?.runtimeModel ??
      bridgeAvailability?.activeLocalModelId ??
      null,
    ...(bridgePrivacy
      ? {
          privacyAirlockEnabled: bridgePrivacy.privacyAirlockEnabled,
          privacyAirlockMode: bridgePrivacy.privacyAirlockMode,
        }
      : {}),
    airGapped,
  });

  if (decision.selectedTarget === "blocked") {
    return {
      kind: "blocked",
      code: decision.cloudForbidden
        ? "LOOK_AROUND_PRIVACY_BLOCKED"
        : "LOOK_AROUND_LOCAL_YIELDED",
      message: memoryArbiterYielded
        ? `Look Around sweep blocked while local model is yielded (${decision.reason})`
        : `Look Around sweep blocked by active local-only privacy policy (${decision.reason})`,
      retryable: memoryArbiterYielded,
      decision,
    };
  }

  if (decision.selectedTarget === "local") {
    const wireModel =
      localCandidate?.runtimeModel?.trim() ?? localCandidate?.id;
    if (!wireModel) return { kind: "keep" };
    if (effectiveRuntime === "pi" && effectiveModel === wireModel) {
      return { kind: "keep" };
    }
    return {
      kind: "offload_local",
      modelId: wireModel,
      decision,
    };
  }

  if (targetsLocalPi && memoryArbiterYielded) {
    for (const candidateRt of CLOUD_FALLBACK_RUNTIME_ORDER) {
      if (!options.supportsReadOnlySweep(candidateRt)) continue;
      if (
        !options.gateway.supportsModelInvoke(options.computerId, candidateRt)
      ) {
        continue;
      }
      const models = options.gateway.runtimeModels(
        options.computerId,
        candidateRt,
      );
      if (models === undefined) continue;
      const defaultEntry = defaultRuntimeModel(models) ?? models[0];
      const modelId =
        defaultEntry?.runtimeModel?.trim() ||
        defaultEntry?.id?.trim() ||
        `${candidateRt}-default`;
      return {
        kind: "failover_cloud",
        runtimeType: candidateRt,
        modelId,
        decision,
      };
    }
    return {
      kind: "blocked",
      code: "LOOK_AROUND_LOCAL_YIELDED",
      message:
        "Look Around local model is yielded by MemoryArbiter and no cloud sweep runtime is ready",
      retryable: true,
      decision,
    };
  }

  return { kind: "keep" };
}
