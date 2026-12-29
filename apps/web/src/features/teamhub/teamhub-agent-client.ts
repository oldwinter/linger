import { teamHubData, type TeamHubApi } from "./teamhub-api";
import type {
  TeamHubApplySystemModelRoutePresetRequest,
  TeamHubApplySystemModelRoutePresetResponse,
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

export function createTeamHubAgentClient(api: TeamHubApi): TeamHubAgentClient {
  return {
    listTenantLocalComputers: async (tenantId, options) => {
      const page = await teamHubData(
        api.GET("/v0/tenants/{tenantId}/local-computers", {
          params: { path: { tenantId } },
          ...(options?.signal ? { signal: options.signal } : {}),
        }),
      );
      const items = Array.isArray(page?.items)
        ? page.items.filter(
            (entry): entry is NonNullable<typeof entry> =>
              Boolean(entry) && typeof entry === "object",
          )
        : [];
      return {
        ...page,
        items: items.map((computer) => ({
          ...computer,
          workspace_grants: Array.isArray(computer?.workspace_grants)
            ? computer.workspace_grants.filter(
                (grant): grant is NonNullable<typeof grant> =>
                  Boolean(grant) && typeof grant === "object",
              )
            : [],
          runtimes: (Array.isArray(computer?.runtimes)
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
