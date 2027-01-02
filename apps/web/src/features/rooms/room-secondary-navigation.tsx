import "@/app/room-chat-surface.css";

import { usePinnedGlance } from "./glance-preview-lingerx";
import { IdleSideChatsDialog } from "./safe-cleanup-lingerx/idle-side-chats-dialog";
import { useRoomRenderTiming } from "./room-render-timing";
/* oxlint-disable react-doctor/no-giant-component -- Navigation owns Room grouping, activity state, and the create-Agent flow so these controls share one sidebar lifecycle. */
import {
  Add01Icon,
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  DragDropVerticalIcon,
  PinIcon,
  Search01Icon,
  TickDouble02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type CSSProperties,
  type DragEvent,
  lazy,
  type MouseEvent,
  type PointerEvent,
  Suspense,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate } from "react-router";

import { useTheme } from "@/app/theme";
import {
  isEditableContextMenuTarget,
  type ActionMenuItem,
} from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
// LingerX: dynamic shell/python activity loading ring in sidebar rows.
import { AgentActivityLoadingRing } from "./activity-ring-lingerx/agent-activity-loading-ring";
import type { RoomRunningActivityKind } from "./activity-ring-lingerx/activity-ring-classifier";
import { showToast } from "@/components/ui/toast-store";
import { useCoreModuleEnabled } from "@/features/core-modules";
import { jumpPath } from "@/features/jump/jump-path";
import { jumpShortcutLabel } from "@/features/jump/jump-shortcut";
import { searchShortcutLabel } from "@/features/search/search-shortcut";
import { surprisePath } from "./surprise-room";
import { whoIsAwakePath } from "./who-is-awake";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { myRulesQueryOptions } from "@/features/settings/my-rules-queries";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { formatLocale } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatRelativeActivityTime,
  formatRelativeActivityTitle,
  useRelativeTimeClock,
} from "./relative-activity-time";
import { latestShadowLine } from "./shadow-line";

import { AgentCreateMenu } from "./agent-create-menu";
import {
  awayRecap,
  awayRecapVisible,
  readAwayRecapDismissal,
  subscribeAwayRecapDismissal,
  writeAwayRecapDismissal,
} from "./away-recap";
import { AwayRecapCard, type AwayRecapCatchUp } from "./away-recap-card";
import { beginCatchUp, readCatchUpWalk } from "./catch-up";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
  TeamHubTenant,
} from "@/features/teamhub/teamhub-types";

import { displayRoomLatestMessage } from "./cards/agent-opening";
import { ActorAvatar } from "./members/actor-avatar";
import { useAgentAvatarRecord } from "./members/actor-avatar-image";
import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "./members/agent-avatar";
import { RoomAvatar } from "./members/room-avatar";
import { spokenRoomFace } from "./members/room-spoken-face";
import type { ActionCenterTab } from "./action-center/action-center-summary";
import { useRecentlyCompletedTasks } from "./action-center/use-recently-completed-tasks";
import { QuietRemindersControl } from "./another-me-quiet-control";
import { useAnotherMeQuiet } from "./another-me-quiet";
import { PocketNoteLauncher } from "./pocket-notes/pocket-note-launcher";
import { useDraftRoomIds } from "./use-draft-room-ids";
import {
  groupRunningTasksByRoom,
  type TenantFailedRoomRun,
  type TenantRunningTask,
} from "./use-room-activity";
import {
  RoomFailureBadge,
  RoomRunningTasksBadge,
  WorkingNowStrip,
} from "./working-now-strip";
import {
  RECENTLY_COMPLETED_TTL_MS,
  trackRunsYouStarted,
  type FinishedRun,
  type RunYouStarted,
} from "./working-now";
import { RecordingEntry } from "./voice-control/recording-entry";
import { roomDisplayName } from "./room-display-name";
import { roomListMessages } from "./room-list.messages";
import { roomChatPath } from "./room-routes";
import { useRoomArchive } from "./use-room-archive";
import { useNavReorderFlip } from "./use-nav-reorder-flip";
import {
  useWorkingClock,
  workingDuration,
  type WorkingDuration,
} from "./working-duration";

import {
  AgentRowMenu,
  type ContextMenuPoint,
  NavRowInlineRename,
  pinnedFirst,
  type RoomOrganizationMenuActions,
  RoomRowMenu,
  useAgentRename,
  useMarkAllRoomsRead,
  useRoomMarkRead,
  useRoomPin,
  useRoomRename,
} from "./room-nav-actions";
import { markAllRoomsReadTargets } from "./room-mark-all-read";
import {
  isRoomMentionMuted,
  isRoomMentionSnoozed,
  useRoomMentionMute,
  useRoomMentionSnooze,
} from "./room-mention-snooze";
import {
  scrollAndHighlightRevealedElement,
  subscribeRevealCurrent,
} from "./primary-navigation/shell-navigation-bridge";
import { RoomListCopyMenu } from "./room-list-copy-menu";
import { roomMarkReadCursor } from "./room-mark-read";
import {
  clearRoomSnooze,
  isRoomSnoozed,
  roomSnoozedIds,
  useRoomSnooze,
} from "./room-snooze";
import { splitSnoozedRooms } from "./room-snooze-filter";
import {
  readRoomFilterMode,
  roomFilterRows,
  subscribeRoomUnreadFilter,
  writeRoomFilterMode,
  type RoomFilterMode,
} from "./room-unread-filter";
import {
  createRoomSideChat,
  invalidateRoomSideChats,
  tenantSideChatsQueryOptions,
  updateRoomSideChat,
} from "./side-chat/side-chat-queries";
import { resolveNextRoomIdAfterClose } from "./side-chat/side-chat-strip-helpers";
import { sideChatMessages } from "./side-chat/side-chat.messages";
import {
  filterVisibleSideChats,
  indexActiveSideChats,
  resolveParentActivityIso,
  readCollapsedSideChatParents,
  summarizeParentSideChats,
  writeCollapsedSideChatParents,
  type ParentSideChatRollup,
} from "./side-chat/sidebar-side-chats";
import {
  SidebarSideChatList,
  SideChatTreeToggle,
} from "./side-chat/sidebar-side-chat-tree";
import {
  AnotherMeAddMenuButton,
  AnotherMeCardContextMenu,
  AnotherMeSubItemsTree,
  AnotherMeTreeToggle,
} from "./side-chat/another-me-channels-lingerx/another-me-subitems-tree";
import { anotherMeChannelsMessages } from "./side-chat/another-me-channels-lingerx/another-me-channels.messages";
import {
  buildAnotherMeTreeModel,
  type AnotherMeTreeModel,
} from "./side-chat/another-me-channels-lingerx/another-me-tree-model";
import {
  normalizeChannelProvider,
  type KnownChannelProvider,
} from "./side-chat/another-me-channels-lingerx/channel-registry";
import {
  useChannelRuntimeStatusMap,
  type ChannelVisualStatus,
} from "./side-chat/another-me-channels-lingerx/use-channel-runtime-status";
import type { CustomSectionDialogIntent } from "./sidebar-organization/custom-section-dialog";
import {
  assignRoomToCustomSection,
  buildSidebarSections,
  createCustomSection,
  customSectionKey,
  deleteCustomSection,
  findRoomCustomSectionId,
  hasDuplicateSectionName,
  renameCustomSection,
  setSidebarSortMode,
  toggleSidebarSectionCollapsed,
  type SidebarSection,
} from "./sidebar-organization/sidebar-organization";
import {
  buildSidebarCustomizePopoverData,
  collectCustomSectionsWithPinned,
  expandCollapsedSectionsForReveal,
  isCustomSectionPinned,
} from "./sidebar-organization/global-pinned-lingerx";
import {
  CustomSectionContextMenuHost,
  GlobalPinnedSection,
  PinnedTypeCue,
} from "./sidebar-organization/global-pinned-section";
import { useGlobalPinnedSidebar } from "./sidebar-organization/use-global-pinned-sidebar";
import { resolveCollapsedRowSignal } from "./sidebar-stream-lingerx/collapsed-row-signal";
import {
  pickNextFolderPendingTarget,
  summarizeCustomFolderNeedsYou,
  type CustomFolderNeedsYouSummary,
} from "./sidebar-stream-lingerx/folder-needs-you";
import { FolderNeedsYouBadge } from "./sidebar-stream-lingerx/folder-needs-you-badge";
import { createSourceJumpState } from "./source-jump";
import { useSidebarStreamPreferences } from "./sidebar-stream-lingerx/sidebar-stream-storage";
import {
  ActiveHiddenSectionFallback,
  HiddenSectionsNoticeBar,
  StatusGroupedSidebarStream,
  StatusViewModeChip,
} from "./sidebar-stream-lingerx/status-grouped-stream";
import {
  applySidebarSectionVisibility,
  partitionRoomsByStatus,
  type StatusStreamBucketId,
} from "./sidebar-stream-lingerx/status-stream-model";
import type { RoomSidebarSortMode } from "./sidebar-organization/sidebar-organization-storage";
import { useSyncedRoomSidebarOrganization } from "./sidebar-organization/sidebar-organization-sync";
import { SidebarSectionHeader } from "./sidebar-organization/sidebar-section-header";
import {
  SidebarActiveFilterChip,
  SidebarFilterSortMenu,
} from "./sidebar-organization/sidebar-sort-menu";
import {
  AgentHostTag,
  SidebarComputerGroupHeader,
} from "./agent-computer-badge";
import type { AgentComputerIdentity } from "./agent-computer-identity";
import { LayoutLauncher } from "./living-ui/launcher";
import { useAgentLayout } from "./living-ui/use-agent-layout";
import { ArchivedRoomsSection } from "./archived-rooms-section";
import { resolveLayoutPolicyFromContext } from "./interface-mode/layout-policy";
import { useInterfaceMode } from "./interface-mode/workspace-context";
import { groupDirectRoomsByPurpose } from "@/features/helpers/profile";
import {
  HelperPurposeSidebarGroups,
  SidebarHelperDialogsHost,
} from "@/features/helpers/helper-sidebar-sections";
import { useSidebarHelpers } from "@/features/helpers/use-sidebar-helpers";
const QuickCreateLocalAgentDialog = lazy(async () => ({
  default: (await import("./quick-create-local-agent-dialog"))
    .QuickCreateLocalAgentDialog,
}));
const CustomSectionDialog = lazy(async () => ({
  default: (await import("./sidebar-organization/custom-section-dialog"))
    .CustomSectionDialog,
}));
const LazyRoomDeleteDialog = lazy(async () => ({
  default: (await import("./room-delete-dialog")).RoomDeleteDialog,
}));
const CustomizeSidebarSectionsPopover = lazy(async () => ({
  default: (
    await import("./sidebar-stream-lingerx/customize-sidebar-sections-popover")
  ).CustomizeSidebarSectionsPopover,
}));

const EMPTY_RUNNING_TASKS: readonly TenantRunningTask[] = [];
const EMPTY_SIDE_CHATS: readonly TeamHubSideChatSummary[] = [];
const EMPTY_NEEDS_YOU_DECISIONS: readonly TeamHubNeedsYouDecisionItem[] = [];

export function RoomSecondaryNavigation({
  accountId,
  activeNeedsYouDecisions = EMPTY_NEEDS_YOU_DECISIONS,
  activeRoomId,
  activityHealthy = true,
  actorId,
  anotherMeRoomId,
  inert = false,
  navigationStatus,
  needsYouCount = 0,
  onCloseMobile,
  onCollapse,
  onCreateRoom,
  onOpenActionCenter,
  onOpenJump,
  onOpenSearch,
  rooms,
  failedRoomIds = [],
  failedRoomsByRoomId,
  runningCount,
  runningRoomActivities,
  runningRoomIds = [],
  runningTasks = EMPTY_RUNNING_TASKS,
  runningTasksByRoom,
  tenant,
}: {
  /** Scopes the away recap's dismissal to this Account in this Tenant. */
  accountId?: string;
  /** Active unsnoozed pending decisions used for custom folder direct-jump badges. */
  activeNeedsYouDecisions?: readonly TeamHubNeedsYouDecisionItem[];
  activeRoomId?: string;
  /** False when the latest room-activity refresh errored or paused. */
  activityHealthy?: boolean;
  /** The signed-in actor in this tenant, so a run they started can be told apart. */
  actorId?: string;
  anotherMeRoomId?: string;
  /** True while a blocking gate covers the shell so background polling stays quiet. */
  inert?: boolean;
  navigationStatus?: ReactNode;
  /** Unified deduplicated Action Center Needs You count. */
  needsYouCount?: number;
  onCloseMobile: () => void;
  /**
   * Given on the desktop app: the header carries the module title and a
   * collapse control.
   */
  onCollapse?: () => void;
  onCreateRoom: () => void;
  onOpenActionCenter?: (tab?: ActionCenterTab) => void;
  onOpenJump?: () => void;
  onOpenSearch?: () => void;
  rooms: TeamHubRoomListItem[];
  failedRoomIds?: readonly string[];
  failedRoomsByRoomId?: ReadonlyMap<string, TenantFailedRoomRun>;
  /** Unified deduplicated Action Center Running count. */
  runningCount?: number;
  /** LingerX: server-classified bounded tool activity per running Room (shell/python). */
  runningRoomActivities?: Readonly<Record<string, RoomRunningActivityKind>>;
  runningRoomIds?: readonly string[];
  runningTasks?: readonly TenantRunningTask[];
  runningTasksByRoom?: ReadonlyMap<string, readonly TenantRunningTask[]>;
  tenant: TeamHubTenant;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const relativeNow = useRelativeTimeClock();
  const hasAgentRooms = useMemo(
    () =>
      rooms.some(
        (room) =>
          (room.kind === "direct" && room.direct_peer?.kind === "agent") ||
          (anotherMeRoomId !== undefined && room.id === anotherMeRoomId),
      ),
    [anotherMeRoomId, rooms],
  );
  const layout = useAgentLayout({
    accountId,
    client,
    currentActorId: actorId,
    enabled: !inert && hasAgentRooms,
    rooms,
    tenantId: tenant.id,
  });
  const tenantSideChatsQuery = useQuery({
    ...tenantSideChatsQueryOptions(client, tenant.id),
    enabled: typeof client.api?.GET === "function",
  });
  const sideChatIndex = useMemo(
    () => indexActiveSideChats(tenantSideChatsQuery.data?.items ?? []),
    [tenantSideChatsQuery.data?.items],
  );
  const activeSideChatParentRoomId = activeRoomId
    ? sideChatIndex.parentBySideChatId.get(activeRoomId)
    : undefined;
  const effectiveActiveParentRoomId =
    activeSideChatParentRoomId ?? activeRoomId;
  const [collapsedSideChatState, setCollapsedSideChatState] = useState<{
    readonly collapsed: ReadonlySet<string>;
    readonly tenantId: string;
  }>(() => ({
    collapsed: readCollapsedSideChatParents(tenant.id),
    tenantId: tenant.id,
  }));
  const collapsedSideChatParents =
    collapsedSideChatState.tenantId === tenant.id
      ? collapsedSideChatState.collapsed
      : readCollapsedSideChatParents(tenant.id);
  const toggleSideChatParent = useCallback(
    (roomId: string) => {
      setCollapsedSideChatState((current) => {
        const base =
          current.tenantId === tenant.id
            ? current.collapsed
            : readCollapsedSideChatParents(tenant.id);
        const next = new Set(base);
        if (next.has(roomId)) {
          next.delete(roomId);
        } else {
          next.add(roomId);
        }
        writeCollapsedSideChatParents(tenant.id, next);
        return { collapsed: next, tenantId: tenant.id };
      });
    },
    [tenant.id],
  );
  const expandSideChatParent = useCallback(
    (roomId: string) => {
      setCollapsedSideChatState((current) => {
        const base =
          current.tenantId === tenant.id
            ? current.collapsed
            : readCollapsedSideChatParents(tenant.id);
        if (!base.has(roomId)) return current;
        const next = new Set(base);
        next.delete(roomId);
        writeCollapsedSideChatParents(tenant.id, next);
        return { collapsed: next, tenantId: tenant.id };
      });
    },
    [tenant.id],
  );
  useEffect(() => {
    if (activeSideChatParentRoomId) {
      expandSideChatParent(activeSideChatParentRoomId);
    }
  }, [activeSideChatParentRoomId, expandSideChatParent]);
  const searchTitle = t(roomListMessages.searchShortcut, {
    shortcut: searchShortcutLabel(),
  });
  const rules = useQuery({
    ...myRulesQueryOptions(client, tenant.id),
    enabled: Boolean(anotherMeRoomId) && typeof client.api?.GET === "function",
    staleTime: 60_000,
  });
  const shadowLine = rules.data
    ? latestShadowLine(rules.data.divergences, Date.now(), t)
    : undefined;
  const [createLocalAgentOpen, setCreateLocalAgentOpen] = useState(false);
  const [filterSortMenuOpen, setFilterSortMenuOpen] = useState(false);
  const interfaceMode = useInterfaceMode();
  const layoutPolicy = resolveLayoutPolicyFromContext(interfaceMode);
  const [filterMode, setFilterModeState] = useState<RoomFilterMode>(() =>
    readRoomFilterMode(accountId),
  );
  // Clearing this browser's preferences elsewhere returns the filter to All.
  useEffect(() => {
    const refresh = () => setFilterModeState(readRoomFilterMode(accountId));
    refresh();
    return subscribeRoomUnreadFilter(refresh);
  }, [accountId]);
  function setFilterMode(next: RoomFilterMode) {
    setFilterModeState(next);
    writeRoomFilterMode(accountId, next);
  }
  const mentionSnooze = useRoomMentionSnooze(accountId);
  const mentionMute = useRoomMentionMute(accountId);
  const roomSnooze = useRoomSnooze(accountId);
  const [organization, updateOrganization] = useSyncedRoomSidebarOrganization({
    accountId,
    client,
    tenantId: tenant.id,
  });
  const [sectionDialogIntent, setSectionDialogIntent] =
    useState<CustomSectionDialogIntent | null>(null);
  const [manualOrderNoticeVisible, setManualOrderNoticeVisible] =
    useState(false);
  // Rows judge expiry against this reading, so a snooze that ends passes on
  // the next render without a cleanup step.
  const now = new Date();
  const runningRooms = useMemo(() => new Set(runningRoomIds), [runningRoomIds]);
  const [runsYouStarted, setRunsYouStarted] = useState<{
    finished: FinishedRun[];
    started: RunYouStarted[];
  }>({ finished: [], started: [] });
  useEffect(() => {
    setRunsYouStarted((current) => {
      const next = trackRunsYouStarted({
        activeRoomId,
        actorId,
        anotherMeRoomId,
        failedRoomIds,
        finished: current.finished,
        rooms,
        runningRoomIds,
        started: current.started,
      });
      return sameRunTrack(current, next) ? current : next;
    });
  }, [
    activeRoomId,
    actorId,
    anotherMeRoomId,
    failedRoomIds,
    rooms,
    runningRoomIds,
  ]);
  const failedRooms = useMemo(() => new Set(failedRoomIds), [failedRoomIds]);
  const sideChatRollupByParentId = useMemo(() => {
    const rollups = new Map<string, ParentSideChatRollup>();
    for (const [parentId, items] of sideChatIndex.byParentRoomId) {
      rollups.set(
        parentId,
        summarizeParentSideChats({
          activeRoomId,
          failedRoomIds: failedRooms,
          runningRoomIds: runningRooms,
          sideChats: items,
        }),
      );
    }
    return rollups;
  }, [activeRoomId, failedRooms, runningRooms, sideChatIndex.byParentRoomId]);
  const extraUnreadRoomIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [parentId, rollup] of sideChatRollupByParentId) {
      if (rollup.unreadCount > 0) ids.add(parentId);
    }
    return ids;
  }, [sideChatRollupByParentId]);
  const extraUnreadByRoomId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const [parentId, rollup] of sideChatRollupByParentId) {
      if (rollup.unreadCount > 0) counts.set(parentId, rollup.unreadCount);
    }
    return counts;
  }, [sideChatRollupByParentId]);
  const latestActivityByRoomId = useMemo(() => {
    const timestamps = new Map<string, number>();
    for (const [parentId, rollup] of sideChatRollupByParentId) {
      if (rollup.latestActivityMs > 0) {
        timestamps.set(parentId, rollup.latestActivityMs);
      }
    }
    return timestamps;
  }, [sideChatRollupByParentId]);
  const draftRoomIds = useDraftRoomIds(accountId, tenant.id);
  const effectiveRunningTasksByRoom = useMemo(
    () => runningTasksByRoom ?? groupRunningTasksByRoom(runningTasks),
    [runningTasks, runningTasksByRoom],
  );
  const recentlyCompleted = useRecentlyCompletedTasks({
    activityHealthy,
    runningTasks,
    tenantId: tenant.id,
    ttlMs: RECENTLY_COMPLETED_TTL_MS,
  });

  function handleDismissFinished(roomId: string) {
    setRunsYouStarted((current) => ({
      ...current,
      finished: current.finished.filter((run) => run.roomId !== roomId),
    }));
  }

  const effectiveRunningCount = useMemo(() => {
    if (runningCount !== undefined) return runningCount;
    const taskCoveredRoomIds = new Set<string>();
    for (const task of runningTasks) {
      if (task.origin_room_id) taskCoveredRoomIds.add(task.origin_room_id);
      if (task.assignee_room_id) taskCoveredRoomIds.add(task.assignee_room_id);
    }
    const runningSet = new Set(runningRoomIds);
    let extraRooms = 0;
    for (const room of rooms) {
      if (
        !room.archived_at &&
        runningSet.has(room.id) &&
        !taskCoveredRoomIds.has(room.id)
      ) {
        extraRooms += 1;
      }
    }
    return runningTasks.length + extraRooms;
  }, [rooms, runningCount, runningRoomIds, runningTasks]);

  const clockIds = useMemo(
    () => [...runningRoomIds, ...runningTasks.map((task) => task.task_id)],
    [runningRoomIds, runningTasks],
  );
  const workingClock = useWorkingClock(clockIds);
  const durationFor = (roomId: string) =>
    workingDuration(workingClock.since[roomId], workingClock.now);
  const catchUpCount = beginCatchUp(rooms).rooms.length;
  const storedCatchUp = accountId
    ? readCatchUpWalk(accountId, tenant.id)
    : undefined;
  const remainingCatchUpCount =
    storedCatchUp && storedCatchUp.index < storedCatchUp.rooms.length
      ? storedCatchUp.rooms.length - storedCatchUp.index
      : 0;
  const recap = useMemo(
    () => awayRecap(rooms, activeRoomId),
    [activeRoomId, rooms],
  );
  const recapScopeKey = `${accountId}:${tenant.id}`;
  const [recapDismissal, setRecapDismissal] = useState<{
    at: string | null;
    scopeKey: string;
  }>(() => ({
    at: readAwayRecapDismissal(accountId, tenant.id),
    scopeKey: recapScopeKey,
  }));
  const awayRecapDismissedAt =
    recapDismissal.scopeKey === recapScopeKey
      ? recapDismissal.at
      : readAwayRecapDismissal(accountId, tenant.id);
  useEffect(
    () =>
      subscribeAwayRecapDismissal(accountId, tenant.id, (cutoff) => {
        setRecapDismissal({
          at: cutoff,
          scopeKey: `${accountId}:${tenant.id}`,
        });
      }),
    [accountId, tenant.id],
  );
  const showingAwayRecap =
    !navigationStatus && awayRecapVisible(recap, awayRecapDismissedAt);
  function dismissAwayRecap(cutoff: string) {
    writeAwayRecapDismissal(accountId, tenant.id, cutoff);
    setRecapDismissal({ at: cutoff, scopeKey: recapScopeKey });
  }
  const catchUpAction: AwayRecapCatchUp | undefined =
    catchUpCount > 0 || remainingCatchUpCount > 0
      ? {
          ariaLabel:
            catchUpCount > 0
              ? t(roomListMessages.catchUpChats, { count: catchUpCount })
              : t(roomListMessages.resumeCatchUpChats, {
                  count: remainingCatchUpCount,
                }),
          count: catchUpCount > 0 ? catchUpCount : remainingCatchUpCount,
          label: t(
            catchUpCount > 0
              ? roomListMessages.catchUp
              : roomListMessages.resumeCatchUp,
          ),
          onClick: onCloseMobile,
        }
      : undefined;
  const visibleRoomIds = useMemo(
    () =>
      new Set(
        rooms.flatMap((room) =>
          room.parent_room_id ? [room.parent_room_id] : [room.id],
        ),
      ),
    [rooms],
  );
  const anotherMeRoom = rooms.find((room) => room.id === anotherMeRoomId);
  const allChats = rooms.filter(
    (room) =>
      !room.channel &&
      (room.kind === "room" ||
        (room.kind === "direct" &&
          room.id !== anotherMeRoomId &&
          room.direct_peer?.kind === "agent")),
  );
  const channelRooms = useMemo(
    () =>
      rooms.filter(
        (room) => Boolean(room.channel) && visibleRoomIds.has(room.id),
      ),
    [rooms, visibleRoomIds],
  );
  const hasIMessageChannelRoom = useMemo(
    () =>
      channelRooms.some(
        (room) => normalizeChannelProvider(room.channel) === "imessage",
      ),
    [channelRooms],
  );
  const hasNetworkChannelRoom = useMemo(
    () =>
      channelRooms.some((room) => {
        const provider = normalizeChannelProvider(room.channel);
        return Boolean(provider && provider !== "imessage");
      }),
    [channelRooms],
  );
  const channelRuntimeStatus = useChannelRuntimeStatusMap({
    enabled: !inert && channelRooms.length > 0,
    hasIMessageRoom: hasIMessageChannelRoom,
    hasNetworkChannelRoom,
  });
  const chats = pinnedFirst(
    allChats
      .filter((room) => !room.archived_at && !room.direct_peer_archived)
      .sort(
        (left, right) =>
          Date.parse(right.latest_message?.created_at ?? right.created_at) -
          Date.parse(left.latest_message?.created_at ?? left.created_at),
      ),
  );
  const archivedChats = allChats
    .filter((room) => Boolean(room.archived_at || room.direct_peer_archived))
    .sort(
      (left, right) =>
        Date.parse(right.archived_at ?? right.updated_at) -
        Date.parse(left.archived_at ?? left.updated_at),
    );
  const [cleanupParent, setCleanupParent] = useState<string>();
  const roomArchive = useRoomArchive(tenant.id, { showErrorToast: true });
  const sidebarHelpers = useSidebarHelpers({
    accountId,
    actorId,
    agents: layout.agents,
    client,
    restoreRoomArchive: (input) => roomArchive.mutateAsync(input),
    rooms,
    t,
    tenantId: tenant.id,
  });
  const canArchiveOrRestoreRoom = (room: TeamHubRoomListItem) =>
    (room.kind === "direct" &&
      (room.direct_peer_active === false ||
        Boolean(room.direct_peer_archived))) ||
    (room.kind === "room" &&
      Boolean(actorId) &&
      room.created_by?.id === actorId);
  const roomPin = useRoomPin(tenant.id);
  const roomMarkRead = useRoomMarkRead(tenant.id);
  const markAllRead = useMarkAllRoomsRead(tenant.id);
  const markAllReadRooms = useMemo(
    () => [...chats, ...channelRooms],
    [channelRooms, chats],
  );
  // Every chat and channel row can acknowledge a cursor, including a
  // filtered-out or snoozed one: the action clears the Room, not just what
  // the list shows.
  const unreadRoomCount = markAllRoomsReadTargets(markAllReadRooms).length;
  const roomRename = useRoomRename(tenant.id);
  const agentRename = useAgentRename(tenant.id);
  const [rawOpenMenu, setRawOpenMenu] = useState<{
    accountId: string | undefined;
    anchorPoint: ContextMenuPoint | null;
    roomId: string;
    tenantId: string;
  } | null>(null);
  const openMenu =
    rawOpenMenu?.tenantId === tenant.id && rawOpenMenu.accountId === accountId
      ? rawOpenMenu
      : null;
  const clearRoomMenu = useCallback(() => setRawOpenMenu(null), []);
  const [renaming, setRenaming] = useState<
    | { kind: "room"; roomId: string }
    | {
        agentId: string;
        expectedConfigurationRevision: number;
        kind: "agent";
        roomId: string;
      }
    | null
  >(null);
  const [deletingRoom, setDeletingRoom] = useState<{
    active: boolean;
    room: TeamHubRoomListItem;
  } | null>(null);
  function togglePin(room: TeamHubRoomListItem) {
    roomPin.mutate({ pinned: !room.pinned_at, roomId: room.id });
  }
  // A snoozed row's Unpin writes through the same pin mutation as the row
  // button, so only this attempt's failure needs its own report.
  const [unpinFailed, setUnpinFailed] = useState(false);
  function unpinSnoozedRoom(roomId: string) {
    setUnpinFailed(false);
    roomPin.mutate(
      { pinned: false, roomId },
      {
        onError: () => setUnpinFailed(true),
        onSuccess: () => setUnpinFailed(false),
      },
    );
  }
  function handleMenuOpenChange(roomId: string, nextOpen: boolean) {
    if (nextOpen) globalPinned.closeCustomSectionMenu();
    setRawOpenMenu((current) => {
      if (nextOpen) {
        return { accountId, anchorPoint: null, roomId, tenantId: tenant.id };
      }
      return current?.roomId === roomId ? null : current;
    });
  }
  function handleRowContextMenu(
    event: MouseEvent<HTMLDivElement>,
    roomId: string,
  ) {
    if (
      renaming?.roomId === roomId ||
      event.defaultPrevented ||
      event.shiftKey ||
      isEditableContextMenuTarget(event.target)
    ) {
      return;
    }
    if (window.getSelection()?.toString()) return;
    event.preventDefault();
    globalPinned.closeCustomSectionMenu();
    const isKeyboard = event.clientX === 0 && event.clientY === 0;
    setRawOpenMenu({
      accountId,
      anchorPoint: isKeyboard ? null : { x: event.clientX, y: event.clientY },
      roomId,
      tenantId: tenant.id,
    });
  }
  const visibleAnotherMeRoom =
    anotherMeRoom && visibleRoomIds.has(anotherMeRoom.id)
      ? anotherMeRoom
      : undefined;
  const anotherMeThreads = useMemo(() => {
    if (!visibleAnotherMeRoom) return [] as TeamHubRoomListItem[];
    const matching = rooms
      .filter(
        (room) =>
          room.kind === "thread" &&
          room.parent_room_id === visibleAnotherMeRoom.id &&
          !room.archived_at,
      )
      .sort(
        (left, right) =>
          Date.parse(
            right.latest_message?.created_at ??
              right.updated_at ??
              right.created_at,
          ) -
          Date.parse(
            left.latest_message?.created_at ??
              left.updated_at ??
              left.created_at,
          ),
      );
    const topFive = matching.slice(0, 5);
    if (activeRoomId && !topFive.some((room) => room.id === activeRoomId)) {
      const activeThread = matching.find((room) => room.id === activeRoomId);
      if (activeThread) return [activeThread, ...topFive.slice(0, 4)];
    }
    return topFive;
  }, [activeRoomId, rooms, visibleAnotherMeRoom]);
  const [revealMessagesNonce, setRevealMessagesNonce] = useState(0);
  const [revealArchivedNonce, setRevealArchivedNonce] = useState(0);
  const [revealAnotherMeNonce, setRevealAnotherMeNonce] = useState(0);
  const [revealTarget, setRevealTarget] = useState<{
    readonly roomId: string;
    readonly seq: number;
  } | null>(null);
  const runningSubItemRoomIds = useMemo(() => {
    const ids = new Set(runningRoomIds);
    for (const roomId of effectiveRunningTasksByRoom.keys()) {
      ids.add(roomId);
    }
    return ids;
  }, [effectiveRunningTasksByRoom, runningRoomIds]);
  const activeActivityRoomIds = useMemo(() => {
    const ids = new Set(runningSubItemRoomIds);
    for (const [parentId, rollup] of sideChatRollupByParentId) {
      if (rollup.hasRunningChild) {
        ids.add(parentId);
      }
    }
    return ids;
  }, [runningSubItemRoomIds, sideChatRollupByParentId]);
  const visibleChats = chats.filter((room) => visibleRoomIds.has(room.id));
  const unreadChannelCount = channelRooms.filter(
    (room) => room.unread_message_count > 0 || room.unread_mention_count > 0,
  ).length;
  const runningChannelCount = channelRooms.filter((room) =>
    activeActivityRoomIds.has(room.id),
  ).length;
  const unreadChatCount =
    visibleChats.filter(
      (room) =>
        room.unread_message_count > 0 ||
        room.unread_mention_count > 0 ||
        extraUnreadRoomIds.has(room.id),
    ).length + unreadChannelCount;
  const mentionChatCount = visibleChats.filter(
    (room) => room.unread_mention_count > 0,
  ).length;
  const runningChatCount =
    visibleChats.filter((room) => activeActivityRoomIds.has(room.id)).length +
    runningChannelCount;
  const filterCounts = {
    mentions: mentionChatCount,
    running: runningChatCount,
    unread: unreadChatCount,
  };
  const activeFilterCount =
    filterMode === "unread"
      ? unreadChatCount
      : filterMode === "mentions"
        ? mentionChatCount
        : filterMode === "running"
          ? runningChatCount
          : 0;
  const listedChats = roomFilterRows(
    visibleChats,
    effectiveActiveParentRoomId,
    filterMode,
    activeActivityRoomIds,
    extraUnreadRoomIds,
  );
  // A snoozed Room leaves the list until its instant passes; the active Room
  // stays, so opening one never hides it. Hidden rows are still the same Rooms
  // with the same unread counts, listed behind the snoozed line.
  const { hidden: snoozedChats, visible: shownChats } = splitSnoozedRooms(
    listedChats,
    roomSnoozedIds(roomSnooze, now),
    effectiveActiveParentRoomId,
  );
  const sections = useMemo(
    () =>
      buildSidebarSections({
        activeActivityRoomIds,
        extraUnreadByRoomId,
        filterMode,
        latestActivityByRoomId,
        organization,
        rooms: shownChats,
        runningRoomIds: runningRooms,
        runningTasksByRoom: effectiveRunningTasksByRoom,
      }),
    [
      activeActivityRoomIds,
      effectiveRunningTasksByRoom,
      extraUnreadByRoomId,
      filterMode,
      latestActivityByRoomId,
      organization,
      runningRooms,
      shownChats,
    ],
  );
  const {
    preferences: streamPreferences,
    resetHiddenSections,
    setViewMode,
    toggleSectionVisibility,
  } = useSidebarStreamPreferences(accountId, tenant.id);
  const canPinOnServer = typeof client.api?.PUT === "function";
  const handleManualOrderSwitch = useCallback(
    () => setManualOrderNoticeVisible(true),
    [],
  );
  const globalPinned = useGlobalPinnedSidebar({
    accountId,
    activeActivityRoomIds,
    activeRoomId,
    canPinOnServer,
    effectiveActiveParentRoomId,
    effectiveRunningTasksByRoom,
    extraUnreadByRoomId,
    filterMode,
    hiddenSectionIds: streamPreferences.hiddenSectionIds,
    latestActivityByRoomId,
    onClearRoomMenu: clearRoomMenu,
    onPinRoom: roomPin.mutate,
    onSwitchedToManual: handleManualOrderSwitch,
    organization,
    runningRooms,
    sections,
    shownChats,
    tenantId: tenant.id,
    updateOrganization,
    viewMode: streamPreferences.viewMode,
  });
  const { allVisibleUnpinnedIds, dragDrop, roomById } = globalPinned;
  const [customizePopoverState, setCustomizePopoverState] = useState<{
    readonly anchorEl: HTMLElement | null;
    readonly tenantId: string;
  } | null>(null);
  const customizeSectionsOpen = customizePopoverState?.tenantId === tenant.id;
  const navRef = useRef<HTMLElement>(null);
  const openCustomizeSections = useCallback(() => {
    const anchorEl =
      navRef.current?.querySelector<HTMLElement>(
        '[data-testid="sidebar-filter-sort-trigger"]',
      ) ?? null;
    setCustomizePopoverState({ anchorEl, tenantId: tenant.id });
  }, [tenant.id]);
  const closeCustomizeSections = useCallback((restoreFocus = false) => {
    setCustomizePopoverState(null);
    if (restoreFocus) {
      requestAnimationFrame(() => {
        navRef.current
          ?.querySelector<HTMLElement>(
            '[data-testid="sidebar-filter-sort-trigger"]',
          )
          ?.focus();
      });
    }
  }, []);
  const [statusBucketCollapsedState, setStatusBucketCollapsedState] = useState<{
    readonly collapsed: Partial<Record<StatusStreamBucketId, boolean>>;
    readonly tenantId: string;
  }>(() => ({ collapsed: {}, tenantId: tenant.id }));
  const statusCollapsedBuckets =
    statusBucketCollapsedState.tenantId === tenant.id
      ? statusBucketCollapsedState.collapsed
      : {};
  const toggleStatusBucket = useCallback(
    (bucketId: StatusStreamBucketId) => {
      setStatusBucketCollapsedState((current) => {
        const base = current.tenantId === tenant.id ? current.collapsed : {};
        return {
          collapsed: { ...base, [bucketId]: !base[bucketId] },
          tenantId: tenant.id,
        };
      });
    },
    [tenant.id],
  );
  const statusBuckets = useMemo(
    () =>
      streamPreferences.viewMode === "status"
        ? partitionRoomsByStatus({
            activeActivityRoomIds,
            extraUnreadByRoomId,
            failedRoomIds: failedRooms,
            failedRoomsByRoomId,
            latestActivityByRoomId,
            rooms:
              globalPinned.statusDedupRoomIds.size > 0
                ? shownChats.filter(
                    (room) => !globalPinned.statusDedupRoomIds.has(room.id),
                  )
                : shownChats,
            runningRoomIds: runningRooms,
            runningTasksByRoom: effectiveRunningTasksByRoom,
            sideChatRollupByParentId,
          })
        : [],
    [
      activeActivityRoomIds,
      effectiveRunningTasksByRoom,
      extraUnreadByRoomId,
      failedRooms,
      failedRoomsByRoomId,
      globalPinned.statusDedupRoomIds,
      latestActivityByRoomId,
      runningRooms,
      shownChats,
      sideChatRollupByParentId,
      streamPreferences.viewMode,
    ],
  );
  const customSectionVisibilityIds = useMemo(
    () => organization.customSections.map((item) => customSectionKey(item.id)),
    [organization.customSections],
  );
  const visibilityResult = useMemo(
    () =>
      applySidebarSectionVisibility({
        activeRoomId,
        archivedRooms: archivedChats,
        customSectionIds: customSectionVisibilityIds,
        effectiveActiveParentRoomId,
        hiddenSectionIds: streamPreferences.hiddenSectionIds,
        sections: globalPinned.effectiveSections,
      }),
    [
      activeRoomId,
      archivedChats,
      customSectionVisibilityIds,
      effectiveActiveParentRoomId,
      globalPinned.effectiveSections,
      streamPreferences.hiddenSectionIds,
    ],
  );
  const customizePopoverData = useMemo(
    () =>
      buildSidebarCustomizePopoverData({
        activeRoomId,
        archivedChats,
        customSections: organization.customSections,
        effectiveActiveParentRoomId,
        effectiveSections: globalPinned.effectiveSections,
        globalPinnedEntries: globalPinned.globalPinnedEntries,
        sections,
        snoozedCount: snoozedChats.length,
      }),
    [
      activeRoomId,
      archivedChats,
      effectiveActiveParentRoomId,
      globalPinned.effectiveSections,
      globalPinned.globalPinnedEntries,
      organization.customSections,
      sections,
      snoozedChats.length,
    ],
  );
  const orderedShownChats = useMemo(
    () => globalPinned.effectiveSections.flatMap((section) => section.rooms),
    [globalPinned.effectiveSections],
  );
  const allRoomsById = useMemo(
    () => new Map(rooms.map((room) => [room.id, room])),
    [rooms],
  );
  const folderNeedsYouBySectionId = useMemo(() => {
    const summaries = new Map<string, CustomFolderNeedsYouSummary>();
    for (const section of collectCustomSectionsWithPinned(
      sections,
      globalPinned.visibleGlobalPinnedEntries,
    )) {
      const summary = summarizeCustomFolderNeedsYou({
        activeDecisions: activeNeedsYouDecisions,
        allRoomsById,
        parentBySideChatId: sideChatIndex.parentBySideChatId,
        runningTasksByRoom: effectiveRunningTasksByRoom,
        section,
        tenantId: tenant.id,
      });
      if (summary && summary.pendingCount > 0) {
        summaries.set(section.id, summary);
      }
    }
    return summaries;
  }, [
    activeNeedsYouDecisions,
    allRoomsById,
    effectiveRunningTasksByRoom,
    globalPinned.visibleGlobalPinnedEntries,
    sections,
    sideChatIndex.parentBySideChatId,
    tenant.id,
  ]);

  const handleSortModeChange = useCallback(
    (mode: RoomSidebarSortMode) => {
      updateOrganization((current) =>
        setSidebarSortMode(current, mode, allVisibleUnpinnedIds),
      );
      if (mode !== "manual") {
        setManualOrderNoticeVisible(false);
      }
    },
    [allVisibleUnpinnedIds, updateOrganization],
  );

  const handleMoveToSection = useCallback(
    (room: TeamHubRoomListItem, targetSectionId: string | null) => {
      if (targetSectionId !== null && room.pinned_at && canPinOnServer) {
        roomPin.mutate({ pinned: false, roomId: room.id });
      }
      updateOrganization((current) =>
        assignRoomToCustomSection(current, room.id, targetSectionId),
      );
    },
    [canPinOnServer, roomPin, updateOrganization],
  );

  const handleCreateSection = useCallback(
    (name: string, initialRoomId?: string) => {
      if (initialRoomId) {
        const initialRoom = roomById.get(initialRoomId);
        if (initialRoom?.pinned_at && canPinOnServer) {
          roomPin.mutate({ pinned: false, roomId: initialRoomId });
        }
      }
      updateOrganization(
        (current) =>
          createCustomSection(current, name, { initialRoomId })?.organization ??
          current,
      );
    },
    [canPinOnServer, roomById, roomPin, updateOrganization],
  );

  const listRef = useRef<HTMLDivElement>(null);
  const revealContextRef = useRef({
    activeRoomId,
    anotherMeRoomId,
    anotherMeThreadIds: new Set<string>(),
    archivedRoomIds: new Set<string>(),
    expandSideChatParent,
    globalPinnedEntries: globalPinned.visibleGlobalPinnedEntries,
    rooms,
    sections: globalPinned.effectiveSections,
    sideChatParentById: sideChatIndex.parentBySideChatId,
    updateOrganization,
  });
  useEffect(() => {
    revealContextRef.current = {
      activeRoomId,
      anotherMeRoomId,
      anotherMeThreadIds: new Set(anotherMeThreads.map((room) => room.id)),
      archivedRoomIds: new Set(archivedChats.map((room) => room.id)),
      expandSideChatParent,
      globalPinnedEntries: globalPinned.visibleGlobalPinnedEntries,
      rooms,
      sections: globalPinned.effectiveSections,
      sideChatParentById: sideChatIndex.parentBySideChatId,
      updateOrganization,
    };
  }, [
    activeRoomId,
    anotherMeRoomId,
    anotherMeThreads,
    archivedChats,
    expandSideChatParent,
    globalPinned.effectiveSections,
    globalPinned.visibleGlobalPinnedEntries,
    rooms,
    sideChatIndex.parentBySideChatId,
    updateOrganization,
  ]);
  useEffect(() => {
    return subscribeRevealCurrent("messages", (event) => {
      const ctx = revealContextRef.current;
      const currentRoomId = ctx.activeRoomId;
      if (!currentRoomId) return;

      const sideChatParentId = ctx.sideChatParentById.get(currentRoomId);
      const currentRoom = ctx.rooms.find((room) => room.id === currentRoomId);
      const isAnotherMeThread =
        currentRoom?.kind === "thread" &&
        currentRoom.parent_room_id === ctx.anotherMeRoomId;
      const isAnotherMeSideChat =
        Boolean(sideChatParentId) && sideChatParentId === ctx.anotherMeRoomId;
      const isAnotherMeChannel = Boolean(currentRoom?.channel);
      const sectionLookupId =
        sideChatParentId ??
        (currentRoom?.kind === "thread" && currentRoom.parent_room_id
          ? currentRoom.parent_room_id
          : currentRoomId);
      const targetId =
        isAnotherMeThread || isAnotherMeChannel || Boolean(sideChatParentId)
          ? currentRoomId
          : sectionLookupId;

      if (isAnotherMeThread || isAnotherMeSideChat || isAnotherMeChannel) {
        setRevealAnotherMeNonce((value) => value + 1);
      } else if (sectionLookupId !== ctx.anotherMeRoomId) {
        setRevealMessagesNonce((value) => value + 1);
        if (sideChatParentId) {
          ctx.expandSideChatParent(sideChatParentId);
        }
        if (ctx.archivedRoomIds.has(sectionLookupId)) {
          setRevealArchivedNonce((value) => value + 1);
        }
        ctx.updateOrganization((current) =>
          expandCollapsedSectionsForReveal(
            current,
            ctx.sections,
            ctx.globalPinnedEntries,
            sectionLookupId,
          ),
        );
      }

      setRevealTarget({ roomId: targetId, seq: event.seq });
    });
  }, [tenant.id]);
  useEffect(() => {
    if (!revealTarget) return;
    const container = listRef.current;
    if (!container) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(revealTarget.roomId)
        : revealTarget.roomId.replace(/["\\]/g, "\\$&");
    const target = container.querySelector<HTMLElement>(
      `[data-reveal-room-id="${escaped}"]`,
    );
    scrollAndHighlightRevealedElement(target);
  }, [revealTarget]);
  const reorderKeyParts: string[] = [];
  for (const section of globalPinned.effectiveSections) {
    if (section.collapsed) continue;
    if (section.kind === "pinned") {
      for (const key of globalPinned.globalPinnedEntryKeys) {
        reorderKeyParts.push(`pin:${key}`);
      }
    }
    for (const room of section.rooms) {
      reorderKeyParts.push(`${room.id}:${room.pinned_at ? 1 : 0}`);
    }
  }
  const reorderKey = reorderKeyParts.join("|");
  useNavReorderFlip(listRef, reorderKey);
  const location = useLocation();
  const navigate = useNavigate();
  const handleFolderNeedsYouJump = useCallback(
    (summary: CustomFolderNeedsYouSummary) => {
      const target = pickNextFolderPendingTarget({
        accountId,
        folderId: summary.folderId,
        targets: summary.targets,
        tenantId: tenant.id,
      });
      if (!target) return;
      onCloseMobile();
      void navigate(target.href, { state: createSourceJumpState() });
    },
    [accountId, navigate, onCloseMobile, tenant.id],
  );
  const mountedRef = useRef(true);
  const activeRoomIdRef = useRef(activeRoomId);
  const currentPathnameRef = useRef(location.pathname);
  const sideChatByParentRef = useRef(sideChatIndex.byParentRoomId);

  useLayoutEffect(() => {
    activeRoomIdRef.current = activeRoomId;
    currentPathnameRef.current = location.pathname;
    sideChatByParentRef.current = sideChatIndex.byParentRoomId;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function resolveLiveRoomId(): string | null {
    if (!mountedRef.current) return null;
    const pathname = currentPathnameRef.current;
    const match = pathname.match(/^\/t\/[^/]+\/rooms\/([^/]+)(?:\/|$)/);
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return match[1];
      }
    }
    if (pathname.startsWith("/t/")) return null;
    return activeRoomIdRef.current ?? null;
  }

  const canMutateSideChats = typeof client.api?.POST === "function";
  const creatingSideChatRoomsRef = useRef(new Set<string>());
  const archivingSideChatIdsRef = useRef(new Set<string>());
  const createSideChatMutation = useMutation({
    mutationFn: async (directRoomId: string) => {
      try {
        return await createRoomSideChat(client, directRoomId, {});
      } finally {
        creatingSideChatRoomsRef.current.delete(directRoomId);
      }
    },
    onMutate: () => ({
      originPathname: currentPathnameRef.current,
      originRoomId: activeRoomIdRef.current,
    }),
    onSuccess: (created, directRoomId, context) => {
      invalidateRoomSideChats(queryClient, tenant.id, directRoomId);
      if (!mountedRef.current) return;
      expandSideChatParent(directRoomId);
      if (
        currentPathnameRef.current !== context?.originPathname ||
        activeRoomIdRef.current !== context?.originRoomId
      ) {
        return;
      }
      onCloseMobile();
      void navigate(
        `/t/${encodeURIComponent(tenant.id)}/rooms/${encodeURIComponent(created.id)}/chat`,
        { state: { focusComposer: true } },
      );
    },
    onError: () => {
      showToast({
        message: t(sideChatMessages.createFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, directRoomId) => {
      creatingSideChatRoomsRef.current.delete(directRoomId);
    },
  });
  const archiveSideChatMutation = useMutation({
    mutationFn: async (sideChat: TeamHubSideChatSummary) => {
      try {
        return await updateRoomSideChat(
          client,
          sideChat.side_chat_of_room_id,
          sideChat.id,
          {
            archived: true,
          },
        );
      } finally {
        archivingSideChatIdsRef.current.delete(sideChat.id);
      }
    },
    onSuccess: (updated, sideChat) => {
      const parentRoomId = sideChat.side_chat_of_room_id;
      invalidateRoomSideChats(queryClient, tenant.id, parentRoomId, updated.id);
      showToast({
        message: t(sideChatMessages.archivedNotice),
        tone: "neutral",
      });
      const liveRoomId = resolveLiveRoomId();
      if (liveRoomId === sideChat.id) {
        const siblings = sideChatByParentRef.current.get(parentRoomId) ?? [];
        const nextRoomId = resolveNextRoomIdAfterClose(
          siblings,
          new Set([sideChat.id]),
          liveRoomId,
          parentRoomId,
        );
        if (nextRoomId) {
          void navigate(
            `/t/${encodeURIComponent(tenant.id)}/rooms/${encodeURIComponent(nextRoomId)}/chat`,
          );
        }
      }
    },
    onError: () => {
      showToast({
        message: t(sideChatMessages.updateFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, sideChat) => {
      archivingSideChatIdsRef.current.delete(sideChat.id);
    },
  });
  function handleCreateSideChat(directRoomId: string) {
    if (creatingSideChatRoomsRef.current.has(directRoomId)) return;
    creatingSideChatRoomsRef.current.add(directRoomId);
    try {
      createSideChatMutation.mutate(directRoomId);
    } catch (cause) {
      creatingSideChatRoomsRef.current.delete(directRoomId);
      throw cause;
    }
  }
  function handleArchiveSideChat(sideChat: TeamHubSideChatSummary) {
    if (archivingSideChatIdsRef.current.has(sideChat.id)) return;
    archivingSideChatIdsRef.current.add(sideChat.id);
    try {
      archiveSideChatMutation.mutate(sideChat);
    } catch (cause) {
      archivingSideChatIdsRef.current.delete(sideChat.id);
      throw cause;
    }
  }
  const archivingSideChatId = archiveSideChatMutation.isPending
    ? (archiveSideChatMutation.variables?.id ?? null)
    : null;
  const anotherMeSideChats = visibleAnotherMeRoom
    ? (sideChatIndex.byParentRoomId.get(visibleAnotherMeRoom.id) ??
      EMPTY_SIDE_CHATS)
    : EMPTY_SIDE_CHATS;
  const anotherMeRunningTasks = visibleAnotherMeRoom
    ? (effectiveRunningTasksByRoom.get(visibleAnotherMeRoom.id) ??
      EMPTY_RUNNING_TASKS)
    : EMPTY_RUNNING_TASKS;
  const anotherMeTreeModel = useMemo(
    () =>
      buildAnotherMeTreeModel({
        activeRoomId,
        channelRooms: layoutPolicy.showSecondarySidebarChannelTree
          ? channelRooms
          : [],
        channelStatusByProvider: channelRuntimeStatus.byProvider,
        failedRoomIds: failedRooms,
        filterMode,
        runningRoomIds: runningSubItemRoomIds,
        runningTasks: visibleAnotherMeRoom
          ? anotherMeRunningTasks
          : EMPTY_RUNNING_TASKS,
        sideChats:
          layoutPolicy.showSecondarySidebarChannelTree && visibleAnotherMeRoom
            ? anotherMeSideChats
            : EMPTY_SIDE_CHATS,
        threads:
          layoutPolicy.showSecondarySidebarChannelTree && visibleAnotherMeRoom
            ? anotherMeThreads
            : [],
      }),
    [
      activeRoomId,
      anotherMeRunningTasks,
      anotherMeSideChats,
      anotherMeThreads,
      channelRooms,
      channelRuntimeStatus.byProvider,
      failedRooms,
      filterMode,
      layoutPolicy.showSecondarySidebarChannelTree,
      runningSubItemRoomIds,
      visibleAnotherMeRoom,
    ],
  );
  function completeNavigation(
    event: MouseEvent<HTMLAnchorElement>,
    roomId: string,
  ) {
    onCloseMobile();
    // A pointer click into another Room means "write here"; keyboard
    // activation, touch, and modified clicks keep the default navigation.
    if (
      event.detail === 0 ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      roomId === activeRoomId ||
      window.matchMedia("(pointer: coarse)").matches
    )
      return;
    event.preventDefault();
    void navigate(`/t/${tenant.id}/rooms/${roomId}/chat`, {
      state: { focusComposer: true },
    });
  }

  const roomDeckEnabled = useCoreModuleEnabled("room-deck");
  const overflowMenuItems: ActionMenuItem[] = [
    ...(roomDeckEnabled && catchUpAction
      ? [
          {
            label: `${catchUpAction.label} (${catchUpAction.count})`,
            onSelect: () => {
              onCloseMobile();
              void navigate(`/t/${tenant.id}/rooms/catch-up`);
            },
          },
        ]
      : []),
    {
      label: t(roomListMessages.jumpAnywhereShortcut, {
        shortcut: jumpShortcutLabel(),
      }),
      onSelect: () => {
        onCloseMobile();
        if (onOpenJump) {
          onOpenJump();
        } else {
          void navigate(jumpPath(tenant.id));
        }
      },
    },
    ...(roomDeckEnabled
      ? [
          {
            label: t(roomListMessages.whoIsAwake),
            onSelect: () => {
              onCloseMobile();
              void navigate(whoIsAwakePath(tenant.id));
            },
          },
          {
            label: t(roomListMessages.surpriseMe),
            onSelect: () => {
              onCloseMobile();
              void navigate(surprisePath(tenant.id));
            },
          },
        ]
      : []),
  ];

  return (
    <nav
      aria-label={t(roomListMessages.navigation)}
      data-voice-area="sidebar"
      className="app-secondary-navigation relative flex w-[var(--sidebar-width)] min-w-0 flex-col bg-card"
      ref={navRef}
    >
      {onCollapse ? (
        // Shares the header height of the chat bar with an inert leading slot
        // reserved for the persistent fixed-anchor toggle button in RoomNavigation,
        // leaving uninterrupted draggable space across the middle of the bar.
        <header
          aria-label={t(roomListMessages.messageActions)}
          className="app-secondary-navigation-header room-secondary-navigation-header relative z-40 flex h-(--app-header-height) shrink-0 items-center gap-1 pl-px pr-4"
          role="toolbar"
        >
          <span
            aria-hidden="true"
            className="hidden size-8 shrink-0 md:inline-block"
            data-chat-list-toggle-slot=""
            data-desktop-no-drag=""
          />
          <div className="ml-auto flex shrink-0 items-center gap-0">
            {accountId ? (
              <QuietRemindersControl accountId={accountId} variant="toolbar" />
            ) : null}
            <PocketNoteLauncher
              anotherMeRoomId={anotherMeRoomId}
              tenantId={tenant.id}
            />
            <RecordingEntry
              anotherMeRoomId={anotherMeRoomId}
              tenantId={tenant.id}
            />
            <RoomListCopyMenu
              extraItems={overflowMenuItems}
              rooms={orderedShownChats}
              tenantId={tenant.id}
            />
          </div>
        </header>
      ) : (
        <div
          className="xs-nav-quick flex shrink-0 items-center gap-1.5 pl-0 pr-1.5 pt-3"
          aria-label={t(roomListMessages.quickAccess)}
        >
          {accountId ? (
            <QuietRemindersControl accountId={accountId} variant="toolbar" />
          ) : null}
          <PocketNoteLauncher
            anotherMeRoomId={anotherMeRoomId}
            onOpen={onCloseMobile}
            tenantId={tenant.id}
          />
          <RecordingEntry
            anotherMeRoomId={anotherMeRoomId}
            tenantId={tenant.id}
          />
          <RoomListCopyMenu
            extraItems={overflowMenuItems}
            rooms={orderedShownChats}
            tenantId={tenant.id}
          />
          {/* Hidden on md+ where the persistent primary rail Search button sits beside this row; `!` overrides unlayered `.xs-nav-search { display: flex }`. */}
          <button
            aria-keyshortcuts="Control+k Meta+k"
            aria-label={t(roomListMessages.search)}
            title={searchTitle}
            className="xs-nav-search md:hidden!"
            onClick={() => {
              onOpenSearch?.();
              onCloseMobile();
            }}
            type="button"
          >
            <Icon icon={Search01Icon} size={16} />
          </button>
        </div>
      )}

      {createLocalAgentOpen ? (
        <Suspense fallback={null}>
          <QuickCreateLocalAgentDialog
            onClose={() => setCreateLocalAgentOpen(false)}
            tenantId={tenant.id}
          />
        </Suspense>
      ) : null}

      {sectionDialogIntent ? (
        <Suspense fallback={null}>
          <CustomSectionDialog
            hasDuplicateName={(candidate, ignoreId) =>
              hasDuplicateSectionName(organization, candidate, ignoreId)
            }
            intent={sectionDialogIntent}
            onClose={() => setSectionDialogIntent(null)}
            onCreate={handleCreateSection}
            onDelete={(sectionId) =>
              updateOrganization((current) =>
                deleteCustomSection(current, sectionId),
              )
            }
            onRename={(sectionId, nextName) =>
              updateOrganization((current) =>
                renameCustomSection(current, sectionId, nextName),
              )
            }
          />
        </Suspense>
      ) : null}

      <div
        data-voice-scroll="sidebar"
        className="room-secondary-navigation-list workspace-scrollbar flex flex-1 flex-col gap-2 overflow-y-auto pb-1 pt-1.5 [&>*]:shrink-0"
        ref={listRef}
      >
        <div
          className="space-y-1.5 md:hidden"
          data-testid="mobile-activity-reminders"
        >
          <WorkingNowStrip
            finished={runsYouStarted.finished}
            needsYouCount={needsYouCount}
            onDismissCompleted={recentlyCompleted.dismissTask}
            onDismissFinished={handleDismissFinished}
            onNavigate={onCloseMobile}
            onOpenActionCenter={onOpenActionCenter}
            recentlyCompleted={recentlyCompleted.items}
            runningCount={effectiveRunningCount}
            tenantId={tenant.id}
          />
          {!navigationStatus && roomDeckEnabled ? (
            showingAwayRecap ? (
              <AwayRecapCard
                accountId={accountId}
                activeRoomId={activeRoomId}
                catchUp={catchUpAction}
                dismissedAt={awayRecapDismissedAt}
                key={recapScopeKey}
                onDismiss={dismissAwayRecap}
                rooms={rooms}
                tenantId={tenant.id}
              />
            ) : catchUpAction ? (
              <Link
                aria-label={catchUpAction.ariaLabel}
                className="flex min-h-8 items-center justify-between gap-2 rounded-lg bg-app-hover px-2.5 py-1.5 text-xs font-medium text-app-ink transition-colors hover:bg-app-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="catch-up-strip"
                onClick={catchUpAction.onClick}
                to={`/t/${tenant.id}/rooms/catch-up`}
              >
                <span className="truncate">{catchUpAction.label}</span>
                <span className="inline-flex shrink-0 items-center gap-1 text-xs text-app-muted tabular-nums">
                  <span>{catchUpAction.count}</span>
                  <Icon icon={ArrowRight01Icon} size={13} />
                </span>
              </Link>
            ) : null
          ) : null}
        </div>
        {/* While the list loads only its skeleton shows; the card and list
            land together once everything has settled. */}
        {navigationStatus ?? (
          <>
            {visibleAnotherMeRoom ? (
              (() => {
                const anotherMeComputer = layout.badge(
                  visibleAnotherMeRoom.direct_peer?.id,
                );
                const canCreateAnotherMeSideChat =
                  canMutateSideChats &&
                  visibleAnotherMeRoom.direct_peer_active !== false;
                return (
                  <AnotherMeCard
                    accountId={accountId}
                    active={visibleAnotherMeRoom.id === activeRoomId}
                    activeRoomId={activeRoomId}
                    activityKind={
                      runningRoomActivities?.[visibleAnotherMeRoom.id]
                    }
                    archivingSideChatId={archivingSideChatId}
                    canCreateSideChat={
                      layoutPolicy.showSecondarySidebarChannelTree &&
                      canCreateAnotherMeSideChat
                    }
                    channelRooms={
                      layoutPolicy.showSecondarySidebarChannelTree
                        ? channelRooms
                        : []
                    }
                    channelStatusByProvider={channelRuntimeStatus.byProvider}
                    clockNow={workingClock.now}
                    computerIdentity={anotherMeComputer}
                    creatingSideChat={createSideChatMutation.isPending}
                    duration={durationFor(visibleAnotherMeRoom.id)}
                    failed={failedRooms.has(visibleAnotherMeRoom.id)}
                    failedRoomIds={failedRooms}
                    failedRun={
                      !runningRooms.has(visibleAnotherMeRoom.id)
                        ? failedRoomsByRoomId?.get(visibleAnotherMeRoom.id)
                        : undefined
                    }
                    filterMode={filterMode}
                    locale={locale}
                    onArchiveSideChat={(sideChat) =>
                      handleArchiveSideChat(sideChat)
                    }
                    onCloseMobile={onCloseMobile}
                    onCreateSideChat={
                      canCreateAnotherMeSideChat
                        ? () => handleCreateSideChat(visibleAnotherMeRoom.id)
                        : undefined
                    }
                    onMarkRoomRead={(targetRoomId, throughRoomSeq) =>
                      roomMarkRead.mutate({
                        roomId: targetRoomId,
                        throughRoomSeq,
                      })
                    }
                    onNavigate={(event) =>
                      completeNavigation(event, visibleAnotherMeRoom.id)
                    }
                    onNavigateRoom={completeNavigation}
                    relativeNow={relativeNow}
                    revealSubItemsNonce={revealAnotherMeNonce}
                    room={visibleAnotherMeRoom}
                    runningRoomIds={runningSubItemRoomIds}
                    runningTasks={anotherMeRunningTasks}
                    shadowLine={shadowLine}
                    sideChats={
                      layoutPolicy.showSecondarySidebarChannelTree
                        ? anotherMeSideChats
                        : EMPTY_SIDE_CHATS
                    }
                    tenantId={tenant.id}
                    threads={
                      layoutPolicy.showSecondarySidebarChannelTree
                        ? anotherMeThreads
                        : []
                    }
                    treeModel={anotherMeTreeModel}
                    working={runningSubItemRoomIds.has(visibleAnotherMeRoom.id)}
                  />
                );
              })()
            ) : layoutPolicy.showSecondarySidebarChannelTree &&
              channelRooms.length > 0 &&
              anotherMeTreeModel.visibleSubItemsCount > 0 ? (
              <div data-testid="another-me-subitems">
                <AnotherMeSubItemsTree
                  activeRoomId={activeRoomId}
                  clockNow={workingClock.now}
                  failedRoomIds={failedRooms}
                  listId="another-me-channels-fallback"
                  locale={locale}
                  model={anotherMeTreeModel}
                  onCloseMobile={onCloseMobile}
                  onMarkRoomRead={(targetRoomId, throughRoomSeq) =>
                    roomMarkRead.mutate({
                      roomId: targetRoomId,
                      throughRoomSeq,
                    })
                  }
                  onNavigateRoom={completeNavigation}
                  parentName="Another Me"
                  parentRoomId={anotherMeRoomId ?? ""}
                  relativeNow={relativeNow}
                  runningRoomIds={runningSubItemRoomIds}
                  tenantId={tenant.id}
                />
              </div>
            ) : null}
            <NavSection
              action={
                <>
                  <SidebarFilterSortMenu
                    counts={filterCounts}
                    everyday={!layoutPolicy.showSecondarySidebarAdvancedFilters}
                    filterMode={filterMode}
                    helperGrouping={sidebarHelpers.helperGrouping}
                    hiddenSectionCount={visibilityResult.effectiveHiddenCount}
                    onChangeFilterMode={setFilterMode}
                    onChangeHelperGrouping={
                      layoutPolicy.showSecondarySidebarAdvancedFilters
                        ? sidebarHelpers.handleHelperGroupingChange
                        : undefined
                    }
                    onChangeSortMode={handleSortModeChange}
                    onChangeViewMode={
                      layoutPolicy.showSecondarySidebarAdvancedFilters
                        ? setViewMode
                        : undefined
                    }
                    onOpenChange={setFilterSortMenuOpen}
                    onOpenCustomizeSections={
                      layoutPolicy.showSecondarySidebarAdvancedFilters
                        ? openCustomizeSections
                        : undefined
                    }
                    open={filterSortMenuOpen}
                    sortMode={organization.sortMode}
                    viewMode={streamPreferences.viewMode}
                  />
                  {unreadRoomCount > 0 || markAllRead.running ? (
                    <Button
                      aria-label={t(roomListMessages.markAllRoomsAsRead)}
                      className="border-0 text-app-muted"
                      disabled={unreadRoomCount === 0}
                      loading={markAllRead.running}
                      onClick={() => void markAllRead.markAll(markAllReadRooms)}
                      size="icon"
                      title={t(roomListMessages.markAllAsRead)}
                      tone="ghost"
                    >
                      <Icon icon={TickDouble02Icon} size={16} />
                    </Button>
                  ) : null}
                  <AgentCreateMenu
                    everyday={!layoutPolicy.showSecondarySidebarCrewControls}
                    onTemporaryChat={() => {
                      onCloseMobile();
                      void navigate(
                        `/t/${encodeURIComponent(tenant.id)}/temporary-chat`,
                      );
                    }}
                    onCreateHelper={() => {
                      sidebarHelpers.setHelperDialogIntent({ mode: "create" });
                      onCloseMobile();
                    }}
                    onCreateRoom={onCreateRoom}
                    onCreateAgent={() => {
                      setCreateLocalAgentOpen(true);
                      onCloseMobile();
                    }}
                    onCreateSection={
                      layoutPolicy.showSecondarySidebarCrewControls
                        ? () => setSectionDialogIntent({ mode: "create" })
                        : undefined
                    }
                    onOrganizeCrew={
                      layoutPolicy.showSecondarySidebarCrewControls &&
                      interfaceMode?.openCrewOrganizer
                        ? () => {
                            interfaceMode.openCrewOrganizer?.({
                              entry: "manual",
                            });
                            onCloseMobile();
                          }
                        : undefined
                    }
                  />
                </>
              }
              expandNonce={revealMessagesNonce}
              title={t(roomListMessages.messages)}
              titleAccessory={
                filterMode !== "all" ? (
                  <SidebarActiveFilterChip
                    count={activeFilterCount}
                    menuOpen={filterSortMenuOpen}
                    mode={filterMode}
                    onOpenMenu={() =>
                      setFilterSortMenuOpen((current) => !current)
                    }
                    onReset={() => {
                      setFilterSortMenuOpen(false);
                      setFilterMode("all");
                    }}
                  />
                ) : streamPreferences.viewMode === "status" ? (
                  <StatusViewModeChip
                    menuOpen={filterSortMenuOpen}
                    onOpenMenu={() =>
                      setFilterSortMenuOpen((current) => !current)
                    }
                    onSwitchToDefault={() => {
                      setFilterSortMenuOpen(false);
                      setViewMode("default");
                    }}
                  />
                ) : undefined
              }
            >
              {markAllRead.running && markAllRead.progress ? (
                <p className="px-2 text-xs text-app-muted" role="status">
                  {t(roomListMessages.markingRoomsProgress, {
                    completed: markAllRead.progress.completed,
                    total: markAllRead.progress.total,
                  })}
                </p>
              ) : markAllRead.report ? (
                <p
                  className={`px-2 text-xs ${markAllRead.report.failed ? "text-app-danger" : "text-app-muted"}`}
                  role={markAllRead.report.failed ? "alert" : "status"}
                >
                  {markAllRead.report.failed === 0
                    ? t(anotherMeChannelsMessages.markAllReadSuccess, {
                        count: markAllRead.report.read,
                      })
                    : t(anotherMeChannelsMessages.markAllReadPartial, {
                        failed: markAllRead.report.failed,
                        read: markAllRead.report.read,
                      })}
                </p>
              ) : null}
              <LayoutLauncher key={layout.key} {...layout.controls} />
              {manualOrderNoticeVisible &&
              organization.sortMode === "manual" ? (
                <div
                  className="flex items-center justify-between gap-2 rounded-lg bg-app-hover/80 px-2.5 py-1.5 text-xs text-app-muted"
                  data-testid="manual-order-notice"
                  role="status"
                >
                  <span className="min-w-0 truncate">
                    {t(roomListMessages.switchedToManualOrder)}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      className="font-medium text-app-ink underline underline-offset-2 transition-colors hover:text-app-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => handleSortModeChange("default")}
                      type="button"
                    >
                      {t(roomListMessages.restoreSmartDefault)}
                    </button>
                    <button
                      aria-label={t(roomListMessages.dismissSortNotice)}
                      className="flex size-6 items-center justify-center rounded-sm text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-voice-close
                      onClick={() => setManualOrderNoticeVisible(false)}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={12} />
                    </button>
                  </div>
                </div>
              ) : null}
              {filterMode !== "all" &&
              shownChats.length === 0 &&
              !anotherMeTreeModel.filterMatchedAny ? (
                <FilterEmptyState
                  mode={filterMode}
                  onShowAll={() => setFilterMode("all")}
                />
              ) : null}
              {(() => {
                const renderRoomRow = ({
                  inComputerGroup,
                  room,
                  roomIndex,
                  section,
                }: {
                  inComputerGroup: boolean;
                  room: TeamHubRoomListItem;
                  roomIndex: number;
                  section?: SidebarSection;
                }) => {
                  const sectionRooms = section?.rooms ?? [];
                  const sectionRoomIds = sectionRooms.map((item) => item.id);
                  const showGripAlways =
                    section !== undefined &&
                    (organization.sortMode === "manual" ||
                      section.kind === "pinned" ||
                      section.kind === "custom");
                  const isMenuOpen = openMenu?.roomId === room.id;
                  const menuAnchor = isMenuOpen ? openMenu.anchorPoint : null;
                  const isRenamingRow = renaming?.roomId === room.id;
                  const roomTasks =
                    effectiveRunningTasksByRoom.get(room.id) ??
                    EMPTY_RUNNING_TASKS;
                  const rowDropIndicator =
                    section &&
                    dragDrop.dropTarget?.kind === "row" &&
                    dragDrop.dropTarget.roomId === room.id &&
                    dragDrop.dropTarget.sectionId === section.id
                      ? dragDrop.dropTarget.position
                      : null;
                  const shiftRow = (direction: "up" | "down") => {
                    if (!section) return;
                    globalPinned.shiftRow({
                      direction,
                      roomId: room.id,
                      section,
                      sectionRoomIds,
                    });
                  };
                  const organizationActions: RoomOrganizationMenuActions = {
                    canMoveDown:
                      section !== undefined &&
                      section.kind !== "running" &&
                      roomIndex <
                        (section.kind === "pinned"
                          ? globalPinned.globalPinnedEntryKeys.length - 1
                          : sectionRooms.length - 1),
                    canMoveUp:
                      section !== undefined &&
                      section.kind !== "running" &&
                      roomIndex > 0,
                    currentCustomSectionId: findRoomCustomSectionId(
                      organization,
                      room.id,
                    ),
                    customSections: organization.customSections,
                    onCreateSectionForRoom: () =>
                      setSectionDialogIntent({
                        initialRoomId: room.id,
                        mode: "create",
                      }),
                    onMoveDown: () => shiftRow("down"),
                    onMoveToSection: (targetSectionId) =>
                      handleMoveToSection(room, targetSectionId),
                    onMoveUp: () => shiftRow("up"),
                    showCustomSectionMoves:
                      layoutPolicy.showSecondarySidebarCrewControls,
                  };
                  const rowDragProps = section
                    ? {
                        draggable: true,
                        dragging: dragDrop.draggingRoomId === room.id,
                        dropIndicator: rowDropIndicator,
                        onDragEnd: dragDrop.handleDragEnd,
                        onDragOver: (event: DragEvent<HTMLDivElement>) =>
                          dragDrop.handleRowDragOver(event, section, room.id),
                        onDragStart: (event: DragEvent<HTMLDivElement>) =>
                          dragDrop.handleRowDragStart(event, room.id),
                        onDrop: (event: DragEvent<HTMLDivElement>) =>
                          dragDrop.handleRowDrop(event, section, room.id),
                        roomId: room.id,
                        showGripAlways,
                      }
                    : {
                        draggable: false,
                        dragging: false,
                        dropIndicator: null,
                        roomId: room.id,
                        showGripAlways: false,
                      };

                  if (room.kind === "room") {
                    if (isRenamingRow && renaming.kind === "room") {
                      return (
                        <NavRowInlineRename
                          avatar={
                            <RoomAvatar
                              members={spokenRoomFace(
                                room.member_preview ?? [],
                                room.latest_message?.author,
                              )}
                            />
                          }
                          initialName={room.name}
                          key={room.id}
                          onCancel={() =>
                            setRenaming((current) =>
                              current?.roomId === room.id ? null : current,
                            )
                          }
                          onCommit={(name) =>
                            roomRename.mutateAsync({
                              name,
                              roomId: room.id,
                            })
                          }
                        />
                      );
                    }
                    const muted = isRoomMentionMuted(mentionMute, room.id);
                    const snoozed = isRoomMentionSnoozed(
                      mentionSnooze,
                      room.id,
                      now,
                    );
                    const groupSideChats =
                      sideChatIndex.byParentRoomId.get(room.id) ??
                      EMPTY_SIDE_CHATS;
                    const visibleGroupSideChats = filterVisibleSideChats({
                      activeRoomId,
                      mode: filterMode,
                      runningRoomIds: runningRooms,
                      sideChats: groupSideChats,
                    });
                    const hasGroupSideChats = visibleGroupSideChats.length > 0;
                    const groupSideChatRollup = sideChatRollupByParentId.get(
                      room.id,
                    );
                    const isGroupSideChatsExpanded =
                      hasGroupSideChats &&
                      (!collapsedSideChatParents.has(room.id) ||
                        Boolean(groupSideChatRollup?.hasActiveChild));
                    const isGroupCollapsed =
                      hasGroupSideChats && !isGroupSideChatsExpanded;
                    const groupActivityIso = resolveParentActivityIso({
                      collapsed: !isGroupSideChatsExpanded,
                      homeLatestMessageIso: room.latest_message?.created_at,
                      rollup: groupSideChatRollup,
                    });
                    const groupActivityLabel = formatRelativeActivityTime(
                      groupActivityIso,
                      relativeNow,
                    );
                    const groupActivityTitle = formatRelativeActivityTitle(
                      groupActivityIso,
                      locale,
                      relativeNow,
                    );
                    const canCreateForGroup =
                      canMutateSideChats &&
                      !room.channel &&
                      !room.archived_at &&
                      room.participation !== "left";
                    const groupSideChatListId = `group-side-chats-list-${room.id}`;
                    const isGroupWorking = runningRooms.has(room.id);
                    const groupFailedRun = !isGroupWorking
                      ? failedRoomsByRoomId?.get(room.id)
                      : undefined;
                    const groupWaitingCount = roomTasks.filter(
                      (task) => task.status === "waiting_for_approval",
                    ).length;
                    const groupTotalUnread =
                      Math.max(
                        room.unread_message_count,
                        room.unread_mention_count,
                      ) + (groupSideChatRollup?.unreadCount ?? 0);
                    const groupHasAnyFailed =
                      Boolean(groupFailedRun) ||
                      failedRooms.has(room.id) ||
                      Boolean(groupSideChatRollup?.hasFailedChild);
                    const groupHasAnyRunning =
                      isGroupWorking ||
                      roomTasks.length > 0 ||
                      Boolean(groupSideChatRollup?.hasRunningChild);
                    const groupCollapsedSignal = isGroupCollapsed
                      ? resolveCollapsedRowSignal({
                          failedCount:
                            (groupFailedRun || failedRooms.has(room.id)
                              ? 1
                              : 0) +
                            (groupSideChatRollup?.hasFailedChild ? 1 : 0),
                          hasFailed: groupHasAnyFailed,
                          hasRunning: groupHasAnyRunning,
                          runningCount:
                            (roomTasks.length > 0
                              ? roomTasks.length
                              : isGroupWorking
                                ? 1
                                : 0) +
                            (groupSideChatRollup?.hasRunningChild ? 1 : 0),
                          unreadCount: groupTotalUnread,
                          waitingApprovalCount: groupWaitingCount,
                        })
                      : null;
                    const groupTrailingContent =
                      (!isGroupCollapsed &&
                        (roomTasks.length > 0 || groupFailedRun)) ||
                      (hasGroupSideChats && groupSideChatRollup) ? (
                        <div
                          className={
                            isGroupCollapsed
                              ? "flex items-center justify-end gap-1"
                              : "flex items-center justify-end gap-1 @max-[18rem]/room-item:flex-col @max-[18rem]/room-item:items-end"
                          }
                        >
                          {!isGroupCollapsed && roomTasks.length > 0 ? (
                            <RoomRunningTasksBadge
                              now={workingClock.now}
                              roomName={room.name}
                              tasks={roomTasks}
                            />
                          ) : null}
                          {!isGroupCollapsed && groupFailedRun ? (
                            <RoomFailureBadge
                              accountId={accountId}
                              failedRun={groupFailedRun}
                              onNavigate={onCloseMobile}
                              roomName={room.name}
                              tenantId={tenant.id}
                            />
                          ) : null}
                          {hasGroupSideChats && groupSideChatRollup ? (
                            <SideChatTreeToggle
                              collapsedSignal={
                                isGroupCollapsed
                                  ? groupCollapsedSignal
                                  : undefined
                              }
                              collapsedSummary={
                                isGroupCollapsed
                                  ? {
                                      hasFailed: groupHasAnyFailed,
                                      hasRunning: groupHasAnyRunning,
                                      unreadCount: groupTotalUnread,
                                      waitingApprovalCount: groupWaitingCount,
                                    }
                                  : undefined
                              }
                              expanded={isGroupSideChatsExpanded}
                              listId={groupSideChatListId}
                              name={room.name}
                              onToggle={() => toggleSideChatParent(room.id)}
                              rollup={groupSideChatRollup}
                              roomId={room.id}
                            />
                          ) : null}
                        </div>
                      ) : undefined;
                    return (
                      <div className="space-y-0.5" key={room.id}>
                        <NavRow
                          {...rowDragProps}
                          pinnedTenantId={
                            room.pinned_at ? tenant.id : undefined
                          }
                          actions={
                            <>
                              {canCreateForGroup ? (
                                <button
                                  aria-label={t(
                                    roomListMessages.newSideChatFor,
                                    {
                                      name: room.name,
                                    },
                                  )}
                                  className="flex shrink-0 items-center justify-center rounded-[7px] text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.075] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                                  data-testid={`group-new-side-chat-${room.id}`}
                                  disabled={createSideChatMutation.isPending}
                                  onClick={(event) => {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    handleCreateSideChat(room.id);
                                  }}
                                  title={t(roomListMessages.newSideChat)}
                                  type="button"
                                >
                                  <Icon icon={Add01Icon} size={14} />
                                </button>
                              ) : null}
                              <RoomRowMenu
                                accountId={accountId}
                                anchorPoint={menuAnchor}
                                creatingSideChat={
                                  createSideChatMutation.isPending
                                }
                                markReadThrough={roomMarkReadCursor(room)}
                                muted={muted}
                                onArchive={
                                  canArchiveOrRestoreRoom(room)
                                    ? () => roomArchive.request(room)
                                    : undefined
                                }
                                onCleanupSideChats={
                                  canCreateForGroup && hasGroupSideChats
                                    ? () => setCleanupParent(room.id)
                                    : undefined
                                }
                                onCreateSideChat={
                                  canCreateForGroup
                                    ? () => handleCreateSideChat(room.id)
                                    : undefined
                                }
                                onOpenChange={(nextOpen) =>
                                  handleMenuOpenChange(room.id, nextOpen)
                                }
                                onRequestDelete={() =>
                                  setDeletingRoom({
                                    active: room.id === activeRoomId,
                                    room,
                                  })
                                }
                                onStartRename={() =>
                                  setRenaming({
                                    kind: "room",
                                    roomId: room.id,
                                  })
                                }
                                onTogglePin={() => togglePin(room)}
                                open={isMenuOpen}
                                organization={organizationActions}
                                room={room}
                                roomSnoozed={isRoomSnoozed(
                                  roomSnooze,
                                  room.id,
                                  now,
                                )}
                                snoozed={snoozed}
                                tenantId={tenant.id}
                              />
                            </>
                          }
                          active={room.id === activeRoomId}
                          badge={groupTrailingContent}
                          menuOpen={isMenuOpen}
                          onContextMenu={(event) =>
                            handleRowContextMenu(event, room.id)
                          }
                          parentActive={Boolean(
                            groupSideChatRollup?.hasActiveChild,
                          )}
                        >
                          <Link
                            aria-current={
                              room.id === activeRoomId ? "page" : undefined
                            }
                            aria-label={room.name}
                            className={roomNavClass}
                            draggable={false}
                            onClick={(event) =>
                              completeNavigation(event, room.id)
                            }
                            to={`/t/${tenant.id}/rooms/${room.id}/chat`}
                          >
                            <RoomAvatar
                              members={spokenRoomFace(
                                room.member_preview ?? [],
                                room.latest_message?.author,
                              )}
                            />
                            <span className="contents">
                              <RoomRowTitle
                                draftName={
                                  draftRoomIds.has(room.id)
                                    ? room.name
                                    : undefined
                                }
                                muted={muted}
                                pinned={Boolean(room.pinned_at)}
                                pinnedTypeKind={
                                  section?.kind === "pinned"
                                    ? "group"
                                    : undefined
                                }
                                snoozed={snoozed}
                              >
                                {room.name}
                              </RoomRowTitle>
                              <span className={roomRowPreview}>
                                {room.latest_message ? (
                                  <span className="min-w-0 grow basis-[5ch] truncate text-xs leading-4 text-muted-foreground">
                                    {markdownPlainText(
                                      room.latest_message.raw_message,
                                    )}
                                  </span>
                                ) : null}
                                {!isGroupCollapsed ? (
                                  <RoomRowStatus
                                    activityKind={
                                      runningRoomActivities?.[room.id]
                                    }
                                    duration={durationFor(room.id)}
                                    failed={
                                      failedRooms.has(room.id) &&
                                      !failedRoomsByRoomId?.has(room.id)
                                    }
                                    room={room}
                                    working={isGroupWorking}
                                  />
                                ) : null}
                              </span>
                            </span>
                            {groupActivityLabel ? (
                              <span
                                className={roomRowTime}
                                data-testid={`room-activity-time-${room.id}`}
                                title={groupActivityTitle}
                              >
                                {groupActivityLabel}
                              </span>
                            ) : null}
                          </Link>
                        </NavRow>
                        {isGroupSideChatsExpanded ? (
                          <SidebarSideChatList
                            activeRoomId={activeRoomId}
                            archivingId={archivingSideChatId}
                            failedRoomIds={failedRooms}
                            listId={groupSideChatListId}
                            onArchive={(sideChat) =>
                              handleArchiveSideChat(sideChat)
                            }
                            onNavigate={completeNavigation}
                            parentName={room.name}
                            parentRoomId={room.id}
                            relativeNow={relativeNow}
                            runningRoomIds={runningRooms}
                            sideChats={visibleGroupSideChats}
                            tenantId={tenant.id}
                          />
                        ) : null}
                      </div>
                    );
                  }
                  const peer = room.direct_peer!;
                  const displayName = actorDisplayName(peer, t);
                  const isWorking = runningRooms.has(room.id);
                  const agentComputer = layout.identity(peer.id);
                  if (isRenamingRow && renaming.kind === "agent") {
                    const name =
                      typeof peer.display_name === "string"
                        ? peer.display_name
                        : "";
                    return (
                      <NavRowInlineRename
                        avatar={
                          <ActorAvatar
                            actorId={peer.id}
                            kind={peer.kind}
                            name={displayName}
                            size="nav"
                          />
                        }
                        initialName={displayName}
                        storedName={name}
                        key={room.id}
                        onCancel={() =>
                          setRenaming((current) =>
                            current?.roomId === room.id ? null : current,
                          )
                        }
                        onCommit={(nextName) =>
                          agentRename.mutateAsync({
                            agentId: renaming.agentId,
                            expectedConfigurationRevision:
                              renaming.expectedConfigurationRevision,
                            name: nextName,
                          })
                        }
                      />
                    );
                  }
                  const roomSideChats =
                    sideChatIndex.byParentRoomId.get(room.id) ??
                    EMPTY_SIDE_CHATS;
                  const sideChatRollup = sideChatRollupByParentId.get(room.id);
                  const hasSideChats = roomSideChats.length > 0;
                  const forceExpandForFilter =
                    (filterMode === "running" &&
                      Boolean(sideChatRollup?.hasRunningChild)) ||
                    (filterMode === "unread" &&
                      (sideChatRollup?.unreadCount ?? 0) > 0);
                  const isSideChatsExpanded =
                    hasSideChats &&
                    (forceExpandForFilter ||
                      !collapsedSideChatParents.has(room.id));
                  const isDirectCollapsed =
                    hasSideChats && !isSideChatsExpanded;
                  const visibleSideChats = isSideChatsExpanded
                    ? filterVisibleSideChats({
                        activeRoomId,
                        mode: filterMode,
                        runningRoomIds: runningRooms,
                        sideChats: roomSideChats,
                      })
                    : EMPTY_SIDE_CHATS;
                  const parentActivityIso = resolveParentActivityIso({
                    collapsed: hasSideChats && !isSideChatsExpanded,
                    homeLatestMessageIso: room.latest_message?.created_at,
                    rollup: sideChatRollup,
                  });
                  const parentActivityLabel = formatRelativeActivityTime(
                    parentActivityIso,
                    relativeNow,
                  );
                  const parentActivityTitle = formatRelativeActivityTitle(
                    parentActivityIso,
                    locale,
                    relativeNow,
                  );
                  const canCreateForAgent =
                    canMutateSideChats && room.direct_peer_active !== false;
                  const sideChatListId = `agent-side-chats-list-${room.id}`;
                  const directFailedRun = !isWorking
                    ? failedRoomsByRoomId?.get(room.id)
                    : undefined;
                  const directWaitingCount = roomTasks.filter(
                    (task) => task.status === "waiting_for_approval",
                  ).length;
                  const directTotalUnread =
                    Math.max(
                      room.unread_message_count,
                      room.unread_mention_count,
                    ) + (sideChatRollup?.unreadCount ?? 0);
                  const directHasAnyFailed =
                    Boolean(directFailedRun) ||
                    failedRooms.has(room.id) ||
                    Boolean(sideChatRollup?.hasFailedChild);
                  const directHasAnyRunning =
                    isWorking ||
                    roomTasks.length > 0 ||
                    Boolean(sideChatRollup?.hasRunningChild);
                  const directCollapsedSignal = isDirectCollapsed
                    ? resolveCollapsedRowSignal({
                        failedCount:
                          (directFailedRun || failedRooms.has(room.id)
                            ? 1
                            : 0) + (sideChatRollup?.hasFailedChild ? 1 : 0),
                        hasFailed: directHasAnyFailed,
                        hasRunning: directHasAnyRunning,
                        runningCount:
                          (roomTasks.length > 0
                            ? roomTasks.length
                            : isWorking
                              ? 1
                              : 0) + (sideChatRollup?.hasRunningChild ? 1 : 0),
                        unreadCount: directTotalUnread,
                        waitingApprovalCount: directWaitingCount,
                      })
                    : null;
                  const trailingContent =
                    (!isDirectCollapsed &&
                      (roomTasks.length > 0 || directFailedRun)) ||
                    (hasSideChats && sideChatRollup) ? (
                      <div
                        className={
                          isDirectCollapsed
                            ? "flex items-center justify-end gap-1"
                            : "flex items-center justify-end gap-1 @max-[18rem]/room-item:flex-col @max-[18rem]/room-item:items-end"
                        }
                      >
                        {!isDirectCollapsed && roomTasks.length > 0 ? (
                          <RoomRunningTasksBadge
                            now={workingClock.now}
                            roomName={displayName}
                            tasks={roomTasks}
                          />
                        ) : null}
                        {!isDirectCollapsed && directFailedRun ? (
                          <RoomFailureBadge
                            accountId={accountId}
                            failedRun={directFailedRun}
                            onNavigate={onCloseMobile}
                            roomName={displayName}
                            tenantId={tenant.id}
                          />
                        ) : null}
                        {hasSideChats && sideChatRollup ? (
                          <SideChatTreeToggle
                            collapsedSignal={
                              isDirectCollapsed
                                ? directCollapsedSignal
                                : undefined
                            }
                            collapsedSummary={
                              isDirectCollapsed
                                ? {
                                    hasFailed: directHasAnyFailed,
                                    hasRunning: directHasAnyRunning,
                                    unreadCount: directTotalUnread,
                                    waitingApprovalCount: directWaitingCount,
                                  }
                                : undefined
                            }
                            expanded={isSideChatsExpanded}
                            listId={sideChatListId}
                            name={displayName}
                            onToggle={() => toggleSideChatParent(room.id)}
                            rollup={sideChatRollup}
                            roomId={room.id}
                          />
                        ) : null}
                      </div>
                    ) : undefined;
                  return (
                    <div className="space-y-0.5" key={room.id}>
                      <NavRow
                        {...rowDragProps}
                        pinnedTenantId={room.pinned_at ? tenant.id : undefined}
                        actions={
                          <>
                            {canCreateForAgent ? (
                              <button
                                aria-label={t(roomListMessages.newSideChatFor, {
                                  name: displayName,
                                })}
                                className="flex shrink-0 items-center justify-center rounded-[7px] text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.075] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                                data-testid={`agent-new-side-chat-${room.id}`}
                                disabled={createSideChatMutation.isPending}
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  handleCreateSideChat(room.id);
                                }}
                                title={t(roomListMessages.newSideChat)}
                                type="button"
                              >
                                <Icon icon={Add01Icon} size={14} />
                              </button>
                            ) : null}
                            <AgentRowMenu
                              agentId={
                                room.direct_peer_active === false
                                  ? undefined
                                  : peer.id
                              }
                              anchorPoint={menuAnchor}
                              anotherMeRoomId={anotherMeRoomId}
                              creatingSideChat={
                                createSideChatMutation.isPending
                              }
                              markReadThrough={roomMarkReadCursor(room)}
                              name={displayName}
                              onAdjustHelper={(registration) => {
                                sidebarHelpers.setHelperDialogIntent({
                                  agent: registration,
                                  isWorking,
                                  mode: "edit",
                                  roomId: room.id,
                                });
                              }}
                              onArchive={
                                canArchiveOrRestoreRoom(room)
                                  ? () =>
                                      roomArchive.mutate({
                                        archived: true,
                                        roomId: room.id,
                                        roomName: displayName,
                                      })
                                  : undefined
                              }
                              onArchiveHelper={(registration) => {
                                sidebarHelpers.archiveHelperMutation.reset();
                                sidebarHelpers.setArchiveHelperTarget({
                                  agent: registration,
                                  isWorking,
                                  room,
                                });
                              }}
                              onCleanupSideChats={
                                canCreateForAgent && hasSideChats
                                  ? () => setCleanupParent(room.id)
                                  : undefined
                              }
                              onCreateSideChat={
                                canCreateForAgent
                                  ? () => handleCreateSideChat(room.id)
                                  : undefined
                              }
                              onOpenChange={(nextOpen) =>
                                handleMenuOpenChange(room.id, nextOpen)
                              }
                              onStartRename={(registration) =>
                                setRenaming({
                                  agentId: registration.actor.id,
                                  expectedConfigurationRevision:
                                    registration.configuration_revision,
                                  kind: "agent",
                                  roomId: room.id,
                                })
                              }
                              onTogglePin={() => togglePin(room)}
                              onViewProfile={
                                room.direct_peer_active === false
                                  ? undefined
                                  : () => {
                                      void navigate(
                                        `${roomChatPath(tenant.id, room.id)}?profile=${encodeURIComponent(peer.id)}`,
                                      );
                                      onCloseMobile();
                                    }
                              }
                              open={isMenuOpen}
                              organization={organizationActions}
                              pinned={Boolean(room.pinned_at)}
                              roomId={room.id}
                              tenantId={tenant.id}
                              working={isWorking}
                            />
                          </>
                        }
                        active={room.id === activeRoomId}
                        badge={trailingContent}
                        menuOpen={isMenuOpen}
                        onContextMenu={(event) =>
                          handleRowContextMenu(event, room.id)
                        }
                        parentActive={Boolean(sideChatRollup?.hasActiveChild)}
                      >
                        <DirectRoomLink
                          active={room.id === activeRoomId}
                          activityKind={runningRoomActivities?.[room.id]}
                          activityLabel={parentActivityLabel}
                          activityTitle={parentActivityTitle}
                          computerIdentity={agentComputer}
                          draftName={
                            draftRoomIds.has(room.id) ? displayName : undefined
                          }
                          duration={durationFor(room.id)}
                          failed={
                            failedRooms.has(room.id) &&
                            !failedRoomsByRoomId?.has(room.id)
                          }
                          hideStatus={isDirectCollapsed}
                          onNavigate={(event) =>
                            completeNavigation(event, room.id)
                          }
                          pinnedTypeKind={
                            section?.kind === "pinned" ? "agent" : undefined
                          }
                          room={room}
                          showHostTag={
                            !inComputerGroup && layout.showHost(peer.id)
                          }
                          showLocalName={Boolean(layout.variant)}
                          tenantId={tenant.id}
                          working={isWorking}
                        />
                      </NavRow>
                      {isSideChatsExpanded ? (
                        <SidebarSideChatList
                          activeRoomId={activeRoomId}
                          archivingId={archivingSideChatId}
                          failedRoomIds={failedRooms}
                          listId={sideChatListId}
                          onArchive={(sideChat) =>
                            handleArchiveSideChat(sideChat)
                          }
                          onNavigate={completeNavigation}
                          parentName={displayName}
                          parentRoomId={room.id}
                          relativeNow={relativeNow}
                          runningRoomIds={runningRooms}
                          sideChats={visibleSideChats}
                          tenantId={tenant.id}
                        />
                      ) : null}
                    </div>
                  );
                };

                const renderGlobalPinnedSection = (
                  pinnedSection: SidebarSection,
                ) => (
                  <GlobalPinnedSection
                    dragDrop={dragDrop}
                    entries={globalPinned.visibleGlobalPinnedEntries}
                    folderNeedsYouBySectionId={folderNeedsYouBySectionId}
                    key={pinnedSection.id}
                    onCustomSectionContextMenu={
                      globalPinned.handleCustomSectionContextMenu
                    }
                    onFolderNeedsYouJump={handleFolderNeedsYouJump}
                    onOpenSectionDialog={(mode, section) =>
                      setSectionDialogIntent({ mode, section })
                    }
                    onToggleCustomSectionPin={
                      globalPinned.handleToggleCustomSectionPin
                    }
                    pinnedRoomIds={globalPinned.globalPinnedRoomIds}
                    pinnedSection={pinnedSection}
                    renderRoom={renderRoomRow}
                    updateOrganization={updateOrganization}
                  />
                );

                if (streamPreferences.viewMode === "status") {
                  return (
                    <>
                      {globalPinned.showGlobalPinnedInStatus &&
                      globalPinned.globalPinnedSidebarSection
                        ? renderGlobalPinnedSection(
                            globalPinned.globalPinnedSidebarSection,
                          )
                        : null}
                      <StatusGroupedSidebarStream
                        buckets={statusBuckets}
                        collapsedBuckets={statusCollapsedBuckets}
                        onToggleBucket={toggleStatusBucket}
                        renderRoom={(room, index) =>
                          renderRoomRow({
                            inComputerGroup: false,
                            room,
                            roomIndex: index,
                          })
                        }
                      />
                    </>
                  );
                }

                return (
                  <>
                    {visibilityResult.activeFallbackRooms.length > 0 ? (
                      <ActiveHiddenSectionFallback>
                        {visibilityResult.activeFallbackRooms.map(
                          (room, index) =>
                            renderRoomRow({
                              inComputerGroup: false,
                              room,
                              roomIndex: index,
                            }),
                        )}
                      </ActiveHiddenSectionFallback>
                    ) : null}
                    {visibilityResult.visibleSections.map((section) => {
                      if (section.kind === "pinned") {
                        return renderGlobalPinnedSection(section);
                      }
                      const sectionTitle =
                        section.kind === "running"
                          ? t(roomListMessages.sectionRunning)
                          : section.kind === "groups"
                            ? t(roomListMessages.sectionGroupRooms)
                            : section.kind === "agents"
                              ? t(roomListMessages.sectionSpecialistAgents)
                              : (section.name ?? "");
                      const customRecord = section.customSectionId
                        ? organization.customSections.find(
                            (item) => item.id === section.customSectionId,
                          )
                        : undefined;
                      const isSpecialistSection =
                        section.kind === "agents" ||
                        (section.kind === "all" &&
                          section.rooms.every(
                            (item) => item.kind === "direct",
                          ));
                      const purposeGroups =
                        sidebarHelpers.helperGrouping === "purpose" &&
                        isSpecialistSection
                          ? groupDirectRoomsByPurpose({
                              purposeByActorId: sidebarHelpers.purposeByActorId,
                              rooms: section.rooms,
                            })
                          : null;
                      const computerGroups =
                        purposeGroups === null
                          ? layout.groups(section, latestActivityByRoomId)
                          : null;
                      const showSectionHeader = section.showHeader;
                      const sectionRooms = section.rooms;
                      const sectionRoomIndexById = new Map(
                        sectionRooms.map((item, index) => [item.id, index]),
                      );
                      const sectionDropActive =
                        dragDrop.dropTarget?.kind === "section" &&
                        dragDrop.dropTarget.sectionId === section.id;
                      const renderSectionRoom = (
                        room: TeamHubRoomListItem,
                        roomIndex: number,
                        inComputerGroup: boolean,
                      ) =>
                        renderRoomRow({
                          inComputerGroup,
                          room,
                          roomIndex,
                          section,
                        });

                      return (
                        <div
                          className={
                            showSectionHeader
                              ? "space-y-0.5 pt-1 first:pt-0"
                              : "space-y-1"
                          }
                          data-sidebar-section={section.id}
                          key={section.id}
                        >
                          {showSectionHeader ? (
                            <SidebarSectionHeader
                              dropActive={sectionDropActive}
                              needsYouBadge={(() => {
                                const folderSummary =
                                  folderNeedsYouBySectionId.get(section.id);
                                return folderSummary ? (
                                  <FolderNeedsYouBadge
                                    onJumpToNext={() =>
                                      handleFolderNeedsYouJump(folderSummary)
                                    }
                                    summary={folderSummary}
                                  />
                                ) : undefined;
                              })()}
                              onContextMenu={
                                customRecord
                                  ? (event) =>
                                      globalPinned.handleCustomSectionContextMenu(
                                        event,
                                        customRecord.id,
                                      )
                                  : undefined
                              }
                              onDelete={
                                customRecord
                                  ? () =>
                                      setSectionDialogIntent({
                                        mode: "delete",
                                        section: customRecord,
                                      })
                                  : undefined
                              }
                              onDragLeave={(event) =>
                                dragDrop.handleSectionDragLeave(
                                  event,
                                  section.id,
                                )
                              }
                              onDragOver={(event) =>
                                dragDrop.handleSectionDragOver(event, section)
                              }
                              onDrop={(event) =>
                                dragDrop.handleSectionDrop(event, section)
                              }
                              onRename={
                                customRecord
                                  ? () =>
                                      setSectionDialogIntent({
                                        mode: "rename",
                                        section: customRecord,
                                      })
                                  : undefined
                              }
                              onToggleCollapse={() =>
                                updateOrganization((current) =>
                                  toggleSidebarSectionCollapsed(
                                    current,
                                    section.id,
                                  ),
                                )
                              }
                              onTogglePin={
                                customRecord
                                  ? () =>
                                      globalPinned.handleToggleCustomSectionPin(
                                        customRecord.id,
                                      )
                                  : undefined
                              }
                              pinned={
                                customRecord
                                  ? isCustomSectionPinned(
                                      organization,
                                      customRecord.id,
                                    )
                                  : false
                              }
                              section={section}
                              title={sectionTitle}
                            />
                          ) : null}

                          {section.collapsed ? null : sectionRooms.length ===
                              0 && section.kind === "custom" ? (
                            <div
                              className={cn(
                                "rounded-lg border border-dashed px-2.5 py-2 text-2xs text-app-muted transition-colors",
                                sectionDropActive
                                  ? "border-ring bg-app-hover/80 text-app-ink"
                                  : "border-border/70",
                              )}
                              data-testid={`custom-section-empty-${section.customSectionId}`}
                              onDragLeave={(event) =>
                                dragDrop.handleSectionDragLeave(
                                  event,
                                  section.id,
                                )
                              }
                              onDragOver={(event) =>
                                dragDrop.handleSectionDragOver(event, section)
                              }
                              onDrop={(event) =>
                                dragDrop.handleSectionDrop(event, section)
                              }
                            >
                              {t(roomListMessages.sectionEmptyDropHint)}
                            </div>
                          ) : purposeGroups ? (
                            <HelperPurposeSidebarGroups
                              activeRoomId={activeRoomId}
                              collapsedGroups={
                                sidebarHelpers.collapsedPurposeGroups
                              }
                              effectiveActiveParentRoomId={
                                effectiveActiveParentRoomId
                              }
                              filterAll={filterMode === "all"}
                              groups={purposeGroups}
                              onToggleGroup={sidebarHelpers.togglePurposeGroup}
                              renderRoom={renderSectionRoom}
                              roomIndexById={sectionRoomIndexById}
                            />
                          ) : computerGroups ? (
                            <div className="space-y-1">
                              {computerGroups.map((group) => {
                                if (layout.variant === "B" && !group.computer) {
                                  return group.rooms.map((room) =>
                                    renderSectionRoom(
                                      room,
                                      sectionRoomIndexById.get(room.id) ?? 0,
                                      false,
                                    ),
                                  );
                                }
                                const containsActive = group.rooms.some(
                                  (room) =>
                                    room.id === activeRoomId ||
                                    room.id === effectiveActiveParentRoomId,
                                );
                                const isCollapsed =
                                  filterMode === "all" &&
                                  !containsActive &&
                                  layout.collapsed.has(group.id);
                                return (
                                  <div
                                    className="space-y-0.5"
                                    data-computer-group={group.id}
                                    key={group.id}
                                  >
                                    <SidebarComputerGroupHeader
                                      collapsed={isCollapsed}
                                      computer={group.computer}
                                      count={group.rooms.length}
                                      onToggle={() => layout.toggle(group.id)}
                                    />
                                    {isCollapsed ? null : (
                                      <div className="space-y-1">
                                        {group.rooms.map((room) =>
                                          renderSectionRoom(
                                            room,
                                            sectionRoomIndexById.get(room.id) ??
                                              0,
                                            true,
                                          ),
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <div className="space-y-1">
                              {sectionRooms.map((room, roomIndex) =>
                                renderSectionRoom(room, roomIndex, false),
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {layoutPolicy.showSecondarySidebarAdvancedFilters ? (
                      <HiddenSectionsNoticeBar
                        hiddenCount={visibilityResult.effectiveHiddenCount}
                        onOpenCustomize={openCustomizeSections}
                      />
                    ) : null}
                  </>
                );
              })()}
              {layoutPolicy.showSecondarySidebarCrewControls &&
              streamPreferences.viewMode === "default" &&
              filterMode === "all" &&
              (shownChats.length > 0 ||
                organization.customSections.length > 0) ? (
                <button
                  className="flex min-h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-app-muted transition-colors hover:bg-muted/60 hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setSectionDialogIntent({ mode: "create" })}
                  type="button"
                >
                  <Icon icon={Add01Icon} size={13} />
                  <span className="truncate">
                    {t(roomListMessages.newSection)}
                  </span>
                </button>
              ) : null}
              {streamPreferences.viewMode === "status" ||
              visibilityResult.showSnoozed ? (
                <SnoozedRoomsLine
                  onBringBack={(roomId) =>
                    clearRoomSnooze(accountId, roomId, new Date())
                  }
                  onUnpin={unpinSnoozedRoom}
                  rooms={snoozedChats}
                  unpinFailed={unpinFailed}
                />
              ) : null}
              {filterMode === "all"
                ? (() => {
                    const isStatusView =
                      streamPreferences.viewMode === "status";
                    const displayedArchivedRooms = isStatusView
                      ? archivedChats
                      : visibilityResult.visibleArchivedRooms;
                    return (
                      <ArchivedRoomsSection
                        activeRoomId={activeRoomId}
                        canRestore={canArchiveOrRestoreRoom}
                        expandNonce={
                          revealArchivedNonce +
                          (!isStatusView &&
                          streamPreferences.hiddenSectionIds.includes(
                            "archived",
                          ) &&
                          displayedArchivedRooms.length > 0
                            ? 1
                            : 0)
                        }
                        onNavigate={completeNavigation}
                        onOpenArchivedHelpers={
                          displayedArchivedRooms.some(
                            (room) => room.kind === "direct",
                          )
                            ? () => sidebarHelpers.setArchivedHelpersOpen(true)
                            : undefined
                        }
                        onRestore={(room, roomName) => {
                          if (room.kind === "direct") {
                            sidebarHelpers.restoreHelperMutation.reset();
                            sidebarHelpers.setRestoreHelperTarget({
                              actorId: room.direct_peer?.id,
                              isArchivedAgent: Boolean(
                                room.direct_peer_archived,
                              ),
                              name: roomName,
                              room,
                            });
                            return;
                          }
                          roomArchive.mutate({
                            archived: false,
                            roomId: room.id,
                            roomName,
                          });
                        }}
                        restoring={roomArchive.isPending}
                        rooms={[...displayedArchivedRooms]}
                        tenantId={tenant.id}
                      />
                    );
                  })()
                : null}
            </NavSection>
          </>
        )}
      </div>
      {roomArchive.dialog}
      {cleanupParent && (
        <IdleSideChatsDialog
          activeRoomId={activeRoomId}
          onClose={() => setCleanupParent(undefined)}
          parentId={cleanupParent}
          tenantId={tenant.id}
          runningRoomIds={runningRoomIds}
          failedRoomIds={failedRoomIds}
        />
      )}
      <SidebarHelperDialogsHost
        accountId={accountId}
        actorId={actorId}
        archivedChats={archivedChats}
        canArchiveOrRestoreRoom={canArchiveOrRestoreRoom}
        onOpenAdvancedTemplates={() => setCreateLocalAgentOpen(true)}
        state={sidebarHelpers}
        tenantId={tenant.id}
      />
      {customizeSectionsOpen ? (
        <Suspense fallback={null}>
          <CustomizeSidebarSectionsPopover
            activeBuiltinSectionId={customizePopoverData.activeBuiltinSectionId}
            anchorEl={customizePopoverState?.anchorEl ?? null}
            builtinCounts={customizePopoverData.builtinCounts}
            customSections={customizePopoverData.customSections}
            hiddenSectionIds={streamPreferences.hiddenSectionIds}
            onClose={closeCustomizeSections}
            onResetDefaults={resetHiddenSections}
            onSwitchToDefaultView={() => setViewMode("default")}
            onToggleSection={toggleSectionVisibility}
            viewMode={streamPreferences.viewMode}
          />
        </Suspense>
      ) : null}
      <CustomSectionContextMenuHost
        onClose={globalPinned.closeCustomSectionMenu}
        onDelete={(section) =>
          setSectionDialogIntent({ mode: "delete", section })
        }
        onRename={(section) =>
          setSectionDialogIntent({ mode: "rename", section })
        }
        onTogglePin={globalPinned.handleToggleCustomSectionPin}
        openMenu={globalPinned.openCustomSectionMenu}
        organization={organization}
      />
      {deletingRoom
        ? createPortal(
            <Suspense fallback={null}>
              <LazyRoomDeleteDialog
                closeAfterNavigation
                fallbackRoomId={anotherMeRoomId}
                navigateOnDelete={deletingRoom.active}
                onClose={() => setDeletingRoom(null)}
                room={deletingRoom.room}
                tenantId={tenant.id}
              />
            </Suspense>,
            document.body,
          )
        : null}
    </nav>
  );
}

function FilterEmptyState({
  mode,
  onShowAll,
}: {
  mode: Exclude<RoomFilterMode, "all">;
  onShowAll: () => void;
}) {
  const t = useT();
  return (
    <div className="rounded-lg px-2 py-3">
      <p className="text-xs leading-4 text-app-muted">
        {t(
          mode === "unread"
            ? roomListMessages.noUnreadRooms
            : mode === "mentions"
              ? roomListMessages.noUnreadMentions
              : roomListMessages.noRunningRooms,
        )}
      </p>
      <button
        className="mt-1 text-xs font-medium text-app-ink underline underline-offset-2 transition-colors hover:text-app-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onShowAll}
        type="button"
      >
        {t(roomListMessages.showAllRooms)}
      </button>
    </div>
  );
}

/** The list's one quiet line for snoozed Rooms, collapsed until asked. */
function SnoozedRoomsLine({
  onBringBack,
  onUnpin,
  rooms,
  unpinFailed,
}: {
  onBringBack: (roomId: string) => void;
  onUnpin: (roomId: string) => void;
  rooms: TeamHubRoomListItem[];
  unpinFailed: boolean;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  if (rooms.length === 0) return null;
  return (
    <div className="pt-0.5">
      <button
        aria-expanded={expanded}
        className="flex min-h-7 w-full items-center gap-1 rounded-md px-2 text-left text-xs leading-4 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setExpanded((value) => !value)}
        type="button"
      >
        <Icon
          className={`size-3.5 shrink-0 transition-transform ${expanded ? "" : "-rotate-90"}`}
          icon={ArrowDown01Icon}
          size={14}
        />
        <span className="truncate">
          {t(roomListMessages.snoozedRoomsCount, { count: rooms.length })}
        </span>
      </button>
      {expanded ? (
        <>
          <ul className="mt-0.5 space-y-0.5 pr-2 pb-1 pl-6">
            {rooms.map((room) => {
              const name = roomDisplayName(room, t);
              return (
                <li
                  className="flex items-center gap-1.5 text-xs leading-4 text-muted-foreground"
                  key={room.id}
                >
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  {room.pinned_at ? <RoomPinnedMarker /> : null}
                  {room.pinned_at ? (
                    // Pinning is the only thing this removes; the Room stays
                    // snoozed, and Bring back never touches the pin.
                    <button
                      aria-label={t(roomListMessages.unpinChat, { name })}
                      className="shrink-0 rounded-sm font-medium text-foreground underline underline-offset-2 transition-colors hover:text-app-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => onUnpin(room.id)}
                      type="button"
                    >
                      {t(roomListMessages.unpin)}
                    </button>
                  ) : null}
                  <button
                    aria-label={t(roomListMessages.bringBackRoom, { name })}
                    className="shrink-0 rounded-sm font-medium text-foreground underline underline-offset-2 transition-colors hover:text-app-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onBringBack(room.id)}
                    type="button"
                  >
                    {t(roomListMessages.bringBack)}
                  </button>
                </li>
              );
            })}
          </ul>
          {unpinFailed ? (
            <p
              className="px-2 pb-1 text-xs leading-4 text-app-danger"
              role="alert"
            >
              {t(roomListMessages.unpinFailed)}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function NavSection({
  action,
  children,
  expandNonce = 0,
  title,
  titleAccessory,
}: {
  action?: ReactNode;
  children: ReactNode;
  expandNonce?: number;
  title: string;
  titleAccessory?: ReactNode;
}) {
  const [collapseState, setCollapseState] = useState({
    collapsed: false,
    nonce: expandNonce,
  });
  const collapsed =
    collapseState.nonce === expandNonce ? collapseState.collapsed : false;
  return (
    <section className="space-y-1">
      <div
        className={`flex min-h-7 min-w-0 flex-wrap items-center gap-x-1 gap-y-1 rounded-lg pl-2 ${action ? "pr-0" : "pr-2"}`}
        data-nav-section-header=""
      >
        <h2 className={cn("min-w-0", titleAccessory ? "shrink-0" : "flex-1")}>
          <button
            aria-expanded={!collapsed}
            className={cn(
              "flex h-7 min-w-0 items-center gap-1 rounded-md text-left text-sm leading-[18px] text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              titleAccessory ? "shrink-0 whitespace-nowrap" : "w-full",
            )}
            onClick={() =>
              setCollapseState({ collapsed: !collapsed, nonce: expandNonce })
            }
            type="button"
          >
            <Icon
              className={`size-3.5 shrink-0 transition-transform ${collapsed ? "-rotate-90" : ""}`}
              icon={ArrowDown01Icon}
              size={14}
            />
            <span className={titleAccessory ? "whitespace-nowrap" : "truncate"}>
              {title}
            </span>
          </button>
        </h2>
        {titleAccessory ? (
          <div className="flex min-w-0 shrink-0 items-center pl-0.5 max-md:order-last max-md:basis-full max-md:pb-0.5 max-md:pl-0">
            {titleAccessory}
          </div>
        ) : null}
        {action ? (
          <div className="relative ml-auto flex shrink-0 items-center gap-0.5">
            {action}
          </div>
        ) : null}
      </div>
      {collapsed ? null : <div className="space-y-1">{children}</div>}
    </section>
  );
}

// The first track centers the title, time and actions together. Details and
// previews each have their own content-sized track, which collapses when empty.
// The link spans the optional action footer so gaps still open the chat.
// Below 19rem, a pin, a four-digit age and two touch targets would leave
// too little space for the name in the default mobile drawer.
const roomNavClass = cn(
  "workspace-nav-row col-span-full row-start-1 row-end-4 grid min-w-0 grid-cols-subgrid grid-rows-subgrid items-center gap-0! rounded-lg py-0! pl-2 text-foreground",
  "[&>:first-child]:row-span-3",
  "@max-[11rem]/room-row:[&>:first-child]:size-[28px]! @max-[11rem]/room-row:[&>:first-child]:mr-0!",
  "@max-[10rem]/room-row:row-end-5 @max-[10rem]/room-row:py-1!",
  "[@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:row-end-5 [@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:py-1!",
);

const roomRowTime = cn(
  "[@media(hover:hover)_and_(pointer:fine)]:@min-[10rem]/room-row:group-[:is(:hover,:has(:focus-visible),[data-menu-open])]/room:hidden",
  "room-row-time col-start-3 row-start-1 min-w-0 justify-self-end self-center pr-2 text-2xs leading-4 tabular-nums text-app-muted",
  "@max-[10rem]/room-row:col-start-1 @max-[10rem]/room-row:col-end-4 @max-[10rem]/room-row:row-start-4 @max-[10rem]/room-row:justify-self-start @max-[10rem]/room-row:pr-0",
  "[@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:col-start-1 [@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:col-end-4 [@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:row-start-4 [@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:justify-self-start [@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:pr-0",
);

const roomRowPreview = cn(
  "room-row-preview col-start-2 -col-end-1 row-start-3 flex min-w-0 flex-wrap items-center gap-x-1.5 self-start pr-2 pb-1 pl-1.5 empty:hidden",
  "[@media(hover:none),(pointer:coarse)]:@min-[19rem]/room-row:col-end-4",
  "[&>.row-reveal-hide]:max-w-full [&>.row-reveal-hide]:flex-wrap [&>.row-reveal-hide]:justify-end [&>.row-reveal-hide>.flex]:min-w-0",
);

function NavRow({
  actions,
  active,
  badge,
  children,
  draggable = false,
  dragging = false,
  dropIndicator = null,
  menuOpen = false,
  onContextMenu,
  onDragEnd,
  onDragOver,
  onDragStart,
  onDrop,
  parentActive = false,
  pinnedTenantId,
  roomId,
  showGripAlways = false,
}: {
  actions: ReactNode;
  active: boolean;
  badge?: ReactNode;
  children: ReactNode;
  draggable?: boolean;
  dragging?: boolean;
  dropIndicator?: "before" | "after" | null;
  menuOpen?: boolean;
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
  onDragEnd?: () => void;
  onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
  onDragStart?: (event: DragEvent<HTMLDivElement>) => void;
  onDrop?: (event: DragEvent<HTMLDivElement>) => void;
  parentActive?: boolean;
  pinnedTenantId?: string;
  roomId?: string;
  showGripAlways?: boolean;
}) {
  const glance = usePinnedGlance(
    menuOpen || dragging ? undefined : pinnedTenantId,
    roomId,
  );
  return (
    <div
      {...glance.events}
      className={cn(
        "room-nav-item @container/room-item group group/room relative flex flex-wrap items-center rounded-lg",
        active
          ? "bg-muted"
          : parentActive
            ? "bg-muted/45 transition-colors duration-150 hover:bg-muted/85"
            : menuOpen
              ? "bg-muted/85"
              : "transition-colors duration-150 hover:bg-muted/85",
        dragging ? "opacity-45" : "",
      )}
      data-menu-open={menuOpen ? "true" : undefined}
      data-parent-active={parentActive ? "true" : undefined}
      data-reveal-room-id={roomId}
      data-room-row={roomId}
      draggable={draggable}
      onContextMenu={onContextMenu}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragStart={onDragStart}
      onDrop={onDrop}
    >
      {glance.card}
      <div
        className={cn(
          // Two touch targets plus a four-digit date, padding and a small gap.
          // Even a wide rollup can wrap below the link instead of covering it.
          "@container/room-row relative grid min-h-[56px] min-w-0 flex-1 basis-[calc(72px+3.75rem)] grid-cols-[auto_minmax(0,1fr)_auto_auto_auto]",
          "grid-rows-[1fr_max-content_max-content]",
          draggable && "[&>.workspace-nav-row]:pl-4",
        )}
      >
        {draggable ? (
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute top-1/2 left-0.5 z-10 -translate-y-1/2 text-app-subtle transition-opacity duration-150",
              showGripAlways
                ? "opacity-40 group-hover:opacity-80 group-focus-within:opacity-80"
                : "opacity-0 group-hover:opacity-70 group-focus-within:opacity-70",
            )}
            data-drag-grip=""
          >
            <Icon icon={DragDropVerticalIcon} size={11} />
          </span>
        ) : null}
        {children}
        <div
          className={cn(
            "room-row-actions contents [&>span]:col-span-full [&>span]:min-w-0 [&>span]:px-2 [&>span]:wrap-anywhere",
            "[&>button]:z-1 [&>button]:col-start-4 [&>button]:row-start-1 [&>button]:size-[32px] [&>button]:self-center [&>button:last-child]:col-start-5 [&>button:last-child]:mr-1",
            // Keep both buttons tabbable without reserving the space at rest.
            "[@media(hover:hover)_and_(pointer:fine)]:@min-[10rem]/room-row:group-[:not(:hover,:has(:focus-visible),[data-menu-open])]/room:[&>button]:absolute",
            "[@media(hover:hover)_and_(pointer:fine)]:@min-[10rem]/room-row:group-[:not(:hover,:has(:focus-visible),[data-menu-open])]/room:[&>button]:right-0",
            "[@media(hover:hover)_and_(pointer:fine)]:@min-[10rem]/room-row:group-[:not(:hover,:has(:focus-visible),[data-menu-open])]/room:[&>button]:pointer-events-none",
            "[@media(hover:hover)_and_(pointer:fine)]:@min-[10rem]/room-row:group-[:not(:hover,:has(:focus-visible),[data-menu-open])]/room:[&>button]:opacity-0",
            // Coarse pointers and the smallest columns keep actions visible.
            "@max-[10rem]/room-row:[&>button]:row-start-4 @max-[10rem]/room-row:[&>button]:mb-1",
            "[@media(hover:none),(pointer:coarse)]:[&>button]:size-[36px] [@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:[&>button]:row-start-4 [@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:[&>button]:mb-1",
            "[@media(hover:none),(pointer:coarse)]:@min-[19rem]/room-row:[&>button]:size-[40px] [@media(hover:none),(pointer:coarse)]:@min-[19rem]/room-row:[&>button]:row-end-4",
          )}
        >
          {actions}
        </div>
      </div>
      {badge ? (
        <div className="relative z-10 ml-auto shrink-0 pr-1.5">{badge}</div>
      ) : null}
      {dropIndicator ? (
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-x-2 z-20 flex items-center",
            dropIndicator === "before" ? "-top-0.5" : "-bottom-0.5",
          )}
          data-drop-indicator={dropIndicator}
        >
          <span className="size-1.5 shrink-0 rounded-full bg-ring" />
          <span className="h-0.5 flex-1 rounded-full bg-ring" />
        </div>
      ) : null}
    </div>
  );
}

/** The same marker on a Room row and on its snoozed row. */
function RoomPinnedMarker() {
  const t = useT();
  return (
    <span
      aria-label={t(roomListMessages.pinned)}
      className="room-pin-badge town-pill-pop ml-0.5 flex shrink-0 text-muted-foreground"
      role="img"
    >
      <Icon icon={PinIcon} size={12} />
    </span>
  );
}

function RoomRowTitle({
  children,
  className,
  draftName,
  host,
  muted = false,
  pinned,
  pinnedTypeKind,
  snoozed = false,
}: {
  children: ReactNode;
  className?: string;
  /** The Room's name while it holds an unsent draft. */
  draftName?: string;
  host?: ReactNode;
  muted?: boolean;
  pinned: boolean;
  pinnedTypeKind?: "agent" | "group";
  snoozed?: boolean;
}) {
  const t = useT();
  // Mute and snooze both quiet the same notifications, so one hint says which.
  const quietHint = muted
    ? {
        label: t(roomListMessages.muted),
        title: t(roomListMessages.mentionsMutedHint),
      }
    : snoozed
      ? {
          label: t(roomListMessages.snoozed),
          title: t(roomListMessages.mentionsSnoozedHint),
        }
      : undefined;
  // Touch keeps the time and both buttons, so move details below the name
  // sooner. On mouse, swapping the time for actions must not reflow the row.
  const hasDetails = Boolean(draftName || quietHint || host);
  return (
    <span
      className={cn(
        "col-start-2 -col-end-1 row-start-1 row-end-3 grid min-w-0 grid-cols-subgrid grid-rows-subgrid items-center text-sm leading-[max(32px,1.25rem)] font-medium text-foreground",
        "@max-[10rem]/room-row:leading-5 [@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:leading-5",
        "[@media(hover:none),(pointer:coarse)]:@min-[19rem]/room-row:col-end-4",
        className,
      )}
    >
      <span
        className={cn(
          "flex min-w-0 items-center gap-x-1",
          "@max-[10rem]/room-row:col-span-full [@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:col-span-full",
          hasDetails &&
            "@max-[19rem]/room-row:contents [@media(hover:none),(pointer:coarse)]:@max-[24rem]/room-row:contents",
        )}
      >
        <span className="my-[2px] flex min-w-0 items-center gap-1 px-1.5 @max-[10rem]/room-row:col-span-full [@media(hover:none),(pointer:coarse)]:@max-[19rem]/room-row:col-span-full">
          <span className="min-w-0 truncate">{children}</span>
          {pinned ? <RoomPinnedMarker /> : null}
          {pinnedTypeKind ? <PinnedTypeCue kind={pinnedTypeKind} /> : null}
        </span>
        {hasDetails ? (
          <span
            className={cn(
              "col-span-full row-start-2 flex min-w-0 items-center gap-x-1 pr-1.5",
              "@max-[19rem]/room-row:mb-[2px] @max-[19rem]/room-row:flex-wrap @max-[19rem]/room-row:pl-1.5",
              "[@media(hover:none),(pointer:coarse)]:@max-[24rem]/room-row:mb-[2px] [@media(hover:none),(pointer:coarse)]:@max-[24rem]/room-row:flex-wrap [@media(hover:none),(pointer:coarse)]:@max-[24rem]/room-row:pl-1.5",
              host
                ? "[@media(hover:hover)_and_(pointer:fine)]:@min-[19rem]/room-row:max-w-[55%] @min-[24rem]/room-row:max-w-[55%]"
                : "shrink-0",
            )}
          >
            {draftName ? (
              <span
                aria-label={t(roomListMessages.draftIn, { name: draftName })}
                className="ml-0.5 flex shrink-0 items-center rounded-full bg-muted px-1.5 text-2xs leading-4 font-medium text-muted-foreground"
                role="img"
              >
                {t(roomListMessages.draft)}
              </span>
            ) : null}
            {quietHint ? (
              <span
                className="shrink-0 text-2xs font-medium leading-4 text-muted-foreground"
                title={quietHint.title}
              >
                {quietHint.label}
              </span>
            ) : null}
            {host}
          </span>
        ) : null}
      </span>
    </span>
  );
}

function DirectRoomLink({
  active,
  activityKind,
  activityLabel,
  activityTitle,
  computerIdentity,
  draftName,
  duration,
  failed,
  hideStatus = false,
  pinnedTypeKind,
  showHostTag = false,
  showLocalName,
  working,
  onNavigate,
  room,
  tenantId,
}: {
  active: boolean;
  activityKind?: RoomRunningActivityKind;
  activityLabel?: string;
  activityTitle?: string;
  computerIdentity?: AgentComputerIdentity;
  draftName?: string;
  duration?: WorkingDuration;
  failed?: boolean;
  hideStatus?: boolean;
  pinnedTypeKind?: "agent" | "group";
  showHostTag?: boolean;
  showLocalName?: boolean;
  working: boolean;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  room: TeamHubRoomListItem;
  tenantId: string;
}) {
  const peer = room.direct_peer!;
  const inactive = room.direct_peer_active === false;
  const t = useT();
  const displayName = actorDisplayName(peer, t);
  const [hovered, setHovered] = useState(false);
  const isOfflineComputer = Boolean(
    !inactive && computerIdentity && !computerIdentity.computer.online,
  );
  const hasSecondLine = inactive || Boolean(room.latest_message);
  const host = showHostTag && !inactive ? computerIdentity : undefined;
  const labelId = useId();
  return (
    <Link
      aria-current={active ? "page" : undefined}
      aria-label={
        inactive
          ? t(roomListMessages.deletedChat, { name: displayName })
          : displayName
      }
      id={host ? labelId : undefined}
      aria-labelledby={host ? `${labelId} ${labelId}-host` : undefined}
      className={cn(roomNavClass, isOfflineComputer && "opacity-60")}
      aria-description={
        showLocalName && !host
          ? computerIdentity?.computer.displayName
          : undefined
      }
      data-computer-offline={isOfflineComputer ? "true" : undefined}
      draggable={false}
      onClick={onNavigate}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      to={`/t/${tenantId}/rooms/${room.id}/chat`}
    >
      <ActorAvatar
        actorId={peer.id}
        animate={!inactive && (hovered || working)}
        kind={peer.kind}
        name={displayName}
        size="nav"
      />
      <span className="contents">
        <RoomRowTitle
          className={isOfflineComputer ? "text-app-muted" : undefined}
          draftName={draftName}
          host={
            host ? (
              <span id={`${labelId}-host`} className="contents">
                <AgentHostTag
                  className="max-w-full! shrink! [&>span:last-child]:truncate @max-[19rem]/room-row:[&>span:first-child]:hidden [@media(hover:none),(pointer:coarse)]:@max-[24rem]/room-row:[&>span:first-child]:hidden"
                  identity={host}
                  variant="quiet"
                  showLocalName={showLocalName}
                />
              </span>
            ) : null
          }
          pinned={Boolean(room.pinned_at)}
          pinnedTypeKind={pinnedTypeKind}
        >
          {displayName}
        </RoomRowTitle>
        <span className={roomRowPreview}>
          {hasSecondLine ? (
            <span className="min-w-0 grow basis-[5ch] truncate text-xs leading-4 text-muted-foreground">
              {inactive
                ? t(roomListMessages.deleted)
                : markdownPlainText(displayRoomLatestMessage(room, t))}
            </span>
          ) : null}
          {!hideStatus ? (
            <RoomRowStatus
              activityKind={activityKind}
              duration={duration}
              failed={failed}
              room={room}
              working={working}
            />
          ) : null}
        </span>
      </span>
      {activityLabel ? (
        <span
          className={roomRowTime}
          data-testid={`room-activity-time-${room.id}`}
          title={activityTitle}
        >
          {activityLabel}
        </span>
      ) : null}
    </Link>
  );
}

function RoomAttentionBadge({ room }: { room: TeamHubRoomListItem }) {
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
      className="town-pill-pop inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-(--app-unread) px-1 text-2xs leading-none font-medium text-(--app-unread-foreground)"
      title={label}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

/**
 * Another Me is pinned above the lists as the Human's own card. Its actions
 * live in the toolbar above the card.
 * The card takes its colour from the Agent's avatar background: a glow of it
 * follows the pointer, and the open card fills with it.
 */
const EMPTY_ID_SET: ReadonlySet<string> = new Set();

function AnotherMeCard({
  accountId,
  active,
  activeRoomId,
  activityKind,
  archivingSideChatId,
  canCreateSideChat = false,
  channelRooms = [],
  channelStatusByProvider,
  clockNow,
  computerIdentity,
  creatingSideChat = false,
  duration,
  failed,
  failedRoomIds,
  failedRun,
  filterMode = "all",
  locale,
  onArchiveSideChat,
  onCloseMobile,
  onCreateSideChat,
  onMarkRoomRead,
  onNavigate,
  onNavigateRoom,
  relativeNow,
  revealSubItemsNonce = 0,
  room,
  runningRoomIds,
  runningTasks = EMPTY_RUNNING_TASKS,
  shadowLine,
  sideChats = EMPTY_SIDE_CHATS,
  tenantId,
  threads = [],
  treeModel: providedTreeModel,
  working,
}: {
  accountId?: string;
  active: boolean;
  activeRoomId?: string;
  activityKind?: RoomRunningActivityKind;
  archivingSideChatId?: string | null;
  canCreateSideChat?: boolean;
  channelRooms?: readonly TeamHubRoomListItem[];
  channelStatusByProvider?: ReadonlyMap<
    KnownChannelProvider,
    ChannelVisualStatus
  >;
  clockNow: number;
  computerIdentity?: AgentComputerIdentity;
  creatingSideChat?: boolean;
  duration?: WorkingDuration;
  failed: boolean;
  failedRoomIds?: ReadonlySet<string>;
  failedRun?: TenantFailedRoomRun;
  filterMode?: RoomFilterMode;
  locale: string;
  onArchiveSideChat?: (sideChat: TeamHubSideChatSummary) => void;
  onCloseMobile?: () => void;
  onCreateSideChat?: () => void;
  onMarkRoomRead?: (roomId: string, throughRoomSeq: number) => void;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  onNavigateRoom?: (
    event: MouseEvent<HTMLAnchorElement>,
    roomId: string,
  ) => void;
  relativeNow: number;
  revealSubItemsNonce?: number;
  room: TeamHubRoomListItem;
  runningRoomIds?: ReadonlySet<string>;
  runningTasks?: readonly TenantRunningTask[];
  shadowLine?: string;
  sideChats?: readonly TeamHubSideChatSummary[];
  tenantId: string;
  threads?: readonly TeamHubRoomListItem[];
  treeModel?: AnotherMeTreeModel;
  working: boolean;
}) {
  const t = useT();
  const { resolved: resolvedTheme } = useTheme();
  const name = actorDisplayName(room.direct_peer, t) || "Another Me";
  const quiet = useAnotherMeQuiet(accountId);
  const agentRecord = useAgentAvatarRecord(room.direct_peer?.id);
  const brand = agentAvatarAppearance(
    resolveAgentAvatarKey({
      actorId: room.direct_peer?.id,
      name,
      storedKey: agentRecord?.avatarKey,
    }),
  ).color;
  // Avatar backgrounds are user-selectable, including white and pale figures.
  const luminance = [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
    const channel =
      parseInt(brand.slice(1 + index * 2, 3 + index * 2), 16) / 255;
    return (
      sum +
      weight *
        (channel <= 0.04045
          ? channel / 12.92
          : ((channel + 0.055) / 1.055) ** 2.4)
    );
  }, 0);
  // Pick whichever ink (--app-ink #1a1a16, luminance ~0.0097, or white surface)
  // gives higher WCAG contrast so mid-tone accents stay legible.
  const darkText = luminance > 0.218;
  // Dark text is the ink #1a1a16, whose relative luminance is about 0.0097.
  const contrast = darkText
    ? (luminance + 0.05) / 0.0597
    : 1.05 / (luminance + 0.05);
  const [hovered, setHovered] = useState(false);
  const [contextAnchor, setContextAnchor] = useState<ContextMenuPoint | null>(
    null,
  );
  const effectiveRunningIds = runningRoomIds ?? EMPTY_ID_SET;
  const effectiveFailedIds = failedRoomIds ?? EMPTY_ID_SET;
  const computedTreeModel = useMemo(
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
  const treeModel = computedTreeModel;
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
  // Tracks an explicit collapse during the current visit on a child Room;
  // automatically resets whenever navigation leaves that child so re-entering
  // it (or reloading directly onto it) always reveals the active child row.
  const [prevActiveChildId, setPrevActiveChildId] = useState(activeChildId);
  const [prevFilterMode, setPrevFilterMode] = useState(filterMode);
  const [collapsedForActiveChildId, setCollapsedForActiveChildId] = useState<
    string | null
  >(null);
  // Filter-scoped collapse override: keeps filter toggles responsive during
  // the current stay without silently mutating the user's persisted
  // sessionStorage preference. Cleared whenever the active child, filter mode,
  // or reveal nonce changes so re-entering a child or revealing current always
  // expands and mounts the row.
  const [filterOverride, setFilterOverride] = useState<{
    readonly expanded: boolean;
    readonly mode: RoomFilterMode;
  } | null>(null);
  if (prevActiveChildId !== activeChildId) {
    setPrevActiveChildId(activeChildId);
    if (collapsedForActiveChildId !== null) {
      setCollapsedForActiveChildId(null);
    }
    if (filterOverride !== null) {
      setFilterOverride(null);
    }
  }
  if (prevFilterMode !== filterMode) {
    setPrevFilterMode(filterMode);
    if (filterOverride !== null) {
      setFilterOverride(null);
    }
  }
  const [handledRevealNonce, setHandledRevealNonce] =
    useState(revealSubItemsNonce);
  if (handledRevealNonce !== revealSubItemsNonce) {
    setHandledRevealNonce(revealSubItemsNonce);
    if (collapsedForActiveChildId !== null) {
      setCollapsedForActiveChildId(null);
    }
    if (filterOverride !== null) {
      setFilterOverride(null);
    }
    if (filterMode === "all" && savedPreference !== "expanded") {
      setSavedPreference("expanded");
    }
  }
  const isStayingOnManuallyCollapsedChild =
    Boolean(activeChildId) && collapsedForActiveChildId === activeChildId;
  const autoExpandForActiveChild =
    Boolean(activeChildId) && !isStayingOnManuallyCollapsedChild;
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
  const tiltFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(tiltFrame.current), []);
  function tilt(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== "mouse") return;
    const card = event.currentTarget;
    const bounds = card.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width;
    const y = (event.clientY - bounds.top) / bounds.height;
    cancelAnimationFrame(tiltFrame.current);
    tiltFrame.current = requestAnimationFrame(() => {
      card.style.setProperty(
        "--am-tilt-x",
        `${((0.5 - y) * 18).toFixed(2)}deg`,
      );
      card.style.setProperty(
        "--am-tilt-y",
        `${((x - 0.5) * 16).toFixed(2)}deg`,
      );
      card.style.setProperty("--am-glow-x", `${x * 100}%`);
      card.style.setProperty("--am-glow-y", `${y * 100}%`);
    });
  }
  function settle(event: PointerEvent<HTMLDivElement>) {
    cancelAnimationFrame(tiltFrame.current);
    for (const property of [
      "--am-tilt-x",
      "--am-tilt-y",
      "--am-glow-x",
      "--am-glow-y",
    ]) {
      event.currentTarget.style.removeProperty(property);
    }
  }
  function handleCardContextMenu(event: MouseEvent<HTMLDivElement>) {
    if (
      event.defaultPrevented ||
      event.shiftKey ||
      isEditableContextMenuTarget(event.target)
    ) {
      return;
    }
    if (window.getSelection()?.toString()) return;
    event.preventDefault();
    const isKeyboard = event.clientX === 0 && event.clientY === 0;
    setContextAnchor(
      isKeyboard ? { x: 24, y: 80 } : { x: event.clientX, y: event.clientY },
    );
  }
  const subItemsListId = `another-me-subitems-${room.id}`;
  const showTreeToggle =
    filterMode === "all" ? totalSubItems > 0 : hasVisibleSubItems;
  const isAnotherMeCollapsed = showTreeToggle && !subItemsExpanded;
  const anotherMeCollapsedSignal = isAnotherMeCollapsed
    ? resolveCollapsedRowSignal({
        failedCount:
          (failed || Boolean(failedRun) ? 1 : 0) +
          treeModel.rollup.dangerCount +
          (treeModel.rollup.hasFailedChild && treeModel.rollup.dangerCount === 0
            ? 1
            : 0),
        hasFailed:
          failed ||
          Boolean(failedRun) ||
          treeModel.rollup.hasFailedChild ||
          treeModel.rollup.hasDangerChild,
        hasRunning:
          working ||
          runningTasks.length > 0 ||
          treeModel.rollup.hasRunningChild,
        runningCount:
          (runningTasks.length > 0 ? runningTasks.length : working ? 1 : 0) +
          (treeModel.rollup.hasRunningChild ? 1 : 0),
        unreadCount:
          Math.max(room.unread_message_count, room.unread_mention_count) +
          treeModel.rollup.unreadCount,
        waitingApprovalCount: runningTasks.filter(
          (task) => task.status === "waiting_for_approval",
        ).length,
        warningCount: treeModel.rollup.warningCount,
      })
    : null;
  const collapsedSignalsWidth = anotherMeCollapsedSignal
    ? anotherMeCollapsedSignal.count !== null
      ? 24
      : 12
    : 0;
  const collapsedPillWidthPx = 40 + collapsedSignalsWidth;
  // When collapsed without a shadow line, dock the single-signal rollup pill
  // cleanly in the bottom-right corner alongside the subtitle row so the title
  // row keeps full horizontal width.
  const dockCollapsedToggleBottomRight = isAnotherMeCollapsed && !shadowLine;
  const hasTrailingBadges =
    (!isAnotherMeCollapsed &&
      (runningTasks.length > 0 || (!working && Boolean(failedRun)))) ||
    showTreeToggle;
  const trailingReservePx =
    (!isAnotherMeCollapsed && runningTasks.length > 0 ? 50 : 0) +
    (!isAnotherMeCollapsed && !working && failedRun ? 24 : 0) +
    (showTreeToggle && !dockCollapsedToggleBottomRight
      ? subItemsExpanded
        ? 30
        : collapsedPillWidthPx
      : 0);
  const addActionRightPx = dockCollapsedToggleBottomRight
    ? 8
    : trailingReservePx > 0
      ? trailingReservePx + 10
      : 8;
  const revealFadePx = dockCollapsedToggleBottomRight
    ? 36
    : addActionRightPx + 30;
  return (
    <div className="space-y-1">
      <div
        className="another-me-card group relative flex flex-wrap items-center"
        data-active={active ? "true" : undefined}
        data-am-ink={darkText ? "dark" : "light"}
        data-parent-active={
          !active && treeModel.rollup.hasActiveChild ? "true" : undefined
        }
        data-reveal-room-id={room.id}
        onContextMenu={handleCardContextMenu}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") setHovered(true);
        }}
        onPointerLeave={(event) => {
          setHovered(false);
          settle(event);
        }}
        onPointerMove={tilt}
        style={
          {
            "--am-brand": brand,
            "--row-reveal-fade": `${revealFadePx}px`,
            ...(resolvedTheme === "dark"
              ? undefined
              : {
                  "--am-text": darkText
                    ? "var(--app-ink)"
                    : "var(--app-surface)",
                  "--am-sub-opacity": contrast >= 7 ? 0.82 : 1,
                }),
          } as CSSProperties
        }
      >
        <Link
          aria-current={active ? "page" : undefined}
          aria-label={t(roomListMessages.directChatLabel, { name })}
          className="workspace-nav-row another-me-card-link flex min-w-0 flex-1 text-app-ink"
          onClick={onNavigate}
          to={`/t/${tenantId}/rooms/${room.id}/chat`}
        >
          <span className="another-me-card-avatar flex shrink-0 items-center self-stretch">
            <ActorAvatar
              actorId={room.direct_peer?.id}
              animate={hovered || working}
              kind="agent"
              name={name}
              size="card"
            />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1">
              <span
                className={cn(
                  "another-me-card-title min-w-0 truncate text-sm leading-[18px] font-medium text-app-ink",
                  computerIdentity ? "shrink" : "flex-1",
                )}
              >
                {name}
              </span>
              {computerIdentity ? (
                <AgentHostTag
                  identity={computerIdentity}
                  onAccentSurface
                  variant="quiet"
                />
              ) : null}
              {activityLabel ? (
                <span
                  className="another-me-card-sub row-reveal-hide ml-auto shrink-0 text-2xs leading-4 tabular-nums text-app-muted"
                  data-testid={`room-activity-time-${room.id}`}
                  title={activityTitle}
                >
                  {activityLabel}
                </span>
              ) : null}
            </span>
            <span
              className="another-me-card-sub mt-0.5 block truncate text-xs leading-4 text-app-muted"
              style={
                dockCollapsedToggleBottomRight
                  ? { paddingRight: `${collapsedPillWidthPx + 8}px` }
                  : undefined
              }
            >
              {quiet.label ??
                (room.latest_message
                  ? markdownPlainText(displayRoomLatestMessage(room, t))
                  : t(roomListMessages.personalAgent))}
            </span>
          </span>
          {!isAnotherMeCollapsed ? (
            <RoomRowStatus
              activityKind={activityKind}
              duration={duration}
              failed={failed && !failedRun}
              onAccentSurface={active}
              ringSize="md"
              room={room}
              working={working}
            />
          ) : null}
        </Link>
        <div
          className="row-reveal-action z-20 flex items-center"
          style={
            dockCollapsedToggleBottomRight
              ? { right: "8px", top: "9px", translate: "none" }
              : { right: `${addActionRightPx}px` }
          }
        >
          <AnotherMeAddMenuButton
            active={active}
            canCreateSideChat={canCreateSideChat}
            creatingSideChat={creatingSideChat}
            name={name}
            onCloseMobile={onCloseMobile}
            onCreateSideChat={onCreateSideChat}
            tenantId={tenantId}
          />
        </div>
        {hasTrailingBadges ? (
          <div
            className={
              dockCollapsedToggleBottomRight
                ? "absolute right-2 bottom-2 z-10 flex items-center"
                : "relative z-10 flex shrink-0 items-center gap-1 pr-2"
            }
          >
            {!isAnotherMeCollapsed && runningTasks.length > 0 ? (
              <RoomRunningTasksBadge
                now={clockNow}
                onSurfaceAccent={active}
                roomName={name}
                tasks={runningTasks}
              />
            ) : null}
            {!isAnotherMeCollapsed && !working && failedRun ? (
              <RoomFailureBadge
                accountId={accountId}
                failedRun={failedRun}
                onNavigate={onCloseMobile}
                roomName={name}
                tenantId={tenantId}
              />
            ) : null}
            {showTreeToggle ? (
              <AnotherMeTreeToggle
                activeSurface={active}
                collapsedSignal={anotherMeCollapsedSignal}
                expanded={subItemsExpanded}
                listId={subItemsListId}
                name={name}
                onToggle={toggleSubItems}
                parentSummary={
                  isAnotherMeCollapsed
                    ? {
                        failedCount: failed || Boolean(failedRun) ? 1 : 0,
                        hasRunning: working || runningTasks.length > 0,
                        unreadCount: Math.max(
                          room.unread_message_count,
                          room.unread_mention_count,
                        ),
                        waitingApprovalCount: runningTasks.filter(
                          (task) => task.status === "waiting_for_approval",
                        ).length,
                      }
                    : undefined
                }
                rollup={treeModel.rollup}
                roomId={room.id}
              />
            ) : null}
          </div>
        ) : null}
        {shadowLine ? (
          <Link
            className="another-me-card-shadow-line block w-full truncate px-2.5 pt-1 pb-2 text-xs text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            to={`/t/${tenantId}/settings/my-rules`}
          >
            {shadowLine}
          </Link>
        ) : null}
        <AnotherMeCardContextMenu
          anchorPoint={contextAnchor}
          canCreateSideChat={canCreateSideChat}
          creatingSideChat={creatingSideChat}
          name={name}
          onClose={() => setContextAnchor(null)}
          onCloseMobile={onCloseMobile}
          onCreateSideChat={onCreateSideChat}
          tenantId={tenantId}
        />
      </div>
      {subItemsExpanded && hasVisibleSubItems ? (
        <div data-testid="another-me-subitems">
          <AnotherMeSubItemsTree
            activeRoomId={activeRoomId}
            archivingSideChatId={archivingSideChatId}
            clockNow={clockNow}
            failedRoomIds={effectiveFailedIds}
            listId={subItemsListId}
            locale={locale}
            model={treeModel}
            onArchiveSideChat={onArchiveSideChat}
            onCloseMobile={onCloseMobile}
            onMarkRoomRead={onMarkRoomRead}
            onNavigateRoom={onNavigateRoom}
            parentName={name}
            parentRoomId={room.id}
            relativeNow={relativeNow}
            runningRoomIds={effectiveRunningIds}
            tenantId={tenantId}
          />
        </div>
      ) : null}
    </div>
  );
}

function RoomRowStatus({
  activityKind,
  duration,
  failed = false,
  onAccentSurface = false,
  ringSize = "sidebar",
  room,
  working,
}: {
  activityKind?: RoomRunningActivityKind;
  duration?: WorkingDuration;
  failed?: boolean;
  onAccentSurface?: boolean;
  ringSize?: "sidebar" | "md";
  room: TeamHubRoomListItem;
  working: boolean;
}) {
  const t = useT();
  useRoomRenderTiming("room_list", {
    roomId: room.id,
    result: working ? "working" : "stopped",
  });
  const hasUnread =
    room.unread_message_count > 0 || room.unread_mention_count > 0;
  const hasActivity = working || failed;
  if (!hasUnread && !hasActivity) return null;
  return (
    <span className="row-reveal-hide ml-auto flex shrink-0 items-center gap-1.5">
      {hasUnread ? <RoomAttentionBadge room={room} /> : null}
      {hasActivity ? (
        <span className="flex shrink-0 items-center gap-1">
          {working && duration ? (
            <span
              aria-hidden="true"
              className="text-2xs tabular-nums text-app-muted"
            >
              {duration.short}
            </span>
          ) : null}
          {working ? (
            <AgentActivityLoadingRing
              activity={activityKind ?? "thinking"}
              data-testid={`room-activity-ring-${room.id}`}
              onAccentSurface={onAccentSurface}
              size={ringSize}
              thinkingLabel={duration?.speech}
            />
          ) : (
            <span className="flex size-4 shrink-0 items-center justify-center">
              <span
                aria-label={t(roomListMessages.lastRunFailed)}
                className="flex text-app-danger"
                role="img"
                title={t(roomListMessages.lastRunFailed)}
              >
                <Icon icon={AlertCircleIcon} size={14} />
              </span>
            </span>
          )}
        </span>
      ) : null}
    </span>
  );
}

function sameRunTrack(
  current: { finished: FinishedRun[]; started: RunYouStarted[] },
  next: { finished: FinishedRun[]; started: RunYouStarted[] },
) {
  if (
    current.started.length !== next.started.length ||
    current.finished.length !== next.finished.length
  ) {
    return false;
  }
  return (
    current.started.every(
      (item, index) =>
        item.roomId === next.started[index]?.roomId &&
        item.messageId === next.started[index]?.messageId,
    ) &&
    current.finished.every(
      (item, index) =>
        item.roomId === next.finished[index]?.roomId &&
        item.messageId === next.finished[index]?.messageId &&
        item.reply === next.finished[index]?.reply,
    )
  );
}
