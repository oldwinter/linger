import type { ModelInvoke } from "@linger/wire-contracts/runner-gateway/types";

import { LOCAL_MODEL_STANDBY_MESSAGE } from "./agent/runner-gateway/standby-policy.js";
import type {
  RoutableTaskKind,
  TaskCallerPolicy,
} from "./hybrid-router/task-tier-policy.js";
import type { ModelCallKind } from "./model-tasks.js";
import { ModelCallError } from "./runtime-model-call-diagnostics.js";
import {
  isLocalPiModel,
  isTrustedLocalFinalTarget,
  type BackgroundBreakerEntry,
  type StandbyFallbackTarget,
  type StandbyRuntimeModelInfo,
} from "./runtime-model-call-standby.js";
import type {
  LocalRuntimeType,
  SystemWorkloadKind,
} from "./runtime-model-call-teamhub.js";
import {
  estimateConservativePromptTokens,
  evaluateModelCallTaskTier,
  isLocalRuntimeYielded,
  isStrictPrivacyOrAirgapActive,
  onHybridPrivacyBlockChange,
  selectReadyCloudFallbackTarget,
  type HybridRouterBridgeProvider,
  type ModelCallTaskTierOutcome,
  type TaskTierGatewayView,
} from "./task-tier-routing.js";

export function resolveContextWindowFromTaskTier<
  TModel extends StandbyRuntimeModelInfo,
>(options: {
  readonly gateway: TaskTierGatewayView<TModel>;
  readonly computerId: string;
  readonly bridgeProvider?: HybridRouterBridgeProvider;
  readonly breakers: ReadonlyMap<string, BackgroundBreakerEntry>;
  readonly now: () => number;
  readonly placementRuntimeType: LocalRuntimeType;
  readonly resolvedRuntimeType: ModelInvoke["runtime_type"];
  readonly resolvedModel?: TModel;
  readonly resolvedWireModel?: string;
  readonly overridden: boolean;
  readonly explicitCloudOverride: boolean;
  readonly localOnlyConstraint: boolean;
  readonly explicitCrossRuntimeHeterogeneity: boolean;
  readonly avoidFamily?: string;
  readonly workloadKind?: SystemWorkloadKind;
  readonly taskTier?: RoutableTaskKind;
  readonly callerPolicy?: TaskCallerPolicy;
}):
  | { readonly handled: true; readonly contextWindow?: number }
  | { readonly handled: false } {
  const tierRoute = evaluateModelCallTaskTier({
    gateway: options.gateway,
    computerId: options.computerId,
    bridgeProvider: options.bridgeProvider,
    breakers: options.breakers,
    now: options.now,
    placementRuntimeType: options.placementRuntimeType,
    resolvedRuntimeType: options.resolvedRuntimeType,
    ...(options.resolvedModel ? { resolvedModel: options.resolvedModel } : {}),
    ...(options.resolvedWireModel
      ? { resolvedWireModel: options.resolvedWireModel }
      : {}),
    overridden: options.overridden,
    explicitCloudOverride: options.explicitCloudOverride,
    localOnlyConstraint: options.localOnlyConstraint,
    explicitCrossRuntimeHeterogeneity:
      options.explicitCrossRuntimeHeterogeneity,
    ...(options.avoidFamily ? { avoidFamily: options.avoidFamily } : {}),
    ...(options.workloadKind ? { workloadKind: options.workloadKind } : {}),
    ...(options.taskTier ? { taskTier: options.taskTier } : {}),
    ...(options.callerPolicy
      ? { explicitCallerPolicy: options.callerPolicy }
      : {}),
  });
  if (tierRoute.kind === "blocked") return { handled: true };
  if (tierRoute.kind === "use_local") {
    return { handled: true, contextWindow: tierRoute.model.contextWindow };
  }
  if (tierRoute.kind === "use_cloud_fallback") {
    return { handled: true, contextWindow: tierRoute.model?.contextWindow };
  }
  return { handled: false };
}

export function toTaskTierModelCallError(
  blocked: Extract<ModelCallTaskTierOutcome, { readonly kind: "blocked" }>,
): ModelCallError {
  return blocked.errorKind === "local_model_standby"
    ? new ModelCallError(
        "local_model_standby",
        `${LOCAL_MODEL_STANDBY_MESSAGE}: ${blocked.message}`,
        { failureCode: "local_model_standby" },
      )
    : new ModelCallError("runtime_unavailable", blocked.message, {
        runtimeOutcome: "runtime_unavailable",
      });
}

export function resolveAttemptOrChainTaskTier<
  TModel extends StandbyRuntimeModelInfo,
>(options: {
  readonly gateway: TaskTierGatewayView<TModel>;
  readonly computerId: string;
  readonly bridgeProvider?: HybridRouterBridgeProvider;
  readonly breakers: ReadonlyMap<string, BackgroundBreakerEntry>;
  readonly now: () => number;
  readonly placementRuntimeType: LocalRuntimeType;
  readonly baseRuntimeType: ModelInvoke["runtime_type"];
  readonly baseModel?: TModel;
  readonly baseWireModel?: string;
  readonly standbyFallback?: StandbyFallbackTarget<TModel>;
  readonly overridden: boolean;
  readonly explicitCloudOverride: boolean;
  readonly localOnlyConstraint: boolean;
  readonly explicitCrossRuntimeHeterogeneity: boolean;
  readonly avoidFamily?: string;
  readonly modelCallKind?: ModelCallKind;
  readonly workloadKind?: SystemWorkloadKind;
  readonly taskTier?: RoutableTaskKind;
  readonly callerPolicy?: TaskCallerPolicy;
  readonly effort?: string;
  readonly mode?: "text" | "structured" | "workspace";
  readonly instructions?: string;
  readonly input?: string;
}): {
  readonly runtimeType: ModelInvoke["runtime_type"];
  readonly model?: TModel;
  readonly wireModel?: string;
  readonly fallbackApplied: boolean;
  readonly loadedLocalFallback: boolean;
} {
  const preRuntime =
    options.standbyFallback?.runtimeType ?? options.baseRuntimeType;
  const preModel = options.standbyFallback
    ? options.standbyFallback.model
    : options.baseModel;
  const preWire = options.standbyFallback
    ? options.standbyFallback.wireModel
    : options.baseWireModel;
  const outcome = evaluateModelCallTaskTier({
    gateway: options.gateway,
    computerId: options.computerId,
    bridgeProvider: options.bridgeProvider,
    breakers: options.breakers,
    now: options.now,
    placementRuntimeType: options.placementRuntimeType,
    resolvedRuntimeType: preRuntime,
    ...(preModel ? { resolvedModel: preModel } : {}),
    ...(preWire ? { resolvedWireModel: preWire } : {}),
    overridden: options.overridden,
    explicitCloudOverride: options.explicitCloudOverride,
    localOnlyConstraint: options.localOnlyConstraint,
    explicitCrossRuntimeHeterogeneity:
      options.explicitCrossRuntimeHeterogeneity,
    ...(options.avoidFamily ? { avoidFamily: options.avoidFamily } : {}),
    ...(options.modelCallKind ? { modelCallKind: options.modelCallKind } : {}),
    ...(options.workloadKind ? { workloadKind: options.workloadKind } : {}),
    ...(options.taskTier ? { taskTier: options.taskTier } : {}),
    ...(options.callerPolicy
      ? { explicitCallerPolicy: options.callerPolicy }
      : {}),
    ...(options.effort ? { effort: options.effort } : {}),
    requiresWorkspaceTools: options.mode === "workspace",
    ...(options.input !== undefined
      ? {
          estimatedInputTokens: estimateConservativePromptTokens(
            options.instructions,
            options.input,
          ),
        }
      : {}),
  });
  if (outcome.kind === "blocked") {
    throw toTaskTierModelCallError(outcome);
  }
  if (outcome.kind === "use_local") {
    return {
      runtimeType: "pi",
      model: outcome.model,
      wireModel: outcome.wireModel,
      fallbackApplied:
        Boolean(options.standbyFallback) || outcome.offloadedFromCloud,
      loadedLocalFallback: false,
    };
  }
  if (outcome.kind === "use_cloud_fallback") {
    return {
      runtimeType: outcome.runtimeType,
      ...(outcome.model ? { model: outcome.model } : {}),
      ...(outcome.wireModel ? { wireModel: outcome.wireModel } : {}),
      fallbackApplied: true,
      loadedLocalFallback: false,
    };
  }
  return {
    runtimeType: preRuntime,
    ...(preModel ? { model: preModel } : {}),
    ...(preWire ? { wireModel: preWire } : {}),
    fallbackApplied: Boolean(options.standbyFallback),
    loadedLocalFallback: Boolean(options.standbyFallback?.loadedLocalFallback),
  };
}

export function enforceLiveAttemptYieldAndPrivacy<
  TModel extends StandbyRuntimeModelInfo,
>(options: {
  readonly gateway: TaskTierGatewayView<TModel>;
  readonly computerId: string;
  readonly bridgeProvider?: HybridRouterBridgeProvider;
  readonly breakers: ReadonlyMap<string, BackgroundBreakerEntry>;
  readonly now: () => number;
  readonly inChain: boolean;
  readonly runtimeType: ModelInvoke["runtime_type"];
  readonly targetModel?: TModel;
  readonly wireModel?: string;
  readonly localOnlyConstraint: boolean;
  readonly overridden: boolean;
  readonly explicitCloudOverride: boolean;
  readonly avoidFamily?: string;
}):
  | {
      readonly rebound: true;
      readonly runtimeType: ModelInvoke["runtime_type"];
      readonly model?: TModel;
      readonly wireModel?: string;
    }
  | { readonly rebound: false } {
  if (
    options.inChain &&
    isLocalRuntimeYielded(options.bridgeProvider) &&
    options.runtimeType === "pi" &&
    (options.targetModel ? isLocalPiModel(options.targetModel) : true)
  ) {
    if (
      options.localOnlyConstraint ||
      isStrictPrivacyOrAirgapActive(options.bridgeProvider) ||
      (options.overridden && !options.explicitCloudOverride)
    ) {
      throw new ModelCallError(
        "runtime_unavailable",
        "Local model execution is yielded by MemoryArbiter and cloud fallback is forbidden",
        { runtimeOutcome: "runtime_unavailable" },
      );
    }
    const cloudNext = !options.overridden
      ? selectReadyCloudFallbackTarget({
          gateway: options.gateway,
          computerId: options.computerId,
          breakers: options.breakers,
          now: options.now,
          ...(options.avoidFamily ? { avoidFamily: options.avoidFamily } : {}),
        })
      : undefined;
    if (!cloudNext) {
      throw new ModelCallError(
        "local_model_standby",
        `${LOCAL_MODEL_STANDBY_MESSAGE}: local model is yielded by MemoryArbiter and no cloud fallback runtime is ready`,
        { failureCode: "local_model_standby" },
      );
    }
    return {
      rebound: true,
      runtimeType: cloudNext.runtimeType,
      ...(cloudNext.model ? { model: cloudNext.model } : {}),
      ...(cloudNext.wireModel ? { wireModel: cloudNext.wireModel } : {}),
    };
  }
  if (
    (options.localOnlyConstraint ||
      isStrictPrivacyOrAirgapActive(options.bridgeProvider)) &&
    !isTrustedLocalFinalTarget(
      options.runtimeType,
      options.targetModel,
      options.wireModel,
    )
  ) {
    throw new ModelCallError(
      "runtime_unavailable",
      "Local-only model routing requires a ready, explicitly bound local Pi model",
      { runtimeOutcome: "runtime_unavailable" },
    );
  }
  return { rebound: false };
}

export async function runWithLivePrivacyGuard<T>(options: {
  readonly bridgeProvider?: HybridRouterBridgeProvider;
  readonly isLocalPiTarget: boolean;
  readonly signal: AbortSignal;
  readonly execute: (signal: AbortSignal) => Promise<T>;
}): Promise<T> {
  if (options.isLocalPiTarget) {
    return options.execute(options.signal);
  }
  const privacyAbort = new AbortController();
  const unsub = onHybridPrivacyBlockChange(options.bridgeProvider, () => {
    privacyAbort.abort(
      new ModelCallError(
        "runtime_unavailable",
        "Outbound model call blocked by strict privacy or Air-Gapped transition",
        { runtimeOutcome: "runtime_unavailable" },
      ),
    );
  });
  try {
    const res = await options.execute(
      AbortSignal.any([options.signal, privacyAbort.signal]),
    );
    if (privacyAbort.signal.aborted) {
      throw privacyAbort.signal.reason;
    }
    return res;
  } finally {
    unsub();
  }
}
