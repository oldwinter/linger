import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";

type Schemas = components["schemas"];
export type ModelSourceView = Schemas["ModelSourceView"];
export type ModelSourceStatus = Schemas["ModelSourceStatus"];
export type ModelSourceMode = Schemas["ModelSourceMode"];
export type ModelSourceRuntime = Schemas["ModelSourceRuntime"];
export type ModelSourceOnBusy = Schemas["ModelSourceOnBusy"];
export type ModelSourceAgentScope = Schemas["ModelSourceAgentScope"];
export type ModelSourceComputerAgent = Schemas["ModelSourceComputerAgent"];
export type ModelSourceAffectedAgent = Schemas["ModelSourceAffectedAgent"];
export type ModelSourcePendingRuntimeTarget =
  Schemas["ModelSourcePendingRuntimeTarget"];
export type ModelSourceSwitchRequest = Schemas["ModelSourceSwitchRequest"];
export type ByokInput = Schemas["ByokInput"];
export type ByokTestRequest = Schemas["ByokTestRequest"];
export type ByokEndpointInput = Schemas["ByokEndpointInput"];
export type ByokDetectedBackend = Schemas["ByokDetectedBackend"];
export type ByokModelState = Schemas["ByokModelState"];
export type ByokModel = Schemas["ByokModel"];
export type ByokModelList = Schemas["ByokModelList"];
export type ByokTestResult = Schemas["ByokTestResult"];

const modelSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
const modelSourceTestPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/test";
const modelSourceModelsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/models";

export function tenantModelSourceQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "model-source"] as const;
}

export function modelSourceQueryKey(tenantId: string, computerId: string) {
  return [...tenantModelSourceQueryKey(tenantId), computerId] as const;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asOptionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeModelSourceAgents(
  raw: unknown,
): ModelSourceComputerAgent[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelSourceComputerAgent[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) continue;
    const actorId = asOptionalTrimmed(item.actor_id) ?? `agent-${i}`;
    const name = asOptionalTrimmed(item.name) ?? actorId;
    const agentType: ModelSourceComputerAgent["agent_type"] =
      item.agent_type === "anotherme" ? "anotherme" : "general";
    const runtime =
      typeof item.runtime === "string"
        ? (item.runtime as ModelSourceComputerAgent["runtime"])
        : ("codex" as ModelSourceComputerAgent["runtime"]);
    const model = typeof item.model === "string" ? item.model : "";
    let pendingSwitch: ModelSourceComputerAgent["pending_switch"] | undefined;
    if (isPlainObject(item.pending_switch)) {
      const pRuntime = asOptionalTrimmed(item.pending_switch.runtime);
      const pModel = asOptionalTrimmed(item.pending_switch.model) ?? "";
      const pEffort = asOptionalTrimmed(item.pending_switch.reasoning_effort);
      if (pRuntime) {
        pendingSwitch = {
          model: pModel,
          ...(pEffort ? { reasoning_effort: pEffort } : {}),
          runtime: pRuntime as NonNullable<
            ModelSourceComputerAgent["pending_switch"]
          >["runtime"],
        };
      }
    }
    out.push({
      ...(item as unknown as ModelSourceComputerAgent),
      actor_id: actorId,
      agent_type: agentType,
      busy: item.busy === true,
      follows_another_me_runtime: item.follows_another_me_runtime === true,
      model,
      name,
      ...(pendingSwitch !== undefined
        ? { pending_switch: pendingSwitch }
        : { pending_switch: undefined }),
      runtime,
    });
  }
  return out;
}

type InventoryComputerRuntime =
  TeamHubLocalComputerPage["items"][number]["runtimes"][number];

export function normalizeComputerSubscriptionRuntimes(
  raw: unknown,
): InventoryComputerRuntime[] {
  if (!Array.isArray(raw)) return [];
  const out: InventoryComputerRuntime[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const type = asOptionalTrimmed(item.type);
    if (!type) continue;
    const rawModels = Array.isArray(item.models) ? item.models : [];
    const models: NonNullable<InventoryComputerRuntime["models"]> = [];
    for (const mdl of rawModels) {
      if (!isPlainObject(mdl)) continue;
      const id = asOptionalTrimmed(mdl.id);
      if (!id) continue;
      const label = asOptionalTrimmed(mdl.label) ?? id;
      const allowedEfforts = Array.isArray(mdl.allowed_reasoning_effort)
        ? mdl.allowed_reasoning_effort.filter(
            (e): e is string => typeof e === "string" && e.trim().length > 0,
          )
        : undefined;
      const defaultEffort = asOptionalTrimmed(mdl.default_reasoning_effort);
      models.push({
        ...(mdl as unknown as NonNullable<
          InventoryComputerRuntime["models"]
        >[number]),
        ...(allowedEfforts ? { allowed_reasoning_effort: allowedEfforts } : {}),
        ...(defaultEffort
          ? { default_reasoning_effort: defaultEffort }
          : { default_reasoning_effort: undefined }),
        id,
        is_default: mdl.is_default === true,
        label,
      });
    }
    const accountEmail = asOptionalTrimmed(item.account_email);
    const executableOverride = asOptionalTrimmed(item.executable_override);
    const version = asOptionalTrimmed(item.version);
    const status =
      typeof item.status === "string"
        ? (item.status as InventoryComputerRuntime["status"])
        : "not_installed";
    out.push({
      ...(item as unknown as InventoryComputerRuntime),
      ...(accountEmail
        ? { account_email: accountEmail }
        : { account_email: undefined }),
      ...(executableOverride
        ? { executable_override: executableOverride }
        : { executable_override: undefined }),
      models,
      status,
      type: type as InventoryComputerRuntime["type"],
      ...(version ? { version } : { version: undefined }),
    });
  }
  return out;
}

export function normalizeModelSourceView(
  view: ModelSourceView,
): ModelSourceView {
  if (!isPlainObject(view)) return view;
  const hasAgents = Array.isArray(view.agents);
  const status = isPlainObject(view.status)
    ? {
        ...view.status,
        ...(typeof view.status.reasoning_effort === "string"
          ? { reasoning_effort: view.status.reasoning_effort }
          : { reasoning_effort: undefined }),
        runtime_model:
          typeof view.status.runtime_model === "string"
            ? view.status.runtime_model
            : "",
      }
    : view.status;
  return {
    ...view,
    ...(hasAgents ? { agents: normalizeModelSourceAgents(view.agents) } : {}),
    status,
  };
}

/**
 * Where one Computer's Agents get their model. Reading it asks the Computer,
 * so it is not refetched on local-models hints, only on mount, reconnect,
 * computer changes, or after a switch.
 */
export function modelSourceQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: async ({ signal }) =>
      normalizeModelSourceView(
        await teamHubData(
          client.api.GET(modelSourcePath, {
            params: { path: { computerId, tenantId } },
            signal,
          }),
        ),
      ),
    queryKey: modelSourceQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 60_000,
  });
}

/** Switches the Computer, then moves its Agents; may take minutes. */
export function switchModelSource(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: ModelSourceSwitchRequest,
) {
  return teamHubData(
    client.api.POST(modelSourcePath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

/** Sends one request to a BYOK endpoint's address from the Computer, without saving it. */
export function testByokEndpoint(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: ByokTestRequest,
  signal?: AbortSignal,
) {
  return teamHubData(
    client.api.POST(modelSourceTestPath, {
      body,
      params: { path: { computerId, tenantId } },
      signal,
    }),
  );
}

/**
 * The models a BYOK endpoint lists at its base URL + path + /models, asked
 * from the Computer each time the owner asks for them.
 */
export function listByokModels(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: ByokEndpointInput,
  signal?: AbortSignal,
) {
  return teamHubData(
    client.api.POST(modelSourceModelsPath, {
      body,
      params: { path: { computerId, tenantId } },
      signal,
    }),
  );
}
