import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubTenantUsageSummary,
  TeamHubTenantUsageSummaryRange,
} from "@/features/teamhub/teamhub-types";

export interface TenantUsageSummaryFilters {
  readonly range?: TeamHubTenantUsageSummaryRange;
  readonly agentActorId?: string;
  readonly roomId?: string;
}

export function tenantUsageSummaryQueryKey(
  tenantId: string,
  filters: TenantUsageSummaryFilters = {},
) {
  return [
    "teamhub",
    tenantId,
    "usage-summary",
    filters.range ?? "7d",
    filters.agentActorId ?? "",
    filters.roomId ?? "",
  ] as const;
}

export function tenantUsageSummaryQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  filters: TenantUsageSummaryFilters = {},
) {
  const range: TeamHubTenantUsageSummaryRange = filters.range ?? "7d";
  return queryOptions<TeamHubTenantUsageSummary>({
    queryKey: tenantUsageSummaryQueryKey(tenantId, {
      ...filters,
      range,
    }),
    queryFn: async ({ signal }) => {
      const summary = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/usage-summary", {
          params: {
            path: { tenantId },
            query: {
              range,
              ...(filters.agentActorId
                ? { agent_actor_id: filters.agentActorId }
                : {}),
              ...(filters.roomId ? { room_id: filters.roomId } : {}),
            },
          },
          signal,
        }),
      );
      return {
        ...summary,
        daily: Array.isArray(summary?.daily) ? summary.daily : [],
        by_failure_code: Array.isArray(summary?.by_failure_code)
          ? summary.by_failure_code
          : [],
        by_agent: Array.isArray(summary?.by_agent) ? summary.by_agent : [],
        by_model: Array.isArray(summary?.by_model) ? summary.by_model : [],
        recent_runs: Array.isArray(summary?.recent_runs)
          ? summary.recent_runs
          : [],
      };
    },
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}
