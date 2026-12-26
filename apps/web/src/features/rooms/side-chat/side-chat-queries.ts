import { queryOptions, type QueryClient } from "@tanstack/react-query";

import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubSideChatCreateInput,
  TeamHubSideChatList,
  TeamHubSideChatRecapInput,
  TeamHubSideChatRecapResult,
  TeamHubSideChatSummary,
  TeamHubSideChatUpdateInput,
} from "@/features/teamhub/teamhub-types";

import { roomQueryKey, teamHubQueryRoot } from "../room-queries";

export type SideChatQueryKind = "standard" | "btw";

export function tenantSideChatsQueryKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "side-chats"] as const;
}

export function tenantSideChatsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions<TeamHubSideChatList>({
    queryKey: tenantSideChatsQueryKey(tenantId),
    queryFn: async ({ signal }) => {
      if (typeof client.api?.GET !== "function") {
        return { items: [] };
      }
      try {
        const result = await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/side-chats", {
            params: { path: { tenantId } },
            signal,
          }),
        );
        return {
          items: Array.isArray(result.items) ? result.items : [],
        };
      } catch (error) {
        // Older TeamHub servers do not expose the tenant-wide Side Chat index.
        if (error instanceof TeamHubError && error.status === 404) {
          return { items: [] };
        }
        throw error;
      }
    },
    staleTime: 5_000,
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
  });
}

export function roomSideChatsQueryRoot(tenantId: string, directRoomId: string) {
  return [
    ...teamHubQueryRoot,
    tenantId,
    "room",
    directRoomId,
    "side-chats",
  ] as const;
}

export function roomSideChatsQueryKey(
  tenantId: string,
  directRoomId: string,
  includeArchived = false,
  kind?: SideChatQueryKind,
) {
  return [
    ...roomSideChatsQueryRoot(tenantId, directRoomId),
    kind ? { includeArchived, kind } : { includeArchived },
  ] as const;
}

export function roomSideChatsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  directRoomId: string,
  includeArchived = false,
  kind?: SideChatQueryKind,
) {
  return queryOptions<TeamHubSideChatList>({
    queryKey: roomSideChatsQueryKey(
      tenantId,
      directRoomId,
      includeArchived,
      kind,
    ),
    queryFn: ({ signal }) =>
      fetchRoomSideChats(client, directRoomId, includeArchived, kind, signal),
    staleTime: 5_000,
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
  });
}

export function fetchRoomSideChats(
  client: TeamHubClient,
  directRoomId: string,
  includeArchived = false,
  kind?: SideChatQueryKind,
  signal?: AbortSignal,
) {
  const query =
    includeArchived || kind
      ? {
          ...(includeArchived ? { include_archived: true } : {}),
          ...(kind ? { kind } : {}),
        }
      : undefined;
  return teamHubData(
    client.api.GET("/v0/rooms/{roomId}/side-chats", {
      params: { path: { roomId: directRoomId }, query },
      signal,
    }),
  );
}

export async function deleteRoomSideChat(
  client: TeamHubClient,
  parentRoomId: string,
  sideChatId: string,
): Promise<void> {
  return teamHubDone(
    client.api.DELETE("/v0/rooms/{roomId}/side-chats/{sideChatId}", {
      params: { path: { roomId: parentRoomId, sideChatId } },
    }),
  );
}

export async function createRoomSideChat(
  client: TeamHubClient,
  directRoomId: string,
  input: TeamHubSideChatCreateInput = {},
): Promise<TeamHubSideChatSummary> {
  return teamHubData(
    client.api.POST("/v0/rooms/{roomId}/side-chats", {
      params: { path: { roomId: directRoomId } },
      body: input,
    }),
  );
}

export async function updateRoomSideChat(
  client: TeamHubClient,
  directRoomId: string,
  sideChatId: string,
  input: TeamHubSideChatUpdateInput,
): Promise<TeamHubSideChatSummary> {
  return teamHubData(
    client.api.PATCH("/v0/rooms/{roomId}/side-chats/{sideChatId}", {
      params: { path: { roomId: directRoomId, sideChatId } },
      body: input,
    }),
  );
}

export async function recapRoomSideChat(
  client: TeamHubClient,
  directRoomId: string,
  sideChatId: string,
  input: TeamHubSideChatRecapInput = {},
): Promise<TeamHubSideChatRecapResult> {
  return teamHubData(
    client.api.POST("/v0/rooms/{roomId}/side-chats/{sideChatId}/recap", {
      params: { path: { roomId: directRoomId, sideChatId } },
      body: input,
    }),
  );
}

export function invalidateRoomSideChats(
  queryClient: QueryClient,
  tenantId: string,
  directRoomId: string,
  sideChatId?: string,
) {
  void queryClient.invalidateQueries({
    queryKey: roomSideChatsQueryRoot(tenantId, directRoomId),
  });
  void queryClient.invalidateQueries({
    queryKey: tenantSideChatsQueryKey(tenantId),
  });
  if (sideChatId) {
    void queryClient.invalidateQueries({
      queryKey: roomQueryKey(tenantId, sideChatId),
    });
  }
}
