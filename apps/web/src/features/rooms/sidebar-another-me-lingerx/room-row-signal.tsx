import { AlertCircleIcon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import type {
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { RoomRunningActivityKind } from "../activity-ring-lingerx/activity-ring-classifier";
import { AgentActivityLoadingRing } from "../activity-ring-lingerx/agent-activity-loading-ring";
import { CalmStatusDot } from "../calm-status-lingerx/calm-status-dot";
import { navInboxLingerxMessages as nim } from "../nav-inbox-lingerx.messages";
import {
  formatRelativeActivityTime,
  formatRelativeActivityTitle,
} from "../relative-activity-time";
import { roomListMessages } from "../room-list.messages";
import { useRoomRenderTiming } from "../room-render-timing";
import type { RoomFilterMode } from "../room-unread-filter";
import {
  buildAnotherMeTreeModel,
  type AnotherMeTreeModel,
} from "../side-chat/another-me-channels-lingerx/another-me-tree-model";
import type { KnownChannelProvider } from "../side-chat/another-me-channels-lingerx/channel-registry";
import type { ChannelVisualStatus } from "../side-chat/another-me-channels-lingerx/use-channel-runtime-status";
import { resolveParentActivityIso } from "../side-chat/sidebar-side-chats";
import type { TenantRunningTask } from "../use-room-activity";
import type { WorkingDuration } from "../working-duration";

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

export type QuietRoomRowSignal =
  | "needs-you"
  | "failed"
  | "running"
  | "unread"
  | "time"
  | "none";

/**
 * Resolves the single visible resting right-side signal for a sidebar Room row
 * using deterministic priority:
 *   needs-you > failed > running > unread > relative time
 */
export function resolveQuietRoomRowSignal(input: {
  readonly hasFailed?: boolean;
  readonly hasRunning?: boolean;
  readonly hasTime?: boolean;
  readonly needsYouCount?: number;
  readonly unreadCount?: number;
}): QuietRoomRowSignal {
  if ((input.needsYouCount ?? 0) > 0) return "needs-you";
  if (input.hasFailed) return "failed";
  if (input.hasRunning) return "running";
  if ((input.unreadCount ?? 0) > 0) return "unread";
  if (input.hasTime) return "time";
  return "none";
}

export function resolveAnotherMeCardContrast(brandHex: string): {
  readonly contrast: number;
  readonly darkText: boolean;
} {
  const luminance = [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
    const channel =
      parseInt(brandHex.slice(1 + index * 2, 3 + index * 2), 16) / 255;
    return (
      sum +
      weight *
        (channel <= 0.04045
          ? channel / 12.92
          : ((channel + 0.055) / 1.055) ** 2.4)
    );
  }, 0);
  const darkText = luminance > 0.218;
  const contrast = darkText
    ? (luminance + 0.05) / 0.0597
    : 1.05 / (luminance + 0.05);
  return { contrast, darkText };
}

export function RoomNeedsYouSignalBadge({
  count,
  onSurfaceAccent = false,
  roomName,
}: {
  readonly count: number;
  readonly onSurfaceAccent?: boolean;
  readonly roomName: string;
}) {
  const t = useT();
  if (count <= 0) return null;
  const label = t(nim.rowSignalNeedsYouAria, { name: roomName });
  return (
    <span
      aria-label={label}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-1.5 text-[11px] leading-none font-medium tabular-nums",
        onSurfaceAccent
          ? "border-(--app-status-warning-border) bg-card text-(--app-status-warning-text)"
          : "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
      )}
      data-testid="room-needs-you-badge"
      role="img"
      title={label}
    >
      <CalmStatusDot halo={false} size="xs" tone="attention" />
      <span>{count > 99 ? "99+" : count}</span>
    </span>
  );
}

export function RoomAttentionBadge({ room }: { room: TeamHubRoomListItem }) {
  const t = useT();
  if (room.unread_message_count === 0 && room.unread_mention_count === 0) {
    return null;
  }

  const mentions = room.unread_mention_count > 0;
  const count = mentions
    ? room.unread_mention_count
    : room.unread_message_count;
  const label = t(
    mentions
      ? roomListMessages.unreadMentions
      : roomListMessages.unreadMessages,
    { count },
  );

  return (
    <span
      aria-label={label}
      className="town-pill-pop inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-(--app-unread) px-1 text-[11px] leading-none font-medium tabular-nums text-(--app-unread-foreground)"
      title={label}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

export function RoomRowStatus({
  activityKind,
  duration,
  failed = false,
  onAccentSurface = false,
  ringSize = "sidebar",
  room,
  signal,
  working,
}: {
  activityKind?: RoomRunningActivityKind;
  duration?: WorkingDuration;
  failed?: boolean;
  onAccentSurface?: boolean;
  ringSize?: "sidebar" | "md";
  room: TeamHubRoomListItem;
  signal?: QuietRoomRowSignal;
  working: boolean;
}) {
  const t = useT();
  useRoomRenderTiming("room_list", {
    roomId: room.id,
    result: working ? "working" : "stopped",
  });
  const unreadCount =
    room.unread_mention_count > 0
      ? room.unread_mention_count
      : room.unread_message_count;
  const effectiveSignal =
    signal ??
    resolveQuietRoomRowSignal({
      hasFailed: failed,
      hasRunning: working,
      unreadCount,
    });

  if (effectiveSignal === "unread" && unreadCount > 0) {
    return (
      <span
        className="row-reveal-hide ml-auto flex shrink-0 items-center"
        data-row-signal="unread"
      >
        <RoomAttentionBadge room={room} />
      </span>
    );
  }
  if (effectiveSignal === "running" && working) {
    return (
      <span
        className="row-reveal-hide ml-auto flex shrink-0 items-center gap-1"
        data-row-signal="running"
      >
        {duration ? (
          <span
            aria-hidden="true"
            className="text-[11px] tabular-nums text-app-muted"
          >
            {duration.short}
          </span>
        ) : null}
        <AgentActivityLoadingRing
          activity={activityKind ?? "thinking"}
          data-testid={`room-activity-ring-${room.id}`}
          onAccentSurface={onAccentSurface}
          size={ringSize}
          thinkingLabel={duration?.speech}
        />
      </span>
    );
  }
  if (effectiveSignal === "failed" && failed) {
    return (
      <span
        className="row-reveal-hide ml-auto flex size-4 shrink-0 items-center justify-center"
        data-row-signal="failed"
      >
        <span
          aria-label={t(roomListMessages.lastRunFailed)}
          className="flex text-app-danger"
          role="img"
          title={t(roomListMessages.lastRunFailed)}
        >
          <Icon icon={AlertCircleIcon} size={14} />
        </span>
      </span>
    );
  }
  return null;
}

/**
 * Compact single-line footer pinned at the bottom of the room sidebar for the
 * most recent Another Me shadow-rule divergence note.
 */
export function AnotherMeShadowFooter({
  shadowLine,
  tenantId,
}: {
  readonly shadowLine: string;
  readonly tenantId: string;
}) {
  const t = useT();
  return (
    <div
      className="shrink-0 border-t border-border/60 px-2.5 py-1.5"
      data-testid="another-me-shadow-footer"
    >
      <Link
        aria-label={`${t(nim.shadowFooterAria)}: ${shadowLine}`}
        className="another-me-card-shadow-line block w-full truncate rounded-md px-1.5 py-1 text-xs leading-4 text-app-muted transition-colors duration-[var(--app-duration-micro)] hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        title={shadowLine}
        to={`/t/${tenantId}/settings/my-rules`}
      >
        {shadowLine}
      </Link>
    </div>
  );
}

export function useAnotherMeSubItemsState({
  activeRoomId,
  channelRooms,
  channelStatusByProvider,
  failedRoomIds,
  filterMode,
  locale,
  providedTreeModel,
  relativeNow,
  revealSubItemsNonce,
  room,
  runningRoomIds,
  runningTasks,
  sideChats,
  tenantId,
  threads,
}: {
  activeRoomId?: string;
  channelRooms: readonly TeamHubRoomListItem[];
  channelStatusByProvider?: ReadonlyMap<
    KnownChannelProvider,
    ChannelVisualStatus
  >;
  failedRoomIds?: ReadonlySet<string>;
  filterMode: RoomFilterMode;
  locale: string;
  providedTreeModel?: AnotherMeTreeModel;
  relativeNow: number;
  revealSubItemsNonce: number;
  room: TeamHubRoomListItem;
  runningRoomIds?: ReadonlySet<string>;
  runningTasks: readonly TenantRunningTask[];
  sideChats: readonly TeamHubSideChatSummary[];
  tenantId: string;
  threads: readonly TeamHubRoomListItem[];
}) {
  const effectiveRunningIds = runningRoomIds ?? EMPTY_ID_SET;
  const effectiveFailedIds = failedRoomIds ?? EMPTY_ID_SET;
  const treeModel = useMemo(
    () =>
      providedTreeModel ??
      buildAnotherMeTreeModel({
        activeRoomId,
        channelRooms,
        channelStatusByProvider,
        failedRoomIds: effectiveFailedIds,
        filterMode,
        runningRoomIds: effectiveRunningIds,
        runningTasks,
        sideChats,
        threads,
      }),
    [
      activeRoomId,
      channelRooms,
      channelStatusByProvider,
      effectiveFailedIds,
      effectiveRunningIds,
      filterMode,
      providedTreeModel,
      runningTasks,
      sideChats,
      threads,
    ],
  );
  const totalSubItems = treeModel.totalSubItems;
  const hasVisibleSubItems = treeModel.visibleSubItemsCount > 0;
  const activeChildId = treeModel.rollup.hasActiveChild
    ? activeRoomId
    : undefined;
  const subItemsStorageKey = `linger:another-me-subitems:${tenantId}`;
  const [savedPreference, setSavedPreference] = useState<
    "expanded" | "collapsed" | null
  >(() => {
    try {
      const saved = window.sessionStorage.getItem(subItemsStorageKey);
      return saved === "expanded" || saved === "collapsed" ? saved : null;
    } catch {
      return null;
    }
  });
  const [prevActiveChildId, setPrevActiveChildId] = useState(activeChildId);
  const [prevFilterMode, setPrevFilterMode] = useState(filterMode);
  const [collapsedForActiveChildId, setCollapsedForActiveChildId] = useState<
    string | null
  >(null);
  const [filterOverride, setFilterOverride] = useState<{
    readonly expanded: boolean;
    readonly mode: RoomFilterMode;
  } | null>(null);
  if (prevActiveChildId !== activeChildId) {
    setPrevActiveChildId(activeChildId);
    if (collapsedForActiveChildId !== null) setCollapsedForActiveChildId(null);
    if (filterOverride !== null) setFilterOverride(null);
  }
  if (prevFilterMode !== filterMode) {
    setPrevFilterMode(filterMode);
    if (filterOverride !== null) setFilterOverride(null);
  }
  const [handledRevealNonce, setHandledRevealNonce] =
    useState(revealSubItemsNonce);
  if (handledRevealNonce !== revealSubItemsNonce) {
    setHandledRevealNonce(revealSubItemsNonce);
    if (collapsedForActiveChildId !== null) setCollapsedForActiveChildId(null);
    if (filterOverride !== null) setFilterOverride(null);
    if (filterMode === "all" && savedPreference !== "expanded") {
      setSavedPreference("expanded");
    }
  }
  const autoExpandForActiveChild =
    Boolean(activeChildId) && collapsedForActiveChildId !== activeChildId;
  const defaultExpanded =
    treeModel.rollup.hasRunningChild ||
    treeModel.rollup.unreadCount > 0 ||
    sideChats.length > 0 ||
    channelRooms.length > 0 ||
    treeModel.rollup.hasActiveChild;
  const subItemsExpanded =
    filterMode !== "all"
      ? hasVisibleSubItems &&
        (filterOverride?.mode === filterMode ? filterOverride.expanded : true)
      : totalSubItems > 0 &&
        (autoExpandForActiveChild ||
          (savedPreference !== null
            ? savedPreference === "expanded"
            : defaultExpanded));
  const parentActivityIso = resolveParentActivityIso({
    collapsed: totalSubItems > 0 && !subItemsExpanded,
    homeLatestMessageIso: room.latest_message?.created_at,
    rollup: treeModel.rollup,
  });
  const activityLabel = formatRelativeActivityTime(
    parentActivityIso,
    relativeNow,
  );
  const activityTitle = formatRelativeActivityTitle(
    parentActivityIso,
    locale,
    relativeNow,
  );
  function toggleSubItems() {
    const nextExpanded = !subItemsExpanded;
    if (filterMode !== "all") {
      setFilterOverride({ expanded: nextExpanded, mode: filterMode });
      return;
    }
    const nextPref = nextExpanded ? "expanded" : "collapsed";
    setSavedPreference(nextPref);
    setCollapsedForActiveChildId(
      !nextExpanded && activeChildId ? activeChildId : null,
    );
    try {
      window.sessionStorage.setItem(subItemsStorageKey, nextPref);
    } catch {
      // Expansion still works in memory when sessionStorage is unavailable.
    }
  }
  const showTreeToggle =
    filterMode === "all" ? totalSubItems > 0 : hasVisibleSubItems;
  return {
    activityLabel,
    activityTitle,
    effectiveFailedIds,
    effectiveRunningIds,
    hasVisibleSubItems,
    isAnotherMeCollapsed: showTreeToggle && !subItemsExpanded,
    showTreeToggle,
    subItemsExpanded,
    toggleSubItems,
    treeModel,
  };
}
