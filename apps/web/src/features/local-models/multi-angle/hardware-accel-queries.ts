import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { localModelsQueryKey } from "../local-models-queries";

type Schemas = components["schemas"];
export type LocalHardwareAccelView = Schemas["LocalHardwareAccelView"];
export type LocalHardwareAccelUpdateRequest =
  Schemas["LocalHardwareAccelUpdateRequest"];

export const localHardwareAccelPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/hardware-accel";

export function localHardwareAccelQueryKey(
  tenantId: string,
  computerId: string,
) {
  return [
    ...localModelsQueryKey(tenantId, computerId),
    "hardware-accel",
  ] as const;
}

export function localHardwareAccelMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-hardware-accel", computerId] as const;
}

export function localHardwareAccelQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localHardwareAccelPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localHardwareAccelQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 10_000,
  });
}

export function setLocalComputerHardwareAccel(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  enabled: boolean,
) {
  const body: LocalHardwareAccelUpdateRequest = { enabled };
  return teamHubData(
    client.api.PUT(localHardwareAccelPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}
