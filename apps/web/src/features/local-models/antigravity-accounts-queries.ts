import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

type Schemas = components["schemas"];
export type AntigravityAccountSource = Schemas["AntigravityAccountSource"];
export type AntigravityStorageMode = Schemas["AntigravityStorageMode"];
export type AntigravityQuotaBucketName = Schemas["AntigravityQuotaBucketName"];
export type AntigravityQuotaWindow = Schemas["AntigravityQuotaWindow"];
export type AntigravityQuotaBucket = Schemas["AntigravityQuotaBucket"];
export type AntigravityNativeAccount = Schemas["AntigravityNativeAccount"];
export type AntigravityNativeCurrentAccount =
  Schemas["AntigravityNativeCurrentAccount"];
export type AntigravityNativeVaultView = Schemas["AntigravityNativeVaultView"];

const antigravityAccountsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts";

export function tenantAntigravityAccountsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "antigravity-accounts"] as const;
}

export function antigravityAccountsQueryKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "antigravity-accounts", computerId] as const;
}

export function antigravityAccountsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(antigravityAccountsPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: antigravityAccountsQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 30_000,
  });
}
