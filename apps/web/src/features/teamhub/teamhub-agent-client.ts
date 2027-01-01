import { isRecord } from "@linger/service-kit";

import { teamHubData, type TeamHubApi } from "./teamhub-api";
import type {
  TeamHubApplySystemModelRoutePresetRequest,
  TeamHubApplySystemModelRoutePresetResponse,
  TeamHubLocalComputer,
  TeamHubLocalComputerPage,
  TeamHubSystemModelRouteItem,
  TeamHubSystemModelRouteList,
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
          runtimes: (Array.isArray(computer.runtimes)
            ? computer.runtimes
            : []
          ).filter(
            (runtime): runtime is NonNullable<typeof runtime> =>
              Boolean(runtime) &&
              typeof runtime === "object" &&
              (runtime.type === "codex" ||
                runtime.type === "claude" ||
                runtime.type === "pi" ||
                runtime.type === "antigravity" ||
                runtime.type === "gemini" ||
                runtime.type === "cursor" ||
                runtime.type === "opencode" ||
                runtime.type === "hermes" ||
                runtime.type === "dsh" ||
                runtime.type === "acp"),
          ),
        })),
      };
    },
    listSystemModelRoutes: async (tenantId) => {
      const result = await teamHubData(
        api.GET("/v0/tenants/{tenantId}/system-model-routes", {
          params: { path: { tenantId } },
        }),
      );
      return {
        ...result,
        items: Array.isArray(result?.items)
          ? result.items.filter(
              (item): item is NonNullable<typeof item> =>
                Boolean(item) && typeof item === "object",
            )
          : [],
      };
    },
    putSystemModelRoute: async (tenantId, workloadKind, input) =>
      teamHubData(
        api.PUT("/v0/tenants/{tenantId}/system-model-routes/{workloadKind}", {
          body: input,
          params: { path: { tenantId, workloadKind } },
        }),
      ),
    applySystemModelRoutePreset: async (tenantId, input) =>
      teamHubData(
        api.POST("/v0/tenants/{tenantId}/system-model-routes/preset", {
          body: input,
          params: { path: { tenantId } },
        }),
      ),
  };
}
