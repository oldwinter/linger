import { useRoomRenderTiming } from "./room-render-timing";
/* oxlint-disable react-doctor/no-giant-component -- Navigation owns Room grouping, activity state, and the create-Agent flow so these controls share one sidebar lifecycle. */
import {
  Add01Icon,
  AlertCircleIcon,
  ArrowDown01Icon,
  Cancel01Icon,
  DragDropVerticalIcon,
  PinIcon,
  Search01Icon,
  SidebarLeftIcon,
  TickDouble02Icon,
} from "@hugeicons/core-free-icons";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import {
  type CSSProperties,
  type DragEvent,
  lazy,
  type MouseEvent,
  type PointerEvent,
  Suspense,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useNavigate } from "react-router";

import { useTheme } from "@/app/theme";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { jumpPath } from "@/features/jump/jump-path";
import { jumpShortcutLabel } from "@/features/jump/jump-shortcut";
import { searchShortcutLabel } from "@/features/search/search-shortcut";
import { surprisePath } from "./surprise-room";
import { whoIsAwakePath } from "./who-is-awake";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { myRulesQueryOptions } from "@/features/settings/my-rules-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { latestShadowLine } from "./shadow-line";

import { AgentCreateMenu } from "./agent-create-menu";
import {
  awayRecap,
  awayRecapVisible,
  readAwayRecapDismissal,
  writeAwayRecapDismissal,
} from "./away-recap";
import { AwayRecapCard, type AwayRecapCatchUp } from "./away-recap-card";
import { beginCatchUp, readCatchUpWalk } from "./catch-up";
import type {
  TeamHubRoomListItem,
  TeamHubTenant,
} from "@/features/teamhub/teamhub-types";

import { ActorAvatar } from "./members/actor-avatar";
import { useAgentAvatarRecord } from "./members/actor-avatar-image";
import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "./members/agent-avatar";
import { RoomAvatar } from "./members/room-avatar";
import { spokenRoomFace } from "./members/room-spoken-face";
import { QuietRemindersControl } from "./another-me-quiet-control";
import { useAnotherMeQuiet } from "./another-me-quiet";
import { roomBackgroundTasksQueryKey } from "./chat/use-room-background-tasks";
import { PocketNoteLauncher } from "./pocket-notes/pocket-note-launcher";
import {
  draftStorageEntries,
  roomsWithDrafts,
  subscribeRoomComposerDrafts,
} from "./room-drafts";
import { tenantRoomActivityQueryKey } from "./room-queries";
import {
  groupRunningTasksByRoom,
  type TenantRunningTask,
} from "./use-room-activity";
import { RoomRunningTasksBadge, WorkingNowStrip } from "./working-now-strip";
import {
  buildRoomDisplayNameMap,
  nextRecentlyCompletedTasks,
  RECENTLY_COMPLETED_TTL_MS,
  trackRunsYouStarted,
  workingNowRooms,
  type FinishedRun,
  type RecentlyCompletedTask,
  type RunYouStarted,
} from "./working-now";
import { RecordingEntry } from "./voice-control/recording-entry";
import { roomListMessages } from "./room-list.messages";
import { useNavReorderFlip } from "./use-nav-reorder-flip";
import {
  useWorkingClock,
  workingDuration,
  type WorkingDuration,
} from "./working-duration";

import {
  AgentRowMenu,
  pinnedFirst,
  RoomMentionMenu,
  type RoomOrganizationMenuActions,
  RoomPinButton,
  useMarkAllRoomsRead,
  useRoomPin,
} from "./room-nav-actions";
import { markAllRoomsReadTargets } from "./room-mark-all-read";
import {
  isRoomMentionMuted,
  isRoomMentionSnoozed,
  useRoomMentionMute,
  useRoomMentionSnooze,
} from "./room-mention-snooze";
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
const QuickCreateLocalAgentDialog = lazy(async () => ({
  default: (await import("./quick-create-local-agent-dialog"))
    .QuickCreateLocalAgentDialog,
}));
const CustomSectionDialog = lazy(async () => ({
  default: (await import("./sidebar-organization/custom-section-dialog"))
    .CustomSectionDialog,
}));

/**
 * Room ids whose saved composer holds text. The composer already announces its
 * own saves and clears, so the hint follows them without a query or a timer,
 * and the subscription only changes when the Account or Tenant does.
 */
function useDraftRoomIds(
  accountId: string | undefined,
  tenantId: string,
): Set<string> {
  const [roomIds, setRoomIds] = useState(() =>
    roomsWithDrafts(draftStorageEntries(), accountId, tenantId),
  );
  useEffect(() => {
    const refresh = () =>
      setRoomIds(roomsWithDrafts(draftStorageEntries(), accountId, tenantId));
    refresh();
    return subscribeRoomComposerDrafts(refresh);
  }, [accountId, tenantId]);
  return roomIds;
}

const EMPTY_RUNNING_TASKS: readonly TenantRunningTask[] = [];
const EMPTY_RECENTLY_COMPLETED: readonly RecentlyCompletedTask[] = [];

export function RoomSecondaryNavigation({
  accountId,
  activeRoomId,
  activityHealthy = true,
  actorId,
  anotherMeRoomId,
  navigationStatus,
  onCloseMobile,
  onCollapse,
  onCreateRoom,
  onOpenJump,
  onOpenSearch,
  pendingConfirmCount = 0,
  rooms,
  failedRoomIds = [],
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
  navigationStatus?: ReactNode;
  onCloseMobile: () => void;
  /**
   * Given on the desktop app: the header carries the module title and a
   * collapse control, and Search moves into the list.
   */
  onCollapse?: () => void;
  onCreateRoom: () => void;
  onOpenJump?: () => void;
  onOpenSearch?: () => void;
  /** Count of pending decisions/approvals needing Human confirmation. */
  pendingConfirmCount?: number;
  rooms: TeamHubRoomListItem[];
  failedRoomIds?: readonly string[];
  runningRoomIds?: readonly string[];
  runningTasks?: readonly TenantRunningTask[];
  runningTasksByRoom?: ReadonlyMap<string, readonly TenantRunningTask[]>;
  tenant: TeamHubTenant;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  const t = useT();
  const searchTitle = t(roomListMessages.searchShortcut, {
    shortcut: searchShortcutLabel(),
  });
  const rules = useQuery({
    ...myRulesQueryOptions(client, tenant.id),
    enabled: Boolean(anotherMeRoomId) && typeof client.api?.GET === "function",
    staleTime: 60_000,
  });
  const shadowLine = rules.data
    ? latestShadowLine(rules.data.divergences, Date.now())
    : undefined;
  const [localAgentDialogMode, setLocalAgentDialogMode] = useState<
    "create" | "import" | null
  >(null);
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
  const failedRooms = new Set(failedRoomIds);
  const draftRoomIds = useDraftRoomIds(accountId, tenant.id);
  const effectiveRunningTasksByRoom = useMemo(
    () => runningTasksByRoom ?? groupRunningTasksByRoom(runningTasks),
    [runningTasks, runningTasksByRoom],
  );
  const roomNamesById = useMemo(() => buildRoomDisplayNameMap(rooms), [rooms]);
  const [completedState, setCompletedState] = useState<{
    items: RecentlyCompletedTask[];
    tenantId: string;
  }>(() => ({ items: [], tenantId: tenant.id }));
  const prevRunningTasksRef = useRef<{
    tasks: readonly TenantRunningTask[];
    tenantId: string;
  }>({ tasks: runningTasks, tenantId: tenant.id });
  const dismissedCompletedRef = useRef<{
    ids: Set<string>;
    tenantId: string;
  }>({ ids: new Set(), tenantId: tenant.id });
  const [cancelingTaskIds, setCancelingTaskIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [cancelErrorState, setCancelErrorState] = useState<{
    message: string | null;
    tenantId: string;
  }>(() => ({ message: null, tenantId: tenant.id }));
  const recentlyCompleted =
    completedState.tenantId === tenant.id
      ? completedState.items
      : EMPTY_RECENTLY_COMPLETED;
  const cancelTaskError =
    cancelErrorState.tenantId === tenant.id ? cancelErrorState.message : null;

  useEffect(() => {
    if (dismissedCompletedRef.current.tenantId !== tenant.id) {
      dismissedCompletedRef.current = { ids: new Set(), tenantId: tenant.id };
    }
    if (prevRunningTasksRef.current.tenantId !== tenant.id) {
      prevRunningTasksRef.current = {
        tasks: runningTasks,
        tenantId: tenant.id,
      };
      return;
    }
    if (!activityHealthy) return;
    const previousTasks = prevRunningTasksRef.current.tasks;
    prevRunningTasksRef.current = { tasks: runningTasks, tenantId: tenant.id };
    const nowMs = Date.now();
    const dismissedIds = dismissedCompletedRef.current.ids;
    setCompletedState((current) => {
      const priorItems = current.tenantId === tenant.id ? current.items : [];
      const nextItems = nextRecentlyCompletedTasks({
        currentTasks: runningTasks,
        dismissedIds,
        now: nowMs,
        previousCompleted: priorItems,
        previousTasks,
      });
      if (
        current.tenantId === tenant.id &&
        sameCompletedTasks(priorItems, nextItems)
      ) {
        return current;
      }
      return { items: nextItems, tenantId: tenant.id };
    });
  }, [activityHealthy, runningTasks, tenant.id]);

  useEffect(() => {
    if (recentlyCompleted.length === 0) return;
    const earliestExpiry = recentlyCompleted.reduce(
      (min, item) =>
        Math.min(min, item.completedAt + RECENTLY_COMPLETED_TTL_MS),
      Infinity,
    );
    const delay = Math.max(50, earliestExpiry - Date.now());
    const timer = window.setTimeout(() => {
      const currentNow = Date.now();
      setCompletedState((current) => {
        if (current.tenantId !== tenant.id) return current;
        const kept = current.items.filter(
          (item) => currentNow - item.completedAt < RECENTLY_COMPLETED_TTL_MS,
        );
        return kept.length === current.items.length
          ? current
          : { items: kept, tenantId: tenant.id };
      });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [recentlyCompleted, tenant.id]);

  function handleDismissCompleted(taskId: string) {
    if (dismissedCompletedRef.current.tenantId !== tenant.id) {
      dismissedCompletedRef.current = { ids: new Set(), tenantId: tenant.id };
    }
    dismissedCompletedRef.current.ids.add(taskId);
    setCompletedState((current) =>
      current.tenantId !== tenant.id
        ? current
        : {
            items: current.items.filter((item) => item.taskId !== taskId),
            tenantId: tenant.id,
          },
    );
  }

  async function handleCancelBackgroundTask(task: TenantRunningTask) {
    if (
      typeof client.api?.POST !== "function" ||
      cancelingTaskIds.has(task.task_id)
    ) {
      return;
    }
    setCancelErrorState({ message: null, tenantId: tenant.id });
    if (dismissedCompletedRef.current.tenantId !== tenant.id) {
      dismissedCompletedRef.current = { ids: new Set(), tenantId: tenant.id };
    }
    dismissedCompletedRef.current.ids.add(task.task_id);
    setCancelingTaskIds((current) => {
      const next = new Set(current);
      next.add(task.task_id);
      return next;
    });
    try {
      await teamHubData(
        client.api.POST("/v0/rooms/{roomId}/background-tasks/{taskId}/cancel", {
          params: {
            path: { roomId: task.origin_room_id, taskId: task.task_id },
          },
        }),
      );
      if (queryClient) {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: tenantRoomActivityQueryKey(tenant.id),
          }),
          queryClient.invalidateQueries({
            queryKey: roomBackgroundTasksQueryKey(
              tenant.id,
              task.origin_room_id,
            ),
          }),
        ]);
      }
    } catch {
      dismissedCompletedRef.current.ids.delete(task.task_id);
      setCancelErrorState({
        message: t(roomListMessages.pulseStopTaskFailed),
        tenantId: tenant.id,
      });
    } finally {
      setCancelingTaskIds((current) => {
        const next = new Set(current);
        next.delete(task.task_id);
        return next;
      });
    }
  }

  const clockIds = useMemo(
    () => [...runningRoomIds, ...runningTasks.map((task) => task.task_id)],
    [runningRoomIds, runningTasks],
  );
  const workingClock = useWorkingClock(clockIds);
  const durationFor = (roomId: string) =>
    workingDuration(workingClock.since[roomId], workingClock.now);
  const waitingApprovalCount = runningTasks.filter(
    (task) => task.status === "waiting_for_approval",
  ).length;
  const effectivePendingConfirmCount = Math.max(
    pendingConfirmCount,
    waitingApprovalCount,
  );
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
  const chats = pinnedFirst(
    rooms
      .filter(
        (room) =>
          room.kind === "room" ||
          (room.kind === "direct" &&
            room.id !== anotherMeRoomId &&
            room.direct_peer?.kind === "agent"),
      )
      .sort(
        (left, right) =>
          Date.parse(right.latest_message?.created_at ?? right.created_at) -
          Date.parse(left.latest_message?.created_at ?? left.created_at),
      ),
  );
  const roomPin = useRoomPin(tenant.id);
  const markAllRead = useMarkAllRoomsRead(tenant.id);
  // Every chat row can acknowledge a cursor, including a filtered-out or
  // snoozed one: the action clears the Room, not just what the list shows.
  const unreadRoomCount = markAllRoomsReadTargets(chats).length;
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
  const visibleAnotherMeRoom =
    anotherMeRoom && visibleRoomIds.has(anotherMeRoom.id)
      ? anotherMeRoom
      : undefined;
  const activeActivityRoomIds = useMemo(() => {
    const ids = new Set(runningRoomIds);
    for (const roomId of effectiveRunningTasksByRoom.keys()) {
      ids.add(roomId);
    }
    return ids;
  }, [effectiveRunningTasksByRoom, runningRoomIds]);
  const visibleChats = chats.filter((room) => visibleRoomIds.has(room.id));
  const runningChatCount = visibleChats.filter((room) =>
    activeActivityRoomIds.has(room.id),
  ).length;
  const listedChats = roomFilterRows(
    visibleChats,
    activeRoomId,
    filterMode,
    activeActivityRoomIds,
  );
  // A snoozed Room leaves the list until its instant passes; the active Room
  // stays, so opening one never hides it. Hidden rows are still the same Rooms
  // with the same unread counts, listed behind the snoozed line.
  const { hidden: snoozedChats, visible: shownChats } = splitSnoozedRooms(
    listedChats,
    roomSnoozedIds(roomSnooze, now),
    activeRoomId,
  );
  const sections = useMemo(
    () =>
      buildSidebarSections({
        activeActivityRoomIds,
        filterMode,
        organization,
        rooms: shownChats,
        runningRoomIds: runningRooms,
        runningTasksByRoom: effectiveRunningTasksByRoom,
      }),
    [
      activeActivityRoomIds,
      effectiveRunningTasksByRoom,
      filterMode,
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

  const searchButton = (
    <button
      aria-keyshortcuts="Control+k Meta+k"
      aria-label={t(roomListMessages.search)}
      className="room-secondary-navigation-search flex h-8 w-full min-w-0 shrink items-center justify-between gap-1.5 rounded-lg bg-app-surface px-2.5 text-xs text-app-muted shadow-outline transition-colors duration-150 hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
      onClick={() => {
        onOpenSearch?.();
        onCloseMobile();
      }}
      title={searchTitle}
      type="button"
    >
      <span className="truncate">{t(roomListMessages.searchChats)}</span>
      <Icon className="shrink-0" icon={Search01Icon} size={14} />
    </button>
  );

  return (
    <nav
      aria-label={t(roomListMessages.navigation)}
      data-voice-area="sidebar"
      className="app-secondary-navigation relative flex w-[var(--sidebar-width)] min-w-0 flex-col bg-card"
    >
      {onCollapse ? (
        // Shares the 57px height of the chat header so both titles sit on
        // one line; a hairline fades in under it once the list scrolls.
        <header
          aria-label={t(roomListMessages.messageActions)}
          className="app-secondary-navigation-header room-secondary-navigation-header relative z-40 flex h-(--app-header-height) shrink-0 items-center justify-between gap-1 pl-px pr-4"
          role="toolbar"
        >
          <span className="room-secondary-navigation-title truncate">
            {t(roomListMessages.messages)}
          </span>
          <div className="flex shrink-0 items-center gap-0">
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
            <RoomListCopyMenu rooms={orderedShownChats} tenantId={tenant.id} />
          </div>
          <button
            data-voice-close
            aria-label={t(roomListMessages.hideChatList)}
            className="room-secondary-navigation-collapse flex size-8 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink"
            onClick={onCollapse}
            title={t(roomListMessages.hideChatList)}
            type="button"
          >
            <Icon icon={SidebarLeftIcon} />
          </button>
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
          <RoomListCopyMenu rooms={orderedShownChats} tenantId={tenant.id} />
          <button
            aria-keyshortcuts="Control+k Meta+k"
            aria-label={t(roomListMessages.search)}
            title={searchTitle}
            className="xs-nav-search"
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
        className="room-secondary-navigation-list workspace-scrollbar flex-1 space-y-2 overflow-y-auto pb-1 pt-1.5"
        ref={listRef}
      >
        <div className="flex flex-col gap-1.5">
          {onCollapse ? searchButton : null}
          <div
            aria-label={t(roomListMessages.roomShortcuts)}
            className="flex min-h-8 items-center gap-0.5 rounded-lg bg-app-hover p-0.5"
            role="group"
          >
            <Link
              aria-keyshortcuts="Control+j Meta+j"
              aria-label={t(roomListMessages.jumpAnywhere)}
              className="flex min-h-8 min-w-0 flex-auto items-center justify-center gap-1 rounded-md px-1 text-[11px] text-app-muted transition-colors hover:bg-app-surface hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring min-[360px]:px-1.5"
              onClick={(event) => {
                onCloseMobile();
                if (
                  !onOpenJump ||
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                ) {
                  return;
                }
                event.preventDefault();
                onOpenJump();
              }}
              title={t(roomListMessages.jumpAnywhereShortcut, {
                shortcut: jumpShortcutLabel(),
              })}
              to={jumpPath(tenant.id)}
            >
              <span className="truncate whitespace-nowrap">
                {t(roomListMessages.jump)}
              </span>
              <span
                aria-hidden="true"
                className="hidden shrink-0 text-2xs text-app-subtle md:inline"
              >
                {jumpShortcutLabel()}
              </span>
            </Link>
            <span
              aria-hidden="true"
              className="h-3 w-px shrink-0 bg-border/60"
            />
            <Link
              aria-label={t(roomListMessages.whoIsAwake)}
              className="flex min-h-8 min-w-0 flex-auto items-center justify-center rounded-md px-1 text-[11px] text-app-muted transition-colors hover:bg-app-surface hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring min-[360px]:px-1.5"
              onClick={onCloseMobile}
              title={t(roomListMessages.whoIsAwake)}
              to={whoIsAwakePath(tenant.id)}
            >
              <span className="truncate whitespace-nowrap">
                {t(roomListMessages.awake)}
              </span>
            </Link>
            <span
              aria-hidden="true"
              className="h-3 w-px shrink-0 bg-border/60"
            />
            <Link
              aria-label={t(roomListMessages.surpriseMe)}
              className="flex min-h-8 min-w-0 flex-auto items-center justify-center rounded-md px-1 text-[11px] text-app-muted transition-colors hover:bg-app-surface hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring min-[360px]:px-1.5"
              onClick={onCloseMobile}
              title={t(roomListMessages.surpriseMe)}
              to={surprisePath(tenant.id)}
            >
              <span className="truncate whitespace-nowrap">
                {t(roomListMessages.surprise)}
              </span>
            </Link>
          </div>
        </div>
        {!showingAwayRecap && catchUpAction ? (
          <Link
            aria-label={catchUpAction.ariaLabel}
            className="flex items-center justify-between rounded-lg bg-app-hover px-2.5 py-1.5 text-xs font-medium text-app-ink hover:bg-app-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={catchUpAction.onClick}
            to={`/t/${tenant.id}/rooms/catch-up`}
          >
            {catchUpAction.label}
            <span className="text-xs text-app-muted tabular-nums">
              {catchUpAction.count}
            </span>
          </Link>
        ) : null}
        <WorkingNowStrip
          cancelingTaskIds={cancelingTaskIds}
          cancelError={cancelTaskError}
          clockNow={workingClock.now}
          clockSince={workingClock.since}
          finished={runsYouStarted.finished}
          onCancelTask={
            typeof client.api?.POST === "function"
              ? handleCancelBackgroundTask
              : undefined
          }
          onDismissCompleted={handleDismissCompleted}
          onNavigate={onCloseMobile}
          pendingConfirmCount={effectivePendingConfirmCount}
          recentlyCompleted={recentlyCompleted}
          roomNamesById={roomNamesById}
          rooms={workingNowRooms(rooms, runningRoomIds, activeRoomId)}
          runningTasks={runningTasks}
          tenantId={tenant.id}
        />
        {/* While the list loads only its skeleton shows; the card and list
            land together once everything has settled. */}
        {navigationStatus ?? (
          <>
            <AwayRecapCard
              accountId={accountId}
              activeRoomId={activeRoomId}
              catchUp={catchUpAction}
              dismissedAt={awayRecapDismissedAt}
              key={recapScopeKey}
              onDismiss={dismissAwayRecap}
              onNavigate={completeNavigation}
              rooms={rooms}
              tenantId={tenant.id}
            />
            {visibleAnotherMeRoom ? (
              <AnotherMeCard
                accountId={accountId}
                active={visibleAnotherMeRoom.id === activeRoomId}
                clockNow={workingClock.now}
                duration={durationFor(visibleAnotherMeRoom.id)}
                failed={failedRooms.has(visibleAnotherMeRoom.id)}
                shadowLine={shadowLine}
                onNavigate={(event) =>
                  completeNavigation(event, visibleAnotherMeRoom.id)
                }
                room={visibleAnotherMeRoom}
                runningTasks={
                  effectiveRunningTasksByRoom.get(visibleAnotherMeRoom.id) ??
                  EMPTY_RUNNING_TASKS
                }
                tenantId={tenant.id}
                working={runningRooms.has(visibleAnotherMeRoom.id)}
              />
            ) : null}
            <NavSection
              action={
                <>
                  <SidebarSortMenu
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
                    size="compactIcon"
                    title={t(roomListMessages.markAllAsRead)}
                    tone="ghost"
                  >
                    <Icon icon={TickDouble02Icon} size={16} />
                  </Button>
                  <AgentCreateMenu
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
              {manualOrderNoticeVisible &&
              organization.sortMode === "manual" ? (
                <div
                  className="flex items-center justify-between gap-2 rounded-lg bg-app-hover/80 px-2.5 py-1.5 text-2xs text-app-muted"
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
                      className="flex size-4 items-center justify-center rounded-sm text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-voice-close
                      onClick={() => setManualOrderNoticeVisible(false)}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={11} />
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
                const sectionRoomIds = section.rooms.map((item) => item.id);
                const sectionDropActive =
                  dragDrop.dropTarget?.kind === "section" &&
                  dragDrop.dropTarget.sectionId === section.id;
                const showGripAlways =
                  organization.sortMode === "manual" ||
                  section.kind === "pinned" ||
                  section.kind === "custom";

                return (
                  <div
                    className={
                      section.showHeader
                        ? "space-y-0.5 pt-1 first:pt-0"
                        : "space-y-1"
                    }
                    data-sidebar-section={section.id}
                    key={section.id}
                  >
                    {section.showHeader ? (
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

                    {section.collapsed ? null : section.rooms.length === 0 &&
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
                    ) : (
                      <div className="space-y-1">
                        {section.rooms.map((room, roomIndex) => {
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
                          const organizationActions: RoomOrganizationMenuActions =
                            {
                              canMoveDown:
                                section.kind !== "running" &&
                                roomIndex < section.rooms.length - 1,
                              canMoveUp:
                                section.kind !== "running" && roomIndex > 0,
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
                              dragDrop.handleRowDragOver(
                                event,
                                section,
                                room.id,
                              ),
                            onDragStart: (event: DragEvent<HTMLDivElement>) =>
                              dragDrop.handleRowDragStart(event, room.id),
                            onDrop: (event: DragEvent<HTMLDivElement>) =>
                              dragDrop.handleRowDrop(event, section, room.id),
                            roomId: room.id,
                            showGripAlways,
                          };

                          if (room.kind === "room") {
                            const muted = isRoomMentionMuted(
                              mentionMute,
                              room.id,
                            );
                            const snoozed = isRoomMentionSnoozed(
                              mentionSnooze,
                              room.id,
                              now,
                            );
                            return (
                              <NavRow
                                {...rowDragProps}
                                actions={
                                  <>
                                    <RoomPinButton
                                      name={room.name}
                                      onToggle={() => togglePin(room)}
                                      pinned={Boolean(room.pinned_at)}
                                    />
                                    <RoomMentionMenu
                                      accountId={accountId}
                                      markReadThrough={roomMarkReadCursor(room)}
                                      muted={muted}
                                      name={room.name}
                                      organization={organizationActions}
                                      roomId={room.id}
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
                                badge={
                                  roomTasks.length > 0 ? (
                                    <RoomRunningTasksBadge
                                      now={workingClock.now}
                                      roomName={room.name}
                                      tasks={roomTasks}
                                    />
                                  ) : undefined
                                }
                                fade="64px"
                                key={room.id}
                              >
                                <Link
                                  aria-current={
                                    room.id === activeRoomId
                                      ? "page"
                                      : undefined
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
                                    <RoomRowTitle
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
                                    {room.latest_message ? (
                                      <span className="mt-0.5 block truncate text-xs leading-4 text-muted-foreground">
                                        {markdownPlainText(
                                          room.latest_message.raw_message,
                                        )}
                                      </span>
                                    ) : null}
                                  </span>
                                  <RoomRowStatus
                                    duration={durationFor(room.id)}
                                    failed={failedRooms.has(room.id)}
                                    room={room}
                                    working={runningRooms.has(room.id)}
                                  />
                                </Link>
                              </NavRow>
                            );
                          }
                          const name = room.direct_peer!.display_name;
                          return (
                            <NavRow
                              {...rowDragProps}
                              actions={
                                <>
                                  <RoomPinButton
                                    name={name}
                                    onToggle={() => togglePin(room)}
                                    pinned={Boolean(room.pinned_at)}
                                  />
                                  <AgentRowMenu
                                    agentId={
                                      room.direct_peer_active === false
                                        ? undefined
                                        : room.direct_peer?.id
                                    }
                                    markReadThrough={roomMarkReadCursor(room)}
                                    name={name}
                                    onTogglePin={() => togglePin(room)}
                                    organization={organizationActions}
                                    pinned={Boolean(room.pinned_at)}
                                    roomId={room.id}
                                    tenantId={tenant.id}
                                  />
                                </>
                              }
                              active={room.id === activeRoomId}
                              badge={
                                roomTasks.length > 0 ? (
                                  <RoomRunningTasksBadge
                                    now={workingClock.now}
                                    roomName={name}
                                    tasks={roomTasks}
                                  />
                                ) : undefined
                              }
                              fade="64px"
                              key={room.id}
                            >
                              <DirectRoomLink
                                active={room.id === activeRoomId}
                                draftName={
                                  draftRoomIds.has(room.id) ? name : undefined
                                }
                                duration={durationFor(room.id)}
                                onNavigate={(event) =>
                                  completeNavigation(event, room.id)
                                }
                                room={room}
                                failed={failedRooms.has(room.id)}
                                working={runningRooms.has(room.id)}
                                tenantId={tenant.id}
                              />
                            </NavRow>
                          );
                        })}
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
            </NavSection>
          </>
        )}
      </div>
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

function NavSection({
  action,
  children,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  title: string;
}) {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <section className="space-y-1">
      <div
        className={`flex h-7 items-center gap-1 rounded-lg pl-2 ${action ? "pr-0" : "pr-2"}`}
      >
        <h2 className="min-w-0 flex-1">
          <button
            aria-expanded={!collapsed}
            className="flex h-7 w-full min-w-0 items-center gap-1 text-left text-sm leading-[18px] text-muted-foreground transition-colors duration-150 hover:text-foreground"
            onClick={() => setCollapsed((value) => !value)}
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
  active,
  badge,
  children,
  draggable = false,
  dragging = false,
  dropIndicator = null,
  fade = "36px",
  onDragEnd,
  onDragOver,
  onDragStart,
  onDrop,
  roomId,
  showGripAlways = false,
}: {
  actions?: ReactNode;
  active: boolean;
  badge?: ReactNode;
  children: ReactNode;
  draggable?: boolean;
  dragging?: boolean;
  dropIndicator?: "before" | "after" | null;
  fade?: string;
  onDragEnd?: () => void;
  onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
  onDragStart?: (event: DragEvent<HTMLDivElement>) => void;
  onDrop?: (event: DragEvent<HTMLDivElement>) => void;
  roomId?: string;
  showGripAlways?: boolean;
}) {
  return (
    <div
      className={cn(
        "group relative flex items-center rounded-lg",
        active
          ? "bg-muted"
          : "transition-colors duration-300 hover:bg-muted/70",
        dragging ? "opacity-45" : "",
      )}
      data-room-row={roomId}
      draggable={draggable}
      onContextMenu={(event) => {
        if (window.getSelection()?.toString()) return;
        const menuTrigger =
          event.currentTarget.querySelector<HTMLButtonElement>(
            '.row-reveal-action button[aria-haspopup="menu"]',
          );
        if (!menuTrigger) return;
        event.preventDefault();
        menuTrigger.click();
      }}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragStart={onDragStart}
      onDrop={onDrop}
      style={{ "--row-reveal-fade": badge ? "80px" : fade } as CSSProperties}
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
          style={badge ? { right: "54px" } : undefined}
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
  draftName,
  muted = false,
  pinned,
  snoozed = false,
}: {
  children: ReactNode;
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
    <span className="flex min-w-0 items-center gap-1 text-sm leading-[18px] font-medium text-foreground">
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

function DirectRoomLink({
  active,
  draftName,
  duration,
  failed,
  working,
  onNavigate,
  room,
  tenantId,
}: {
  active: boolean;
  draftName?: string;
  duration?: WorkingDuration;
  failed?: boolean;
  working: boolean;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  room: TeamHubRoomListItem;
  tenantId: string;
}) {
  const peer = room.direct_peer!;
  const displayName = peer.display_name;
  const inactive = room.direct_peer_active === false;
  const t = useT();
  const [hovered, setHovered] = useState(false);
  return (
    <Link
      aria-current={active ? "page" : undefined}
      aria-label={
        inactive
          ? t(roomListMessages.deletedChat, { name: displayName })
          : displayName
      }
      className={roomNavClass()}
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
        <RoomRowTitle draftName={draftName} pinned={Boolean(room.pinned_at)}>
          {displayName}
        </RoomRowTitle>
        {inactive || room.latest_message ? (
          <span className="mt-0.5 block truncate text-xs leading-4 text-muted-foreground">
            {inactive
              ? t(roomListMessages.deleted)
              : markdownPlainText(room.latest_message!.raw_message)}
          </span>
        ) : null}
      </span>
      <RoomRowStatus
        duration={duration}
        failed={failed}
        room={room}
        working={working}
      />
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
function AnotherMeCard({
  accountId,
  active,
  clockNow,
  duration,
  failed,
  onNavigate,
  room,
  runningTasks = EMPTY_RUNNING_TASKS,
  shadowLine,
  tenantId,
  working,
}: {
  accountId?: string;
  active: boolean;
  clockNow: number;
  duration?: WorkingDuration;
  failed: boolean;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  room: TeamHubRoomListItem;
  runningTasks?: readonly TenantRunningTask[];
  shadowLine?: string;
  tenantId: string;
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
  return (
    <div
      className="another-me-card flex flex-wrap items-center"
      data-active={active ? "true" : undefined}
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
                "--am-text": darkText ? "var(--app-ink)" : "var(--app-surface)",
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
          <span className="another-me-card-title block truncate text-sm leading-[18px] font-medium text-app-ink">
            {name}
          </span>
          <span className="another-me-card-sub mt-0.5 block truncate text-xs leading-4 text-app-muted">
            {quiet.label ??
              (room.latest_message
                ? markdownPlainText(room.latest_message.raw_message)
                : t(roomListMessages.personalAgent))}
          </span>
        </span>
        <RoomRowStatus
          duration={duration}
          failed={failed}
          room={room}
          working={working}
        />
      </Link>
      {runningTasks.length > 0 ? (
        <div className="relative z-10 shrink-0 pr-2">
          <RoomRunningTasksBadge
            now={clockNow}
            onSurfaceAccent={active}
            roomName={name}
            tasks={runningTasks}
          />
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

function sameCompletedTasks(
  current: readonly RecentlyCompletedTask[],
  next: readonly RecentlyCompletedTask[],
) {
  if (current.length !== next.length) return false;
  return current.every(
    (item, index) =>
      item.taskId === next[index]?.taskId &&
      item.completedAt === next[index]?.completedAt,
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
