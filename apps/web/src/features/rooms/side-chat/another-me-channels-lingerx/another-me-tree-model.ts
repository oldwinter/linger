import type {
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";

import type { RoomFilterMode } from "../../room-unread-filter";
import { sortSubsessionTasksApprovalFirst } from "../../subsession-notification-policy";
import type { TenantRunningTask } from "../../use-room-activity";
import {
  isSideChatRunning,
  sideChatActivityIso,
  sideChatActivityMs,
  type ParentSideChatRollup,
} from "../sidebar-side-chats";
import {
  normalizeChannelProvider,
  type KnownChannelProvider,
} from "./channel-registry";
import type { ChannelVisualStatus } from "./use-channel-runtime-status";

export const HISTORY_CHANNELS_COLLAPSE_THRESHOLD = 4;

export interface SideChatTreeEntry {
  readonly activityIso: string;
  readonly activityMs: number;
  readonly id: string;
  readonly kind: "side-chat";
  readonly sideChat: TeamHubSideChatSummary;
}

export interface ChannelTreeEntry {
  readonly activityIso: string;
  readonly activityMs: number;
  readonly id: string;
  readonly kind: "channel";
  readonly room: TeamHubRoomListItem;
  readonly status: ChannelVisualStatus;
}

export type AnotherMePrimaryEntry = SideChatTreeEntry | ChannelTreeEntry;

export interface AnotherMeTreeRollup extends ParentSideChatRollup {
  readonly dangerCount: number;
  readonly hasDangerChild: boolean;
  readonly hasWarningChild: boolean;
  readonly warningCount: number;
}

export interface AnotherMeTreeModel {
  readonly collapseHistoryByDefault: boolean;
  readonly filterMatchedAny: boolean;
  readonly historyChannels: readonly ChannelTreeEntry[];
  readonly primaryItems: readonly AnotherMePrimaryEntry[];
  readonly rollup: AnotherMeTreeRollup;
  readonly totalSubItems: number;
  readonly visibleRunningTasks: readonly TenantRunningTask[];
  readonly visibleSubItemsCount: number;
  readonly visibleThreads: readonly TeamHubRoomListItem[];
}

const FALLBACK_UNKNOWN_STATUS: ChannelVisualStatus = {
  health: "unknown",
  isHistoricalDisconnected: false,
  labelMessage: null,
  reason: "unknown",
  showSidebarDot: false,
  tone: "neutral",
  tooltipMessage: null,
};

export function channelRoomActivityIso(
  room: Pick<
    TeamHubRoomListItem,
    "created_at" | "latest_message" | "updated_at"
  >,
): string {
  return room.latest_message?.created_at ?? room.updated_at ?? room.created_at;
}

export function channelRoomActivityMs(
  room: Pick<
    TeamHubRoomListItem,
    "created_at" | "latest_message" | "updated_at"
  >,
): number {
  const parsed = Date.parse(channelRoomActivityIso(room));
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveChannelStatus(
  room: TeamHubRoomListItem,
  statusByProvider?: ReadonlyMap<KnownChannelProvider, ChannelVisualStatus>,
): ChannelVisualStatus {
  const provider = normalizeChannelProvider(room.channel);
  if (!provider || !statusByProvider) return FALLBACK_UNKNOWN_STATUS;
  return statusByProvider.get(provider) ?? FALLBACK_UNKNOWN_STATUS;
}

/**
 * Unified single-channel unread count shared by expanded channel rows and the
 * collapsed Another Me rollup capsule. Avoids double-counting when both
 * `unread_message_count` and `unread_mention_count` are populated while still
 * preserving mention-only unread states (`unread_message_count === 0`).
 */
export function resolveChannelRoomUnreadCount(
  room: Pick<
    TeamHubRoomListItem,
    "unread_message_count" | "unread_mention_count"
  >,
): number {
  const messages = room.unread_message_count ?? 0;
  if (messages > 0) return messages;
  return room.unread_mention_count ?? 0;
}

function compareEntriesByRecency(
  left: AnotherMePrimaryEntry,
  right: AnotherMePrimaryEntry,
): number {
  return right.activityMs - left.activityMs || right.id.localeCompare(left.id);
}

/**
 * Builds the unified Another Me sidebar tree combining:
 * 1. Running background tasks (pinned at top when active)
 * 2. Ordinary Side Chats + active/unread external IM channels interleaved by
 *    most recent activity (zero subheadings, brand icon distinguishes channels)
 * 3. Legacy reply threads (when present)
 * 4. Disconnected zero-unread historical channels sunk to the bottom and
 *    auto-collapsed into "Past channels (N)" once total subitems exceed 4
 */
export function buildAnotherMeTreeModel({
  activeRoomId,
  channelRooms,
  channelStatusByProvider,
  failedRoomIds,
  filterMode,
  runningRoomIds,
  runningTasks,
  sideChats,
  threads,
}: {
  readonly activeRoomId?: string;
  readonly channelRooms: readonly TeamHubRoomListItem[];
  readonly channelStatusByProvider?: ReadonlyMap<
    KnownChannelProvider,
    ChannelVisualStatus
  >;
  readonly failedRoomIds: ReadonlySet<string>;
  readonly filterMode: RoomFilterMode;
  readonly runningRoomIds: ReadonlySet<string>;
  readonly runningTasks: readonly TenantRunningTask[];
  readonly sideChats: readonly TeamHubSideChatSummary[];
  readonly threads: readonly TeamHubRoomListItem[];
}): AnotherMeTreeModel {
  const safeTasks = Array.isArray(runningTasks)
    ? sortSubsessionTasksApprovalFirst(runningTasks)
    : [];
  const safeSideChats = Array.isArray(sideChats)
    ? sideChats.filter((item): item is TeamHubSideChatSummary => Boolean(item))
    : [];
  const safeChannels = Array.isArray(channelRooms)
    ? channelRooms.filter((room): room is TeamHubRoomListItem => Boolean(room))
    : [];
  const safeThreads = Array.isArray(threads)
    ? threads.filter((room): room is TeamHubRoomListItem => Boolean(room))
    : [];

  let unreadCount = 0;
  let hasRunningChild = safeTasks.length > 0;
  let hasFailedChild = false;
  let hasWarningChild = false;
  let hasDangerChild = false;
  let dangerCount = 0;
  let warningCount = 0;
  let hasActiveChild = false;
  let latestActivityMs = 0;
  let latestActivityIso: string | undefined;

  const trackActivity = (iso: string, ms: number) => {
    if (ms > latestActivityMs) {
      latestActivityMs = ms;
      latestActivityIso = iso;
    }
  };

  const allPrimary: AnotherMePrimaryEntry[] = [];
  const allHistoryChannels: ChannelTreeEntry[] = [];

  for (const sc of safeSideChats) {
    const iso = sideChatActivityIso(sc);
    const ms = sideChatActivityMs(sc);
    trackActivity(iso, ms);
    unreadCount += sc.unread_message_count ?? 0;
    if (isSideChatRunning(sc, runningRoomIds)) hasRunningChild = true;
    if (failedRoomIds.has(sc.id)) {
      hasFailedChild = true;
      dangerCount += 1;
    }
    if (activeRoomId && sc.id === activeRoomId) hasActiveChild = true;
    allPrimary.push({
      activityIso: iso,
      activityMs: ms,
      id: sc.id,
      kind: "side-chat",
      sideChat: sc,
    });
  }

  for (const room of safeChannels) {
    const iso = channelRoomActivityIso(room);
    const ms = channelRoomActivityMs(room);
    const status = resolveChannelStatus(room, channelStatusByProvider);
    const roomUnread = resolveChannelRoomUnreadCount(room);
    const roomRunning = runningRoomIds.has(room.id);
    const roomFailed = !roomRunning && failedRoomIds.has(room.id);

    trackActivity(iso, ms);
    unreadCount += roomUnread;
    if (roomRunning) hasRunningChild = true;
    if (roomFailed) hasFailedChild = true;
    if (status.health === "danger" || roomFailed) {
      hasDangerChild = status.health === "danger" || hasDangerChild;
      dangerCount += 1;
    } else if (status.health === "warning") {
      hasWarningChild = true;
      warningCount += 1;
    }
    if (activeRoomId && room.id === activeRoomId) hasActiveChild = true;

    const entry: ChannelTreeEntry = {
      activityIso: iso,
      activityMs: ms,
      id: room.id,
      kind: "channel",
      room,
      status,
    };
    if (status.isHistoricalDisconnected && roomUnread === 0 && !roomRunning) {
      allHistoryChannels.push(entry);
    } else {
      allPrimary.push(entry);
    }
  }

  for (const thread of safeThreads) {
    const iso = channelRoomActivityIso(thread);
    const ms = channelRoomActivityMs(thread);
    trackActivity(iso, ms);
    unreadCount += resolveChannelRoomUnreadCount(thread);
    if (runningRoomIds.has(thread.id)) hasRunningChild = true;
    if (failedRoomIds.has(thread.id)) {
      hasFailedChild = true;
      dangerCount += 1;
    }
    if (activeRoomId && thread.id === activeRoomId) hasActiveChild = true;
  }

  allPrimary.sort(compareEntriesByRecency);
  allHistoryChannels.sort(compareEntriesByRecency);

  const totalSubItems =
    safeTasks.length +
    safeSideChats.length +
    safeChannels.length +
    safeThreads.length;

  const rollup: AnotherMeTreeRollup = {
    activeCount: totalSubItems,
    dangerCount,
    hasActiveChild,
    hasDangerChild,
    hasFailedChild,
    hasRunningChild,
    hasWarningChild,
    latestActivityIso,
    latestActivityMs,
    unreadCount,
    warningCount,
  };

  if (filterMode === "all") {
    const activeInsideHistory = Boolean(
      activeRoomId &&
      allHistoryChannels.some((entry) => entry.id === activeRoomId),
    );
    const collapseHistoryByDefault =
      totalSubItems > HISTORY_CHANNELS_COLLAPSE_THRESHOLD &&
      allHistoryChannels.length > 0 &&
      !activeInsideHistory;
    return {
      collapseHistoryByDefault,
      filterMatchedAny: false,
      historyChannels: allHistoryChannels,
      primaryItems: allPrimary,
      rollup,
      totalSubItems,
      visibleRunningTasks: safeTasks,
      visibleSubItemsCount: totalSubItems,
      visibleThreads: safeThreads,
    };
  }

  const matchesPrimary = (entry: AnotherMePrimaryEntry): boolean => {
    if (entry.id === activeRoomId) return true;
    if (filterMode === "unread") {
      return entry.kind === "side-chat"
        ? (entry.sideChat.unread_message_count ?? 0) > 0
        : resolveChannelRoomUnreadCount(entry.room) > 0;
    }
    if (filterMode === "running") {
      return entry.kind === "side-chat"
        ? isSideChatRunning(entry.sideChat, runningRoomIds)
        : runningRoomIds.has(entry.room.id);
    }
    // "mentions": external 1:1 channel rooms are excluded from Mentions counts
    // in RoomSecondaryNavigation; only the currently active channel (matched
    // above via `entry.id === activeRoomId`) stays visible while open.
    return false;
  };

  const matchesHistory = (entry: ChannelTreeEntry): boolean =>
    entry.id === activeRoomId;

  const matchesThread = (thread: TeamHubRoomListItem): boolean => {
    if (thread.id === activeRoomId) return true;
    if (filterMode === "unread") {
      return (
        (thread.unread_message_count ?? 0) > 0 ||
        (thread.unread_mention_count ?? 0) > 0
      );
    }
    if (filterMode === "running") {
      return runningRoomIds.has(thread.id);
    }
    return (thread.unread_mention_count ?? 0) > 0;
  };

  const filteredTasks = filterMode === "running" ? safeTasks : [];
  const filteredPrimary = allPrimary.filter(matchesPrimary);
  const filteredHistory = allHistoryChannels.filter(matchesHistory);
  const filteredThreads = safeThreads.filter(matchesThread);
  const visibleSubItemsCount =
    filteredTasks.length +
    filteredPrimary.length +
    filteredHistory.length +
    filteredThreads.length;
  const filterMatchedAny = visibleSubItemsCount > 0;

  return {
    collapseHistoryByDefault: false,
    filterMatchedAny,
    historyChannels: filteredHistory,
    primaryItems: filteredPrimary,
    rollup,
    totalSubItems,
    visibleRunningTasks: filteredTasks,
    visibleSubItemsCount,
    visibleThreads: filteredThreads,
  };
}
