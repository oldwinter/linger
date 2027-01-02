import { queryOptions } from "@tanstack/react-query";

import { tenantRoutinesQueryKey } from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { collectTeamHubCursorPages as collectCursorPages } from "@/features/teamhub/teamhub-cursor-pages";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { isPlainRecord, nonEmptyString } from "@/lib/payload-records";

function normalizeRoutineListItem(raw: unknown): TeamHubRoutine | null {
  if (!isPlainRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  if (!id) return null;
  const name = nonEmptyString(raw.name) ?? id;
  return {
    ...raw,
    id,
    name,
  } as TeamHubRoutine;
}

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
          const rawItems = Array.isArray(result?.items) ? result.items : [];
          const items = rawItems.flatMap((routine) => {
            const normalized = normalizeRoutineListItem(routine);
            return normalized ? [normalized] : [];
          });
          return { ...result, items };
        },
        { pageSize: 100 },
      ),
    queryKey: tenantRoutinesQueryKey(tenantId),
    staleTime: 5_000,
  });
}
