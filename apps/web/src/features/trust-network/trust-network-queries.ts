import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

export type TrustNetworkStatusResponse =
  components["schemas"]["TrustNetworkStatusResponse"];
export type TrustInviteRecord = components["schemas"]["TrustInviteRecord"];
export type TrustInviteListResponse =
  components["schemas"]["TrustInviteListResponse"];
export type TrustPeerRecord = components["schemas"]["TrustPeerRecord"];
export type TrustPeerListResponse =
  components["schemas"]["TrustPeerListResponse"];
export type TrustExchangeRecord = components["schemas"]["TrustExchangeRecord"];
export type TrustExchangeListResponse =
  components["schemas"]["TrustExchangeListResponse"];
export type TrustGroupRecord = components["schemas"]["TrustGroupRecord"];
export type TrustGroupListResponse =
  components["schemas"]["TrustGroupListResponse"];
export type TrustGroupMessageRecord =
  components["schemas"]["TrustGroupMessageRecord"];
export type TrustGroupMessageListResponse =
  components["schemas"]["TrustGroupMessageListResponse"];
export type TrustSyncResponse = components["schemas"]["TrustSyncResponse"];

export type CreateTrustInviteRequest =
  components["schemas"]["CreateTrustInviteRequest"];
export type RedeemTrustInviteRequest =
  components["schemas"]["RedeemTrustInviteRequest"];
export type RespondTrustPeerConsentRequest =
  components["schemas"]["RespondTrustPeerConsentRequest"];
export type ProposeTrustScheduleRequest =
  components["schemas"]["ProposeTrustScheduleRequest"];
export type ProposeTrustFileTransferRequest =
  components["schemas"]["ProposeTrustFileTransferRequest"];
export type ProposeTrustTaskSyncRequest =
  components["schemas"]["ProposeTrustTaskSyncRequest"];
export type ApproveTrustExchangeRequest =
  components["schemas"]["ApproveTrustExchangeRequest"];
export type CreateTrustGroupRequest =
  components["schemas"]["CreateTrustGroupRequest"];
export type PostTrustGroupMessageRequest =
  components["schemas"]["PostTrustGroupMessageRequest"];

export const trustNetworkQueryKeys = {
  all: (tenantId: string) => ["trust-network", tenantId] as const,
  status: (tenantId: string) => ["trust-network", tenantId, "status"] as const,
  invites: (tenantId: string) =>
    ["trust-network", tenantId, "invites"] as const,
  peers: (tenantId: string) => ["trust-network", tenantId, "peers"] as const,
  exchanges: (tenantId: string) =>
    ["trust-network", tenantId, "exchanges"] as const,
  groups: (tenantId: string) => ["trust-network", tenantId, "groups"] as const,
  groupMessages: (tenantId: string, groupId: string) =>
    ["trust-network", tenantId, "groups", groupId, "messages"] as const,
};

function normalizeItemList<T extends object>(
  raw:
    | { readonly items?: readonly (T | null | undefined)[] | null }
    | null
    | undefined,
): T[] {
  return Array.isArray(raw?.items)
    ? raw.items.filter(
        (item): item is T => Boolean(item) && typeof item === "object",
      )
    : [];
}

function normalizeTrustStatus(
  raw: TrustNetworkStatusResponse | null | undefined,
): TrustNetworkStatusResponse {
  const identity =
    raw?.identity && typeof raw.identity === "object" ? raw.identity : null;
  return {
    ...(raw ?? {}),
    active_group_count: raw?.active_group_count ?? 0,
    active_peer_count: raw?.active_peer_count ?? 0,
    air_gapped: Boolean(raw?.air_gapped),
    identity: {
      ...(identity ?? {}),
      host_id: typeof identity?.host_id === "string" ? identity.host_id : "",
      safety_fingerprint:
        typeof identity?.safety_fingerprint === "string"
          ? identity.safety_fingerprint
          : "",
    },
    pending_approval_count: raw?.pending_approval_count ?? 0,
    pending_consent_count: raw?.pending_consent_count ?? 0,
    relay_url: typeof raw?.relay_url === "string" ? raw.relay_url : "",
  } as TrustNetworkStatusResponse;
}

export function trustStatusQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryKey: trustNetworkQueryKeys.status(tenantId),
    queryFn: async ({ signal }) =>
      normalizeTrustStatus(
        await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/trust-network/status", {
            params: { path: { tenantId } },
            signal,
          }),
        ),
      ),
  });
}

export function trustInvitesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryKey: trustNetworkQueryKeys.invites(tenantId),
    queryFn: async ({ signal }): Promise<TrustInviteListResponse> => {
      const raw = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/trust-network/invites", {
          params: { path: { tenantId } },
          signal,
        }),
      );
      return {
        ...(raw ?? {}),
        items: normalizeItemList<TrustInviteRecord>(raw),
      };
    },
  });
}

export function trustPeersQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  accountId?: string,
) {
  const key = trustNetworkQueryKeys.peers(tenantId);
  return queryOptions({
    queryKey: accountId ? ([...key, accountId] as const) : key,
    queryFn: async ({ signal }): Promise<TrustPeerListResponse> => {
      const raw = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/trust-network/peers", {
          params: { path: { tenantId } },
          signal,
        }),
      );
      return {
        ...(raw ?? {}),
        items: normalizeItemList<TrustPeerRecord>(raw),
      };
    },
  });
}

export function trustExchangesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  accountId?: string,
) {
  const key = trustNetworkQueryKeys.exchanges(tenantId);
  return queryOptions({
    queryKey: accountId ? ([...key, accountId] as const) : key,
    queryFn: async ({ signal }): Promise<TrustExchangeListResponse> => {
      const raw = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/trust-network/exchanges", {
          params: {
            path: { tenantId },
            query: accountId ? { status: "pending_owner_approval" } : undefined,
          },
          signal,
        }),
      );
      return {
        ...(raw ?? {}),
        items: normalizeItemList<TrustExchangeRecord>(raw).map((ex) => ({
          ...ex,
          payload_sha256:
            typeof ex.payload_sha256 === "string" ? ex.payload_sha256 : "",
        })),
      };
    },
  });
}

export function trustGroupsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryKey: trustNetworkQueryKeys.groups(tenantId),
    queryFn: async ({ signal }): Promise<TrustGroupListResponse> => {
      const raw = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/trust-network/groups", {
          params: { path: { tenantId } },
          signal,
        }),
      );
      return {
        ...(raw ?? {}),
        items: normalizeItemList<TrustGroupRecord>(raw),
      };
    },
  });
}

export function trustGroupMessagesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  groupId: string,
) {
  return queryOptions({
    queryKey: trustNetworkQueryKeys.groupMessages(tenantId, groupId),
    queryFn: async ({ signal }): Promise<TrustGroupMessageListResponse> => {
      const raw = await teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/trust-network/groups/{groupId}/messages",
          {
            params: { path: { tenantId, groupId } },
            signal,
          },
        ),
      );
      return {
        ...(raw ?? {}),
        items: normalizeItemList<TrustGroupMessageRecord>(raw),
      };
    },
  });
}

export function useTrustNetworkMutations(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  const invalidateAll = () =>
    queryClient.invalidateQueries({
      queryKey: trustNetworkQueryKeys.all(tenantId),
    });

  const createInvite = useMutation({
    mutationFn: (body: CreateTrustInviteRequest) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/trust-network/invites", {
          params: { path: { tenantId } },
          body,
        }),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const revokeInvite = useMutation({
    mutationFn: (inviteId: string) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/trust-network/invites/{inviteId}",
          {
            params: { path: { tenantId, inviteId } },
          },
        ),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const redeemInvite = useMutation({
    networkMode: "always",
    mutationFn: (body: RedeemTrustInviteRequest) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/trust-network/invites/redeem", {
          params: { path: { tenantId } },
          body,
        }),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const respondConsent = useMutation({
    mutationFn: ({
      peerId,
      body,
    }: {
      peerId: string;
      body: RespondTrustPeerConsentRequest;
    }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/trust-network/peers/{peerId}/consent",
          {
            params: { path: { tenantId, peerId } },
            body,
          },
        ),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const revokePeer = useMutation({
    mutationFn: (peerId: string) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/trust-network/peers/{peerId}/revoke",
          {
            params: { path: { tenantId, peerId } },
          },
        ),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const syncRelay = useMutation({
    mutationFn: () =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/trust-network/sync", {
          params: { path: { tenantId } },
        }),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const proposeSchedule = useMutation({
    mutationFn: (body: ProposeTrustScheduleRequest) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/trust-network/exchanges/schedule",
          {
            params: { path: { tenantId } },
            body,
          },
        ),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const proposeFile = useMutation({
    mutationFn: (body: ProposeTrustFileTransferRequest) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/trust-network/exchanges/file", {
          params: { path: { tenantId } },
          body,
        }),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const proposeTaskSync = useMutation({
    mutationFn: (body: ProposeTrustTaskSyncRequest) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/trust-network/exchanges/task-sync",
          {
            params: { path: { tenantId } },
            body,
          },
        ),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const approveExchange = useMutation({
    mutationFn: ({
      exchangeId,
      body,
    }: {
      exchangeId: string;
      body: ApproveTrustExchangeRequest;
    }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/trust-network/exchanges/{exchangeId}/approve",
          {
            params: { path: { tenantId, exchangeId } },
            body,
          },
        ),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const rejectExchange = useMutation({
    mutationFn: (exchangeId: string) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/trust-network/exchanges/{exchangeId}/reject",
          {
            params: { path: { tenantId, exchangeId } },
          },
        ),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const createGroup = useMutation({
    mutationFn: (body: CreateTrustGroupRequest) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/trust-network/groups", {
          params: { path: { tenantId } },
          body,
        }),
      ),
    onSuccess: () => void invalidateAll(),
  });

  const postGroupMessage = useMutation({
    mutationFn: ({
      groupId,
      body,
    }: {
      groupId: string;
      body: PostTrustGroupMessageRequest;
    }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/trust-network/groups/{groupId}/messages",
          {
            params: { path: { tenantId, groupId } },
            body,
          },
        ),
      ),
    onSuccess: (_data, vars) => {
      void queryClient.invalidateQueries({
        queryKey: trustNetworkQueryKeys.groupMessages(tenantId, vars.groupId),
      });
    },
  });

  const closeGroup = useMutation({
    mutationFn: (groupId: string) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/trust-network/groups/{groupId}/close",
          {
            params: { path: { tenantId, groupId } },
          },
        ),
      ),
    onSuccess: () => void invalidateAll(),
  });

  return {
    createInvite,
    revokeInvite,
    redeemInvite,
    respondConsent,
    revokePeer,
    syncRelay,
    proposeSchedule,
    proposeFile,
    proposeTaskSync,
    approveExchange,
    rejectExchange,
    createGroup,
    postGroupMessage,
    closeGroup,
  };
}
