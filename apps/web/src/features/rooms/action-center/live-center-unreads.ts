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
 * Versioned watermark captured when an FYI unread Room is optimistically marked
 * read. It suppresses only the exact acknowledged activity snapshot while the
 * server round-trip settles, and automatically invalidates as soon as the
 * server confirms `unreadCount === 0` or any newer Room activity arrives.
 */
export interface OptimisticRoomReadWatermark {
  readonly ackedRoomSeq: number;
  readonly latestMessageId?: string;
  readonly latestTimestampMs: number;
}

/**
 * Pure in-memory session state keeping one clicked FYI unread notification
 * anchored in place while the user reads it, without mutating backend schemas
 * or causing items below it to jump upward.
 */
export interface RetainedReadNotification {
  readonly id: string;
  readonly roomId?: string;
  readonly snapshot: UnreadNotificationItem;
  readonly watermark?: OptimisticRoomReadWatermark;
}

export interface LiveCenterUnreadsModel {
  readonly actionableCount: number;
  readonly badgeCount: number;
  readonly fyiUnreadCount: number;
  readonly items: readonly UnreadNotificationItem[];
  readonly retainedReadSuperseded: boolean;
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

function roomActivityTimestampIso(
  room: TeamHubRoomListItem,
): string | undefined {
  return room.latest_message?.created_at ?? room.updated_at ?? room.created_at;
}

function roomActivitySeq(room: TeamHubRoomListItem): number {
  return Math.max(
    room.latest_message?.room_seq ?? 0,
    room.latest_room_seq ?? 0,
  );
}

function roomUnreadCount(room: TeamHubRoomListItem): number {
  return Math.max(
    room.unread_message_count ?? 0,
    room.unread_mention_count ?? 0,
  );
}

/** Captures the current room watermark being acknowledged by mark-as-read. */
export function captureOptimisticRoomReadWatermark(
  room: TeamHubRoomListItem,
): OptimisticRoomReadWatermark {
  return {
    ackedRoomSeq: Math.max(
      roomActivitySeq(room),
      room.read_through_room_seq ?? 0,
    ),
    latestMessageId: room.latest_message?.id,
    latestTimestampMs: parseIsoMs(roomActivityTimestampIso(room)),
  };
}

/**
 * Reports whether `room` now reflects activity newer than `watermark`
 * (higher room sequence, new latest message ID, or strictly later timestamp).
 */
export function hasNewerRoomActivityThanWatermark(
  room: TeamHubRoomListItem,
  watermark: OptimisticRoomReadWatermark,
): boolean {
  const currentSeq = roomActivitySeq(room);
  if (watermark.ackedRoomSeq > 0 && currentSeq > watermark.ackedRoomSeq) {
    return true;
  }
  const currentMessageId = room.latest_message?.id;
  if (
    currentMessageId !== undefined &&
    watermark.latestMessageId !== undefined &&
    currentMessageId !== watermark.latestMessageId
  ) {
    return true;
  }
  if (
    currentMessageId !== undefined &&
    watermark.latestMessageId === undefined
  ) {
    return true;
  }
  const currentTs = parseIsoMs(roomActivityTimestampIso(room));
  if (currentTs > watermark.latestTimestampMs) {
    return true;
  }
  return false;
}

/**
 * Returns true only while an optimistic read watermark still describes the
 * exact unconfirmed unread state of `room`. Once the server confirms unread=0,
 * advances `read_through_room_seq` past the watermark with new unreads, or
 * delivers newer room activity, the optimistic suppression immediately expires.
 */
export function isOptimisticRoomReadActive(
  room: TeamHubRoomListItem,
  watermark: OptimisticRoomReadWatermark | undefined,
): boolean {
  if (!watermark) return false;
  if (roomUnreadCount(room) <= 0) return false;
  if (
    watermark.ackedRoomSeq > 0 &&
    (room.read_through_room_seq ?? 0) >= watermark.ackedRoomSeq
  ) {
    return false;
  }
  if (hasNewerRoomActivityThanWatermark(room, watermark)) {
    return false;
  }
  return true;
}

/**
 * Prunes settled or superseded entries from the optimistic read watermark map
 * so acknowledged Rooms never remain suppressed once confirmed or updated.
 * Returns the original map reference unchanged when no pruning is needed.
 */
export function reconcileOptimisticRoomReads(
  current: ReadonlyMap<string, OptimisticRoomReadWatermark>,
  rooms: readonly TeamHubRoomListItem[],
): ReadonlyMap<string, OptimisticRoomReadWatermark> {
  if (current.size === 0) return current;
  const roomsById = new Map<string, TeamHubRoomListItem>();
  for (const room of rooms) {
    if (room?.id) roomsById.set(room.id, room);
  }
  let changed = false;
  const next = new Map<string, OptimisticRoomReadWatermark>();
  for (const [roomId, watermark] of current) {
    const room = roomsById.get(roomId);
    if (!room || !isOptimisticRoomReadActive(room, watermark)) {
      changed = true;
      continue;
    }
    next.set(roomId, watermark);
  }
  return changed ? next : current;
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
 * - Clicking an unread FYI item (`actionable: false`, `retainedRead: false`):
 *   marks it read (`shouldMarkRead: true`) so the unread badge immediately
 *   decrements by 1, while capturing its snapshot and watermark in
 *   `nextRetained` so the row stays anchored in place while being read.
 * - Clicking the already-retained FYI item again (`retainedRead: true`): keeps
 *   it retained in place without re-firing mark-read.
 * - Clicking a newly arrived live unread in the same room (`retainedRead: false`
 *   with the same `id`): marks the new unread read and captures its fresh
 *   watermark.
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
  const retainedRoomId = item.room?.id ?? item.threadId ?? item.roomId;
  const watermark = item.room
    ? captureOptimisticRoomReadWatermark(item.room)
    : undefined;
  if (item.retainedRead) {
    return {
      nextRetained:
        currentRetained?.id === item.id
          ? currentRetained
          : {
              id: item.id,
              roomId: retainedRoomId,
              snapshot: {
                ...item,
                mentionCount: 0,
                retainedRead: true,
                unreadCount: 0,
              },
              watermark,
            },
      shouldMarkRead: false,
    };
  }
  return {
    nextRetained: {
      id: item.id,
      roomId: retainedRoomId,
      snapshot: {
        ...item,
        mentionCount: 0,
        retainedRead: true,
        unreadCount: 0,
      },
      watermark,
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
 * Clears a retained read FYI snapshot when its backing mark-read mutation
 * fails and rolls back for `roomId`. When `watermark` is provided, only clears
 * if the retained snapshot still corresponds to that failed mark-read attempt
 * so a different room or newer selection is never cleared.
 */
export function clearRetainedReadNotificationForRoom(
  current: RetainedReadNotification | null,
  roomId: string,
  watermark?: OptimisticRoomReadWatermark,
): RetainedReadNotification | null {
  if (!current) return null;
  const currentRoomId =
    current.roomId ??
    current.snapshot.room?.id ??
    current.snapshot.threadId ??
    current.snapshot.roomId;
  if (currentRoomId !== roomId) return current;
  if (
    watermark !== undefined &&
    current.watermark !== undefined &&
    current.watermark !== watermark
  ) {
    return current;
  }
  return null;
}

/**
 * Builds the Live Center Unreads feed with:
 * 1. Actionable items (`Needs You`, approvals, unanswered question cards,
 *    blocked terminals, waiting-approval sub-tasks, failed runs, due tracking)
 *    pinned strictly above ordinary FYI items, newest-first within each tier,
 *    with their badge count locked until resolved, snoozed, or dismissed.
 * 2. Ordinary FYI unread rooms/mentions whose badge count drops immediately
 *    when clicked while the selected item stays anchored in place via
 *    `retainedRead` — unless a newer unread or actionable event arrives in the
 *    same room, in which case the live unread/actionable item always wins.
 */
export function buildLiveCenterUnreadsModel({
  model,
  optimisticReadWatermarks,
  query = "",
  retainedRead,
  rooms,
  tenantId,
}: {
  readonly model: LiveCenterModel;
  readonly optimisticReadWatermarks?: ReadonlyMap<
    string,
    OptimisticRoomReadWatermark
  >;
  readonly query?: string;
  readonly retainedRead: RetainedReadNotification | null;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly tenantId?: string;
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
    if (task.origin_room_id) actionableRoomIds.add(task.origin_room_id);
    if (task.assignee_room_id) actionableRoomIds.add(task.assignee_room_id);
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
  const liveFyiById = new Map<string, UnreadNotificationItem>();
  for (const room of rooms) {
    if (!room?.id || isRoomArchivedOrInactiveDirectPeer(room)) continue;
    if (actionableRoomIds.has(room.id)) continue;
    const unreadMessages = room.unread_message_count ?? 0;
    const unreadMentions = room.unread_mention_count ?? 0;
    const unreadCount = Math.max(unreadMessages, unreadMentions);
    if (unreadCount <= 0) continue;
    if (
      isOptimisticRoomReadActive(room, optimisticReadWatermarks?.get(room.id))
    ) {
      continue;
    }

    const id = `fyi_room:${room.id}`;
    const title = roomDisplayName(room);
    const preview = previewText(room.latest_message?.raw_message);
    const timestampIso = roomActivityTimestampIso(room);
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

    const item: UnreadNotificationItem = {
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
    };
    liveFyiById.set(id, item);
    if (matchesSearchQuery([title, preview], normalizedQuery)) {
      itemsById.set(id, item);
    }
  }

  // 7. Selected Retention: keep the currently selected FYI read item anchored
  //    in place at its original timestamp so clicking an FYI unread never pulls
  //    the rug out from under the rows below it — UNLESS a live unread (newer
  //    message or rolled-back/unconfirmed mark-read) or actionable approval
  //    exists for the same room, in which case the live item always supersedes
  //    the stale read snapshot.
  let retainedReadSuperseded = false;
  if (retainedRead && !retainedRead.snapshot.actionable) {
    const retainedTenantId = retainedRead.snapshot.room?.tenant_id;
    const mismatchedTenant = Boolean(
      tenantId && retainedTenantId && retainedTenantId !== tenantId,
    );
    const retainedRoomId =
      retainedRead.roomId ??
      retainedRead.snapshot.room?.id ??
      retainedRead.snapshot.threadId ??
      retainedRead.snapshot.roomId;
    const liveSameRoomFyi = liveFyiById.get(retainedRead.id);
    const supersededByActionable = Boolean(
      retainedRoomId && actionableRoomIds.has(retainedRoomId),
    );
    const supersededByLiveFyi = Boolean(liveSameRoomFyi);

    if (mismatchedTenant || supersededByActionable || supersededByLiveFyi) {
      retainedReadSuperseded = true;
    } else {
      const retainedEntry: UnreadNotificationItem = {
        ...retainedRead.snapshot,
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
  }

  // 8. Actionable / approval items always pin ahead of ordinary FYI items,
  //    with strict newest-first ordering (and deterministic id tie-break)
  //    within each tier.
  const items = [...itemsById.values()].sort((left, right) => {
    if (left.actionable !== right.actionable) {
      return left.actionable ? -1 : 1;
    }
    return (
      right.timestampMs - left.timestampMs || left.id.localeCompare(right.id)
    );
  });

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
    retainedReadSuperseded,
  };
}
