import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

type Schemas = components["schemas"];
export type SubscriptionAccount = Schemas["SubscriptionAccount"];
export type SubscriptionAccountRuntime = Schemas["SubscriptionAccountRuntime"];
export type SubscriptionAccountStatus = Schemas["SubscriptionAccountStatus"];
export type SubscriptionAccountPoolSummary =
  Schemas["SubscriptionAccountPoolSummary"];
export type SubscriptionAccountPoolView =
  Schemas["SubscriptionAccountPoolView"];
export type SubscriptionAccountCreateRequest =
  Schemas["SubscriptionAccountCreateRequest"];
export type SubscriptionAccountUpdateRequest =
  Schemas["SubscriptionAccountUpdateRequest"];

const accountsCollectionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/subscription-accounts";
const accountItemPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/subscription-accounts/{accountId}";
const accountResetCooldownPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/subscription-accounts/{accountId}/reset-cooldown";

export function subscriptionAccountsQueryKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "subscription-accounts", computerId] as const;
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
