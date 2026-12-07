import { teamHubData, type TeamHubApi } from "./teamhub-api";
import type { TeamHubLocalComputerPage } from "./teamhub-types";

export interface TeamHubAgentClient {
  listTenantLocalComputers(tenantId: string): Promise<TeamHubLocalComputerPage>;
}

export function createTeamHubAgentClient(api: TeamHubApi): TeamHubAgentClient {
  return {
    listTenantLocalComputers: async (tenantId) => {
      const page = await teamHubData(
        api.GET("/v0/tenants/{tenantId}/local-computers", {
          params: { path: { tenantId } },
        }),
      );
      const items = Array.isArray(page?.items) ? page.items : [];
      return {
        ...page,
        items: items.map((computer) => ({
          ...computer,
          runtimes: (Array.isArray(computer?.runtimes)
            ? computer.runtimes
            : []
          ).filter(
            (runtime) =>
              runtime?.type === "codex" ||
              runtime?.type === "claude" ||
              runtime?.type === "pi" ||
              runtime?.type === "antigravity" ||
              runtime?.type === "gemini" ||
              runtime?.type === "cursor" ||
              runtime?.type === "opencode" ||
              runtime?.type === "hermes",
          ),
        })),
      };
    },
  };
}
