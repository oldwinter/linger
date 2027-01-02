import { isRecord } from "@linger/service-kit";
import {
  type QueryClient,
  queryOptions,
  replaceEqualDeep,
} from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { collectTeamHubCursorPages } from "@/features/teamhub/teamhub-cursor-pages";
import type {
  TeamHubDocument,
  TeamHubMessage,
  TeamHubMessagePinList,
  TeamHubRoom,
  TeamHubRoomContextTelemetryList,
  TeamHubRoomQueuedMessageList,
  TeamHubRoutine,
  TeamHubRunStatusList,
} from "@/features/teamhub/teamhub-types";

import {
  normalizeTeamHubMessage,
  requireScope,
  roomMessagesQueryKey,
  teamHubQueryRoot,
} from "./bootstrap-queries";
import { normalizeRoomContextTelemetryResponse } from "./context-telemetry-normalizer";

// Partial mutation responses and replayed events can predate negotiation.
// An explicit false still wins when a capability is disabled.
export function withRoomCapabilities(
  next: TeamHubRoom,
  current?: TeamHubRoom,
): TeamHubRoom {
  return {
    ...next,
    supports_membership_review:
      next.supports_membership_review ?? current?.supports_membership_review,
    supports_chat_sharing:
      next.supports_chat_sharing ?? current?.supports_chat_sharing,
  };
}

export {
  anotherMeQueryKey,
  anotherMeQueryOptions,
  clearTeamHubQueries,
  requireRoomScope,
  roomMembersQueryKey,
  roomMembersQueryOptions,
  roomMessagesInfiniteQueryOptions,
  roomMessagesQueryKey,
  roomQueriesKey,
  roomQueryKey,
  roomQueryOptions,
  teamHubIdentityQueryKey,
  teamHubIdentityQueryOptions,
  teamHubQueryRoot,
  teamHubSessionQueryKey,
  teamHubSessionQueryOptions,
  teamHubTenantQueryKey,
  teamHubTenantQueryOptions,
  teamHubTenantsQueryKey,
  teamHubTenantsQueryOptions,
  tenantAgentsQueryKey,
  tenantAgentsQueryOptions,
  tenantRoomsQueryKey,
  tenantRoomsQueryOptions,
} from "./bootstrap-queries";

export function isTenantTeamHubQuery(
  queryKey: readonly unknown[],
  tenantId: string,
): boolean {
  return (
    queryKey[0] === "teamhub" &&
    (queryKey[1] === tenantId || queryKey[2] === tenantId)
  );
}

export function tenantActorsQueryKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "actors"] as const;
}

export function tenantAgentAvailabilityQueryKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "agent-availability"] as const;
}

export function tenantRoomActivityQueryKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "room-activity"] as const;
}

export function tenantFilesQueryKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "home-files"] as const;
}

export function roomDocumentsQueryKey(tenantId: string, roomId: string) {
  return [...teamHubQueryRoot, tenantId, "room", roomId, "documents"] as const;
}

export function roomRoutinesQueryKey(tenantId: string, roomId: string) {
  return [...teamHubQueryRoot, tenantId, "room", roomId, "routines"] as const;
}

export function tenantRoutinesQueryKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "routines"] as const;
}

export function routineRunsQueryPrefix(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "routine-runs"] as const;
}

export function routineRunsQueryKey(tenantId: string, routineId: string) {
  return [...routineRunsQueryPrefix(tenantId), routineId] as const;
}

export async function invalidateRoutineQueries(
  queryClient: QueryClient,
  tenantId: string,
  roomId?: string,
  routineId?: string,
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: tenantRoutinesQueryKey(tenantId),
    }),
    roomId
      ? queryClient.invalidateQueries({
          queryKey: roomRoutinesQueryKey(tenantId, roomId),
        })
      : undefined,
    queryClient.invalidateQueries({
      queryKey: routineId
        ? routineRunsQueryKey(tenantId, routineId)
        : routineRunsQueryPrefix(tenantId),
    }),
  ]);
}

export function roomTeamMdQueryKey(tenantId: string, roomId: string) {
  return [...teamHubQueryRoot, tenantId, "room", roomId, "team-md"] as const;
}

export function roomBackgroundTasksQueryKey(tenantId: string, roomId: string) {
  return [...teamHubQueryRoot, tenantId, roomId, "background-tasks"] as const;
}

/** The recording whose quick notes a completion Message shows. */
export function captureQuickNotesQueryKey(captureId: string) {
  return [
    ...teamHubQueryRoot,
    "voice-capture",
    captureId,
    "quick-notes",
  ] as const;
}

export function roomRunStatusesQueryKey(tenantId: string, roomId: string) {
  return [
    ...teamHubQueryRoot,
    tenantId,
    "room",
    roomId,
    "run-statuses",
  ] as const;
}

export function roomQueuedMessagesQueryKey(tenantId: string, roomId: string) {
  return [
    ...teamHubQueryRoot,
    tenantId,
    "room",
    roomId,
    "queued-messages",
  ] as const;
}

export function roomContextTelemetryQueryKey(
  tenantId: string,
  roomId: string,
  sideChatId?: string,
) {
  return sideChatId
    ? ([
        ...teamHubQueryRoot,
        tenantId,
        "room",
        roomId,
        "context-telemetry",
        sideChatId,
      ] as const)
    : ([
        ...teamHubQueryRoot,
        tenantId,
        "room",
        roomId,
        "context-telemetry",
      ] as const);
}

export function roomContextTelemetryQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
  sideChatId?: string,
) {
  return queryOptions<TeamHubRoomContextTelemetryList>({
    queryKey: roomContextTelemetryQueryKey(tenantId, roomId, sideChatId),
    queryFn: async () => {
      const list = await teamHubData(
        client.api.GET("/v0/rooms/{roomId}/context-telemetry", {
          params: {
            path: { roomId },
            ...(sideChatId ? { query: { side_chat_id: sideChatId } } : {}),
          },
        }),
      );
      const expectedRoomId = sideChatId ?? roomId;
      return requireScope(
        isRecord(list) &&
          typeof list.room_id === "string" &&
          list.room_id === expectedRoomId,
        normalizeRoomContextTelemetryResponse(list, expectedRoomId),
      );
    },
    staleTime: 15_000,
    retry: false,
  });
}

export function roomRuntimePresentationEventsQueryKey(
  tenantId: string,
  roomId: string,
  runStatusId: string,
) {
  return [
    ...roomRunStatusesQueryKey(tenantId, roomId),
    runStatusId,
    "runtime-presentation-events",
  ] as const;
}

export function roomMessageRunStatusesQueryKey(
  tenantId: string,
  roomId: string,
  messageIds: readonly string[],
) {
  return [
    ...roomMessageRunStatusesQueryRoot(tenantId, roomId),
    "messages",
    ...messageIds,
  ] as const;
}

export function roomMessageRunStatusesQueryRoot(
  tenantId: string,
  roomId: string,
) {
  return [
    ...roomRunStatusesQueryKey(tenantId, roomId),
    "runtime-presentation-history",
  ] as const;
}

export function roomDocumentQueryKey(
  tenantId: string,
  roomId: string,
  documentId: string,
) {
  return [
    ...teamHubQueryRoot,
    tenantId,
    "room",
    roomId,
    "document",
    documentId,
  ] as const;
}

export function documentQueryKey(tenantId: string, documentId: string) {
  return [...teamHubQueryRoot, tenantId, "document", documentId] as const;
}

export function roomDocumentCommentThreadsQueryKey(
  tenantId: string,
  roomId: string,
  documentId: string,
) {
  return [
    ...roomDocumentQueryKey(tenantId, roomId, documentId),
    "comment-threads",
  ] as const;
}

export function tenantActorsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: () =>
      collectTeamHubCursorPages(async (page) => {
        const actors = await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/actors", {
            params: { path: { tenantId }, query: page },
          }),
        );
        const items = Array.isArray(actors?.items) ? actors.items : [];
        return requireScope(
          items.every((actor) => actor?.tenant_id === tenantId),
          items === actors.items ? actors : { ...actors, items },
        );
      }),
    queryKey: tenantActorsQueryKey(tenantId),
    staleTime: 30_000,
  });
}

export function tenantAgentAvailabilityQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: () =>
      collectTeamHubCursorPages((page) =>
        teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/agent-availability", {
            params: { path: { tenantId }, query: page },
          }),
        ),
      ),
    queryKey: tenantAgentAvailabilityQueryKey(tenantId),
    // Heartbeats are persisted observations. Poll only when Local Computers
    // are present so a lost lifecycle event cannot leave a stale Online label.
    refetchInterval: (query) =>
      Array.isArray(query.state.data?.items) &&
      query.state.data.items.some((item) => item?.local_runtime_status)
        ? 5_000
        : false,
    staleTime: 2_000,
  });
}

export function roomMessageQueryKey(
  tenantId: string,
  roomId: string,
  messageId: string,
) {
  return [...roomMessagesQueryKey(tenantId, roomId), messageId] as const;
}

export function roomPinsQueryKey(tenantId: string, roomId: string) {
  return [...teamHubQueryRoot, tenantId, "room", roomId, "pins"] as const;
}

export function roomPinsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
) {
  return queryOptions({
    queryFn: async () =>
      requireMessagePinListScope(
        await teamHubData(
          client.api.GET("/v0/rooms/{roomId}/pins", {
            params: { path: { roomId } },
          }),
        ),
        tenantId,
        roomId,
      ),
    queryKey: roomPinsQueryKey(tenantId, roomId),
    staleTime: 10_000,
  });
}
// A Room event can advance the card while a timeline or detail read is in flight.
function withLatestCard(
  message: TeamHubMessage,
  cached?: TeamHubMessage["card"],
) {
  return cached && (!message.card || message.card.version < cached.version)
    ? { ...message, card: cached }
    : message;
}

export async function readRoomMessage(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  roomId: string,
  messageId: string,
) {
  const message = normalizeTeamHubMessage(
    await teamHubData(
      client.api.GET("/v0/rooms/{roomId}/messages/{messageId}", {
        cache: "no-store",
        params: { path: { roomId, messageId } },
      }),
    ),
  );
  return requireScope(
    message.id === messageId &&
      message.room_id === roomId &&
      message.tenant_id === tenantId &&
      message.author.tenant_id === tenantId,
    message,
  );
}

export function roomMessageQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
  messageId: string,
) {
  return queryOptions({
    queryFn: () => readRoomMessage(client, tenantId, roomId, messageId),
    structuralSharing: (cached, incoming) =>
      replaceEqualDeep(
        cached,
        withLatestCard(
          incoming as TeamHubMessage,
          (cached as TeamHubMessage | undefined)?.card,
        ),
      ),
    queryKey: roomMessageQueryKey(tenantId, roomId, messageId),
    staleTime: 10_000,
  });
}

export function roomDocumentsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
) {
  return queryOptions({
    queryFn: () =>
      collectTeamHubCursorPages(
        async (page) =>
          requireDocumentPageScope(
            await teamHubData(
              client.api.GET("/v0/rooms/{roomId}/documents", {
                params: { path: { roomId }, query: page },
              }),
            ),
            tenantId,
            roomId,
          ),
        { pageSize: 100 },
      ),
    queryKey: roomDocumentsQueryKey(tenantId, roomId),
    staleTime: 10_000,
  });
}

export function roomRoutinesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
) {
  return queryOptions({
    queryFn: () =>
      collectTeamHubCursorPages(
        async (page) => {
          const result = await teamHubData(
            client.api.GET("/v0/rooms/{roomId}/routines", {
              params: { path: { roomId }, query: page },
            }),
          );
          const items = Array.isArray(result?.items)
            ? result.items.filter(
                (routine): routine is TeamHubRoutine =>
                  Boolean(routine) && typeof routine === "object",
              )
            : [];
          return Array.isArray(result?.items) &&
            items.length === result.items.length
            ? result
            : { ...result, items };
        },
        { pageSize: 100 },
      ),
    queryKey: roomRoutinesQueryKey(tenantId, roomId),
    staleTime: 5_000,
  });
}

/** The cached Room snapshot outlives the streams that published it. */
export interface RoomRunStatusCollection extends TeamHubRunStatusList {
  livePublishers?: number;
}

export function roomRunStatusesQueryOptions(
  client: Pick<TeamHubClient, "listRoomRunStatuses">,
  tenantId: string,
  roomId: string,
) {
  return queryOptions({
    queryFn: async (): Promise<RoomRunStatusCollection> =>
      requireRunStatusListScope(
        await client.listRoomRunStatuses(roomId),
        tenantId,
        roomId,
      ),
    queryKey: roomRunStatusesQueryKey(tenantId, roomId),
    staleTime: 1_000,
  });
}

export function roomQueuedMessagesQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  roomId: string,
) {
  return queryOptions({
    queryFn: async () =>
      requireQueuedMessageListScope(
        await teamHubData(
          client.api.GET("/v0/rooms/{roomId}/queued-messages", {
            params: { path: { roomId } },
          }),
        ),
        tenantId,
        roomId,
      ),
    queryKey: roomQueuedMessagesQueryKey(tenantId, roomId),
    staleTime: 500,
  });
}

export function roomMessageRunStatusesQueryOptions(
  client: Pick<TeamHubClient, "listRoomRuntimePresentationRuns">,
  tenantId: string,
  roomId: string,
  messageIds: readonly string[],
) {
  return queryOptions({
    queryFn: async () =>
      requireRunStatusListScope(
        await client.listRoomRuntimePresentationRuns(roomId, messageIds),
        tenantId,
        roomId,
      ),
    queryKey: roomMessageRunStatusesQueryKey(tenantId, roomId, messageIds),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function roomDocumentQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
  documentId: string,
) {
  return queryOptions({
    queryFn: async () =>
      requireDocumentScope(
        await teamHubData(
          client.api.GET("/v0/documents/{documentId}", {
            params: { path: { documentId } },
          }),
        ),
        tenantId,
        roomId,
        documentId,
      ),
    queryKey: roomDocumentQueryKey(tenantId, roomId, documentId),
    staleTime: 10_000,
  });
}

export function documentQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  documentId: string,
) {
  return queryOptions({
    queryFn: async () => {
      const document = await teamHubData(
        client.api.GET("/v0/documents/{documentId}", {
          params: { path: { documentId } },
        }),
      );
      return requireScope(
        document.id === documentId && document.tenant_id === tenantId,
        document,
      );
    },
    queryKey: documentQueryKey(tenantId, documentId),
    staleTime: 10_000,
  });
}

function requireRunStatusListScope(
  list: TeamHubRunStatusList,
  tenantId: string,
  roomId: string,
) {
  void tenantId;
  const items = Array.isArray(list?.items) ? list.items : [];
  return requireScope(
    items.every((runStatus) => runStatus?.room_id === roomId),
    items === list.items ? list : { ...list, items },
  );
}

function requireQueuedMessageListScope(
  list: TeamHubRoomQueuedMessageList,
  tenantId: string,
  roomId: string,
) {
  const items = Array.isArray(list?.items) ? list.items : [];
  return requireScope(
    items.every(
      (item) => item?.room_id === roomId && item.author?.tenant_id === tenantId,
    ),
    items === list.items ? list : { ...list, items },
  );
}

function requireMessagePinListScope(
  list: TeamHubMessagePinList,
  tenantId: string,
  roomId: string,
) {
  const rawItems = Array.isArray(list?.items) ? list.items : [];
  let changed = !Array.isArray(list?.items);
  const items = rawItems
    .filter((pin): pin is NonNullable<typeof pin> => Boolean(pin?.message))
    .map((pin) => {
      const normalized = normalizeTeamHubMessage(pin.message);
      if (normalized !== pin.message) {
        changed = true;
        return { ...pin, message: normalized };
      }
      return pin;
    });
  if (items.length !== rawItems.length) {
    changed = true;
  }
  return requireScope(
    items.every(
      (pin) =>
        pin.message.room_id === roomId &&
        pin.message.tenant_id === tenantId &&
        (!pin.message.author || pin.message.author.tenant_id === tenantId),
    ),
    changed ? { ...list, items } : list,
  );
}

function requireDocumentPageScope(
  page: {
    items: TeamHubDocument[];
    page: { has_more: boolean; next_cursor?: string };
  },
  tenantId: string,
  roomId: string,
) {
  const items = Array.isArray(page?.items) ? page.items : [];
  return requireScope(
    items.every(
      (document) =>
        document?.tenant_id === tenantId &&
        Array.isArray(document.from) &&
        document.from.some(
          (source) =>
            source?.binding_kind === "room" && source.context_id === roomId,
        ),
    ),
    items === page.items ? page : { ...page, items },
  );
}

function requireDocumentScope(
  document: TeamHubDocument,
  tenantId: string,
  roomId: string,
  documentId: string,
) {
  return requireScope(
    document.id === documentId &&
      document.tenant_id === tenantId &&
      Array.isArray(document.from) &&
      document.from.some(
        (source) =>
          source.binding_kind === "room" && source.context_id === roomId,
      ),
    document,
  );
}
