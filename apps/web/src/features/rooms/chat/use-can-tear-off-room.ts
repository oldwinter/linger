import { skipToken, useQuery } from "@tanstack/react-query";

import { useExperimentalFeature } from "@/features/labs/use-labs";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubRoomPage,
  TeamHubSideChatList,
} from "@/features/teamhub/teamhub-types";

import { roomQueryKey, tenantRoomsQueryKey } from "../bootstrap-queries";
import {
  tenantSideChatsQueryKey,
  tenantSideChatsQueryOptions,
} from "../side-chat/side-chat-queries";

export function useCanTearOffMessage(
  tenantId: string,
  roomId: string,
): boolean {
  const tearOffEnabled = useExperimentalFeature("tear-off-pinned-cards");
  const { data: room } = useQuery<TeamHubRoom>({
    queryFn: skipToken,
    queryKey: roomQueryKey(tenantId, roomId),
  });
  const { data: roomsPage } = useQuery<TeamHubRoomPage>({
    queryFn: skipToken,
    queryKey: tenantRoomsQueryKey(tenantId),
  });
  const runtime = useOptionalTeamHubRuntime();
  const { data: sideChats } = useQuery<TeamHubSideChatList>({
    // An invalidation after cleanup must still use the live sidebar query.
    enabled: false,
    queryFn: runtime
      ? tenantSideChatsQueryOptions(runtime.client, tenantId).queryFn
      : skipToken,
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

  if (!tearOffEnabled) {
    return false;
  }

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
