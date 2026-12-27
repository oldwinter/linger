import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

type Schemas = components["schemas"];

export type CuaBlockedAppMatchKind = Schemas["CuaBlockedAppMatchKind"];
export type CuaBlockedAppSource = Schemas["CuaBlockedAppSource"];
export type CuaBlockedAppUserSource = Schemas["CuaBlockedAppUserSource"];
export type CuaBlockedAppEntry = Schemas["CuaBlockedAppEntry"];
export type CuaBlockedAppInput = Schemas["CuaBlockedAppInput"];
export type LocalCuaBlockedAppsView = Schemas["LocalCuaBlockedAppsView"];
export type LocalCuaBlockedAppsUpdateRequest =
  Schemas["LocalCuaBlockedAppsUpdateRequest"];
export type RunningCuaApp = Schemas["RunningCuaApp"];
export type LocalCuaRunningAppsView = Schemas["LocalCuaRunningAppsView"];

export const localCuaBlockedAppsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps";

export const localCuaRunningAppsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps/running";

export function cuaBlockedAppsQueryKey(tenantId: string, computerId: string) {
  return [
    "teamhub",
    tenantId,
    "local-computer-cua-blocked-apps",
    computerId,
  ] as const;
}

export function cuaRunningAppsQueryKey(tenantId: string, computerId: string) {
  return [
    "teamhub",
    tenantId,
    "local-computer-cua-running-apps",
    computerId,
  ] as const;
}

export function cuaBlockedAppsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localCuaBlockedAppsPath, {
          params: { path: { tenantId, computerId } },
          signal,
        }),
      ),
    queryKey: cuaBlockedAppsQueryKey(tenantId, computerId),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 10_000,
  });
}

export function cuaRunningAppsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localCuaRunningAppsPath, {
          params: { path: { tenantId, computerId } },
          signal,
        }),
      ),
    queryKey: cuaRunningAppsQueryKey(tenantId, computerId),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 0,
  });
}

export function saveCuaBlockedApps(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  entries: readonly CuaBlockedAppInput[],
) {
  return teamHubData(
    client.api.PUT(localCuaBlockedAppsPath, {
      body: { entries: [...entries] },
      params: { path: { tenantId, computerId } },
    }),
  );
}
