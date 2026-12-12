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
    queryFn: ({ signal }) =>
      teamHubData(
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
      ),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}
