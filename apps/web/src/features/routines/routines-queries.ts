import { queryOptions } from "@tanstack/react-query";

import { tenantRoutinesQueryKey } from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { collectTeamHubCursorPages as collectCursorPages } from "@/features/teamhub/teamhub-cursor-pages";

export function tenantRoutinesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: () =>
      collectCursorPages(
        async (page) =>
          teamHubData(
            client.api.GET("/v0/tenants/{tenantId}/routines", {
              params: { path: { tenantId }, query: page },
            }),
          ),
        { pageSize: 100 },
      ),
    queryKey: tenantRoutinesQueryKey(tenantId),
    staleTime: 5_000,
  });
}
