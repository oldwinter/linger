import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

type Schemas = components["schemas"];
export type SubscriptionAccount = Schemas["SubscriptionAccount"];
export type SubscriptionAccountRuntime = Schemas["SubscriptionAccountRuntime"];
export type SubscriptionAccountStatus = Schemas["SubscriptionAccountStatus"];
export type SubscriptionAccountStorageMode =
  Schemas["SubscriptionAccountStorageMode"];
export type SubscriptionAccountPoolSummary =
  Schemas["SubscriptionAccountPoolSummary"];
export type SubscriptionAccountPoolView =
  Schemas["SubscriptionAccountPoolView"];
export type SubscriptionAccountCreateRequest =
  Schemas["SubscriptionAccountCreateRequest"];
export type SubscriptionAccountUpdateRequest =
  Schemas["SubscriptionAccountUpdateRequest"];
export type AntigravityNativeAccount = Schemas["AntigravityNativeAccount"];
export type AntigravityNativeCurrentAccount =
  Schemas["AntigravityNativeCurrentAccount"];
export type AntigravityNativeVaultView = Schemas["AntigravityNativeVaultView"];
export type AntigravityNativeSaveCurrentRequest =
  Schemas["AntigravityNativeSaveCurrentRequest"];
export type AntigravityNativeSelectRequest =
  Schemas["AntigravityNativeSelectRequest"];
export type AntigravityNativeReorderRequest =
  Schemas["AntigravityNativeReorderRequest"];
export type AntigravityNativeResetCooldownRequest =
  Schemas["AntigravityNativeResetCooldownRequest"];
export type AntigravityNativeUpdateRequest =
  Schemas["AntigravityNativeUpdateRequest"];

const accountsCollectionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/subscription-accounts";
const accountItemPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/subscription-accounts/{accountId}";
const accountResetCooldownPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/subscription-accounts/{accountId}/reset-cooldown";
const antigravityCollectionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts";
const antigravitySaveCurrentPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts/save-current";
const antigravitySelectPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts/select";
const antigravityReorderPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts/reorder";
const antigravityResetCooldownPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts/reset-cooldown";
const antigravityItemPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts/{accountId}";

export function subscriptionAccountsQueryKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "subscription-accounts", computerId] as const;
}

export function antigravityAccountsQueryKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "antigravity-accounts", computerId] as const;
}

export function subscriptionAccountsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(accountsCollectionPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: subscriptionAccountsQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 30_000,
  });
}

export function antigravityAccountsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(antigravityCollectionPath, {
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

export function createSubscriptionAccount(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: SubscriptionAccountCreateRequest,
) {
  return teamHubData(
    client.api.POST(accountsCollectionPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function updateSubscriptionAccount(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  accountId: string,
  body: SubscriptionAccountUpdateRequest,
) {
  return teamHubData(
    client.api.PATCH(accountItemPath, {
      body,
      params: { path: { accountId, computerId, tenantId } },
    }),
  );
}

export function deleteSubscriptionAccount(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  accountId: string,
) {
  return teamHubDone(
    client.api.DELETE(accountItemPath, {
      params: { path: { accountId, computerId, tenantId } },
    }),
  );
}

export function resetSubscriptionAccountCooldown(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  accountId: string,
) {
  return teamHubData(
    client.api.POST(accountResetCooldownPath, {
      params: { path: { accountId, computerId, tenantId } },
    }),
  );
}

export function saveCurrentAntigravityAccount(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body?: AntigravityNativeSaveCurrentRequest,
) {
  return teamHubData(
    client.api.POST(antigravitySaveCurrentPath, {
      ...(body ? { body } : {}),
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function selectAntigravityAccount(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: AntigravityNativeSelectRequest,
) {
  return teamHubData(
    client.api.POST(antigravitySelectPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function reorderAntigravityAccounts(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: AntigravityNativeReorderRequest,
) {
  return teamHubData(
    client.api.POST(antigravityReorderPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function resetAntigravityAccountCooldown(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: AntigravityNativeResetCooldownRequest,
) {
  return teamHubData(
    client.api.POST(antigravityResetCooldownPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function updateAntigravityAccount(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  accountId: string,
  body: AntigravityNativeUpdateRequest,
) {
  return teamHubData(
    client.api.PATCH(antigravityItemPath, {
      body,
      params: { path: { accountId, computerId, tenantId } },
    }),
  );
}

export function deleteAntigravityAccount(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  accountId: string,
) {
  return teamHubData(
    client.api.DELETE(antigravityItemPath, {
      params: { path: { accountId, computerId, tenantId } },
    }),
  );
}
