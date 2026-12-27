import type { ModelCallKind } from "./model-tasks.js";
import type {
  ModelOwner,
  ModelPlacement,
  SystemWorkloadKind,
} from "./runtime-model-call-teamhub.js";

export interface WorkloadRouteTarget {
  readonly placement?: ModelPlacement;
  readonly workloadKind?: SystemWorkloadKind;
}

export function workloadKindForModelCall(
  kind: ModelCallKind,
  explicit?: SystemWorkloadKind,
): SystemWorkloadKind | undefined {
  if (explicit) return explicit;
  switch (kind) {
    case "wiki":
      return "wiki";
    case "memory":
      return "memory";
    case "profile":
    case "insight":
      return "profile_insight";
    case "personal_pulse":
      return "personal_pulse";
    case "meeting_notes":
    case "voice_ask":
      return "voice";
    case "approval":
      return "approval";
    case "agent_memory":
      return "agent_memory";
    case "triage":
      return "triage";
  }
}

function resolveWorkloadOverrideForKind(
  placement: ModelPlacement,
  workload: SystemWorkloadKind,
) {
  const direct = placement.workloadOverrides?.[workload];
  if (direct) return direct;
  // Personal Pulse smoothly falls back to profile_insight when no dedicated
  // personal_pulse route is configured, before inheriting the base placement.
  if (workload === "personal_pulse") {
    return placement.workloadOverrides?.profile_insight;
  }
  return undefined;
}

export function applyWorkloadOverride(
  placement: ModelPlacement,
  kind: ModelCallKind | undefined,
  target: WorkloadRouteTarget,
  options: { readonly allowPlacementOverride?: boolean } = {},
): { readonly placement: ModelPlacement; readonly overridden: boolean } {
  if (target.placement && !options.allowPlacementOverride) {
    return { placement, overridden: false };
  }
  const workload =
    target.workloadKind ?? (kind ? workloadKindForModelCall(kind) : undefined);
  if (!workload) return { placement, overridden: false };
  const override = resolveWorkloadOverrideForKind(placement, workload);
  if (!override) return { placement, overridden: false };
  const {
    model: _baseModel,
    reasoningEffort: _baseEffort,
    temperature: _baseTemperature,
    ...rest
  } = placement;
  return {
    overridden: true,
    placement: {
      ...rest,
      computerId: override.computerId,
      runtimeType: override.runtimeType,
      ...(override.model ? { model: override.model } : {}),
      ...(override.reasoningEffort
        ? { reasoningEffort: override.reasoningEffort }
        : {}),
      ...(override.temperature !== undefined
        ? { temperature: override.temperature }
        : {}),
    },
  };
}

/**
 * Resolves owner-configured system_model_routes overrides when a caller (such
 * as AgentMemoryCoordinator) supplies a direct Agent placement without
 * workloadOverrides already attached. Failures are non-fatal so direct
 * placement calls still succeed when the owner has no Another Me or placement
 * lookup is unavailable.
 */
async function attachOwnerWorkloadOverrides(
  placement: ModelPlacement,
  kind: ModelCallKind | undefined,
  target: WorkloadRouteTarget,
  resolveOwnerPlacement: (
    owner: ModelOwner,
    signal: AbortSignal,
  ) => Promise<ModelPlacement>,
  signal: AbortSignal,
): Promise<ModelPlacement> {
  if (placement.workloadOverrides !== undefined) return placement;
  const workload =
    target.workloadKind ?? (kind ? workloadKindForModelCall(kind) : undefined);
  if (!workload || !placement.tenantId || !placement.ownerActorId) {
    return placement;
  }
  try {
    const ownerPlacement = await resolveOwnerPlacement(
      {
        tenantId: placement.tenantId,
        ownerActorId: placement.ownerActorId,
      },
      signal,
    );
    if (!ownerPlacement.workloadOverrides) return placement;
    return {
      ...placement,
      workloadOverrides: ownerPlacement.workloadOverrides,
    };
  } catch {
    if (signal.aborted) throw signal.reason;
    return placement;
  }
}

export async function resolveWorkloadPlacement(options: {
  readonly basePlacement: ModelPlacement;
  readonly kind: ModelCallKind | undefined;
  readonly target: WorkloadRouteTarget;
  readonly allowPlacementOverride: boolean;
  readonly requireExplicitWorkloadForLookup?: boolean;
  readonly resolveOwnerPlacement: (
    owner: ModelOwner,
    signal: AbortSignal,
  ) => Promise<ModelPlacement>;
  readonly signal: AbortSignal;
}): Promise<{
  readonly placement: ModelPlacement;
  readonly overridden: boolean;
}> {
  const {
    basePlacement,
    kind,
    target,
    allowPlacementOverride,
    requireExplicitWorkloadForLookup = false,
    resolveOwnerPlacement,
    signal,
  } = options;
  const shouldLookupOwnerOverrides =
    target.placement !== undefined &&
    allowPlacementOverride &&
    (requireExplicitWorkloadForLookup
      ? target.workloadKind !== undefined
      : target.workloadKind !== undefined || kind === "agent_memory");
  const enrichedPlacement = shouldLookupOwnerOverrides
    ? await attachOwnerWorkloadOverrides(
        basePlacement,
        kind,
        target,
        resolveOwnerPlacement,
        signal,
      )
    : basePlacement;
  const effectiveAllowOverride = requireExplicitWorkloadForLookup
    ? allowPlacementOverride
    : allowPlacementOverride &&
      (enrichedPlacement.workloadOverrides !== undefined ||
        shouldLookupOwnerOverrides);
  return applyWorkloadOverride(enrichedPlacement, kind, target, {
    allowPlacementOverride: effectiveAllowOverride,
  });
}
