import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouHerdrTerminalItem,
  TeamHubNeedsYouTrackingItem,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import { roomDisplayName } from "./action-center-room-avatar";
import { isRoomArchivedOrInactiveDirectPeer } from "./action-center-summary";
import type { LiveCenterModel } from "./live-center-model";
import type { ActivityPopoverTarget } from "./popover-lingerx/activity-popover-types";

export type UnreadNotificationKind =
  | "decision"
  | "question_card"
  | "blocked_terminal"
  | "waiting_approval_task"
  | "failed_run"
  | "due_tracking"
  | "fyi_room_unread";

export interface UnreadNotificationItem {
  readonly actionable: boolean;
  readonly decision?: TeamHubNeedsYouDecisionItem;
  readonly failedRun?: TenantFailedRoomRun;
  readonly id: string;
  readonly kind: UnreadNotificationKind;
  readonly mentionCount: number;
  readonly popoverTarget?: ActivityPopoverTarget;
  readonly preview?: string;
  readonly retainedRead: boolean;
  readonly room?: TeamHubRoomListItem;
  readonly roomId?: string;
  readonly runningTask?: TenantRunningTask;
  readonly terminal?: TeamHubNeedsYouHerdrTerminalItem;
  readonly threadId?: string;
  readonly timestampIso?: string;
  readonly timestampMs: number;
  readonly title: string;
  readonly trackingItem?: TeamHubNeedsYouTrackingItem;
  readonly unreadCount: number;
}

/**
 * Pure in-memory session state keeping one clicked FYI unread notification
 * anchored in place while the user reads it, without mutating backend schemas
 * or causing items below it to jump upward.
 */
export interface RetainedReadNotification {
  readonly id: string;
  readonly snapshot: UnreadNotificationItem;
}

export interface LiveCenterUnreadsModel {
  readonly actionableCount: number;
  readonly badgeCount: number;
  readonly fyiUnreadCount: number;
  readonly items: readonly UnreadNotificationItem[];
}

export interface SelectUnreadNotificationResult {
  readonly nextRetained: RetainedReadNotification | null;
  readonly shouldMarkRead: boolean;
}

function parseIsoMs(iso: string | null | undefined): number {
  if (typeof iso !== "string" || iso.trim().length === 0) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function previewText(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = markdownPlainText(raw).replace(/\s+/gu, " ").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function matchesSearchQuery(
  parts: readonly (string | null | undefined)[],
  query: string,
): boolean {
  if (!query) return true;
  for (const part of parts) {
    if (typeof part === "string" && part.toLowerCase().includes(query)) {
      return true;
    }
  }
  return false;
}

function isDecisionQuestionCard(
  decision: TeamHubNeedsYouDecisionItem,
): boolean {
  return decision.card?.kind === "question";
}

/**
 * Pure selection transition for clicking a notification item in Unreads:
 *
 * - Clicking an unread FYI item (`actionable: false`): marks it read
 *   (`shouldMarkRead: true`) so the unread badge immediately decrements by 1,
 *   while capturing its snapshot in `nextRetained` so the row stays anchored
 *   in place and highlighted while being read.
 * - Clicking the already-retained FYI item again: keeps it retained in place
 *   without re-firing mark-read.
 * - Clicking an actionable item (`actionable: true`, e.g., approval, Needs You,
 *   question card, blocked terminal, failed run): clears any previously
 *   retained FYI item and NEVER marks the actionable item read (Actionable
 *   Badge Lock).
 */
export function selectUnreadNotificationItem(
  currentRetained: RetainedReadNotification | null,
  item: UnreadNotificationItem,
): SelectUnreadNotificationResult {
  if (item.actionable) {
    return {
      nextRetained: null,
      shouldMarkRead: false,
    };
  }
  if (item.retainedRead || currentRetained?.id === item.id) {
    return {
      nextRetained:
        currentRetained?.id === item.id
          ? currentRetained
          : {
              id: item.id,
              snapshot: {
                ...item,
                mentionCount: 0,
                retainedRead: true,
                unreadCount: 0,
              },
            },
      shouldMarkRead: false,
    };
  }
  return {
    nextRetained: {
      id: item.id,
      snapshot: {
        ...item,
        mentionCount: 0,
        retainedRead: true,
        unreadCount: 0,
      },
    },
    shouldMarkRead: true,
  };
}

/**
 * Clears any retained read FYI item when leaving the Unreads view or running
 * a manual refresh, letting already-read items leave the list cleanly.
 */
export function clearRetainedReadNotification(): null {
  return null;
}

/**
 * Builds the Live Center Unreads feed in strict newest-first order with:
 * 1. Actionable items (`Needs You`, approvals, unanswered question cards,
 *    blocked terminals, waiting-approval sub-tasks, failed runs, due tracking)
 *    whose badge count stays locked until resolved, snoozed, or dismissed.
 * 2. Ordinary FYI unread rooms/mentions whose badge count drops immediately
 *    when clicked while the selected item stays anchored in place via
 *    `retainedRead`.
 */
export function buildLiveCenterUnreadsModel({
  model,
  optimisticReadRoomIds,
  query = "",
  retainedRead,
  rooms,
}: {
  readonly model: LiveCenterModel;
  readonly optimisticReadRoomIds?: ReadonlySet<string>;
  readonly query?: string;
  readonly retainedRead: RetainedReadNotification | null;
  readonly rooms: readonly TeamHubRoomListItem[];
}): LiveCenterUnreadsModel {
  const normalizedQuery = query.trim().toLowerCase();
  const roomsById = new Map<string, TeamHubRoomListItem>();
  for (const room of rooms) {
    if (room?.id) roomsById.set(room.id, room);
  }

  const itemsById = new Map<string, UnreadNotificationItem>();
  const actionableRoomIds = new Set<string>();
  const decisionTaskIds = new Set<string>();

  // 1. All active unsnoozed pending decisions (approvals & question cards).
  const allActiveDecisions: TeamHubNeedsYouDecisionItem[] = [];
  const seenDecisionIds = new Set<string>();
  const pushDecision = (decision: TeamHubNeedsYouDecisionItem) => {
    if (
      !decision?.decision_id ||
      decision.snoozed ||
      decision.card?.status !== "pending" ||
      seenDecisionIds.has(decision.decision_id)
    ) {
      return;
    }
    seenDecisionIds.add(decision.decision_id);
    allActiveDecisions.push(decision);
  };
  for (const decision of model.unattachedDecisions) {
    pushDecision(decision);
  }
  for (const entry of model.groups.needs_you) {
    if (entry.snoozed) continue;
    for (const decision of entry.decisions) {
      pushDecision(decision);
    }
  }

  for (const decision of allActiveDecisions) {
    if (decision.room_id) actionableRoomIds.add(decision.room_id);
    if (decision.alter_ego_task_id) {
      decisionTaskIds.add(decision.alter_ego_task_id);
    }
    const room = decision.room_id ? roomsById.get(decision.room_id) : undefined;
    const title =
      decision.card?.title?.trim() ||
      decision.room_name?.trim() ||
      (room ? roomDisplayName(room) : decision.decision_id);
    const requesterName = decision.card?.requester?.display_name;
    const roomLabel =
      decision.room_name || (room ? roomDisplayName(room) : undefined);
    const preview =
      [requesterName, roomLabel].filter(Boolean).join(" · ") || undefined;
    if (
      !matchesSearchQuery([title, preview, decision.room_name], normalizedQuery)
    ) {
      continue;
    }
    const id = `decision:${decision.decision_id}`;
    itemsById.set(id, {
      actionable: true,
      decision,
      id,
      kind: isDecisionQuestionCard(decision) ? "question_card" : "decision",
      mentionCount: 0,
      popoverTarget: { decisionId: decision.decision_id, kind: "decision" },
      preview,
      retainedRead: false,
      room,
      roomId: decision.room_id,
      timestampIso: decision.created_at,
      timestampMs: parseIsoMs(decision.created_at),
      title,
      unreadCount: 1,
    });
  }

  // 2. Active blocked terminals.
  for (const terminal of model.blockedTerminals) {
    if (terminal.snoozed) continue;
    if (terminal.room_id) actionableRoomIds.add(terminal.room_id);
    const id = `terminal:${terminal.computer_id}/${terminal.address}`;
    const title =
      terminal.title?.trim() ||
      terminal.name?.trim() ||
      terminal.app?.trim() ||
      terminal.address;
    const preview = previewText(
      terminal.block_reason || terminal.room_name || terminal.computer_name,
    );
    if (
      !matchesSearchQuery(
        [title, preview, terminal.address, terminal.computer_name],
        normalizedQuery,
      )
    ) {
      continue;
    }
    itemsById.set(id, {
      actionable: true,
      id,
      kind: "blocked_terminal",
      mentionCount: 0,
      preview,
      retainedRead: false,
      room: terminal.room_id ? roomsById.get(terminal.room_id) : undefined,
      roomId: terminal.room_id,
      terminal,
      timestampIso: terminal.updated_at,
      timestampMs: parseIsoMs(terminal.updated_at),
      title,
      unreadCount: 1,
    });
  }

  // 3. Waiting-for-approval sub-tasks not already represented by a pending decision.
  for (const task of model.runningTasks) {
    if (
      task.status !== "waiting_for_approval" ||
      decisionTaskIds.has(task.task_id) ||
      (task.work_item_id && decisionTaskIds.has(task.work_item_id))
    ) {
      continue;
    }
    const originRoom = task.origin_room_id
      ? roomsById.get(task.origin_room_id)
      : undefined;
    const preview =
      previewText(task.latest_summary) ||
      [task.assignee_name, originRoom ? roomDisplayName(originRoom) : undefined]
        .filter(Boolean)
        .join(" · ") ||
      undefined;
    if (
      !matchesSearchQuery(
        [task.title, task.assignee_name, preview],
        normalizedQuery,
      )
    ) {
      continue;
    }
    const id = `waiting_task:${task.task_id}`;
    itemsById.set(id, {
      actionable: true,
      id,
      kind: "waiting_approval_task",
      mentionCount: 0,
      popoverTarget: { kind: "running_task", task },
      preview,
      retainedRead: false,
      room: originRoom,
      roomId: task.origin_room_id,
      runningTask: task,
      timestampIso: task.started_at,
      timestampMs: parseIsoMs(task.started_at),
      title: task.title,
      unreadCount: 1,
    });
  }

  // 4. Failed runs (actionable until retried or explicitly dismissed).
  for (const entry of model.attentionEntries) {
    if (entry.failed) {
      actionableRoomIds.add(entry.room.id);
      const id = `failed_run:${entry.room.id}`;
      const title = roomDisplayName(entry.room);
      const timestampIso =
        entry.failedRun?.failed_at ??
        entry.room.latest_message?.created_at ??
        entry.room.updated_at;
      const preview =
        entry.failedRun?.agent_display_name ||
        previewText(entry.room.latest_message?.raw_message);
      if (matchesSearchQuery([title, preview], normalizedQuery)) {
        itemsById.set(id, {
          actionable: true,
          failedRun: entry.failedRun,
          id,
          kind: "failed_run",
          mentionCount: entry.mentions,
          popoverTarget: { kind: "attention_room", roomId: entry.room.id },
          preview,
          retainedRead: false,
          room: entry.room,
          roomId: entry.room.id,
          timestampIso,
          timestampMs: parseIsoMs(timestampIso),
          title,
          unreadCount: 1,
        });
      }
    }
    for (const child of entry.threads) {
      if (!child.failed) continue;
      actionableRoomIds.add(child.room.id);
      const id = `failed_run:${child.room.id}`;
      const title = roomDisplayName(child.room);
      const timestampIso =
        child.failedRun?.failed_at ??
        child.room.latest_message?.created_at ??
        child.room.updated_at;
      const preview =
        child.failedRun?.agent_display_name ||
        previewText(child.room.latest_message?.raw_message);
      if (matchesSearchQuery([title, preview], normalizedQuery)) {
        itemsById.set(id, {
          actionable: true,
          failedRun: child.failedRun,
          id,
          kind: "failed_run",
          mentionCount: child.mentions,
          popoverTarget: {
            kind: "attention_room",
            roomId: entry.room.id,
            threadId: child.room.id,
          },
          preview,
          retainedRead: false,
          room: child.room,
          roomId: entry.room.id,
          threadId: child.room.id,
          timestampIso,
          timestampMs: parseIsoMs(timestampIso),
          title,
          unreadCount: 1,
        });
      }
    }
  }

  // 5. Due tracking items.
  for (const trackingItem of model.dueTrackingItems) {
    if (trackingItem.snoozed) continue;
    const id = `tracking:${trackingItem.id}`;
    const timestampIso =
      trackingItem.due_at ?? trackingItem.updated_at ?? trackingItem.created_at;
    const preview = trackingItem.due_text || trackingItem.source_ref;
    if (!matchesSearchQuery([trackingItem.content, preview], normalizedQuery)) {
      continue;
    }
    itemsById.set(id, {
      actionable: true,
      id,
      kind: "due_tracking",
      mentionCount: 0,
      popoverTarget: {
        item: trackingItem,
        kind: "tracking",
        trackingItemId: trackingItem.id,
      },
      preview,
      retainedRead: false,
      timestampIso,
      timestampMs: parseIsoMs(timestampIso),
      title: trackingItem.content,
      trackingItem,
      unreadCount: 1,
    });
  }

  // 6. Ordinary FYI unread rooms / threads (messages and @mentions not already
  //    covered by an actionable decision / failure on the same room).
  for (const room of rooms) {
    if (!room?.id || isRoomArchivedOrInactiveDirectPeer(room)) continue;
    if (actionableRoomIds.has(room.id)) continue;
    const unreadMessages = room.unread_message_count ?? 0;
    const unreadMentions = room.unread_mention_count ?? 0;
    const unreadCount = Math.max(unreadMessages, unreadMentions);
    if (unreadCount <= 0) continue;
    if (optimisticReadRoomIds?.has(room.id)) continue;

    const id = `fyi_room:${room.id}`;
    const title = roomDisplayName(room);
    const preview = previewText(room.latest_message?.raw_message);
    if (!matchesSearchQuery([title, preview], normalizedQuery)) continue;

    const timestampIso =
      room.latest_message?.created_at ?? room.updated_at ?? room.created_at;
    const isThread = room.kind === "thread" && Boolean(room.parent_room_id);
    const popoverTarget: ActivityPopoverTarget = isThread
      ? {
          kind: "attention_room",
          roomId: room.parent_room_id!,
          threadId: room.id,
        }
      : {
          kind: "attention_room",
          roomId: room.id,
        };

    itemsById.set(id, {
      actionable: false,
      id,
      kind: "fyi_room_unread",
      mentionCount: unreadMentions,
      popoverTarget,
      preview,
      retainedRead: false,
      room,
      roomId: isThread ? room.parent_room_id : room.id,
      threadId: isThread ? room.id : undefined,
      timestampIso,
      timestampMs: parseIsoMs(timestampIso),
      title,
      unreadCount,
    });
  }

  // 7. Selected Retention: keep the currently selected FYI read item anchored
  //    in place at its original timestamp so clicking an FYI unread never pulls
  //    the rug out from under the rows below it.
  if (retainedRead && !retainedRead.snapshot.actionable) {
    const existing = itemsById.get(retainedRead.id);
    const retainedEntry: UnreadNotificationItem = {
      ...(existing ?? retainedRead.snapshot),
      mentionCount: 0,
      retainedRead: true,
      timestampIso: retainedRead.snapshot.timestampIso,
      timestampMs: retainedRead.snapshot.timestampMs,
      unreadCount: 0,
    };
    if (
      matchesSearchQuery(
        [retainedEntry.title, retainedEntry.preview],
        normalizedQuery,
      )
    ) {
      itemsById.set(retainedRead.id, retainedEntry);
    }
  }

  // 8. Strict newest-first sort (descending timestampMs, deterministic id tie-break).
  const items = [...itemsById.values()].sort(
    (left, right) =>
      right.timestampMs - left.timestampMs || left.id.localeCompare(right.id),
  );

  let actionableCount = 0;
  let fyiUnreadCount = 0;
  for (const item of items) {
    if (item.actionable) {
      actionableCount += 1;
    } else if (!item.retainedRead) {
      fyiUnreadCount += 1;
    }
  }

  return {
    actionableCount,
    badgeCount: actionableCount + fyiUnreadCount,
    fyiUnreadCount,
    items,
  };
}
