import { useRoomRenderTiming } from "./room-render-timing";
/* oxlint-disable react-doctor/no-giant-component -- Navigation owns Room grouping, activity state, and the create-Agent flow so these controls share one sidebar lifecycle. */
import {
  Add01Icon,
  AlertCircleIcon,
  Archive02Icon,
  ArchiveRestoreIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Clock01Icon,
  DragDropVerticalIcon,
  MessageMultiple01Icon,
  PinIcon,
  PlusSignIcon,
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
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router";

import { useTheme } from "@/app/theme";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast-store";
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

import { AgentCreateMenu, navPlusButtonClass } from "./agent-create-menu";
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
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
  TeamHubTenant,
} from "@/features/teamhub/teamhub-types";

import { ChannelBrandIcon } from "./channel-icon";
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
import { roomListMessages } from "./room-list.messages";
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
  isSideChatRunning,
  resolveParentActivityIso,
  readCollapsedSideChatParents,
  sideChatActivityIso,
  summarizeParentSideChats,
  writeCollapsedSideChatParents,
  type ParentSideChatRollup,
} from "./side-chat/sidebar-side-chats";
import {
  SidebarSideChatList,
  SideChatTreeToggle,
} from "./side-chat/sidebar-side-chat-tree";
import type { CustomSectionDialogIntent } from "./sidebar-organization/custom-section-dialog";
import {
  assignRoomToCustomSection,
  buildSidebarSections,
  createCustomSection,
  deleteCustomSection,
  findRoomCustomSectionId,
  hasDuplicateSectionName,
  renameCustomSection,
  reorderRoomInSection,
  setSidebarSortMode,
  shiftRoomInSection,
  toggleSidebarSectionCollapsed,
  type SidebarSection,
} from "./sidebar-organization/sidebar-organization";
import type { RoomSidebarSortMode } from "./sidebar-organization/sidebar-organization-storage";
import { useSyncedRoomSidebarOrganization } from "./sidebar-organization/sidebar-organization-sync";
import { SidebarSectionHeader } from "./sidebar-organization/sidebar-section-header";
import { SidebarSortMenu } from "./sidebar-organization/sidebar-sort-menu";
import { useSidebarDragDrop } from "./sidebar-organization/use-sidebar-drag-drop";
import {
  AgentHostTag,
  SidebarComputerGroupHeader,
} from "./agent-computer-badge";
import type { AgentComputerIdentity } from "./agent-computer-identity";
import { LayoutLauncher } from "./living-ui/launcher";
import { useAgentLayout } from "./living-ui/use-agent-layout";
import {
  buildHelperDirectory,
  groupDirectRoomsByPurpose,
  readCollapsedPurposeGroups,
  readHelperSidebarGrouping,
  resolveHelperProfileFromAgent,
  writeCollapsedPurposeGroups,
  writeHelperSidebarGrouping,
  type HelperSidebarGrouping,
} from "@/features/helpers/helper-surface-lite";
import {
  HELPER_PURPOSE_META,
  HelperPurposeIconTile,
} from "@/features/helpers/helper-purpose-badge";
import { helperSurfaceMessages as helpersMessages } from "@/features/helpers/helper-surface.messages";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
const QuickCreateLocalAgentDialog = lazy(async () => ({
  default: (await import("./quick-create-local-agent-dialog"))
    .QuickCreateLocalAgentDialog,
}));
const LazyHelperCreateEditDialog = lazy(async () => ({
  default: (await import("@/features/helpers/helper-create-edit-dialog"))
    .HelperCreateEditDialog,
}));
const LazyHelperArchivedDialog = lazy(async () => ({
  default: (await import("@/features/helpers/helper-archived-dialog"))
    .HelperArchivedDialog,
}));
const LazyHelperArchiveDialog = lazy(async () => ({
  default: (await import("@/features/helpers/helper-lifecycle-dialogs"))
    .HelperArchiveDialog,
}));
const LazyHelperRestoreDialog = lazy(async () => ({
  default: (await import("@/features/helpers/helper-lifecycle-dialogs"))
    .HelperRestoreDialog,
}));
const CustomSectionDialog = lazy(async () => ({
  default: (await import("./sidebar-organization/custom-section-dialog"))
    .CustomSectionDialog,
}));
const LazyRoomDeleteDialog = lazy(async () => ({
  default: (await import("./room-delete-dialog")).RoomDeleteDialog,
}));

const EMPTY_RUNNING_TASKS: readonly TenantRunningTask[] = [];
const EMPTY_SIDE_CHATS: readonly TeamHubSideChatSummary[] = [];

export function RoomSecondaryNavigation({
  accountId,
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
  runningRoomIds = [],
  runningTasks = EMPTY_RUNNING_TASKS,
  runningTasksByRoom,
  tenant,
}: {
  /** Scopes the away recap's dismissal to this Account in this Tenant. */
  accountId?: string;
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
  const [localAgentDialogMode, setLocalAgentDialogMode] = useState<
    "create" | "import" | null
  >(null);
  const [helperDialogIntent, setHelperDialogIntent] = useState<
    | { mode: "create" }
    | {
        mode: "edit";
        agent: TeamHubTenantAgent;
        isWorking: boolean;
      }
    | { mode: "reuse"; actorId: string; name: string }
    | null
  >(null);
  const [archivedHelpersOpen, setArchivedHelpersOpen] = useState(false);
  const [archiveHelperTarget, setArchiveHelperTarget] = useState<{
    agent: TeamHubTenantAgent;
    isWorking: boolean;
    room: TeamHubRoomListItem;
  } | null>(null);
  const [restoreHelperTarget, setRestoreHelperTarget] = useState<{
    actorId?: string;
    configurationRevision?: number;
    isArchivedAgent?: boolean;
    name: string;
    room?: TeamHubRoomListItem;
  } | null>(null);
  const archivePreviewQuery = useQuery({
    queryKey: [
      "teamhub",
      tenant.id,
      "agent",
      archiveHelperTarget?.agent.actor.id ?? "",
      "archive-preview",
    ] as const,
    queryFn: async () => {
      const { helperArchivePreviewQueryOptions } =
        await import("@/features/helpers/helper-contract");
      return helperArchivePreviewQueryOptions(
        client,
        tenant.id,
        archiveHelperTarget!.agent.actor.id,
      ).queryFn();
    },
    enabled:
      Boolean(archiveHelperTarget?.agent.actor.id) &&
      typeof client.api?.GET === "function",
    retry: false,
    staleTime: 0,
  });
  const archiveHelperMutation = useMutation({
    mutationFn: async (target: {
      agent: TeamHubTenantAgent;
      room: TeamHubRoomListItem;
    }) => {
      const { archiveHelper } =
        await import("@/features/helpers/helper-contract");
      return archiveHelper(client, queryClient, {
        activeRunPolicy: "block",
        agentId: target.agent.actor.id,
        expectedConfigurationRevision:
          archivePreviewQuery.data?.configuration_revision ??
          target.agent.configuration_revision,
        openWorkPolicy: "keep_open",
        pendingDecisionPolicy: "keep_open",
        roomId: target.room.id,
        tenantId: tenant.id,
      });
    },
    onSuccess: (_data, target) => {
      showToast({
        message: t(helpersMessages.archiveSuccess, {
          name: target.agent.actor.display_name,
        }),
        tone: "neutral",
      });
      setArchiveHelperTarget(null);
    },
  });
  const restoreHelperMutation = useMutation({
    mutationFn: async (target: {
      actorId?: string;
      configurationRevision?: number;
      isArchivedAgent?: boolean;
      name: string;
      room?: TeamHubRoomListItem;
    }) => {
      if (target.isArchivedAgent && target.actorId) {
        const { helperOverviewQueryOptions, restoreHelper } =
          await import("@/features/helpers/helper-contract");
        let revision = target.configurationRevision;
        if (!revision) {
          const overview = await queryClient.fetchQuery(
            helperOverviewQueryOptions(client, tenant.id, target.actorId),
          );
          revision = overview.agent.configuration_revision;
        }
        await restoreHelper(client, queryClient, {
          agentId: target.actorId,
          expectedConfigurationRevision: revision,
          roomId: target.room?.id,
          tenantId: tenant.id,
        });
        return;
      }
      if (target.room) {
        await roomArchive.mutateAsync({
          archived: false,
          roomId: target.room.id,
          roomName: target.name,
        });
      }
    },
    onSuccess: (_data, target) => {
      if (target.isArchivedAgent) {
        showToast({
          message: t(helpersMessages.restoreSuccess, { name: target.name }),
          tone: "success",
        });
      }
      setRestoreHelperTarget(null);
    },
  });
  const [helperGroupingState, setHelperGroupingState] = useState<{
    grouping: HelperSidebarGrouping;
    key: string;
  }>(() => ({
    grouping: readHelperSidebarGrouping(accountId, tenant.id),
    key: `${accountId ?? "anon"}:${tenant.id}`,
  }));
  const groupingScopeKey = `${accountId ?? "anon"}:${tenant.id}`;
  const helperGrouping =
    helperGroupingState.key === groupingScopeKey
      ? helperGroupingState.grouping
      : readHelperSidebarGrouping(accountId, tenant.id);
  const handleHelperGroupingChange = useCallback(
    (next: HelperSidebarGrouping) => {
      writeHelperSidebarGrouping(accountId, tenant.id, next);
      setHelperGroupingState({ grouping: next, key: groupingScopeKey });
    },
    [accountId, groupingScopeKey, tenant.id],
  );
  const [collapsedPurposeState, setCollapsedPurposeState] = useState<{
    readonly collapsed: ReadonlySet<string>;
    readonly tenantId: string;
  }>(() => ({
    collapsed: readCollapsedPurposeGroups(tenant.id),
    tenantId: tenant.id,
  }));
  const collapsedPurposeGroups =
    collapsedPurposeState.tenantId === tenant.id
      ? collapsedPurposeState.collapsed
      : readCollapsedPurposeGroups(tenant.id);
  const togglePurposeGroup = useCallback(
    (groupId: string) => {
      setCollapsedPurposeState((current) => {
        const base =
          current.tenantId === tenant.id
            ? current.collapsed
            : readCollapsedPurposeGroups(tenant.id);
        const next = new Set(base);
        if (next.has(groupId)) next.delete(groupId);
        else next.add(groupId);
        writeCollapsedPurposeGroups(tenant.id, next);
        return { collapsed: next, tenantId: tenant.id };
      });
    },
    [tenant.id],
  );
  const helperDirectory = useMemo(
    () =>
      buildHelperDirectory({
        agents: layout.agents,
        currentActorId: actorId,
        rooms,
      }),
    [actorId, layout.agents, rooms],
  );
  const helperByActorId = useMemo(
    () => new Map(helperDirectory.map((item) => [item.actorId, item])),
    [helperDirectory],
  );
  const purposeByActorId = useMemo(
    () => new Map(helperDirectory.map((item) => [item.actorId, item.purpose])),
    [helperDirectory],
  );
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
  const visibleRoomIds = new Set(
    rooms.flatMap((room) =>
      room.parent_room_id ? [room.parent_room_id] : [room.id],
    ),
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
  const channelRooms = rooms
    .filter((room) => Boolean(room.channel) && visibleRoomIds.has(room.id))
    .sort(
      (left, right) =>
        Date.parse(right.latest_message?.created_at ?? right.created_at) -
        Date.parse(left.latest_message?.created_at ?? left.created_at),
    );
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
  const roomArchive = useRoomArchive(tenant.id, { showErrorToast: true });
  const canArchiveOrRestoreRoom = (room: TeamHubRoomListItem) =>
    (room.kind === "direct" &&
      (room.direct_peer_active === false ||
        Boolean(room.direct_peer_archived))) ||
    (room.kind === "room" &&
      Boolean(actorId) &&
      room.created_by?.id === actorId);
  const roomPin = useRoomPin(tenant.id);
  const markAllRead = useMarkAllRoomsRead(tenant.id);
  // Every chat row can acknowledge a cursor, including a filtered-out or
  // snoozed one: the action clears the Room, not just what the list shows.
  const unreadRoomCount = markAllRoomsReadTargets(chats).length;
  const roomRename = useRoomRename(tenant.id);
  const agentRename = useAgentRename(tenant.id);
  const [openMenu, setOpenMenu] = useState<{
    anchorPoint: ContextMenuPoint | null;
    roomId: string;
  } | null>(null);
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
    setOpenMenu((current) => {
      if (nextOpen) return { anchorPoint: null, roomId };
      return current?.roomId === roomId ? null : current;
    });
  }
  function handleRowContextMenu(
    event: MouseEvent<HTMLDivElement>,
    roomId: string,
  ) {
    if (renaming?.roomId === roomId) return;
    if (window.getSelection()?.toString()) return;
    event.preventDefault();
    const isKeyboard = event.clientX === 0 && event.clientY === 0;
    setOpenMenu({
      anchorPoint: isKeyboard ? null : { x: event.clientX, y: event.clientY },
      roomId,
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
  const activeActivityRoomIds = useMemo(() => {
    const ids = new Set(runningRoomIds);
    for (const roomId of effectiveRunningTasksByRoom.keys()) {
      ids.add(roomId);
    }
    for (const [parentId, rollup] of sideChatRollupByParentId) {
      if (rollup.hasRunningChild) {
        ids.add(parentId);
      }
    }
    return ids;
  }, [effectiveRunningTasksByRoom, runningRoomIds, sideChatRollupByParentId]);
  const visibleChats = chats.filter((room) => visibleRoomIds.has(room.id));
  const runningChatCount = visibleChats.filter((room) =>
    activeActivityRoomIds.has(room.id),
  ).length;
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
  const orderedShownChats = useMemo(
    () => sections.flatMap((section) => section.rooms),
    [sections],
  );
  const allVisibleUnpinnedIds = useMemo(() => {
    const ids: string[] = [];
    for (const section of sections) {
      if (section.kind === "pinned") continue;
      for (const room of section.rooms) {
        if (!room.pinned_at) ids.push(room.id);
      }
    }
    return ids;
  }, [sections]);
  const roomById = useMemo(
    () => new Map(shownChats.map((room) => [room.id, room])),
    [shownChats],
  );
  const canPinOnServer = typeof client.api?.PUT === "function";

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

  const handleDropOnRow = useCallback(
    ({
      position,
      section,
      sourceRoomId,
      targetRoomId,
    }: {
      position: "before" | "after";
      section: SidebarSection;
      sourceRoomId: string;
      targetRoomId: string;
    }) => {
      const sourceRoom = roomById.get(sourceRoomId);
      if (!sourceRoom) return;
      if (section.kind === "pinned") {
        if (!sourceRoom.pinned_at && canPinOnServer) {
          roomPin.mutate({ pinned: true, roomId: sourceRoomId });
        }
      } else if (sourceRoom.pinned_at && canPinOnServer) {
        roomPin.mutate({ pinned: false, roomId: sourceRoomId });
      }
      let switched = false;
      updateOrganization((current) => {
        const result = reorderRoomInSection(current, {
          allVisibleUnpinnedIds,
          customSectionId: section.customSectionId,
          position,
          sectionKind: section.kind,
          sectionRoomIds: section.rooms.map((item) => item.id),
          sourceRoomId,
          targetRoomId,
        });
        switched = result.switchedToManual;
        return result.organization;
      });
      if (switched) {
        setManualOrderNoticeVisible(true);
      }
    },
    [
      allVisibleUnpinnedIds,
      canPinOnServer,
      roomById,
      roomPin,
      updateOrganization,
    ],
  );

  const handleDropOnSection = useCallback(
    ({
      section,
      sourceRoomId,
    }: {
      section: SidebarSection;
      sourceRoomId: string;
    }) => {
      const sourceRoom = roomById.get(sourceRoomId);
      if (!sourceRoom) return;
      if (section.kind === "custom" && section.customSectionId) {
        if (sourceRoom.pinned_at && canPinOnServer) {
          roomPin.mutate({ pinned: false, roomId: sourceRoomId });
        }
        updateOrganization((current) =>
          assignRoomToCustomSection(
            current,
            sourceRoomId,
            section.customSectionId!,
          ),
        );
        return;
      }
      if (section.kind === "pinned") {
        if (!sourceRoom.pinned_at && canPinOnServer) {
          roomPin.mutate({ pinned: true, roomId: sourceRoomId });
        }
        return;
      }
      if (
        section.kind === "groups" ||
        section.kind === "agents" ||
        section.kind === "all"
      ) {
        if (sourceRoom.pinned_at && canPinOnServer) {
          roomPin.mutate({ pinned: false, roomId: sourceRoomId });
        }
        updateOrganization((current) =>
          assignRoomToCustomSection(current, sourceRoomId, null),
        );
      }
    },
    [canPinOnServer, roomById, roomPin, updateOrganization],
  );

  const dragDrop = useSidebarDragDrop({
    onDropOnRow: handleDropOnRow,
    onDropOnSection: handleDropOnSection,
  });

  const listRef = useRef<HTMLDivElement>(null);
  const revealContextRef = useRef({
    activeRoomId,
    anotherMeRoomId,
    anotherMeThreadIds: new Set<string>(),
    archivedRoomIds: new Set<string>(),
    expandSideChatParent,
    rooms,
    sections,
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
      rooms,
      sections,
      sideChatParentById: sideChatIndex.parentBySideChatId,
      updateOrganization,
    };
  }, [
    activeRoomId,
    anotherMeRoomId,
    anotherMeThreads,
    archivedChats,
    expandSideChatParent,
    rooms,
    sections,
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
      const sectionLookupId =
        sideChatParentId ??
        (currentRoom?.kind === "thread" && currentRoom.parent_room_id
          ? currentRoom.parent_room_id
          : currentRoomId);
      const targetId =
        isAnotherMeThread || Boolean(sideChatParentId)
          ? currentRoomId
          : sectionLookupId;

      if (isAnotherMeThread || isAnotherMeSideChat) {
        setRevealAnotherMeNonce((value) => value + 1);
      } else if (sectionLookupId !== ctx.anotherMeRoomId) {
        setRevealMessagesNonce((value) => value + 1);
        if (sideChatParentId) {
          ctx.expandSideChatParent(sideChatParentId);
        }
        if (ctx.archivedRoomIds.has(sectionLookupId)) {
          setRevealArchivedNonce((value) => value + 1);
        }
        const containingSection = ctx.sections.find(
          (section) =>
            section.collapsed &&
            section.rooms.some((room) => room.id === sectionLookupId),
        );
        if (containingSection) {
          ctx.updateOrganization((current) =>
            current.collapsedSections[containingSection.id]
              ? toggleSidebarSectionCollapsed(current, containingSection.id)
              : current,
          );
        }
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
  for (const section of sections) {
    if (section.collapsed) continue;
    for (const room of section.rooms) {
      reorderKeyParts.push(`${room.id}:${room.pinned_at ? 1 : 0}`);
    }
  }
  const reorderKey = reorderKeyParts.join("|");
  useNavReorderFlip(listRef, reorderKey);
  const navigate = useNavigate();
  const canMutateSideChats = typeof client.api?.POST === "function";
  const createSideChatMutation = useMutation({
    mutationFn: (directRoomId: string) =>
      createRoomSideChat(client, directRoomId, {}),
    onSuccess: (created, directRoomId) => {
      expandSideChatParent(directRoomId);
      invalidateRoomSideChats(queryClient, tenant.id, directRoomId);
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
  });
  const archiveSideChatMutation = useMutation({
    mutationFn: (sideChat: TeamHubSideChatSummary) =>
      updateRoomSideChat(client, sideChat.side_chat_of_room_id, sideChat.id, {
        archived: true,
      }),
    onSuccess: (updated, sideChat) => {
      const parentRoomId = sideChat.side_chat_of_room_id;
      const siblings = sideChatIndex.byParentRoomId.get(parentRoomId) ?? [];
      invalidateRoomSideChats(queryClient, tenant.id, parentRoomId, updated.id);
      showToast({
        message: t(sideChatMessages.archivedNotice),
        tone: "neutral",
      });
      if (activeRoomId === sideChat.id) {
        const nextRoomId = resolveNextRoomIdAfterClose(
          siblings,
          new Set([sideChat.id]),
          activeRoomId,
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
  });
  const archivingSideChatId = archiveSideChatMutation.isPending
    ? (archiveSideChatMutation.variables?.id ?? null)
    : null;
  const anotherMeSideChats = visibleAnotherMeRoom
    ? (sideChatIndex.byParentRoomId.get(visibleAnotherMeRoom.id) ??
      EMPTY_SIDE_CHATS)
    : EMPTY_SIDE_CHATS;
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

  const overflowMenuItems: ActionMenuItem[] = [
    ...(catchUpAction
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
  ];

  return (
    <nav
      aria-label={t(roomListMessages.navigation)}
      data-voice-area="sidebar"
      className="app-secondary-navigation relative flex w-[var(--sidebar-width)] min-w-0 flex-col bg-card"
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

      {localAgentDialogMode ? (
        <Suspense fallback={null}>
          <QuickCreateLocalAgentDialog
            initialPackageMode={
              localAgentDialogMode === "import" ? "import" : undefined
            }
            onClose={() => setLocalAgentDialogMode(null)}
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
          {!navigationStatus ? (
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
            {visibleAnotherMeRoom
              ? (() => {
                  const anotherMeComputer = layout.badge(
                    visibleAnotherMeRoom.direct_peer?.id,
                  );
                  return (
                    <AnotherMeCard
                      accountId={accountId}
                      active={visibleAnotherMeRoom.id === activeRoomId}
                      activeRoomId={activeRoomId}
                      archivingSideChatId={archivingSideChatId}
                      clockNow={workingClock.now}
                      computerIdentity={anotherMeComputer}
                      duration={durationFor(visibleAnotherMeRoom.id)}
                      failed={failedRooms.has(visibleAnotherMeRoom.id)}
                      failedRoomIds={failedRooms}
                      failedRun={
                        !runningRooms.has(visibleAnotherMeRoom.id)
                          ? failedRoomsByRoomId?.get(visibleAnotherMeRoom.id)
                          : undefined
                      }
                      locale={locale}
                      onArchiveSideChat={(sideChat) =>
                        archiveSideChatMutation.mutate(sideChat)
                      }
                      onCloseMobile={onCloseMobile}
                      onNavigate={(event) =>
                        completeNavigation(event, visibleAnotherMeRoom.id)
                      }
                      onNavigateRoom={completeNavigation}
                      relativeNow={relativeNow}
                      revealSubItemsNonce={revealAnotherMeNonce}
                      room={visibleAnotherMeRoom}
                      runningRoomIds={runningRooms}
                      runningTasks={
                        effectiveRunningTasksByRoom.get(
                          visibleAnotherMeRoom.id,
                        ) ?? EMPTY_RUNNING_TASKS
                      }
                      shadowLine={shadowLine}
                      sideChats={anotherMeSideChats}
                      tenantId={tenant.id}
                      threads={anotherMeThreads}
                      working={runningRooms.has(visibleAnotherMeRoom.id)}
                    />
                  );
                })()
              : null}
            <NavSection
              action={
                <Link
                  aria-label={t(roomListMessages.connectChannel)}
                  className={navPlusButtonClass}
                  onClick={onCloseMobile}
                  title={t(roomListMessages.connectChannel)}
                  to={`/t/${tenant.id}/settings/channels`}
                >
                  <Icon icon={PlusSignIcon} size={16} />
                </Link>
              }
              title={t(roomListMessages.channels)}
            >
              {channelRooms.length === 0 ? (
                <Link
                  className="mx-1 flex min-h-8 items-center rounded-md px-2 py-1 text-xs text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={onCloseMobile}
                  to={`/t/${tenant.id}/settings/channels`}
                >
                  {t(roomListMessages.noChannelsConnected)}
                </Link>
              ) : (
                channelRooms.map((room) => (
                  <NavRow active={room.id === activeRoomId} key={room.id}>
                    <ChannelRoomLink
                      active={room.id === activeRoomId}
                      displayName={
                        room.channel === "wechat"
                          ? t(roomListMessages.channelWeChat)
                          : room.channel === "imessage"
                            ? t(roomListMessages.channelIMessage)
                            : room.name
                      }
                      failed={failedRooms.has(room.id)}
                      onNavigate={(event) => completeNavigation(event, room.id)}
                      room={room}
                      tenantId={tenant.id}
                      working={runningRooms.has(room.id)}
                    />
                  </NavRow>
                ))
              )}
            </NavSection>
            <NavSection
              action={
                <>
                  <SidebarSortMenu
                    helperGrouping={helperGrouping}
                    onChangeHelperGrouping={handleHelperGroupingChange}
                    onChangeSortMode={handleSortModeChange}
                    onCreateSection={() =>
                      setSectionDialogIntent({ mode: "create" })
                    }
                    sortMode={organization.sortMode}
                  />
                  <Button
                    aria-label={t(roomListMessages.markAllRoomsAsRead)}
                    className="border-0 text-app-muted"
                    disabled={unreadRoomCount === 0}
                    loading={markAllRead.running}
                    onClick={() => void markAllRead.markAll(chats)}
                    size="icon"
                    title={t(roomListMessages.markAllAsRead)}
                    tone="ghost"
                  >
                    <Icon icon={TickDouble02Icon} size={16} />
                  </Button>
                  <AgentCreateMenu
                    onCreateHelper={() => {
                      setHelperDialogIntent({ mode: "create" });
                      onCloseMobile();
                    }}
                    onCreateRoom={onCreateRoom}
                    onCreateAgent={() => {
                      setLocalAgentDialogMode("create");
                      onCloseMobile();
                    }}
                    onImportAgentPackage={() => {
                      setLocalAgentDialogMode("import");
                      onCloseMobile();
                    }}
                  />
                </>
              }
              expandNonce={revealMessagesNonce}
              title={t(roomListMessages.messages)}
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
                  {markAllRead.report.message}
                </p>
              ) : null}
              <RoomFilterChoice
                mode={filterMode}
                onChange={setFilterMode}
                runningCount={runningChatCount}
              />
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
              {filterMode !== "all" && shownChats.length === 0 ? (
                <FilterEmptyState
                  mode={filterMode}
                  onShowAll={() => setFilterMode("all")}
                />
              ) : null}
              {sections.map((section) => {
                const sectionTitle =
                  section.kind === "running"
                    ? t(roomListMessages.sectionRunning)
                    : section.kind === "pinned"
                      ? t(roomListMessages.sectionPinned)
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
                    section.rooms.every((item) => item.kind === "direct"));
                const purposeGroups =
                  helperGrouping === "purpose" && isSpecialistSection
                    ? groupDirectRoomsByPurpose({
                        purposeByActorId,
                        rooms: section.rooms,
                      })
                    : null;
                const computerGroups =
                  purposeGroups === null
                    ? layout.groups(section, latestActivityByRoomId)
                    : null;
                const showSectionHeader = section.showHeader;
                const sectionRooms = section.rooms;
                const sectionRoomIds = sectionRooms.map((item) => item.id);
                const sectionRoomIndexById = new Map(
                  sectionRooms.map((item, index) => [item.id, index]),
                );
                const sectionDropActive =
                  dragDrop.dropTarget?.kind === "section" &&
                  dragDrop.dropTarget.sectionId === section.id;
                const showGripAlways =
                  organization.sortMode === "manual" ||
                  section.kind === "pinned" ||
                  section.kind === "custom";

                const renderSectionRoom = (
                  room: TeamHubRoomListItem,
                  roomIndex: number,
                  inComputerGroup: boolean,
                ) => {
                  const isMenuOpen = openMenu?.roomId === room.id;
                  const menuAnchor = isMenuOpen ? openMenu.anchorPoint : null;
                  const isRenamingRow = renaming?.roomId === room.id;
                  const roomTasks =
                    effectiveRunningTasksByRoom.get(room.id) ??
                    EMPTY_RUNNING_TASKS;
                  const rowDropIndicator =
                    dragDrop.dropTarget?.kind === "row" &&
                    dragDrop.dropTarget.roomId === room.id &&
                    dragDrop.dropTarget.sectionId === section.id
                      ? dragDrop.dropTarget.position
                      : null;
                  const shiftRow = (direction: "up" | "down") => {
                    let switched = false;
                    updateOrganization((current) => {
                      const result = shiftRoomInSection(current, {
                        allVisibleUnpinnedIds,
                        customSectionId: section.customSectionId,
                        direction,
                        roomId: room.id,
                        sectionKind: section.kind,
                        sectionRoomIds,
                      });
                      switched = result.switchedToManual;
                      return result.organization;
                    });
                    if (switched) {
                      setManualOrderNoticeVisible(true);
                    }
                  };
                  const organizationActions: RoomOrganizationMenuActions = {
                    canMoveDown:
                      section.kind !== "running" &&
                      roomIndex < sectionRooms.length - 1,
                    canMoveUp: section.kind !== "running" && roomIndex > 0,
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
                  };
                  const rowDragProps = {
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
                    const groupActivityIso = room.latest_message?.created_at;
                    const groupActivityLabel = formatRelativeActivityTime(
                      groupActivityIso,
                      relativeNow,
                    );
                    const groupActivityTitle = formatRelativeActivityTitle(
                      groupActivityIso,
                      locale,
                      relativeNow,
                    );
                    return (
                      <NavRow
                        {...rowDragProps}
                        actions={
                          <RoomRowMenu
                            accountId={accountId}
                            anchorPoint={menuAnchor}
                            markReadThrough={roomMarkReadCursor(room)}
                            muted={muted}
                            onArchive={
                              canArchiveOrRestoreRoom(room)
                                ? () =>
                                    roomArchive.mutate({
                                      archived: true,
                                      roomId: room.id,
                                      roomName: room.name,
                                    })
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
                        }
                        active={room.id === activeRoomId}
                        badge={(() => {
                          const isGroupWorking = runningRooms.has(room.id);
                          const groupFailedRun = !isGroupWorking
                            ? failedRoomsByRoomId?.get(room.id)
                            : undefined;
                          if (roomTasks.length === 0 && !groupFailedRun) {
                            return undefined;
                          }
                          return (
                            <div className="flex items-center gap-1">
                              {roomTasks.length > 0 ? (
                                <RoomRunningTasksBadge
                                  now={workingClock.now}
                                  roomName={room.name}
                                  tasks={roomTasks}
                                />
                              ) : null}
                              {groupFailedRun ? (
                                <RoomFailureBadge
                                  accountId={accountId}
                                  failedRun={groupFailedRun}
                                  onNavigate={onCloseMobile}
                                  roomName={room.name}
                                  tenantId={tenant.id}
                                />
                              ) : null}
                            </div>
                          );
                        })()}
                        key={room.id}
                        menuOpen={isMenuOpen}
                        onContextMenu={(event) =>
                          handleRowContextMenu(event, room.id)
                        }
                      >
                        <Link
                          aria-current={
                            room.id === activeRoomId ? "page" : undefined
                          }
                          aria-label={room.name}
                          className={roomNavClass()}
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
                          <span className="min-w-0 flex-1 px-1">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <RoomRowTitle
                                className="min-w-0 flex-1"
                                draftName={
                                  draftRoomIds.has(room.id)
                                    ? room.name
                                    : undefined
                                }
                                muted={muted}
                                pinned={Boolean(room.pinned_at)}
                                snoozed={snoozed}
                              >
                                {room.name}
                              </RoomRowTitle>
                              {groupActivityLabel ? (
                                <span
                                  className="row-reveal-hide shrink-0 text-2xs leading-4 tabular-nums text-app-muted"
                                  data-testid={`room-activity-time-${room.id}`}
                                  title={groupActivityTitle}
                                >
                                  {groupActivityLabel}
                                </span>
                              ) : null}
                            </span>
                            {room.latest_message ? (
                              <span className="mt-0.5 flex min-w-0 items-center gap-1.5">
                                <span className="min-w-0 flex-1 truncate text-xs leading-4 text-muted-foreground">
                                  {markdownPlainText(
                                    room.latest_message.raw_message,
                                  )}
                                </span>
                                <RoomRowStatus
                                  duration={durationFor(room.id)}
                                  failed={
                                    failedRooms.has(room.id) &&
                                    !failedRoomsByRoomId?.has(room.id)
                                  }
                                  room={room}
                                  working={runningRooms.has(room.id)}
                                />
                              </span>
                            ) : null}
                          </span>
                          {!room.latest_message ? (
                            <RoomRowStatus
                              duration={durationFor(room.id)}
                              failed={
                                failedRooms.has(room.id) &&
                                !failedRoomsByRoomId?.has(room.id)
                              }
                              room={room}
                              working={runningRooms.has(room.id)}
                            />
                          ) : null}
                        </Link>
                      </NavRow>
                    );
                  }
                  const peer = room.direct_peer!;
                  const name = peer.display_name;
                  const displayName = actorDisplayName(peer, t);
                  const isWorking = runningRooms.has(room.id);
                  const agentComputer = layout.identity(peer.id);
                  if (isRenamingRow && renaming.kind === "agent") {
                    return (
                      <NavRowInlineRename
                        avatar={
                          <ActorAvatar
                            actorId={peer.id}
                            kind={peer.kind}
                            name={name}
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
                  const trailingWidthPx =
                    (roomTasks.length > 0 ? 50 : 0) +
                    (directFailedRun ? 24 : 0) +
                    (hasSideChats ? (isSideChatsExpanded ? 30 : 46) : 0);
                  const actionsRightPx =
                    trailingWidthPx > 0 ? trailingWidthPx + 4 : 4;
                  const revealFadePx =
                    actionsRightPx + (canCreateForAgent ? 64 : 32);
                  const trailingContent =
                    roomTasks.length > 0 ||
                    directFailedRun ||
                    (hasSideChats && sideChatRollup) ? (
                      <div className="flex items-center gap-1">
                        {roomTasks.length > 0 ? (
                          <RoomRunningTasksBadge
                            now={workingClock.now}
                            roomName={name}
                            tasks={roomTasks}
                          />
                        ) : null}
                        {directFailedRun ? (
                          <RoomFailureBadge
                            accountId={accountId}
                            failedRun={directFailedRun}
                            onNavigate={onCloseMobile}
                            roomName={name}
                            tenantId={tenant.id}
                          />
                        ) : null}
                        {hasSideChats && sideChatRollup ? (
                          <SideChatTreeToggle
                            expanded={isSideChatsExpanded}
                            listId={sideChatListId}
                            name={name}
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
                        actions={
                          <>
                            {canCreateForAgent ? (
                              <button
                                aria-label={t(roomListMessages.newSideChatFor, {
                                  name,
                                })}
                                className="flex size-7 shrink-0 items-center justify-center rounded-[7px] text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.075] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 max-md:size-9"
                                data-testid={`agent-new-side-chat-${room.id}`}
                                disabled={createSideChatMutation.isPending}
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  createSideChatMutation.mutate(room.id);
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
                                setHelperDialogIntent({
                                  agent: registration,
                                  isWorking,
                                  mode: "edit",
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
                                archiveHelperMutation.reset();
                                setArchiveHelperTarget({
                                  agent: registration,
                                  isWorking,
                                  room,
                                });
                              }}
                              onCreateSideChat={
                                canCreateForAgent
                                  ? () => createSideChatMutation.mutate(room.id)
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
                              open={isMenuOpen}
                              organization={organizationActions}
                              pinned={Boolean(room.pinned_at)}
                              roomId={room.id}
                              tenantId={tenant.id}
                              working={isWorking}
                            />
                          </>
                        }
                        actionsRight={`${actionsRightPx}px`}
                        active={room.id === activeRoomId}
                        badge={trailingContent}
                        fade={`${revealFadePx}px`}
                        menuOpen={isMenuOpen}
                        onContextMenu={(event) =>
                          handleRowContextMenu(event, room.id)
                        }
                        parentActive={Boolean(sideChatRollup?.hasActiveChild)}
                      >
                        <DirectRoomLink
                          active={room.id === activeRoomId}
                          activityLabel={parentActivityLabel}
                          activityTitle={parentActivityTitle}
                          computerIdentity={agentComputer}
                          showLocalName={Boolean(layout.variant)}
                          draftName={
                            draftRoomIds.has(room.id) ? name : undefined
                          }
                          duration={durationFor(room.id)}
                          failed={
                            failedRooms.has(room.id) &&
                            !failedRoomsByRoomId?.has(room.id)
                          }
                          onNavigate={(event) =>
                            completeNavigation(event, room.id)
                          }
                          room={room}
                          showHostTag={
                            !inComputerGroup && layout.showHost(peer.id)
                          }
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
                            archiveSideChatMutation.mutate(sideChat)
                          }
                          onNavigate={completeNavigation}
                          parentName={name}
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
                          dragDrop.handleSectionDragLeave(event, section.id)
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
                            toggleSidebarSectionCollapsed(current, section.id),
                          )
                        }
                        section={section}
                        title={sectionTitle}
                      />
                    ) : null}

                    {section.collapsed ? null : sectionRooms.length === 0 &&
                      section.kind === "custom" ? (
                      <div
                        className={cn(
                          "rounded-lg border border-dashed px-2.5 py-2 text-2xs text-app-muted transition-colors",
                          sectionDropActive
                            ? "border-ring bg-app-hover/80 text-app-ink"
                            : "border-border/70",
                        )}
                        data-testid={`custom-section-empty-${section.customSectionId}`}
                        onDragLeave={(event) =>
                          dragDrop.handleSectionDragLeave(event, section.id)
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
                      <div className="space-y-1">
                        {purposeGroups.map((group) => {
                          const containsActive = group.rooms.some(
                            (room) =>
                              room.id === activeRoomId ||
                              room.id === effectiveActiveParentRoomId,
                          );
                          const isCollapsed =
                            filterMode === "all" &&
                            !containsActive &&
                            collapsedPurposeGroups.has(group.id);
                          const groupLabel =
                            group.purpose !== undefined
                              ? t(HELPER_PURPOSE_META[group.purpose].label)
                              : t(helpersMessages.purposeUnclassified);
                          return (
                            <div
                              className="space-y-0.5"
                              data-helper-purpose-group={group.id}
                              key={group.id}
                            >
                              <button
                                aria-expanded={!isCollapsed}
                                className="flex min-h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-app-muted transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                onClick={() => togglePurposeGroup(group.id)}
                                type="button"
                              >
                                <Icon
                                  className={cn(
                                    "size-3 shrink-0 transition-transform",
                                    isCollapsed ? "-rotate-90" : "",
                                  )}
                                  icon={ArrowDown01Icon}
                                  size={12}
                                />
                                {group.purpose ? (
                                  <HelperPurposeIconTile
                                    purpose={group.purpose}
                                    size="sm"
                                  />
                                ) : null}
                                <span className="min-w-0 flex-1 truncate font-medium">
                                  {groupLabel}
                                </span>
                                <span className="shrink-0 text-2xs tabular-nums text-app-subtle">
                                  {group.rooms.length}
                                </span>
                              </button>
                              {isCollapsed ? null : (
                                <div className="space-y-1">
                                  {group.rooms.map((room) =>
                                    renderSectionRoom(
                                      room,
                                      sectionRoomIndexById.get(room.id) ?? 0,
                                      false,
                                    ),
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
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
                                      sectionRoomIndexById.get(room.id) ?? 0,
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
              {filterMode === "all" &&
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
              <SnoozedRoomsLine
                onBringBack={(roomId) =>
                  clearRoomSnooze(accountId, roomId, new Date())
                }
                onUnpin={unpinSnoozedRoom}
                rooms={snoozedChats}
                unpinFailed={unpinFailed}
              />
              {filterMode === "all" ? (
                <ArchivedRoomsSection
                  activeRoomId={activeRoomId}
                  canRestore={canArchiveOrRestoreRoom}
                  expandNonce={revealArchivedNonce}
                  onNavigate={completeNavigation}
                  onOpenArchivedHelpers={
                    archivedChats.some((room) => room.kind === "direct")
                      ? () => setArchivedHelpersOpen(true)
                      : undefined
                  }
                  onRestore={(room, roomName) => {
                    if (room.kind === "direct") {
                      restoreHelperMutation.reset();
                      setRestoreHelperTarget({
                        actorId: room.direct_peer?.id,
                        isArchivedAgent: Boolean(room.direct_peer_archived),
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
                  rooms={archivedChats}
                  tenantId={tenant.id}
                />
              ) : null}
            </NavSection>
          </>
        )}
      </div>
      {helperDialogIntent
        ? createPortal(
            <Suspense fallback={null}>
              <LazyHelperCreateEditDialog
                accountId={accountId}
                editTarget={
                  helperDialogIntent.mode === "edit"
                    ? (() => {
                        const profile = resolveHelperProfileFromAgent({
                          agent: helperDialogIntent.agent,
                          currentActorId: actorId,
                        });
                        return {
                          actorId: helperDialogIntent.agent.actor.id,
                          configurationRevision:
                            helperDialogIntent.agent.configuration_revision,
                          description:
                            helperDialogIntent.agent.description ?? "",
                          expectation: profile.expectation,
                          instructions:
                            helperDialogIntent.agent.instructions ?? "",
                          isWorking: helperDialogIntent.isWorking,
                          name: helperDialogIntent.agent.actor.display_name,
                          purpose: profile.purpose,
                        };
                      })()
                    : undefined
                }
                existingHelpers={helperDirectory}
                mode={helperDialogIntent.mode}
                onClose={() => setHelperDialogIntent(null)}
                onOpenAdvancedTemplates={() =>
                  setLocalAgentDialogMode("create")
                }
                reuseSource={
                  helperDialogIntent.mode === "reuse"
                    ? {
                        actorId: helperDialogIntent.actorId,
                        experienceCandidates: [],
                        name: helperDialogIntent.name,
                      }
                    : undefined
                }
                tenantId={tenant.id}
              />
            </Suspense>,
            document.body,
          )
        : null}
      {archivedHelpersOpen
        ? createPortal(
            <Suspense fallback={null}>
              <LazyHelperArchivedDialog
                items={archivedChats
                  .filter((room) => room.kind === "direct")
                  .map((room) => {
                    const helper = room.direct_peer?.id
                      ? helperByActorId.get(room.direct_peer.id)
                      : undefined;
                    return {
                      actorId: room.direct_peer?.id,
                      archivedAt: room.archived_at,
                      canRestore: canArchiveOrRestoreRoom(room),
                      description: helper?.description ?? room.description,
                      expectation: helper?.expectation,
                      name: room.direct_peer?.display_name || room.name,
                      purpose: helper?.purpose,
                      roomId: room.id,
                    };
                  })}
                onClose={() => setArchivedHelpersOpen(false)}
                onRequestRestore={(entry) => {
                  const targetRoom = archivedChats.find(
                    (candidate) => candidate.id === entry.roomId,
                  );
                  restoreHelperMutation.reset();
                  setRestoreHelperTarget({
                    actorId: entry.actorId,
                    configurationRevision: entry.configurationRevision,
                    isArchivedAgent: Boolean(
                      entry.actorId &&
                      (entry.configurationRevision !== undefined ||
                        targetRoom?.direct_peer_archived),
                    ),
                    name: entry.name,
                    room: targetRoom,
                  });
                }}
                onRequestReuse={(entry) => {
                  setHelperDialogIntent({
                    actorId: entry.actorId ?? entry.roomId,
                    mode: "reuse",
                    name: entry.name,
                  });
                }}
                tenantId={tenant.id}
              />
            </Suspense>,
            document.body,
          )
        : null}
      {archiveHelperTarget
        ? createPortal(
            <Suspense fallback={null}>
              <LazyHelperArchiveDialog
                activeRunsCount={archiveHelperTarget.isWorking ? 1 : 0}
                error={
                  archiveHelperMutation.error instanceof Error
                    ? archiveHelperMutation.error.message
                    : undefined
                }
                helperName={archiveHelperTarget.agent.actor.display_name}
                isPending={archiveHelperMutation.isPending}
                onClose={() => {
                  archiveHelperMutation.reset();
                  setArchiveHelperTarget(null);
                }}
                onConfirmArchive={() => {
                  archiveHelperMutation.mutate({
                    agent: archiveHelperTarget.agent,
                    room: archiveHelperTarget.room,
                  });
                }}
                purpose={
                  helperByActorId.get(archiveHelperTarget.agent.actor.id)
                    ?.purpose
                }
                routines={[]}
                serverPreview={archivePreviewQuery.data}
                workItems={[]}
              />
            </Suspense>,
            document.body,
          )
        : null}
      {restoreHelperTarget
        ? createPortal(
            <Suspense fallback={null}>
              <LazyHelperRestoreDialog
                error={
                  restoreHelperMutation.error instanceof Error
                    ? restoreHelperMutation.error.message
                    : undefined
                }
                helperName={restoreHelperTarget.name}
                isPending={restoreHelperMutation.isPending}
                onClose={() => {
                  restoreHelperMutation.reset();
                  setRestoreHelperTarget(null);
                }}
                onConfirmRestore={() => {
                  restoreHelperMutation.mutate(restoreHelperTarget);
                }}
              />
            </Suspense>,
            document.body,
          )
        : null}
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

const filterChoices = [
  {
    label: roomListMessages.filterAll,
    mode: "all" as RoomFilterMode,
    title: roomListMessages.showAllRooms,
  },
  {
    label: roomListMessages.filterUnread,
    mode: "unread" as RoomFilterMode,
    title: roomListMessages.showUnreadRooms,
  },
  {
    label: roomListMessages.filterMentions,
    mode: "mentions" as RoomFilterMode,
    title: roomListMessages.showMentionRooms,
  },
  {
    label: roomListMessages.filterRunning,
    mode: "running" as RoomFilterMode,
    title: roomListMessages.showRunningRooms,
  },
];

/**
 * The four choices read as pressed toggles rather than commands: each announces
 * its state and its title names what pressing it does, and pressing the chosen
 * filter again returns to every Room.
 */
function RoomFilterChoice({
  mode,
  onChange,
  runningCount = 0,
}: {
  mode: RoomFilterMode;
  onChange: (mode: RoomFilterMode) => void;
  runningCount?: number;
}) {
  const t = useT();
  return (
    <div
      aria-label={t(roomListMessages.roomFilter)}
      className="mb-1 flex items-center gap-0.5 rounded-lg bg-app-hover p-0.5"
      role="group"
    >
      {filterChoices.map((choice) => {
        const active = choice.mode === mode;
        const showRunningCount = choice.mode === "running" && runningCount > 0;
        const label = t(choice.label);
        return (
          <button
            aria-label={
              showRunningCount
                ? t(roomListMessages.filterRunningWithCount, {
                    count: runningCount,
                  })
                : undefined
            }
            aria-pressed={active}
            className={cn(
              "flex min-h-8 min-w-0 flex-auto items-center justify-center gap-1 truncate rounded-md px-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "bg-app-surface text-app-ink shadow-sm"
                : "text-app-muted hover:text-app-ink",
            )}
            key={choice.mode}
            onClick={() =>
              onChange(active && choice.mode !== "all" ? "all" : choice.mode)
            }
            title={active ? t(roomListMessages.showAllRooms) : t(choice.title)}
            type="button"
          >
            <span className="truncate">{label}</span>
            {showRunningCount ? (
              <span
                aria-hidden="true"
                className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-(--app-status-success-surface) px-1 text-2xs leading-none font-medium text-(--app-status-success-text) tabular-nums"
              >
                {runningCount > 99 ? "99+" : runningCount}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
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
            {rooms.map((room) => (
              <li
                className="flex items-center gap-2 text-xs leading-4 text-muted-foreground"
                key={room.id}
              >
                <span className="min-w-0 flex-1 truncate">{room.name}</span>
                {room.pinned_at ? <RoomPinnedMarker /> : null}
                {room.pinned_at ? (
                  // Pinning is the only thing this removes; the Room stays
                  // snoozed, and Bring back never touches the pin.
                  <button
                    aria-label={t(roomListMessages.unpinChat, {
                      name: room.name,
                    })}
                    className="shrink-0 rounded-sm font-medium text-foreground underline underline-offset-2 transition-colors hover:text-app-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onUnpin(room.id)}
                    type="button"
                  >
                    {t(roomListMessages.unpin)}
                  </button>
                ) : null}
                <button
                  aria-label={t(roomListMessages.bringBackRoom, {
                    name: room.name,
                  })}
                  className="shrink-0 rounded-sm font-medium text-foreground underline underline-offset-2 transition-colors hover:text-app-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => onBringBack(room.id)}
                  type="button"
                >
                  {t(roomListMessages.bringBack)}
                </button>
              </li>
            ))}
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

function ArchivedRoomsSection({
  activeRoomId,
  canRestore,
  expandNonce = 0,
  onNavigate,
  onOpenArchivedHelpers,
  onRestore,
  restoring,
  rooms,
  tenantId,
}: {
  activeRoomId?: string;
  canRestore: (room: TeamHubRoomListItem) => boolean;
  expandNonce?: number;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>, roomId: string) => void;
  onOpenArchivedHelpers?: () => void;
  onRestore: (room: TeamHubRoomListItem, roomName: string) => void;
  restoring: boolean;
  rooms: TeamHubRoomListItem[];
  tenantId: string;
}) {
  const t = useT();
  const [expandState, setExpandState] = useState({
    expanded: false,
    nonce: expandNonce,
  });
  const expanded =
    expandState.nonce === expandNonce ? expandState.expanded : true;
  const toggleExpanded = () =>
    setExpandState({ expanded: !expanded, nonce: expandNonce });
  if (rooms.length === 0) return null;
  return (
    <section
      aria-label={t(roomListMessages.sectionArchived)}
      className="pt-0.5"
      data-testid="sidebar-archived-section"
    >
      <div className="flex items-center gap-1">
        <button
          aria-expanded={expanded}
          className="flex min-h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left text-xs leading-4 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-voice-risk="never"
          onClick={toggleExpanded}
          type="button"
        >
          <Icon
            className={`size-3.5 shrink-0 transition-transform ${expanded ? "" : "-rotate-90"}`}
            icon={ArrowDown01Icon}
            size={14}
          />
          <Icon className="size-3.5 shrink-0" icon={Archive02Icon} size={13} />
          <span className="truncate">
            {t(roomListMessages.archivedSectionToggle, { count: rooms.length })}
          </span>
        </button>
        {onOpenArchivedHelpers ? (
          <button
            aria-label={t(helpersMessages.archivedHelpersTitle)}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onOpenArchivedHelpers}
            title={t(helpersMessages.archivedHelpersTitle)}
            type="button"
          >
            <Icon icon={Search01Icon} size={13} />
          </button>
        ) : null}
      </div>
      {expanded ? (
        <ul className="mt-0.5 space-y-0.5 pb-1">
          {rooms.map((room) => {
            const label =
              room.kind === "direct" && room.direct_peer
                ? room.direct_peer.display_name
                : room.name;
            const active = room.id === activeRoomId;
            return (
              <li
                className={cn(
                  "group/archived flex items-center gap-1 rounded-lg px-2 py-1 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground",
                  active && "bg-muted text-foreground",
                )}
                data-reveal-room-id={room.id}
                key={room.id}
              >
                <Link
                  aria-current={active ? "page" : undefined}
                  aria-label={label}
                  className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  draggable={false}
                  onClick={(event) => onNavigate(event, room.id)}
                  to={`/t/${tenantId}/rooms/${room.id}/chat`}
                >
                  {room.kind === "direct" && room.direct_peer ? (
                    <ActorAvatar
                      actorId={room.direct_peer.id}
                      kind={room.direct_peer.kind}
                      name={label}
                      size="nav"
                    />
                  ) : (
                    <RoomAvatar
                      members={spokenRoomFace(
                        room.member_preview ?? [],
                        room.latest_message?.author,
                      )}
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate text-xs leading-4 font-medium">
                    {label}
                  </span>
                </Link>
                {canRestore(room) ? (
                  <button
                    aria-label={`${t(roomListMessages.restoreRoomAction)} ${label}`}
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-foreground/5 hover:text-foreground group-hover/archived:opacity-100 group-focus-within/archived:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                    data-voice-risk="never"
                    disabled={restoring}
                    onClick={() => onRestore(room, label)}
                    title={t(roomListMessages.restoreRoomAction)}
                    type="button"
                  >
                    <Icon icon={ArchiveRestoreIcon} size={14} />
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

function NavSection({
  action,
  children,
  expandNonce = 0,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  expandNonce?: number;
  title: string;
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
        className={`flex h-7 items-center gap-1 rounded-lg pl-2 ${action ? "pr-0" : "pr-2"}`}
      >
        <h2 className="min-w-0 flex-1">
          <button
            aria-expanded={!collapsed}
            className="flex h-7 w-full min-w-0 items-center gap-1 text-left text-sm leading-[18px] text-muted-foreground transition-colors duration-150 hover:text-foreground"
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
            <span className="truncate">{title}</span>
          </button>
        </h2>
        {action ? (
          <div className="relative flex shrink-0 items-center gap-1">
            {action}
          </div>
        ) : null}
      </div>
      {collapsed ? null : <div className="space-y-1">{children}</div>}
    </section>
  );
}

function roomNavClass() {
  return "workspace-nav-row flex min-h-14 items-center gap-2 rounded-lg px-2 py-2 text-foreground";
}

/**
 * The row, not its link, carries the tint, so the title fading out beneath the
 * revealed actions never fades the tint with it.
 */
function NavRow({
  actions,
  actionsRight,
  active,
  badge,
  children,
  draggable = false,
  dragging = false,
  dropIndicator = null,
  fade = "36px",
  menuOpen = false,
  onContextMenu,
  onDragEnd,
  onDragOver,
  onDragStart,
  onDrop,
  parentActive = false,
  roomId,
  showGripAlways = false,
}: {
  actions?: ReactNode;
  actionsRight?: string;
  active: boolean;
  badge?: ReactNode;
  children: ReactNode;
  draggable?: boolean;
  dragging?: boolean;
  dropIndicator?: "before" | "after" | null;
  fade?: string;
  menuOpen?: boolean;
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
  onDragEnd?: () => void;
  onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
  onDragStart?: (event: DragEvent<HTMLDivElement>) => void;
  onDrop?: (event: DragEvent<HTMLDivElement>) => void;
  parentActive?: boolean;
  roomId?: string;
  showGripAlways?: boolean;
}) {
  const effectiveFade = actionsRight ? fade : badge ? "80px" : fade;
  const effectiveActionsRight = actionsRight ?? (badge ? "54px" : undefined);
  return (
    <div
      className={cn(
        "group relative flex items-center rounded-lg",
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
      style={{ "--row-reveal-fade": effectiveFade } as CSSProperties}
    >
      <div
        className={cn(
          "relative min-w-0 flex-1",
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
      </div>
      {badge ? (
        <div className="relative z-10 shrink-0 pr-1.5">{badge}</div>
      ) : null}
      {actions ? (
        <div
          className="row-reveal-action flex items-center gap-0.5"
          style={
            effectiveActionsRight ? { right: effectiveActionsRight } : undefined
          }
        >
          {actions}
        </div>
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
  muted = false,
  pinned,
  snoozed = false,
}: {
  children: ReactNode;
  className?: string;
  /** The Room's name while it holds an unsent draft. */
  draftName?: string;
  muted?: boolean;
  pinned: boolean;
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
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1 text-sm leading-[18px] font-medium text-foreground",
        className,
      )}
    >
      <span className="min-w-0 truncate">{children}</span>
      {draftName ? (
        <span
          aria-label={t(roomListMessages.draftIn, { name: draftName })}
          className="ml-0.5 flex shrink-0 items-center rounded-full bg-muted px-1.5 text-2xs leading-4 font-medium text-muted-foreground"
          role="img"
        >
          {t(roomListMessages.draft)}
        </span>
      ) : null}
      {pinned ? <RoomPinnedMarker /> : null}
      {quietHint ? (
        <span
          className="shrink-0 text-2xs font-medium leading-4 text-muted-foreground"
          title={quietHint.title}
        >
          {quietHint.label}
        </span>
      ) : null}
    </span>
  );
}

function ChannelRoomLink({
  active,
  displayName,
  failed,
  onNavigate,
  room,
  tenantId,
  working,
}: {
  active: boolean;
  displayName: string;
  failed?: boolean;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  room: TeamHubRoomListItem;
  tenantId: string;
  working: boolean;
}) {
  return (
    <Link
      aria-current={active ? "page" : undefined}
      aria-label={displayName}
      className={roomNavClass()}
      onClick={onNavigate}
      to={`/t/${tenantId}/rooms/${room.id}/chat`}
    >
      <ChannelBrandIcon
        channel={room.channel ?? ""}
        className="rounded-[10px]"
        size={40}
      />
      <span className="min-w-0 flex-1 px-1">
        <RoomRowTitle pinned={false}>{displayName}</RoomRowTitle>
        {room.latest_message ? (
          <span className="mt-0.5 block truncate text-xs leading-4 text-muted-foreground">
            {markdownPlainText(room.latest_message.raw_message)}
          </span>
        ) : null}
      </span>
      <RoomRowStatus failed={failed} room={room} working={working} />
    </Link>
  );
}

function DirectRoomLink({
  active,
  activityLabel,
  activityTitle,
  computerIdentity,
  draftName,
  duration,
  failed,
  showHostTag = false,
  showLocalName,
  working,
  onNavigate,
  room,
  tenantId,
}: {
  active: boolean;
  activityLabel?: string;
  activityTitle?: string;
  computerIdentity?: AgentComputerIdentity;
  draftName?: string;
  duration?: WorkingDuration;
  failed?: boolean;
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
  return (
    <Link
      aria-current={active ? "page" : undefined}
      aria-label={
        inactive
          ? t(roomListMessages.deletedChat, { name: displayName })
          : displayName
      }
      className={cn(roomNavClass(), isOfflineComputer && "opacity-60")}
      aria-description={
        showLocalName ? computerIdentity?.computer.displayName : undefined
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
      <span className="min-w-0 flex-1 px-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <RoomRowTitle
            className={cn(
              showHostTag && !inactive && computerIdentity
                ? "min-w-0"
                : "min-w-0 flex-1",
              isOfflineComputer && "text-app-muted",
            )}
            draftName={draftName}
            pinned={Boolean(room.pinned_at)}
          >
            {displayName}
          </RoomRowTitle>
          {showHostTag && !inactive && computerIdentity ? (
            <AgentHostTag
              identity={computerIdentity}
              variant="quiet"
              showLocalName={showLocalName}
            />
          ) : null}
          {activityLabel ? (
            <span
              className="row-reveal-hide ml-auto shrink-0 text-2xs leading-4 tabular-nums text-app-muted"
              data-testid={`room-activity-time-${room.id}`}
              title={activityTitle}
            >
              {activityLabel}
            </span>
          ) : null}
        </span>
        {hasSecondLine ? (
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-xs leading-4 text-muted-foreground">
              {inactive
                ? t(roomListMessages.deleted)
                : markdownPlainText(displayRoomLatestMessage(room, t))}
            </span>
            <RoomRowStatus
              duration={duration}
              failed={failed}
              room={room}
              working={working}
            />
          </span>
        ) : null}
      </span>
      {!hasSecondLine ? (
        <RoomRowStatus
          duration={duration}
          failed={failed}
          room={room}
          working={working}
        />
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
function formatCompactElapsed(isoTimestamp: string, nowMs: number): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return "";
  const elapsedSec = Math.max(0, Math.floor((nowMs - parsed) / 1_000));
  if (elapsedSec < 60) return `${elapsedSec}s`;
  const mins = Math.floor(elapsedSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function AnotherMeCard({
  accountId,
  active,
  activeRoomId,
  archivingSideChatId,
  clockNow,
  computerIdentity,
  duration,
  failed,
  failedRoomIds,
  failedRun,
  locale,
  onArchiveSideChat,
  onCloseMobile,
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
  working,
}: {
  accountId?: string;
  active: boolean;
  activeRoomId?: string;
  archivingSideChatId?: string | null;
  clockNow: number;
  computerIdentity?: AgentComputerIdentity;
  duration?: WorkingDuration;
  failed: boolean;
  failedRoomIds?: ReadonlySet<string>;
  failedRun?: TenantFailedRoomRun;
  locale: string;
  onArchiveSideChat?: (sideChat: TeamHubSideChatSummary) => void;
  onCloseMobile?: () => void;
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
  working: boolean;
}) {
  const t = useT();
  const { resolved: resolvedTheme } = useTheme();
  const name = room.direct_peer?.display_name ?? "Another Me";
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
  const totalSubItems = runningTasks.length + sideChats.length + threads.length;
  const hasActiveChildThread = Boolean(
    activeRoomId && threads.some((thread) => thread.id === activeRoomId),
  );
  const hasActiveSideChat = Boolean(
    activeRoomId && sideChats.some((sideChat) => sideChat.id === activeRoomId),
  );
  const subItemsStorageKey = `linger:another-me-subitems:${tenantId}`;
  const [subItemsState, setSubItemsState] = useState<{
    readonly nonce: number;
    readonly preference: "expanded" | "collapsed" | null;
  }>(() => {
    try {
      const saved = window.sessionStorage.getItem(subItemsStorageKey);
      return {
        nonce: revealSubItemsNonce,
        preference:
          saved === "expanded" || saved === "collapsed" ? saved : null,
      };
    } catch {
      return { nonce: revealSubItemsNonce, preference: null };
    }
  });
  const effectivePreference =
    subItemsState.nonce === revealSubItemsNonce
      ? subItemsState.preference
      : "expanded";
  const subItemsExpanded =
    totalSubItems > 0 &&
    (effectivePreference !== null
      ? effectivePreference === "expanded"
      : runningTasks.length > 0 ||
        sideChats.length > 0 ||
        hasActiveChildThread ||
        hasActiveSideChat);
  const activityLabel = formatRelativeActivityTime(
    room.latest_message?.created_at,
    relativeNow,
  );
  const activityTitle = formatRelativeActivityTitle(
    room.latest_message?.created_at,
    locale,
    relativeNow,
  );
  function toggleSubItems() {
    const next = subItemsExpanded ? "collapsed" : "expanded";
    setSubItemsState({ nonce: revealSubItemsNonce, preference: next });
    try {
      window.sessionStorage.setItem(subItemsStorageKey, next);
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
  const subItemsListId = `another-me-subitems-${room.id}`;
  return (
    <div className="space-y-1">
      <div
        className="another-me-card flex flex-wrap items-center"
        data-active={active ? "true" : undefined}
        data-reveal-room-id={room.id}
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
                  computerIdentity ? "shrink-0 max-w-[68%]" : "flex-1",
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
                  className="another-me-card-sub ml-auto shrink-0 text-2xs leading-4 tabular-nums text-app-muted"
                  data-testid={`room-activity-time-${room.id}`}
                  title={activityTitle}
                >
                  {activityLabel}
                </span>
              ) : null}
            </span>
            <span className="another-me-card-sub mt-0.5 block truncate text-xs leading-4 text-app-muted">
              {quiet.label ??
                (room.latest_message
                  ? markdownPlainText(displayRoomLatestMessage(room, t))
                  : t(roomListMessages.personalAgent))}
            </span>
          </span>
          <RoomRowStatus
            duration={duration}
            failed={failed && !failedRun}
            room={room}
            working={working}
          />
        </Link>
        {runningTasks.length > 0 || (!working && failedRun) ? (
          <div className="relative z-10 flex shrink-0 items-center gap-1 pr-2">
            {runningTasks.length > 0 ? (
              <RoomRunningTasksBadge
                now={clockNow}
                onSurfaceAccent={active}
                roomName={name}
                tasks={runningTasks}
              />
            ) : null}
            {!working && failedRun ? (
              <RoomFailureBadge
                accountId={accountId}
                failedRun={failedRun}
                onNavigate={onCloseMobile}
                roomName={name}
                tenantId={tenantId}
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
      </div>
      {totalSubItems > 0 ? (
        <div className="pl-2" data-testid="another-me-subitems">
          <button
            aria-controls={subItemsListId}
            aria-expanded={subItemsExpanded}
            aria-label={t(roomListMessages.anotherMeActivityToggle)}
            className="flex h-6 w-full items-center gap-1 rounded-md px-1.5 text-left text-2xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="another-me-subitems-toggle"
            onClick={toggleSubItems}
            type="button"
          >
            <Icon
              className={cn(
                "size-3 shrink-0 transition-transform",
                !subItemsExpanded && "-rotate-90",
              )}
              icon={ArrowDown01Icon}
              size={12}
            />
            <span className="truncate">
              {t(roomListMessages.anotherMeSubItemsCount, {
                count: totalSubItems,
              })}
            </span>
          </button>
          {subItemsExpanded ? (
            <ul
              aria-label={t(roomListMessages.anotherMeActivityList)}
              className="mt-0.5 space-y-0.5 border-l border-border/70 pl-2"
              id={subItemsListId}
            >
              {runningTasks.map((task) => {
                const taskTarget =
                  task.assignee_room_id && task.assignee_room_id !== room.id
                    ? `/t/${tenantId}/rooms/${task.assignee_room_id}/chat`
                    : task.work_item_id
                      ? `/t/${tenantId}/dashboard/${task.work_item_id}`
                      : `/t/${tenantId}/rooms/${room.id}/chat`;
                const waitingApproval = task.status === "waiting_for_approval";
                const elapsed = formatCompactElapsed(task.started_at, clockNow);
                return (
                  <li key={`task:${task.task_id}`}>
                    <Link
                      className="flex min-h-7 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={onCloseMobile}
                      title={
                        task.latest_summary
                          ? `${task.title} — ${task.latest_summary}`
                          : task.title
                      }
                      to={taskTarget}
                    >
                      <span
                        aria-label={t(
                          waitingApproval
                            ? roomListMessages.anotherMeWaitingApproval
                            : roomListMessages.anotherMeRunningSubtask,
                        )}
                        className="flex size-3.5 shrink-0 items-center justify-center"
                        role="img"
                      >
                        {waitingApproval ? (
                          <Icon
                            className="text-(--app-status-warning-text)"
                            icon={Clock01Icon}
                            size={12}
                          />
                        ) : (
                          <Spinner size={12} />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {task.title}
                      </span>
                      {elapsed ? (
                        <span className="shrink-0 text-2xs tabular-nums text-app-muted">
                          {elapsed}
                        </span>
                      ) : null}
                    </Link>
                  </li>
                );
              })}
              {sideChats.map((sideChat) => {
                const isSideChatActive = sideChat.id === activeRoomId;
                const sideChatRunning = isSideChatRunning(
                  sideChat,
                  runningRoomIds ?? new Set(),
                );
                const isSideChatFailed =
                  !sideChatRunning && Boolean(failedRoomIds?.has(sideChat.id));
                const sideChatHasUnread = sideChat.unread_message_count > 0;
                const sideChatTitle =
                  sideChat.title.trim() || t(sideChatMessages.newSideChat);
                const sideChatIso = sideChatActivityIso(sideChat);
                const sideChatTime = formatRelativeActivityTime(
                  sideChatIso,
                  relativeNow,
                );
                const sideChatTimeTitle = formatRelativeActivityTitle(
                  sideChatIso,
                  locale,
                  relativeNow,
                );
                return (
                  <li
                    className={cn(
                      "group relative flex items-center rounded-md transition-colors",
                      isSideChatActive ? "bg-muted" : "hover:bg-app-hover",
                    )}
                    data-reveal-room-id={sideChat.id}
                    data-testid={`sidebar-side-chat-row-${sideChat.id}`}
                    key={`side-chat:${sideChat.id}`}
                    style={{ "--row-reveal-fade": "28px" } as CSSProperties}
                  >
                    <Link
                      aria-current={isSideChatActive ? "page" : undefined}
                      className={cn(
                        "flex min-h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        isSideChatActive || sideChatHasUnread
                          ? "font-medium text-foreground"
                          : "text-app-muted hover:text-app-ink",
                      )}
                      onClick={(event) => {
                        if (onNavigateRoom) {
                          onNavigateRoom(event, sideChat.id);
                        } else {
                          onCloseMobile?.();
                        }
                      }}
                      title={sideChatTitle}
                      to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(sideChat.id)}/chat`}
                    >
                      <span className="flex size-3.5 shrink-0 items-center justify-center">
                        {sideChatRunning ? (
                          <Spinner size={12} />
                        ) : isSideChatFailed ? (
                          <Icon
                            className="text-app-danger"
                            icon={AlertCircleIcon}
                            size={12}
                          />
                        ) : (
                          <Icon icon={MessageMultiple01Icon} size={13} />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        {sideChatTitle}
                      </span>
                      <span className="row-reveal-hide flex shrink-0 items-center gap-1.5">
                        {sideChatHasUnread ? (
                          <span
                            aria-label={t(roomListMessages.unreadMessages, {
                              count: sideChat.unread_message_count,
                            })}
                            className="inline-flex h-3.5 min-w-3.5 shrink-0 items-center justify-center rounded-full bg-(--app-unread) px-1 text-[10px] leading-none font-medium text-(--app-unread-foreground) tabular-nums"
                          >
                            {sideChat.unread_message_count > 99
                              ? "99+"
                              : sideChat.unread_message_count}
                          </span>
                        ) : null}
                        {sideChatTime ? (
                          <span
                            className="shrink-0 text-2xs tabular-nums text-app-muted"
                            data-testid={`side-chat-activity-time-${sideChat.id}`}
                            title={sideChatTimeTitle}
                          >
                            {sideChatTime}
                          </span>
                        ) : null}
                      </span>
                    </Link>
                    {onArchiveSideChat ? (
                      <div className="row-reveal-action flex items-center">
                        <button
                          aria-label={t(
                            roomListMessages.sideChatArchiveAction,
                            { title: sideChatTitle },
                          )}
                          className="flex size-6 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                          data-testid={`sidebar-side-chat-archive-${sideChat.id}`}
                          data-voice-close=""
                          data-voice-risk="never"
                          disabled={archivingSideChatId === sideChat.id}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            onArchiveSideChat(sideChat);
                          }}
                          title={t(sideChatMessages.closeAction)}
                          type="button"
                        >
                          <Icon icon={Archive02Icon} size={12} />
                        </button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
              {threads.map((thread) => {
                const isThreadActive = thread.id === activeRoomId;
                const isThreadRunning = Boolean(runningRoomIds?.has(thread.id));
                const threadHasUnread =
                  thread.unread_message_count > 0 ||
                  thread.unread_mention_count > 0;
                const threadLabel =
                  thread.name?.trim() ||
                  (thread.latest_message
                    ? markdownPlainText(thread.latest_message.raw_message)
                    : "") ||
                  t(roomListMessages.anotherMeThreadFallback);
                const threadTime = formatRelativeActivityTime(
                  thread.latest_message?.created_at ??
                    thread.updated_at ??
                    thread.created_at,
                  relativeNow,
                );
                return (
                  <li data-reveal-room-id={thread.id} key={thread.id}>
                    <Link
                      aria-current={isThreadActive ? "page" : undefined}
                      className={cn(
                        "flex min-h-7 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        isThreadActive
                          ? "bg-muted font-medium text-foreground"
                          : "text-app-muted hover:bg-app-hover hover:text-app-ink",
                      )}
                      onClick={(event) => {
                        if (onNavigateRoom) {
                          onNavigateRoom(event, thread.id);
                        } else {
                          onCloseMobile?.();
                        }
                      }}
                      title={threadLabel}
                      to={`/t/${tenantId}/rooms/${thread.id}/chat`}
                    >
                      <span className="flex size-3.5 shrink-0 items-center justify-center">
                        {isThreadRunning ? (
                          <Spinner size={12} />
                        ) : (
                          <Icon icon={MessageMultiple01Icon} size={13} />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        {threadLabel}
                      </span>
                      {threadHasUnread ? (
                        <span
                          aria-hidden="true"
                          className="size-1.5 shrink-0 rounded-full bg-(--app-unread)"
                        />
                      ) : null}
                      {threadTime ? (
                        <span className="shrink-0 text-2xs tabular-nums text-app-muted">
                          {threadTime}
                        </span>
                      ) : null}
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RoomRowStatus({
  duration,
  failed = false,
  room,
  working,
}: {
  duration?: WorkingDuration;
  failed?: boolean;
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
          <span className="flex size-4 shrink-0 items-center justify-center">
            {working ? (
              <span
                aria-label={
                  duration?.speech ?? t(roomListMessages.agentWorking)
                }
                className="flex text-app-muted"
                role="img"
                title={duration?.speech ?? t(roomListMessages.agentWorking)}
              >
                <Spinner size={14} />
              </span>
            ) : (
              <span
                aria-label={t(roomListMessages.lastRunFailed)}
                className="flex text-app-danger"
                role="img"
                title={t(roomListMessages.lastRunFailed)}
              >
                <Icon icon={AlertCircleIcon} size={14} />
              </span>
            )}
          </span>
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
