import { type QueryClient, queryOptions } from "@tanstack/react-query";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

export function localComputersQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-computers"] as const;
}

export function invalidateLocalComputersQuery(
  queryClient: QueryClient,
  tenantId: string,
) {
  return queryClient.invalidateQueries({
    queryKey: localComputersQueryKey(tenantId),
  });
}

export function localComputersQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      client.listTenantLocalComputers(tenantId, { signal }),
    queryKey: localComputersQueryKey(tenantId),
    retry: false,
    staleTime: 2_000,
  });
}
