import { isRecord } from "@linger/service-kit";

import { translate } from "@/i18n/language";

import { teamHubData, type TeamHubApi } from "./teamhub-api";
import { TeamHubError } from "./teamhub-error";
import { teamHubErrorMessages } from "./teamhub-error.messages";
import type {
  TeamHubApplySystemModelRoutePresetRequest,
  TeamHubApplySystemModelRoutePresetResponse,
  TeamHubLocalComputer,
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
  TeamHubSystemModelReasoningEffort,
  TeamHubSystemModelRouteAnotherMeSummary,
  TeamHubSystemModelRouteEffective,
  TeamHubSystemModelRouteItem,
  TeamHubSystemModelRouteList,
  TeamHubSystemModelRouteOverride,
  TeamHubSystemWorkloadKind,
  TeamHubUpdateSystemModelRouteRequest,
} from "./teamhub-types";

export interface TeamHubAgentClient {
  listTenantLocalComputers(
    tenantId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<TeamHubLocalComputerPage>;
  listSystemModelRoutes(tenantId: string): Promise<TeamHubSystemModelRouteList>;
  putSystemModelRoute(
    tenantId: string,
    workloadKind: TeamHubSystemWorkloadKind,
    input: TeamHubUpdateSystemModelRouteRequest,
  ): Promise<TeamHubSystemModelRouteItem>;
  applySystemModelRoutePreset(
    tenantId: string,
    input: TeamHubApplySystemModelRoutePresetRequest,
  ): Promise<TeamHubApplySystemModelRoutePresetResponse>;
}

const VALID_LOCAL_RUNTIME_TYPES = new Set<string>([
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

const VALID_REASONING_EFFORTS = new Set<string>([
  "none",
  "low",
  "medium",
  "high",
]);

export function normalizeComputerTargets<
  T extends Pick<
    TeamHubLocalComputer,
    "computer_id" | "display_name" | "status"
  >,
>(items: readonly T[] | undefined): T[] {
  const computers: readonly T[] = Array.isArray(items) ? items : [];
  return computers
    .filter(
      (item) =>
        isRecord(item) &&
        typeof item.computer_id === "string" &&
        item.computer_id.trim().length > 0,
    )
    .map((item) => ({
      ...item,
      display_name:
        typeof item.display_name === "string" && item.display_name.trim()
          ? item.display_name
          : item.computer_id,
      status: item.status === "online" ? "online" : "offline",
    }));
}

function optionalString<T extends string>(value: T | undefined) {
  return typeof value === "string" ? value : undefined;
}

function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeTemperatureField(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

type LocalComputerRuntime = TeamHubLocalComputer["runtimes"][number];
type LocalComputerRuntimeStatus = LocalComputerRuntime["status"];
type LocalComputerRuntimeModel = LocalComputerRuntime["models"][number];

const VALID_LOCAL_RUNTIME_STATUSES: ReadonlySet<string> =
  new Set<LocalComputerRuntimeStatus>([
    "not_installed",
    "authentication_required",
    "ready",
    "incompatible",
    "error",
    "unknown",
  ]);

function isLocalRuntimeStatus(
  value: string,
): value is LocalComputerRuntimeStatus {
  return VALID_LOCAL_RUNTIME_STATUSES.has(value);
}

function normalizeLocalRuntimeStatus(
  value: unknown,
): LocalComputerRuntimeStatus {
  const trimmed = optionalTrimmedString(value);
  return trimmed && isLocalRuntimeStatus(trimmed) ? trimmed : "unknown";
}

function normalizeRuntimeModels(
  rawModels: unknown,
): LocalComputerRuntimeModel[] {
  if (!Array.isArray(rawModels)) return [];
  const models: LocalComputerRuntimeModel[] = [];
  for (const raw of rawModels) {
    if (!isRecord(raw)) continue;
    const id = optionalTrimmedString(raw.id);
    if (!id) continue;
    const normalized: Record<string, unknown> = { ...raw, id };
    const label = optionalTrimmedString(raw.label);
    if (label !== undefined) {
      normalized.label = label;
    } else if ("label" in raw) {
      normalized.label = id;
    }
    if ("is_default" in raw) {
      normalized.is_default = raw.is_default === true;
    }
    if ("link" in raw) {
      const link = optionalTrimmedString(raw.link);
      if (link !== undefined) normalized.link = link;
      else delete normalized.link;
    }
    if ("default_reasoning_effort" in raw) {
      const effort = optionalTrimmedString(raw.default_reasoning_effort);
      if (effort !== undefined) normalized.default_reasoning_effort = effort;
      else delete normalized.default_reasoning_effort;
    }
    if ("allowed_reasoning_effort" in raw) {
      if (Array.isArray(raw.allowed_reasoning_effort)) {
        normalized.allowed_reasoning_effort =
          raw.allowed_reasoning_effort.filter(
            (entry): entry is string =>
              typeof entry === "string" && entry.trim().length > 0,
          );
      } else {
        delete normalized.allowed_reasoning_effort;
      }
    }
    if ("context_window" in raw) {
      if (
        typeof raw.context_window === "number" &&
        Number.isFinite(raw.context_window) &&
        raw.context_window >= 0
      ) {
        normalized.context_window = raw.context_window;
      } else {
        delete normalized.context_window;
      }
    }
    models.push(normalized as unknown as LocalComputerRuntimeModel);
  }
  return models;
}

function normalizeLocalComputerRuntimes(
  rawRuntimes: unknown,
): LocalComputerRuntime[] {
  if (!Array.isArray(rawRuntimes)) return [];
  const runtimes: LocalComputerRuntime[] = [];
  for (const raw of rawRuntimes) {
    if (!isRecord(raw)) continue;
    if (
      typeof raw.type !== "string" ||
      !VALID_LOCAL_RUNTIME_TYPES.has(raw.type)
    ) {
      continue;
    }
    const normalized: Record<string, unknown> = { ...raw, type: raw.type };
    if (Object.hasOwn(raw, "status")) {
      if (raw.status === undefined) {
        delete normalized.status;
      } else {
        normalized.status = normalizeLocalRuntimeStatus(raw.status);
      }
    }
    for (const key of [
      "name",
      "version",
      "available_version",
      "account_email",
      "executable_override",
      "executable_override_source",
      "error_code",
      "message",
    ]) {
      if (key in raw) {
        const value = optionalTrimmedString(raw[key]);
        if (value !== undefined) normalized[key] = value;
        else delete normalized[key];
      }
    }
    if ("models" in raw) {
      normalized.models = normalizeRuntimeModels(raw.models);
    }
    runtimes.push(normalized as unknown as LocalComputerRuntime);
  }
  return runtimes;
}

function normalizeReasoningEffort(
  value: unknown,
): TeamHubSystemModelReasoningEffort | undefined {
  const trimmed = optionalTrimmedString(value);
  return trimmed && VALID_REASONING_EFFORTS.has(trimmed)
    ? (trimmed as TeamHubSystemModelReasoningEffort)
    : undefined;
}

function normalizeRouteOverride(
  raw: unknown,
): TeamHubSystemModelRouteOverride | undefined {
  if (!isRecord(raw)) return undefined;
  const computerId = optionalTrimmedString(raw.computer_id) ?? "";
  const runtimeType = optionalTrimmedString(raw.local_runtime_type) ?? "";
  const runtimeModel = optionalTrimmedString(raw.runtime_model);
  const effort = normalizeReasoningEffort(raw.runtime_reasoning_effort);
  const temperature = normalizeTemperatureField(raw.runtime_temperature);
  return {
    computer_id: computerId,
    local_runtime_type: runtimeType as TeamHubLocalRuntimeType,
    ...(runtimeModel !== undefined ? { runtime_model: runtimeModel } : {}),
    ...(effort !== undefined ? { runtime_reasoning_effort: effort } : {}),
    ...(temperature !== undefined ? { runtime_temperature: temperature } : {}),
  };
}

function normalizeRouteEffective(
  raw: unknown,
): TeamHubSystemModelRouteEffective | undefined {
  if (!isRecord(raw)) return undefined;
  const computerId = optionalTrimmedString(raw.computer_id) ?? "";
  const computerName = optionalTrimmedString(raw.computer_name);
  const runtimeType = optionalTrimmedString(raw.local_runtime_type) ?? "";
  const runtimeModel = optionalTrimmedString(raw.runtime_model);
  const effort = normalizeReasoningEffort(raw.runtime_reasoning_effort);
  const temperature = normalizeTemperatureField(raw.runtime_temperature);
  const source = optionalTrimmedString(raw.source) ?? "another_me";
  const fallbackReason = optionalTrimmedString(raw.fallback_reason);
  return {
    computer_id: computerId,
    ...(computerName !== undefined ? { computer_name: computerName } : {}),
    local_runtime_type: runtimeType as TeamHubLocalRuntimeType,
    ...(runtimeModel !== undefined ? { runtime_model: runtimeModel } : {}),
    ...(effort !== undefined ? { runtime_reasoning_effort: effort } : {}),
    ...(temperature !== undefined ? { runtime_temperature: temperature } : {}),
    source: source as TeamHubSystemModelRouteEffective["source"],
    ...(fallbackReason !== undefined
      ? {
          fallback_reason:
            fallbackReason as TeamHubSystemModelRouteEffective["fallback_reason"],
        }
      : {}),
  };
}

function normalizeAnotherMeSummary(
  raw: unknown,
): TeamHubSystemModelRouteAnotherMeSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const agentActorId = optionalTrimmedString(raw.agent_actor_id);
  const computerId = optionalTrimmedString(raw.computer_id) ?? "";
  const computerName = optionalTrimmedString(raw.computer_name);
  const runtimeType = optionalTrimmedString(raw.local_runtime_type) ?? "";
  const runtimeModel = optionalTrimmedString(raw.runtime_model);
  const effort = normalizeReasoningEffort(raw.runtime_reasoning_effort);
  return {
    ...(agentActorId !== undefined ? { agent_actor_id: agentActorId } : {}),
    computer_id: computerId,
    ...(computerName !== undefined ? { computer_name: computerName } : {}),
    local_runtime_type: runtimeType as TeamHubLocalRuntimeType,
    ...(runtimeModel !== undefined ? { runtime_model: runtimeModel } : {}),
    ...(effort !== undefined ? { runtime_reasoning_effort: effort } : {}),
  };
}

function isRouteObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function validRouteTarget(target: TeamHubSystemModelRouteOverride): boolean {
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

function confirmsRouteTarget(
  { configured, effective, mode }: TeamHubSystemModelRouteItem,
  input: TeamHubUpdateSystemModelRouteRequest,
): boolean {
  if (
    effective !== undefined &&
    (!validRouteTarget(effective) ||
      !Object.hasOwn(effective, "source") ||
      (effective.computer_name !== undefined &&
        typeof effective.computer_name !== "string") ||
      (effective.fallback_reason !== undefined &&
        effective.fallback_reason !== "computer_missing" &&
        effective.fallback_reason !== "computer_removed"))
  ) {
    return false;
  }
  if (mode === "follow_another_me") {
    return (
      configured === undefined &&
      (!effective || effective.source === "another_me")
    );
  }
  // TeamHub always echoes the saved override. If the Computer disappeared,
  // the effective target can be absent or inherited from Another Me.
  if (
    mode !== "custom" ||
    !configured ||
    !validRouteTarget(configured) ||
    configured.computer_id !== input.computer_id?.trim() ||
    configured.local_runtime_type !== input.local_runtime_type ||
    (configured.runtime_model ?? "") !== (input.runtime_model?.trim() ?? "") ||
    (configured.runtime_temperature ?? null) !==
      (input.runtime_temperature == null
        ? null
        : Math.round(input.runtime_temperature * 100) / 100)
  ) {
    return false;
  }
  return (
    !effective ||
    effective.source === "another_me_fallback" ||
    (effective.source === "custom" &&
      effective.computer_id === configured.computer_id &&
      effective.local_runtime_type === configured.local_runtime_type &&
      effective.runtime_model === configured.runtime_model)
  );
}

// Validate before the tolerant list normalizer can default missing fields.
export function confirmSystemModelRoute(
  item: TeamHubSystemModelRouteItem,
  workloadKind: TeamHubSystemWorkloadKind,
  input: TeamHubUpdateSystemModelRouteRequest,
): TeamHubSystemModelRouteItem {
  if (
    !isRouteObject(item) ||
    !Object.hasOwn(item, "workload_kind") ||
    !optionalTrimmedString(item.workload_kind) ||
    item.workload_kind !== workloadKind ||
    !Object.hasOwn(item, "mode") ||
    item.mode !== input.mode ||
    (item.updated_at !== undefined && typeof item.updated_at !== "string") ||
    !confirmsRouteTarget(item, input)
  ) {
    throw new TeamHubError({
      code: "INVALID_SYSTEM_MODEL_ROUTE_RESPONSE",
      message: translate(teamHubErrorMessages.internal),
      status: 502,
    });
  }
  return item;
}

function normalizeSystemModelRouteItem(
  raw: unknown,
): TeamHubSystemModelRouteItem | undefined {
  if (!isRecord(raw)) return undefined;
  const workloadKind = optionalTrimmedString(raw.workload_kind);
  if (!workloadKind) return undefined;
  const mode: TeamHubSystemModelRouteItem["mode"] =
    raw.mode === "custom" ? "custom" : "follow_another_me";
  const configured = normalizeRouteOverride(raw.configured);
  const effective = normalizeRouteEffective(raw.effective);
  const updatedAt = optionalTrimmedString(raw.updated_at);
  return {
    ...(configured !== undefined ? { configured } : {}),
    ...(effective !== undefined ? { effective } : {}),
    mode,
    ...(updatedAt !== undefined ? { updated_at: updatedAt } : {}),
    workload_kind: workloadKind as TeamHubSystemWorkloadKind,
  };
}

export function normalizeSystemModelRouteList(
  raw: unknown,
): TeamHubSystemModelRouteList {
  if (!isRecord(raw)) {
    return { items: [] };
  }
  const anotherMe = normalizeAnotherMeSummary(raw.another_me);
  const items: TeamHubSystemModelRouteItem[] = [];
  if (Array.isArray(raw.items)) {
    for (const entry of raw.items) {
      const normalized = normalizeSystemModelRouteItem(entry);
      if (normalized) items.push(normalized);
    }
  }
  return {
    ...(anotherMe !== undefined ? { another_me: anotherMe } : {}),
    items,
  };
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
  for (const rawKind of response.updated_workloads) {
    const kind = optionalTrimmedString(rawKind);
    if (!kind) return false;
    if (requestedWorkloads && !requestedWorkloads.has(kind)) {
      return false;
    }
    const item = routeByKind.get(kind);
    if (!item || item.mode !== expectedMode) {
      return false;
    }
  }
  return true;
}

// Validate before the tolerant normalizer can fabricate missing fields on a
// malformed 200 OK body (such as `{}` or `null`). Guaranteed idempotent:
// confirming an already-confirmed response succeeds with identical output.
export function confirmSystemModelRoutePreset(
  response: TeamHubApplySystemModelRoutePresetResponse,
  input: TeamHubApplySystemModelRoutePresetRequest,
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
  return normalizeSystemModelRoutePresetResponse(response);
}

export function normalizeSystemModelRoutePresetResponse(
  raw: TeamHubApplySystemModelRoutePresetResponse,
): TeamHubApplySystemModelRoutePresetResponse {
  if (!isRecord(raw)) return raw;
  const updatedWorkloads = Array.isArray(raw.updated_workloads)
    ? raw.updated_workloads
        .map((kind) => optionalTrimmedString(kind))
        .filter((kind): kind is TeamHubSystemWorkloadKind => kind !== undefined)
    : [];
  return {
    ...raw,
    routes: normalizeSystemModelRouteList(raw.routes),
    updated_workloads: updatedWorkloads,
  };
}

export function createTeamHubAgentClient(api: TeamHubApi): TeamHubAgentClient {
  return {
    listTenantLocalComputers: async (tenantId, options) => {
      const page = await teamHubData(
        api.GET("/v0/tenants/{tenantId}/local-computers", {
          params: { path: { tenantId } },
          ...(options?.signal ? { signal: options.signal } : {}),
        }),
      );
      return {
        ...page,
        items: normalizeComputerTargets(page?.items).map((computer) => ({
          ...computer,
          daemon_version: optionalString(computer.daemon_version),
          recommended_version: optionalString(computer.recommended_version),
          last_seen_at: optionalString(computer.last_seen_at),
          platform: optionalString(computer.platform),
          workspace_grants: Array.isArray(computer.workspace_grants)
            ? computer.workspace_grants.filter(
                (grant): grant is NonNullable<typeof grant> =>
                  Boolean(grant) && typeof grant === "object",
              )
            : [],
          runtimes: normalizeLocalComputerRuntimes(computer.runtimes),
        })),
      };
    },
    listSystemModelRoutes: async (tenantId) =>
      normalizeSystemModelRouteList(
        await teamHubData(
          api.GET("/v0/tenants/{tenantId}/system-model-routes", {
            params: { path: { tenantId } },
          }),
        ),
      ),
    putSystemModelRoute: async (tenantId, workloadKind, input) => {
      const updated = await teamHubData(
        api.PUT("/v0/tenants/{tenantId}/system-model-routes/{workloadKind}", {
          body: input,
          params: { path: { tenantId, workloadKind } },
        }),
      );
      return confirmSystemModelRoute(updated, workloadKind, input);
    },
    applySystemModelRoutePreset: async (tenantId, input) => {
      const response = await teamHubData(
        api.POST("/v0/tenants/{tenantId}/system-model-routes/preset", {
          body: input,
          params: { path: { tenantId } },
        }),
      );
      return confirmSystemModelRoutePreset(response, input);
    },
  };
}
