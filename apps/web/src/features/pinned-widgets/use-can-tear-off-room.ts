import { skipToken, useQuery } from "@tanstack/react-query";

import { useExperimentalFeature } from "@/features/labs/use-labs";
import {
  roomQueryKey,
  tenantRoomsQueryKey,
} from "@/features/rooms/bootstrap-queries";
import { messagePlainText } from "@/features/rooms/chat/message-plain-text";
import { tenantSideChatsQueryKey } from "@/features/rooms/side-chat/side-chat-queries";
import type {
  TeamHubRoom,
  TeamHubRoomPage,
  TeamHubSideChatList,
} from "@/features/teamhub/teamhub-types";

import { openTearOff } from "./tear-off";

/**
 * Matches TeamHub's briefing room eligibility for message-level Tear-Off
 * controls: hides Tear-Off in departed Rooms, `/btw` stealth Side Cabins,
 * and Work Item work rooms.
 */
export function useCanTearOffRoom(tenantId: string, roomId: string): boolean {
  const { data: room } = useQuery<TeamHubRoom>({
    queryFn: skipToken,
    queryKey: roomQueryKey(tenantId, roomId),
  });
  const { data: roomsPage } = useQuery<TeamHubRoomPage>({
    queryFn: skipToken,
    queryKey: tenantRoomsQueryKey(tenantId),
  });
  const { data: sideChats } = useQuery<TeamHubSideChatList>({
    queryFn: skipToken,
    queryKey: tenantSideChatsQueryKey(tenantId),
  });
  const roomsList = Array.isArray(roomsPage?.items)
    ? roomsPage.items
    : undefined;
  const listedRoom = roomsList?.find((candidate) => candidate.id === roomId);
  const sideChatSummary = Array.isArray(sideChats?.items)
    ? sideChats.items.find((candidate) => candidate.id === roomId)
    : undefined;
  const parentRoomId =
    room?.parent_room_id ??
    listedRoom?.parent_room_id ??
    room?.side_chat_of_room_id ??
    sideChatSummary?.side_chat_of_room_id;
  const { data: parentRoom } = useQuery<TeamHubRoom>({
    queryFn: skipToken,
    queryKey: roomQueryKey(tenantId, parentRoomId ?? "__none__"),
  });
  const listedParent = parentRoomId
    ? roomsList?.find((candidate) => candidate.id === parentRoomId)
    : undefined;

  if (
    room?.participation === "left" ||
    listedRoom?.participation === "left" ||
    parentRoom?.participation === "left" ||
    listedParent?.participation === "left"
  ) {
    return false;
  }

  if (
    room?.side_chat_kind === "btw" ||
    sideChatSummary?.side_chat_kind === "btw" ||
    Boolean(sideChatSummary?.bound_work_item_id)
  ) {
    return false;
  }

  if (roomsList !== undefined) {
    if (room?.side_chat_of_room_id || sideChatSummary) {
      if (!listedParent) return false;
    } else if (room?.kind === "thread" || listedRoom?.kind === "thread") {
      if (parentRoomId && !listedParent) return false;
    } else if (!listedRoom) {
      return false;
    }
  }

  return true;
}

export function useTearOffMessageAction({
  hasCardPayload,
  messageId,
  rawMessage,
  roomId,
  tenantId,
}: {
  hasCardPayload: boolean;
  messageId: string;
  rawMessage?: string;
  roomId: string;
  tenantId: string;
}): (() => void) | undefined {
  const tearOffEnabled = useExperimentalFeature("tear-off-pinned-cards");
  const canTearOffRoom = useCanTearOffRoom(tenantId, roomId);
  if (!tearOffEnabled || !canTearOffRoom || hasCardPayload || !rawMessage) {
    return undefined;
  }
  return () =>
    openTearOff({
      messageId,
      roomId,
      tenantId,
      text: messagePlainText(rawMessage),
    });
}
