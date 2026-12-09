import { queryOptions, type QueryClient } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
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
) {
  return [
    ...roomSideChatsQueryRoot(tenantId, directRoomId),
    { includeArchived },
  ] as const;
}

export function roomSideChatsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  directRoomId: string,
  includeArchived = false,
) {
  return queryOptions<TeamHubSideChatList>({
    queryKey: roomSideChatsQueryKey(tenantId, directRoomId, includeArchived),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/rooms/{roomId}/side-chats", {
          params: {
            path: { roomId: directRoomId },
            query: includeArchived ? { include_archived: true } : undefined,
          },
          signal,
        }),
      ),
    staleTime: 5_000,
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
  });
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
