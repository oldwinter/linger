import { isRecord } from "@linger/service-kit";

import { translate } from "@/i18n/language";

import { TeamHubError } from "./teamhub-error";
import { teamHubErrorMessages } from "./teamhub-error.messages";
import type {
  TeamHubApplySystemModelRoutePresetRequest,
  TeamHubApplySystemModelRoutePresetResponse,
  TeamHubSystemModelRouteItem,
  TeamHubSystemModelRouteList,
  TeamHubSystemModelRouteOverride,
  TeamHubSystemWorkloadKind,
} from "./teamhub-types";

export const VALID_LOCAL_RUNTIME_TYPES = new Set<string>([
  "codex",
  "claude",
  "pi",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
  "dsh",
  "acp",
]);

export const VALID_REASONING_EFFORTS = new Set<string>([
  "none",
  "low",
  "medium",
  "high",
]);

export function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isRouteObject(
  value: unknown,
): value is Record<string, unknown> {
  if (!isRecord(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

export function validRouteTarget(
  target: TeamHubSystemModelRouteOverride,
): boolean {
  if (!isRouteObject(target)) return false;
  const { runtime_temperature: temperature, runtime_reasoning_effort: effort } =
    target;
  return (
    Object.hasOwn(target, "computer_id") &&
    Boolean(optionalTrimmedString(target.computer_id)) &&
    Object.hasOwn(target, "local_runtime_type") &&
    VALID_LOCAL_RUNTIME_TYPES.has(target.local_runtime_type) &&
    (target.runtime_model === undefined ||
      typeof target.runtime_model === "string") &&
    (effort === undefined || VALID_REASONING_EFFORTS.has(effort)) &&
    (temperature == null ||
      (Number.isFinite(temperature) && temperature >= 0 && temperature <= 2))
  );
}

function validPresetRouteItem(item: unknown): boolean {
  if (!isRouteObject(item)) return false;
  const route = item as unknown as TeamHubSystemModelRouteItem;
  if (
    !Object.hasOwn(route, "workload_kind") ||
    !optionalTrimmedString(route.workload_kind) ||
    !Object.hasOwn(route, "mode") ||
    (route.mode !== "custom" && route.mode !== "follow_another_me") ||
    (route.updated_at !== undefined && typeof route.updated_at !== "string")
  ) {
    return false;
  }
  if (route.mode === "custom") {
    if (!route.configured || !validRouteTarget(route.configured)) {
      return false;
    }
  } else if (route.configured !== undefined) {
    return false;
  }
  if (
    route.effective !== undefined &&
    (!validRouteTarget(route.effective) ||
      !Object.hasOwn(route.effective, "source") ||
      (route.effective.source !== "another_me" &&
        route.effective.source !== "custom" &&
        route.effective.source !== "another_me_fallback") ||
      (route.mode === "follow_another_me" &&
        route.effective.source !== "another_me") ||
      (route.mode === "custom" && route.effective.source === "another_me") ||
      (route.effective.computer_name !== undefined &&
        typeof route.effective.computer_name !== "string") ||
      (route.effective.fallback_reason !== undefined &&
        route.effective.fallback_reason !== "computer_missing" &&
        route.effective.fallback_reason !== "computer_removed"))
  ) {
    return false;
  }
  return true;
}

function confirmsFollowAnotherMePreset(
  routeByKind: ReadonlyMap<string, TeamHubSystemModelRouteItem>,
  items: readonly TeamHubSystemModelRouteItem[],
  requestedWorkloads: ReadonlySet<string> | undefined,
): boolean {
  if (requestedWorkloads) {
    for (const kind of requestedWorkloads) {
      const item = routeByKind.get(kind);
      if (!item || item.mode !== "follow_another_me") {
        return false;
      }
    }
    return true;
  }
  return items.every((item) => item.mode === "follow_another_me");
}

function confirmsTokenSavingPreset(
  routeByKind: ReadonlyMap<string, TeamHubSystemModelRouteItem>,
  requestedWorkloads: ReadonlySet<string> | undefined,
  seenUpdated: ReadonlySet<string>,
  input: TeamHubApplySystemModelRoutePresetRequest,
): boolean {
  const requestedComputerId = optionalTrimmedString(input.computer_id);
  const requestedRuntimeType = optionalTrimmedString(input.local_runtime_type);
  const requestedModel = optionalTrimmedString(input.runtime_model);
  const rawWorkloadModels = (
    input as unknown as { readonly workload_models?: unknown }
  ).workload_models;
  const workloadModels = isRecord(rawWorkloadModels)
    ? rawWorkloadModels
    : undefined;
  const hasWorkloadModels = Boolean(
    workloadModels &&
    Object.values(workloadModels).some((model) =>
      Boolean(optionalTrimmedString(model)),
    ),
  );
  const hasExplicitTarget = Boolean(
    requestedComputerId ||
    requestedRuntimeType ||
    requestedModel ||
    hasWorkloadModels,
  );

  // Legitimate Go auto-select no-op when no explicit target was supplied and no
  // online ready Pi Computer exists returns updated_workloads: [].
  if (!hasExplicitTarget && seenUpdated.size === 0) {
    return true;
  }
  if (hasExplicitTarget && seenUpdated.size === 0) {
    return false;
  }

  if (Array.isArray(input.reset_workloads)) {
    for (const rawKind of input.reset_workloads) {
      const kind = optionalTrimmedString(rawKind);
      if (!kind || requestedWorkloads?.has(kind) || seenUpdated.has(kind)) {
        continue;
      }
      const item = routeByKind.get(kind);
      if (!item || item.mode !== "follow_another_me") {
        return false;
      }
    }
  }

  const customKindsToVerify =
    hasExplicitTarget && requestedWorkloads
      ? new Set([...requestedWorkloads, ...seenUpdated])
      : seenUpdated;
  for (const kind of customKindsToVerify) {
    const item = routeByKind.get(kind);
    if (!item || item.mode !== "custom" || !item.configured) {
      return false;
    }
    const configuredComputerId = optionalTrimmedString(
      item.configured.computer_id,
    );
    const configuredModel = optionalTrimmedString(
      item.configured.runtime_model,
    );
    if (requestedComputerId && configuredComputerId !== requestedComputerId) {
      return false;
    }
    if (
      requestedRuntimeType &&
      item.configured.local_runtime_type !== requestedRuntimeType
    ) {
      return false;
    }
    const expectedModel =
      optionalTrimmedString(workloadModels?.[kind]) ?? requestedModel;
    if (expectedModel && configuredModel !== expectedModel) {
      return false;
    }
    if (
      item.effective?.source === "custom" &&
      (optionalTrimmedString(item.effective.computer_id) !==
        configuredComputerId ||
        item.effective.local_runtime_type !==
          item.configured.local_runtime_type ||
        optionalTrimmedString(item.effective.runtime_model) !== configuredModel)
    ) {
      return false;
    }
  }
  return true;
}

function confirmsPresetWorkloads(
  response: TeamHubApplySystemModelRoutePresetResponse,
  input: TeamHubApplySystemModelRoutePresetRequest,
): boolean {
  const expectedMode: TeamHubSystemModelRouteItem["mode"] =
    input.preset === "follow_another_me" ? "follow_another_me" : "custom";
  const requestedWorkloads =
    Array.isArray(input.workloads) && input.workloads.length > 0
      ? new Set(
          input.workloads
            .map((kind) => optionalTrimmedString(kind))
            .filter((kind): kind is string => kind !== undefined),
        )
      : undefined;
  const routeByKind = new Map<string, TeamHubSystemModelRouteItem>();
  for (const item of response.routes.items) {
    const kind = optionalTrimmedString(item.workload_kind);
    if (!kind || routeByKind.has(kind)) return false;
    routeByKind.set(kind, item);
  }
  const seenUpdated = new Set<string>();
  for (const rawKind of response.updated_workloads) {
    const kind = optionalTrimmedString(rawKind);
    if (!kind || seenUpdated.has(kind)) return false;
    seenUpdated.add(kind);
    if (requestedWorkloads && !requestedWorkloads.has(kind)) {
      return false;
    }
    const item = routeByKind.get(kind);
    if (!item || item.mode !== expectedMode) {
      return false;
    }
  }
  if (input.preset === "follow_another_me") {
    return confirmsFollowAnotherMePreset(
      routeByKind,
      response.routes.items,
      requestedWorkloads,
    );
  }
  return confirmsTokenSavingPreset(
    routeByKind,
    requestedWorkloads,
    seenUpdated,
    input,
  );
}

export function confirmSystemModelRoutePresetWithNormalizer(
  response: TeamHubApplySystemModelRoutePresetResponse,
  input: TeamHubApplySystemModelRoutePresetRequest,
  normalizeRouteList: (raw: unknown) => TeamHubSystemModelRouteList,
): TeamHubApplySystemModelRoutePresetResponse {
  if (
    !isRouteObject(response) ||
    !Object.hasOwn(response, "preset") ||
    response.preset !== input.preset ||
    !Object.hasOwn(response, "updated_workloads") ||
    !Array.isArray(response.updated_workloads) ||
    !response.updated_workloads.every((kind) =>
      Boolean(optionalTrimmedString(kind)),
    ) ||
    !Object.hasOwn(response, "routes") ||
    !isRouteObject(response.routes) ||
    !Object.hasOwn(response.routes, "items") ||
    !Array.isArray(response.routes.items) ||
    !response.routes.items.every(validPresetRouteItem) ||
    (response.routes.another_me !== undefined &&
      !isRouteObject(response.routes.another_me)) ||
    !confirmsPresetWorkloads(response, input)
  ) {
    throw new TeamHubError({
      code: "INVALID_SYSTEM_MODEL_ROUTE_RESPONSE",
      message: translate(teamHubErrorMessages.internal),
      status: 502,
    });
  }
  const updatedWorkloads = response.updated_workloads
    .map((kind) => optionalTrimmedString(kind))
    .filter((kind): kind is TeamHubSystemWorkloadKind => kind !== undefined);
  return {
    ...response,
    routes: normalizeRouteList(response.routes),
    updated_workloads: updatedWorkloads,
  };
}
