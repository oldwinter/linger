import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import {
  activityTimestamp,
  BUILTIN_SECTION_IDS,
  type SidebarSection,
} from "../sidebar-organization/sidebar-organization";
import type { ParentSideChatRollup } from "../side-chat/sidebar-side-chats";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import {
  BUILTIN_VISIBILITY_SECTION_IDS,
  type BuiltinVisibilitySectionId,
} from "./sidebar-stream-storage";

export type StatusStreamBucketId = "needs-attention" | "in-progress" | "done";

export interface StatusStreamBucket {
  readonly id: StatusStreamBucketId;
  readonly hasFailed: boolean;
  readonly rooms: readonly TeamHubRoomListItem[];
}

export interface PartitionRoomsByStatusInput {
  readonly activeActivityRoomIds: ReadonlySet<string>;
  readonly extraUnreadByRoomId?: ReadonlyMap<string, number>;
  readonly failedRoomIds: ReadonlySet<string>;
  readonly failedRoomsByRoomId?: ReadonlyMap<string, TenantFailedRoomRun>;
  readonly latestActivityByRoomId?: ReadonlyMap<string, number>;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly runningRoomIds: ReadonlySet<string>;
  readonly runningTasksByRoom: ReadonlyMap<
    string,
    readonly TenantRunningTask[]
  >;
  readonly sideChatRollupByParentId?: ReadonlyMap<string, ParentSideChatRollup>;
}

function effectiveActivityMs(
  room: TeamHubRoomListItem,
  latestActivityByRoomId?: ReadonlyMap<string, number>,
): number {
  const base = activityTimestamp(room);
  const rolledUp = latestActivityByRoomId?.get(room.id) ?? 0;
  return rolledUp > base ? rolledUp : base;
}

function isRoomArchived(room: TeamHubRoomListItem): boolean {
  return Boolean(room.archived_at || room.direct_peer_archived);
}

function roomHasFailed(
  room: TeamHubRoomListItem,
  failedRoomIds: ReadonlySet<string>,
  failedRoomsByRoomId?: ReadonlyMap<string, TenantFailedRoomRun>,
  sideChatRollupByParentId?: ReadonlyMap<string, ParentSideChatRollup>,
): boolean {
  return (
    failedRoomIds.has(room.id) ||
    Boolean(failedRoomsByRoomId?.has(room.id)) ||
    Boolean(sideChatRollupByParentId?.get(room.id)?.hasFailedChild)
  );
}

function roomHasWaitingApproval(
  roomId: string,
  runningTasksByRoom: ReadonlyMap<string, readonly TenantRunningTask[]>,
): boolean {
  const tasks = runningTasksByRoom.get(roomId);
  return Boolean(tasks?.some((task) => task.status === "waiting_for_approval"));
}

function roomUnreadTotal(
  room: TeamHubRoomListItem,
  extraUnreadByRoomId?: ReadonlyMap<string, number>,
): number {
  return (
    Math.max(room.unread_message_count, room.unread_mention_count) +
    (extraUnreadByRoomId?.get(room.id) ?? 0)
  );
}

function roomIsRunning(
  room: TeamHubRoomListItem,
  activeActivityRoomIds: ReadonlySet<string>,
  runningRoomIds: ReadonlySet<string>,
  runningTasksByRoom: ReadonlyMap<string, readonly TenantRunningTask[]>,
): boolean {
  if (isRoomArchived(room)) return false;
  return (
    activeActivityRoomIds.has(room.id) ||
    runningRoomIds.has(room.id) ||
    (runningTasksByRoom.get(room.id)?.length ?? 0) > 0
  );
}

/**
 * Partitions conversations into 3 strictly disjoint status buckets in strict
 * priority order:
 *   1. needs-attention (failed, waiting approval, unread/mentions)
 *   2. in-progress (active/running tasks or streaming runs)
 *   3. done (idle / completed / recently archived)
 *
 * Invariant: every room ID appears in AT MOST ONE bucket.
 */
export function partitionRoomsByStatus({
  activeActivityRoomIds,
  extraUnreadByRoomId,
  failedRoomIds,
  failedRoomsByRoomId,
  latestActivityByRoomId,
  rooms,
  runningRoomIds,
  runningTasksByRoom,
  sideChatRollupByParentId,
}: PartitionRoomsByStatusInput): readonly StatusStreamBucket[] {
  const seenRoomIds = new Set<string>();
  const needsAttention: TeamHubRoomListItem[] = [];
  const inProgress: TeamHubRoomListItem[] = [];
  const done: TeamHubRoomListItem[] = [];
  let needsAttentionHasFailed = false;

  for (const room of rooms) {
    if (!room?.id || seenRoomIds.has(room.id)) continue;
    seenRoomIds.add(room.id);

    if (isRoomArchived(room)) {
      done.push(room);
      continue;
    }

    const failed = roomHasFailed(
      room,
      failedRoomIds,
      failedRoomsByRoomId,
      sideChatRollupByParentId,
    );
    const waitingApproval = roomHasWaitingApproval(room.id, runningTasksByRoom);
    const unread = roomUnreadTotal(room, extraUnreadByRoomId);

    if (failed || waitingApproval || unread > 0) {
      if (failed) needsAttentionHasFailed = true;
      needsAttention.push(room);
      continue;
    }

    if (
      roomIsRunning(
        room,
        activeActivityRoomIds,
        runningRoomIds,
        runningTasksByRoom,
      )
    ) {
      inProgress.push(room);
      continue;
    }

    done.push(room);
  }

  needsAttention.sort((left, right) => {
    const leftUrgent =
      (roomHasFailed(
        left,
        failedRoomIds,
        failedRoomsByRoomId,
        sideChatRollupByParentId,
      )
        ? 2
        : 0) + (roomHasWaitingApproval(left.id, runningTasksByRoom) ? 1 : 0);
    const rightUrgent =
      (roomHasFailed(
        right,
        failedRoomIds,
        failedRoomsByRoomId,
        sideChatRollupByParentId,
      )
        ? 2
        : 0) + (roomHasWaitingApproval(right.id, runningTasksByRoom) ? 1 : 0);
    if (leftUrgent !== rightUrgent) return rightUrgent - leftUrgent;

    const leftMention = left.unread_mention_count > 0 ? 1 : 0;
    const rightMention = right.unread_mention_count > 0 ? 1 : 0;
    if (leftMention !== rightMention) return rightMention - leftMention;

    return (
      effectiveActivityMs(right, latestActivityByRoomId) -
        effectiveActivityMs(left, latestActivityByRoomId) ||
      left.id.localeCompare(right.id)
    );
  });

  inProgress.sort((left, right) => {
    const leftCount = runningTasksByRoom.get(left.id)?.length ?? 0;
    const rightCount = runningTasksByRoom.get(right.id)?.length ?? 0;
    if (leftCount !== rightCount) return rightCount - leftCount;
    return (
      effectiveActivityMs(right, latestActivityByRoomId) -
        effectiveActivityMs(left, latestActivityByRoomId) ||
      left.id.localeCompare(right.id)
    );
  });

  done.sort(
    (left, right) =>
      effectiveActivityMs(right, latestActivityByRoomId) -
        effectiveActivityMs(left, latestActivityByRoomId) ||
      left.id.localeCompare(right.id),
  );

  return [
    {
      hasFailed: needsAttentionHasFailed,
      id: "needs-attention",
      rooms: needsAttention,
    },
    {
      hasFailed: false,
      id: "in-progress",
      rooms: inProgress,
    },
    {
      hasFailed: false,
      id: "done",
      rooms: done,
    },
  ];
}

export interface SidebarSectionVisibilityResult {
  /** Sections that remain visible after applying user visibility toggles. */
  readonly visibleSections: readonly SidebarSection[];
  /**
   * Active conversation extracted when its owning section is hidden, guaranteeing
   * the currently open chat is NEVER hidden from the left sidebar.
   */
  readonly activeFallbackRooms: readonly TeamHubRoomListItem[];
  /** Whether the Snoozed line should be rendered. */
  readonly showSnoozed: boolean;
  /** Archived rooms that remain visible (all archived rooms, or only the active room when Archived is hidden). */
  readonly visibleArchivedRooms: readonly TeamHubRoomListItem[];
  /** Count of hidden sections that match known built-in or current custom sections. */
  readonly effectiveHiddenCount: number;
}

function isRoomActive(
  roomId: string,
  activeRoomId: string | undefined,
  effectiveActiveParentRoomId: string | undefined,
): boolean {
  return (
    (Boolean(activeRoomId) && roomId === activeRoomId) ||
    (Boolean(effectiveActiveParentRoomId) &&
      roomId === effectiveActiveParentRoomId)
  );
}

/**
 * Applies custom section visibility toggles to Default-mode sidebar sections,
 * Snoozed, and Archived sections while enforcing the hard invariant that the
 * currently open active conversation is NEVER hidden.
 */
export function applySidebarSectionVisibility({
  activeRoomId,
  archivedRooms,
  customSectionIds,
  effectiveActiveParentRoomId,
  hiddenSectionIds,
  sections,
}: {
  readonly activeRoomId?: string;
  readonly archivedRooms: readonly TeamHubRoomListItem[];
  readonly customSectionIds: readonly string[];
  readonly effectiveActiveParentRoomId?: string;
  readonly hiddenSectionIds: readonly string[];
  readonly sections: readonly SidebarSection[];
}): SidebarSectionVisibilityResult {
  const hiddenSet = new Set(hiddenSectionIds);
  const validSectionIds = new Set<string>([
    ...BUILTIN_VISIBILITY_SECTION_IDS,
    ...customSectionIds,
  ]);
  let effectiveHiddenCount = 0;
  for (const id of hiddenSet) {
    if (validSectionIds.has(id)) effectiveHiddenCount += 1;
  }

  const visibleSections: SidebarSection[] = [];
  const activeFallbackRooms: TeamHubRoomListItem[] = [];
  const fallbackSeen = new Set<string>();

  for (const section of sections) {
    if (section.kind === "all") {
      const kept: TeamHubRoomListItem[] = [];
      for (const room of section.rooms) {
        const bucketId: BuiltinVisibilitySectionId =
          room.kind === "direct"
            ? BUILTIN_SECTION_IDS.agents
            : BUILTIN_SECTION_IDS.groups;
        if (!hiddenSet.has(bucketId)) {
          kept.push(room);
        } else if (
          isRoomActive(room.id, activeRoomId, effectiveActiveParentRoomId) &&
          !fallbackSeen.has(room.id)
        ) {
          fallbackSeen.add(room.id);
          activeFallbackRooms.push(room);
        }
      }
      if (kept.length > 0) {
        visibleSections.push(
          kept.length === section.rooms.length
            ? section
            : { ...section, rooms: kept },
        );
      }
      continue;
    }

    if (!hiddenSet.has(section.id)) {
      visibleSections.push(section);
      continue;
    }

    for (const room of section.rooms) {
      if (
        isRoomActive(room.id, activeRoomId, effectiveActiveParentRoomId) &&
        !fallbackSeen.has(room.id)
      ) {
        fallbackSeen.add(room.id);
        activeFallbackRooms.push(room);
      }
    }
  }

  const showSnoozed = !hiddenSet.has("snoozed");
  const archivedHidden = hiddenSet.has("archived");
  const visibleArchivedRooms = archivedHidden
    ? archivedRooms.filter((room) =>
        isRoomActive(room.id, activeRoomId, effectiveActiveParentRoomId),
      )
    : archivedRooms;

  return {
    activeFallbackRooms,
    effectiveHiddenCount,
    showSnoozed,
    visibleArchivedRooms,
    visibleSections,
  };
}
