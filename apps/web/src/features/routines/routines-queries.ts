import { queryOptions } from "@tanstack/react-query";

import { tenantRoutinesQueryKey } from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { collectTeamHubCursorPages as collectCursorPages } from "@/features/teamhub/teamhub-cursor-pages";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";

export function tenantRoutinesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: () =>
      collectCursorPages(
        async (page) => {
          const result = await teamHubData(
            client.api.GET("/v0/tenants/{tenantId}/routines", {
              params: { path: { tenantId }, query: page },
            }),
          );
          const items = Array.isArray(result?.items)
            ? result.items.filter(
                (routine): routine is TeamHubRoutine =>
                  Boolean(routine) && typeof routine === "object",
              )
            : [];
          return Array.isArray(result?.items) &&
            items.length === result.items.length
            ? result
            : { ...result, items };
        },
        { pageSize: 100 },
      ),
    queryKey: tenantRoutinesQueryKey(tenantId),
    staleTime: 5_000,
  });
}
