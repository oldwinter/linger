import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";

type Schemas = components["schemas"];
export type LocalDshSettingsView = Schemas["LocalDshSettingsView"];
export type LocalDshSettingsUpdateRequest =
  Schemas["LocalDshSettingsUpdateRequest"];

export const localDshSettingsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings";

export function localDshSettingsQueryKey(
  tenantId: string,
  computerId: string,
  connectionGen?: number,
) {
  return connectionGen === undefined
    ? (["teamhub", tenantId, "local-dsh-settings", computerId] as const)
    : ([
        "teamhub",
        tenantId,
        "local-dsh-settings",
        computerId,
        connectionGen,
      ] as const);
}

export function localDshSettingsQueryOptions(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  connectionGen?: number,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        api.GET(localDshSettingsPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localDshSettingsQueryKey(tenantId, computerId, connectionGen),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 10_000,
  });
}

export function setLocalComputerDshSettings(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  allowHostPlugins: boolean,
) {
  const body: LocalDshSettingsUpdateRequest = {
    allow_host_plugins: allowHostPlugins,
  };
  return teamHubData(
    api.PUT(localDshSettingsPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}
