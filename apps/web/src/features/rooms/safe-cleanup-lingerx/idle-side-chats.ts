import type { TeamHubSideChatSummary } from "@/features/teamhub/teamhub-types";

export interface SideChatProtection {
  activeRoomId?: string;
  draftRoomIds: ReadonlySet<string>;
  failedRoomIds: ReadonlySet<string>;
  runningRoomIds: ReadonlySet<string>;
}

export function isIdleSideChat(
  item: TeamHubSideChatSummary,
  protection: SideChatProtection,
) {
  return (
    !item.archived_at &&
    !item.ephemeral &&
    item.side_chat_kind === "standard" &&
    item.id !== protection.activeRoomId &&
    item.run_state === "idle" &&
    !protection.runningRoomIds.has(item.id) &&
    item.unread_message_count === 0 &&
    !protection.failedRoomIds.has(item.id) &&
    !protection.draftRoomIds.has(item.id)
  );
}

export function activeStandardSideChats(
  items: readonly TeamHubSideChatSummary[],
  parentId: string,
) {
  return items.filter(
    (item) =>
      item.side_chat_of_room_id === parentId &&
      !item.archived_at &&
      !item.ephemeral &&
      item.side_chat_kind === "standard",
  );
}
