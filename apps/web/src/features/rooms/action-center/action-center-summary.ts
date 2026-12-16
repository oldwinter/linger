import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouHerdrTerminalItem,
  TeamHubNeedsYouInbox,
  TeamHubNeedsYouTrackingItem,
  TeamHubNeedsYouWorkItemEntry,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import { normalizeNeedsYouInbox } from "./normalize-needs-you-inbox";

export type ActionCenterTab = "needs-you" | "waiting" | "running" | "snoozed";

export interface ActiveRoomEntry {
  room: TeamHubRoomListItem;
  roomRunning: boolean;
  threads: TeamHubRoomListItem[];
}

export interface AttentionThreadEntry {
  failed: boolean;
  failedRun?: TenantFailedRoomRun;
  mentions: number;
  room: TeamHubRoomListItem;
}

export interface AttentionRoomEntry {
  failed: boolean;
  failedRun?: TenantFailedRoomRun;
  mentions: number;
  room: TeamHubRoomListItem;
  threads: AttentionThreadEntry[];
}

export interface ActionCenterSummaryInput {
  failedRoomIds: readonly string[];
  failedRoomsByRoomId?: ReadonlyMap<string, TenantFailedRoomRun>;
  inbox: TeamHubNeedsYouInbox;
  rooms: readonly TeamHubRoomListItem[];
  runningRoomIds: readonly string[];
  runningTasks: readonly TenantRunningTask[];
}

export interface ActionCenterSummary {
  activeDecisions: TeamHubNeedsYouDecisionItem[];
  activeEntries: ActiveRoomEntry[];
  activeRunCount: number;
  activeTerminals: TeamHubNeedsYouHerdrTerminalItem[];
  activeTrackingItems: TeamHubNeedsYouTrackingItem[];
  activeWaitingItems: TeamHubNeedsYouWorkItemEntry[];
  attentionEntries: AttentionRoomEntry[];
  attentionItemCount: number;
  defaultTab: ActionCenterTab;
  needsYouCount: number;
  runningCount: number;
  runningTasks: readonly TenantRunningTask[];
  snoozedCount: number;
  snoozedDecisions: TeamHubNeedsYouDecisionItem[];
  snoozedTerminals: TeamHubNeedsYouHerdrTerminalItem[];
  snoozedTrackingItems: TeamHubNeedsYouTrackingItem[];
  snoozedWaitingItems: TeamHubNeedsYouWorkItemEntry[];
  waitingCount: number;
}

export function isRoomArchivedOrInactiveDirectPeer(
  room: TeamHubRoomListItem | undefined,
): boolean {
  if (!room) return false;
  return Boolean(
    room.archived_at ||
    room.direct_peer_archived ||
    (room.kind === "direct" && room.direct_peer_active === false),
  );
}

/**
 * Picks the first non-empty Action Center tab in priority order so opening the
 * drawer without an explicit target never lands on an empty tab while active
 * work exists elsewhere.
 */
export function resolveDefaultActionCenterTab(counts: {
  needsYouCount: number;
  runningCount: number;
  snoozedCount: number;
  waitingCount: number;
}): ActionCenterTab {
  if (counts.needsYouCount > 0) return "needs-you";
  if (counts.runningCount > 0) return "running";
  if (counts.waitingCount > 0) return "waiting";
  if (counts.snoozedCount > 0) return "snoozed";
  return "needs-you";
}

/**
 * Counts Action Center `needs-you` items outside the currently viewed Room so
 * shell chrome can de-noise urgent indicators for items already on screen
 * while preserving full visibility when the user is in another Room or page.
 */
export function countNeedsYouOutsideRoom(
  summary: ActionCenterSummary,
  activeRoomId: string | undefined,
): number {
  if (!activeRoomId) return summary.needsYouCount;

  let count = 0;
  for (const decision of summary.activeDecisions) {
    if (decision.room_id !== activeRoomId) count += 1;
  }
  for (const terminal of summary.activeTerminals) {
    if (terminal.room_id !== activeRoomId) count += 1;
  }
  count += summary.activeTrackingItems.length;
  for (const entry of summary.attentionEntries) {
    if (
      entry.room.id !== activeRoomId &&
      (entry.failed || entry.mentions > 0)
    ) {
      count += 1;
    }
    for (const child of entry.threads) {
      if (child.room.id !== activeRoomId) count += 1;
    }
  }
  return count;
}

/**
 * Computes the single source of truth for Action Center sections, tab counts,
 * and rail/sidebar urgency indicators.
 *
 * Deduplication guarantees:
 * - Rooms already represented by an unsnoozed decision or blocked terminal in
 *   the Needs You inbox do not double-count unread mentions in Needs attention.
 * - Rooms already represented by a running background task (`origin_room_id` or
 *   `assignee_room_id`) do not double-count as a separate active run entry.
 */
export function computeActionCenterSummary({
  failedRoomIds,
  failedRoomsByRoomId,
  inbox,
  rooms,
  runningRoomIds,
  runningTasks,
}: ActionCenterSummaryInput): ActionCenterSummary {
  const normalizedInbox = normalizeNeedsYouInbox(inbox);
  const activeDecisions = normalizedInbox.decisions.filter(
    (item) => !item.snoozed,
  );
  const activeTerminals = normalizedInbox.herdr_terminals.filter(
    (item) => !item.snoozed,
  );
  const activeWaitingItems = normalizedInbox.waiting_work_items.filter(
    (item) => !item.snoozed,
  );
  const dueTracking = normalizedInbox.due_tracking_items ?? [];
  const activeTrackingItems = dueTracking.filter((item) => !item.snoozed);
  const snoozedDecisions = normalizedInbox.decisions.filter(
    (item) => item.snoozed,
  );
  const snoozedTerminals = normalizedInbox.herdr_terminals.filter(
    (item) => item.snoozed,
  );
  const snoozedWaitingItems = normalizedInbox.waiting_work_items.filter(
    (item) => item.snoozed,
  );
  const snoozedTrackingItems = dueTracking.filter((item) => item.snoozed);

  const inboxRoomIds = new Set<string>();
  for (const decision of activeDecisions) {
    if (decision.room_id) inboxRoomIds.add(decision.room_id);
  }
  for (const terminal of activeTerminals) {
    if (terminal.room_id) inboxRoomIds.add(terminal.room_id);
  }

  const taskCoveredRoomIds = new Set<string>();
  for (const task of runningTasks) {
    if (task.origin_room_id) taskCoveredRoomIds.add(task.origin_room_id);
    if (task.assignee_room_id) taskCoveredRoomIds.add(task.assignee_room_id);
  }

  const archivedRoomIds = new Set<string>();
  for (const room of rooms) {
    if (isRoomArchivedOrInactiveDirectPeer(room)) archivedRoomIds.add(room.id);
  }
  const activeRooms = rooms.filter(
    (room) =>
      !isRoomArchivedOrInactiveDirectPeer(room) &&
      !(room.parent_room_id && archivedRoomIds.has(room.parent_room_id)),
  );
  const runningSet = new Set(runningRoomIds);
  const failedSet = new Set(failedRoomIds);
  const topLevelRooms = activeRooms.filter((room) => room.kind !== "thread");
  const topLevelById = new Map(
    topLevelRooms.map((room) => [room.id, room] as const),
  );
  const threadRooms = activeRooms.filter((room) => room.kind === "thread");

  const runningThreadsByParent = new Map<string, TeamHubRoomListItem[]>();
  const orphanRunningThreads: TeamHubRoomListItem[] = [];
  const attentionThreadsByParent = new Map<string, AttentionThreadEntry[]>();
  const orphanAttentionThreads: AttentionThreadEntry[] = [];

  for (const thread of threadRooms) {
    const parentId = thread.parent_room_id;
    const hasParent = Boolean(parentId && topLevelById.has(parentId));
    if (runningSet.has(thread.id) && !taskCoveredRoomIds.has(thread.id)) {
      if (hasParent && parentId) {
        const list = runningThreadsByParent.get(parentId) ?? [];
        list.push(thread);
        runningThreadsByParent.set(parentId, list);
      } else {
        orphanRunningThreads.push(thread);
      }
    }
    const failed = failedSet.has(thread.id);
    const failedRun = failed ? failedRoomsByRoomId?.get(thread.id) : undefined;
    const mentions = inboxRoomIds.has(thread.id)
      ? 0
      : thread.unread_mention_count;
    if (failed || mentions > 0) {
      const entry: AttentionThreadEntry = {
        failed,
        ...(failedRun ? { failedRun } : {}),
        mentions,
        room: thread,
      };
      if (hasParent && parentId) {
        const list = attentionThreadsByParent.get(parentId) ?? [];
        list.push(entry);
        attentionThreadsByParent.set(parentId, list);
      } else {
        orphanAttentionThreads.push(entry);
      }
    }
  }

  const activeEntries: ActiveRoomEntry[] = [];
  let activeRunCount = 0;
  for (const room of topLevelRooms) {
    const roomRunning =
      runningSet.has(room.id) && !taskCoveredRoomIds.has(room.id);
    const childThreads = runningThreadsByParent.get(room.id) ?? [];
    if (roomRunning || childThreads.length > 0) {
      activeEntries.push({ room, roomRunning, threads: childThreads });
      activeRunCount += (roomRunning ? 1 : 0) + childThreads.length;
    }
  }
  for (const thread of orphanRunningThreads) {
    activeEntries.push({ room: thread, roomRunning: true, threads: [] });
    activeRunCount += 1;
  }

  const attentionEntries: AttentionRoomEntry[] = [];
  let attentionItemCount = 0;
  for (const room of topLevelRooms) {
    const failed = failedSet.has(room.id);
    const failedRun = failed ? failedRoomsByRoomId?.get(room.id) : undefined;
    const mentions = inboxRoomIds.has(room.id) ? 0 : room.unread_mention_count;
    const childThreads = attentionThreadsByParent.get(room.id) ?? [];
    if (failed || mentions > 0 || childThreads.length > 0) {
      attentionEntries.push({
        failed,
        ...(failedRun ? { failedRun } : {}),
        mentions,
        room,
        threads: childThreads,
      });
      attentionItemCount +=
        (failed || mentions > 0 ? 1 : 0) + childThreads.length;
    }
  }
  for (const threadEntry of orphanAttentionThreads) {
    attentionEntries.push({
      failed: threadEntry.failed,
      ...(threadEntry.failedRun ? { failedRun: threadEntry.failedRun } : {}),
      mentions: threadEntry.mentions,
      room: threadEntry.room,
      threads: [],
    });
    attentionItemCount += 1;
  }

  attentionEntries.sort((left, right) => {
    const leftFailed =
      left.failed || left.threads.some((child) => child.failed);
    const rightFailed =
      right.failed || right.threads.some((child) => child.failed);
    if (leftFailed !== rightFailed) return leftFailed ? -1 : 1;
    const leftMentions =
      left.mentions +
      left.threads.reduce((sum, child) => sum + child.mentions, 0);
    const rightMentions =
      right.mentions +
      right.threads.reduce((sum, child) => sum + child.mentions, 0);
    if (leftMentions !== rightMentions) {
      return rightMentions - leftMentions;
    }
    return (
      Date.parse(
        right.room.latest_message?.created_at ?? right.room.updated_at,
      ) -
      Date.parse(left.room.latest_message?.created_at ?? left.room.updated_at)
    );
  });

  const needsYouCount =
    activeDecisions.length +
    activeTerminals.length +
    activeTrackingItems.length +
    attentionItemCount;
  const waitingCount = activeWaitingItems.length;
  const runningCount = runningTasks.length + activeRunCount;
  const snoozedCount =
    snoozedDecisions.length +
    snoozedWaitingItems.length +
    snoozedTerminals.length +
    snoozedTrackingItems.length;

  return {
    activeDecisions,
    activeEntries,
    activeRunCount,
    activeTerminals,
    activeTrackingItems,
    activeWaitingItems,
    attentionEntries,
    attentionItemCount,
    defaultTab: resolveDefaultActionCenterTab({
      needsYouCount,
      runningCount,
      snoozedCount,
      waitingCount,
    }),
    needsYouCount,
    runningCount,
    runningTasks,
    snoozedCount,
    snoozedDecisions,
    snoozedTerminals,
    snoozedTrackingItems,
    snoozedWaitingItems,
    waitingCount,
  };
}
