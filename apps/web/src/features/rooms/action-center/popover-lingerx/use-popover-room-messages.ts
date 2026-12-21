import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { formatTeamHubMentionToken } from "@/features/teamhub/teamhub-message-content";
import {
  type TeamHubCompositionAttachmentInput,
  useOptionalTeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessageDeliveryMode,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import { roomMessageSender } from "../../chat/room-message-sender";
import {
  roomMessagesQueryKey,
  tenantRoomActivityQueryKey,
  tenantRoomsQueryKey,
} from "../../room-queries";

const POPOVER_ROOM_MESSAGES_POLL_MS = 3_000;

export function popoverRoomMessagesQueryKey(
  tenantId: string,
  roomId: string,
  limit: number,
) {
  return [
    "teamhub",
    tenantId,
    "activity-popover-room-messages",
    roomId,
    limit,
  ] as const;
}

/**
 * Fetches recent messages for a Room displayed inside the Activity Popover and
 * listens to `/v0/events` signals (plus a 3s active fallback) so replies and
 * Assistant responses update live without flickering, even when viewing a Room
 * different from the background active chat.
 */
export function usePopoverRoomMessages({
  activeRoomId,
  aroundMessageId,
  enabled = true,
  limit = 20,
  roomId,
  tenantId,
  windowSize,
}: {
  readonly activeRoomId?: string;
  readonly aroundMessageId?: string;
  readonly enabled?: boolean;
  readonly limit?: number;
  readonly roomId?: string;
  readonly tenantId: string;
  readonly windowSize?: number;
}) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const canQuery = Boolean(
    enabled &&
    roomId &&
    tenantId &&
    runtime &&
    typeof runtime.client.api?.GET === "function",
  );
  const queryKey = useMemo(
    () => popoverRoomMessagesQueryKey(tenantId, roomId ?? "", limit),
    [limit, roomId, tenantId],
  );

  const query = useQuery({
    enabled: canQuery,
    queryFn: async ({ signal }) => {
      if (!runtime || !roomId) return [] as TeamHubMessage[];
      const page = await teamHubData(
        runtime.client.api.GET("/v0/rooms/{roomId}/messages", {
          params: {
            path: { roomId },
            query: { limit },
          },
          signal,
        }),
      );
      return Array.isArray(page?.items) ? page.items : [];
    },
    queryKey,
    refetchInterval:
      canQuery && roomId !== activeRoomId
        ? POPOVER_ROOM_MESSAGES_POLL_MS
        : canQuery
          ? POPOVER_ROOM_MESSAGES_POLL_MS * 2
          : false,
    refetchIntervalInBackground: false,
    retry: false,
    staleTime: 1_500,
  });

  const subscribeSignals = runtime?.events?.subscribeSignals;

  useEffect(() => {
    if (!canQuery || !subscribeSignals || !roomId) return;
    const stableQueryKey = popoverRoomMessagesQueryKey(tenantId, roomId, limit);
    return subscribeSignals((signal) => {
      const matchesRoom =
        signal.type === "stream.resync" ||
        (signal.type === "room.event" && signal.event.room_id === roomId) ||
        (signal.type === "room.resync" && signal.resync.room_id === roomId) ||
        (signal.type === "resource.invalidated" &&
          ((signal.hint.resource === "room" &&
            (!signal.hint.id || signal.hint.id === roomId)) ||
            (signal.hint.resource === "room-run-status" &&
              (!signal.hint.id || signal.hint.id === roomId))));
      if (!matchesRoom) return;
      void queryClient.invalidateQueries({
        queryKey: stableQueryKey,
        refetchType: "active",
      });
    });
  }, [canQuery, limit, queryClient, roomId, subscribeSignals, tenantId]);

  const messages = useMemo(() => {
    const raw = query.data ?? [];
    const sorted = [...raw].sort(
      (left, right) =>
        (left.room_seq ?? 0) - (right.room_seq ?? 0) ||
        Date.parse(left.created_at) - Date.parse(right.created_at),
    );
    if (!windowSize || sorted.length <= windowSize) {
      return sorted;
    }
    if (aroundMessageId) {
      const idx = sorted.findIndex((msg) => msg.id === aroundMessageId);
      if (idx >= 0) {
        const half = Math.floor(windowSize / 2);
        const start = Math.max(
          0,
          Math.min(sorted.length - windowSize, idx - half),
        );
        return sorted.slice(start, start + windowSize);
      }
    }
    return sorted.slice(-windowSize);
  }, [aroundMessageId, query.data, windowSize]);

  return {
    isFetching: query.isFetching,
    isPending: query.isPending,
    messages,
    refetch: query.refetch,
  };
}

/**
 * Formats an optional @mention prefix when replying into a shared/group chat so
 * the target Assistant is reliably awakened without duplicating an existing
 * handle or prefixing 1:1 direct chats.
 */
export function buildPopoverRoomReplyPayload({
  body,
  preferredAgent,
  room,
  workItemNumber,
  hasContextMessage,
}: {
  readonly body: string;
  readonly hasContextMessage?: boolean;
  readonly preferredAgent?: TeamHubActorRef;
  readonly room?: TeamHubRoomListItem;
  readonly workItemNumber?: number;
}): {
  readonly body: string;
  readonly mentions: TeamHubActorRef[];
} {
  let nextBody = body.trim();
  const mentions: TeamHubActorRef[] = [];

  if (
    workItemNumber !== undefined &&
    !hasContextMessage &&
    !nextBody.includes(`#${workItemNumber}`)
  ) {
    nextBody = `[#${workItemNumber}] ${nextBody}`;
  }

  const shouldMention =
    preferredAgent &&
    preferredAgent.kind === "agent" &&
    room &&
    room.kind !== "direct";

  if (shouldMention) {
    const token = formatTeamHubMentionToken(preferredAgent);
    mentions.push(preferredAgent);
    if (!nextBody.toLowerCase().includes(token.toLowerCase())) {
      nextBody = `${token} ${nextBody}`;
    }
  }

  return { body: nextBody, mentions };
}

export async function sendPopoverRoomMessage({
  attachments,
  body,
  client,
  contextMessageIds,
  deliveryMode,
  idempotencyKey,
  mentions,
  queryClient,
  roomId,
  tenantId,
}: {
  readonly attachments: TeamHubCompositionAttachmentInput[];
  readonly body: string;
  readonly client: Parameters<typeof roomMessageSender>[0];
  readonly contextMessageIds?: string[];
  readonly deliveryMode?: TeamHubMessageDeliveryMode;
  readonly idempotencyKey?: string;
  readonly mentions?: TeamHubActorRef[];
  readonly queryClient: ReturnType<typeof useQueryClient>;
  readonly roomId: string;
  readonly tenantId: string;
}): Promise<TeamHubMessage> {
  const sender = roomMessageSender(client);
  const { message } = await sender.createMessage({
    attachments,
    body,
    contextMessageIds: contextMessageIds?.length
      ? contextMessageIds
      : undefined,
    deliveryMode,
    idempotencyKey: idempotencyKey ?? createTeamHubIdempotencyKey(),
    mentions: mentions ?? [],
    roomId,
  });

  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: ["teamhub", tenantId, "activity-popover-room-messages", roomId],
    }),
    queryClient.invalidateQueries({
      queryKey: roomMessagesQueryKey(tenantId, roomId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantRoomsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantRoomActivityQueryKey(tenantId),
    }),
  ]);

  return message;
}
