import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Clock01Icon,
  Layers01Icon,
  ListViewIcon,
  MagicWand01Icon,
  PlusSignIcon,
  RefreshIcon,
  Search01Icon,
  Target02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type Dispatch,
  lazy,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { captureCleanupSession } from "@/features/rooms/safe-cleanup-lingerx/cleanup-session";
import { cleanupMessages } from "@/features/rooms/safe-cleanup-lingerx/safe-cleanup.messages";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  invalidateRoutineQueries,
  roomMembersQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/room-queries";
import {
  RoutineDialog,
  type RoutineDialogPrefill,
} from "@/features/rooms/task-sidebar/routine-dialog";
import { deleteRoomRoutine } from "@/features/rooms/task-sidebar/routine-mutations";
import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { uxHubs2165Messages as hubs } from "@/i18n/ux-hubs-2165.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { resolveHelperProfile } from "@/features/helpers/profile";
import {
  teachTaskEntryMessages,
  useOptionalTeachTask,
} from "@/features/teach-task/entry";
import { consumeTeachTaskAutomationPrefill } from "@/features/teach-task/teach-task-storage";
import { teachTaskMessages } from "@/features/teach-task/teach-task.messages";
import type { TeachTaskAutomationPrefill } from "@/features/teach-task/types";
import {
  RoutinesCalmSkeleton,
  RoutinesTabCalmSkeleton,
} from "./clarity-lingerx/routines-calm-skeleton";
import { CreateRoutineTargetDialog } from "./create-routine-target-dialog";
import {
  actionTargets,
  routineTargetName,
  safeTargetName,
} from "./automation-targets";
import { automationTargetMessages } from "./automation-targets.messages";
import { automationsA11yLabelsMessages as a11y } from "./automations-a11y-labels.messages";
import { BrowserSelectionWatchPanel } from "./browser-selection-watch-panel";
import { RoutineListRow } from "./routine-list-row";
import { RoutineRunsDrawer } from "./routine-runs-drawer";
import {
  buildRoutineRoomLabels,
  compareUpcomingRoutines,
  computeRoutineStats,
  filterRoutines,
  groupRoutinesByRoom,
  ineligibleCreationRooms,
  isRoutineTargetArchived,
  quotaWaitTasks,
  resolveRoutineRoomContext,
  roomLabelFor,
  routineDisplayName,
  selectableCreationRooms,
  type RoutineFilterStatus,
  type RoutineGroup,
  type RoutineViewMode,
} from "./routines-model";
import { routinesHubMessages as m } from "./routines-page.messages";
import { tenantRoutinesQueryOptions } from "./routines-queries";
import {
  RoutineRoomAvatar,
  RoutineSearchField,
  routinesMessages as rm,
} from "./routines-shared";

type AutomationsSectionTab = "automations" | "webhooks" | "look-around";

const LazyAutomationsWebhooksTab = lazy(
  () => import("./automations-webhooks-tab"),
);
const LazyAutomationsLookAroundTab = lazy(
  () => import("./automations-look-around-tab"),
);

type DialogState =
  | null
  | { readonly kind: "pick-target" }
  | {
      readonly kind: "create";
      readonly room: TeamHubRoomListItem;
      readonly teachPrefill?: TeachTaskAutomationPrefill;
      readonly routinePrefill?: RoutineDialogPrefill;
    }
  | { readonly kind: "edit"; readonly routine: TeamHubScheduledRoutine };

const UNDO_TOAST_DURATION_MS = 5_000;

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

function localizedAvatarRoom(
  room: TeamHubRoomListItem | undefined,
  label: string,
): TeamHubRoomListItem | undefined {
  if (!room) return undefined;
  return room.kind === "direct" && room.direct_peer
    ? { ...room, direct_peer: { ...room.direct_peer, display_name: label } }
    : room;
}

function acquireRowLock(
  ref: RefObject<Set<string>>,
  setState: Dispatch<SetStateAction<ReadonlySet<string>>>,
  id: string,
): boolean {
  if (!id || ref.current.has(id)) return false;
  ref.current.add(id);
  setState((current) => {
    const next = new Set(current);
    next.add(id);
    return next;
  });
  return true;
}

function releaseRowLock(
  ref: RefObject<Set<string>>,
  setState: Dispatch<SetStateAction<ReadonlySet<string>>>,
  id: string,
): void {
  if (!id || !ref.current.delete(id)) return;
  setState((current) => {
    if (!current.has(id)) return current;
    const next = new Set(current);
    next.delete(id);
    return next;
  });
}

export function RoutinesPage() {
  const navigate = useNavigate();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const teachTask = useOptionalTeachTask();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [sectionTab, setSectionTab] =
    useState<AutomationsSectionTab>("automations");
  const [selectionWatchOpen, setSelectionWatchOpen] = useState(false);
  const selectionWatchPanelId = useId();
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<RoutineFilterStatus>("all");
  const [roomFilter, setRoomFilter] = useState<string>("all");
  const [viewMode, setViewMode] = useState<RoutineViewMode>("grouped");
  const [dialogState, setDialogState] = useState<DialogState>(null);
  const [historyRoutine, setHistoryRoutine] = useState<TeamHubRoutine | null>(
    null,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [runningIds, setRunningIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const togglingIdsRef = useRef<Set<string>>(new Set());
  const runningIdsRef = useRef<Set<string>>(new Set());
  const deletingIdsRef = useRef<Set<string>>(new Set());

  // Keep relative countdowns and "done" transitions fresh once per minute.
  useEffect(() => {
    const interval = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);

  // Raycast-style `/` quick focus onto the search input.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "/" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isTypingTarget(event.target)
      ) {
        return;
      }
      event.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const routinesQuery = useQuery(tenantRoutinesQueryOptions(client, tenantId));
  const roomsQuery = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const agentsQuery = useQuery(tenantAgentsQueryOptions(client, tenantId));

  const teachPrefillFlag = searchParams.get("teachTaskPrefill");
  const consumedTeachPrefillRef = useRef(false);
  useEffect(() => {
    if (!teachPrefillFlag) {
      consumedTeachPrefillRef.current = false;
      return;
    }
    if (consumedTeachPrefillRef.current || roomsQuery.isPending) return;
    const availableRooms = selectableCreationRooms(
      roomsQuery.data?.items ?? [],
    );
    if (availableRooms.length === 0) return;
    const prefill = consumeTeachTaskAutomationPrefill(tenantId);
    consumedTeachPrefillRef.current = true;
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete("teachTaskPrefill");
    setSearchParams(nextParams, { replace: true });
    if (!prefill) return;
    const matchedRoom =
      (prefill.preferredRoomId
        ? availableRooms.find((room) => room.id === prefill.preferredRoomId)
        : undefined) ??
      (prefill.targetAgentActorId
        ? availableRooms.find(
            (room) =>
              room.kind === "direct" &&
              room.direct_peer?.id === prefill.targetAgentActorId,
          )
        : undefined) ??
      availableRooms[0]!;
    setSectionTab("automations");
    setDialogState({
      kind: "create",
      room: matchedRoom,
      teachPrefill: prefill,
    });
  }, [
    roomsQuery.data?.items,
    roomsQuery.isPending,
    searchParams,
    setSearchParams,
    teachPrefillFlag,
    tenantId,
  ]);

  const routines = useMemo(
    () =>
      Array.isArray(routinesQuery.data?.items)
        ? routinesQuery.data.items.filter(
            (item): item is TeamHubRoutine => item != null,
          )
        : [],
    [routinesQuery.data?.items],
  );
  const quotaTasks = useMemo(() => quotaWaitTasks(routines), [routines]);
  const rooms = useMemo(
    () =>
      Array.isArray(roomsQuery.data?.items)
        ? roomsQuery.data.items.filter(
            (item): item is TeamHubRoomListItem => item != null,
          )
        : [],
    [roomsQuery.data?.items],
  );
  const agents = useMemo(
    () =>
      Array.isArray(agentsQuery.data?.items)
        ? agentsQuery.data.items.filter(
            (item): item is TeamHubTenantAgent => item != null,
          )
        : [],
    [agentsQuery.data?.items],
  );

  const roomsById = useMemo(() => {
    const map = new Map<string, TeamHubRoomListItem>();
    for (const room of rooms) {
      if (room.id) map.set(room.id, room);
    }
    return map;
  }, [rooms]);
  const roomsByIdRef = useRef(roomsById);
  useEffect(() => {
    roomsByIdRef.current = roomsById;
  }, [roomsById]);

  const agentsByActorId = useMemo(() => {
    const map = new Map<string, TeamHubTenantAgent>();
    for (const agent of agents) {
      if (agent.actor?.id) map.set(agent.actor.id, agent);
    }
    return map;
  }, [agents]);

  const creationRooms = useMemo(() => selectableCreationRooms(rooms), [rooms]);
  const ineligibleRooms = useMemo(
    () => ineligibleCreationRooms(rooms),
    [rooms],
  );
  const allTargetPickerRooms = useMemo(
    () => [...creationRooms, ...ineligibleRooms.map((item) => item.room)],
    [creationRooms, ineligibleRooms],
  );
  const roomLabelsById = useMemo(
    () => buildRoutineRoomLabels(routines, roomsById, t, allTargetPickerRooms),
    [allTargetPickerRooms, roomsById, routines, t],
  );
  const targets = useMemo(
    () =>
      actionTargets(
        routines.map((routine) => {
          const { room, wakeTargetName } = resolveRoutineRoomContext(
            routine,
            roomsById,
            agentsByActorId,
          );
          const roomName = safeTargetName(
            roomLabelsById.get(routine.room_id) ?? roomLabelFor(room, "", t),
            routine.room_id,
            room?.direct_peer?.id,
          );
          const agentName = safeTargetName(
            wakeTargetName ? agentDisplayName(wakeTargetName, t) : undefined,
            routine.mention_actor_id,
          );
          return {
            id: routine.id,
            name: routineTargetName(
              routine,
              quotaTasks.get(routine.id) ?? null,
              t,
            ),
            context:
              roomName && agentName && roomName !== agentName
                ? t(automationTargetMessages.contextual, {
                    name: roomName,
                    context: agentName,
                  })
                : roomName || agentName,
          };
        }),
        t,
      ),
    [agentsByActorId, quotaTasks, roomLabelsById, roomsById, routines, t],
  );

  function openSelectionWatchAutomation(prefill: RoutineDialogPrefill) {
    const room = creationRooms[0];
    if (!room) {
      showToast({ message: t(m.emptyNoRoomsHint), tone: "danger" });
      return;
    }
    setSectionTab("automations");
    setDialogState({ kind: "create", room, routinePrefill: prefill });
  }

  const stats = useMemo(
    () => computeRoutineStats(routines, nowMs),
    [nowMs, routines],
  );

  // Populate the Agent/Room dropdown with every Room that owns at least one
  // Routine, sorted cleanly by disambiguated display name.
  const filterRoomOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const routine of routines) {
      if (!routine.room_id) continue;
      counts.set(routine.room_id, (counts.get(routine.room_id) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([roomId, count]) => ({
        count,
        id: roomId,
        label:
          roomLabelsById.get(roomId) ??
          roomLabelFor(roomsById.get(roomId), roomId, t),
      }))
      .sort(
        (a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
      );
  }, [roomLabelsById, roomsById, routines, t]);

  const effectiveRoomFilter =
    roomFilter === "all" ||
    filterRoomOptions.some((option) => option.id === roomFilter)
      ? roomFilter
      : "all";

  const filteredRoutines = useMemo(
    () =>
      filterRoutines({
        agentsByActorId,
        nowMs,
        quotaTasks,
        roomDisplayNamesById: roomLabelsById,
        roomFilter: effectiveRoomFilter,
        roomsById,
        routines,
        searchQuery,
        statusFilter,
        t,
      }),
    [
      agentsByActorId,
      effectiveRoomFilter,
      nowMs,
      quotaTasks,
      roomLabelsById,
      roomsById,
      routines,
      searchQuery,
      statusFilter,
      t,
    ],
  );

  const groupedRoutines = useMemo(
    () =>
      groupRoutinesByRoom(
        filteredRoutines,
        roomsById,
        nowMs,
        roomLabelsById,
      ).map((group) => ({
        ...group,
        roomName:
          roomLabelsById.get(group.roomId) ??
          roomLabelFor(group.room, group.roomId, t),
      })),
    [filteredRoutines, nowMs, roomLabelsById, roomsById, t],
  );

  const upcomingRoutines = useMemo(
    () =>
      [...filteredRoutines].sort((left, right) =>
        compareUpcomingRoutines(left, right, nowMs, roomsById),
      ),
    [filteredRoutines, nowMs, roomsById],
  );

  const hasActiveFilters =
    searchQuery.trim().length > 0 ||
    statusFilter !== "all" ||
    effectiveRoomFilter !== "all";

  const activeDialogRoomId =
    dialogState?.kind === "create"
      ? dialogState.room.id
      : dialogState?.kind === "edit"
        ? dialogState.routine.room_id
        : null;

  const dialogMembersQuery = useQuery({
    ...roomMembersQueryOptions(client, tenantId, activeDialogRoomId ?? ""),
    enabled: Boolean(activeDialogRoomId),
  });

  const dialogMentionOptions = useMemo<TeamHubActorRef[]>(() => {
    if (!activeDialogRoomId) return [];
    const isActiveAgent = (
      actor: TeamHubActorRef | null | undefined,
    ): actor is TeamHubActorRef => {
      if (!actor || actor.kind !== "agent") return false;
      const record = agentsByActorId.get(actor.id);
      if (record && resolveHelperProfile({ agent: record }).archived) {
        return false;
      }
      return true;
    };
    const fromMembers: TeamHubActorRef[] = [];
    if (Array.isArray(dialogMembersQuery.data?.items)) {
      for (const member of dialogMembersQuery.data.items) {
        if (isActiveAgent(member?.actor)) {
          fromMembers.push(member.actor);
        }
      }
    }
    if (fromMembers.length > 0) return fromMembers;
    const targetRoom = roomsById.get(activeDialogRoomId);
    if (
      targetRoom?.kind === "direct" &&
      targetRoom.direct_peer &&
      !isRoutineTargetArchived(targetRoom) &&
      isActiveAgent(targetRoom.direct_peer)
    ) {
      return [targetRoom.direct_peer];
    }
    return (
      Array.isArray(targetRoom?.member_preview) ? targetRoom.member_preview : []
    ).filter(isActiveAgent);
  }, [
    activeDialogRoomId,
    agentsByActorId,
    dialogMembersQuery.data?.items,
    roomsById,
  ]);

  const toggleMutation = useMutation({
    mutationFn: ({
      enabled,
      routine,
    }: {
      enabled: boolean;
      routine: TeamHubRoutine;
    }) =>
      teamHubData(
        client.api.PATCH("/v0/routines/{routineId}", {
          params: { path: { routineId: routine.id } },
          body: {
            expected_revision: routine.revision,
            enabled,
          },
        }),
      ),
    onSuccess: async (saved) => {
      await invalidateRoutineQueries(queryClient, tenantId, saved.room_id);
      const displayName = routineDisplayName(saved, t(m.untitledAutomation));
      showToast({
        action: {
          label: t(rm.undo),
          onClick: () => {
            handleToggle(saved, !saved.enabled);
          },
        },
        durationMs: UNDO_TOAST_DURATION_MS,
        message: t(saved.enabled ? rm.enabledRoutine : rm.pausedRoutine, {
          name: displayName,
        }),
        tone: "neutral",
      });
    },
    onError: (cause, { routine }) => {
      void invalidateRoutineQueries(queryClient, tenantId, routine.room_id);
      showToast({
        message:
          cause instanceof Error && cause.message
            ? cause.message
            : t(rm.updateFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, { routine }) => {
      releaseRowLock(togglingIdsRef, setTogglingIds, routine.id);
    },
  });

  const runNowMutation = useMutation({
    mutationFn: (routine: TeamHubScheduledRoutine) =>
      teamHubData(
        client.api.POST("/v0/routines/{routineId}/run", {
          params: { path: { routineId: routine.id } },
        }),
      ),
    onSuccess: async (saved) => {
      await invalidateRoutineQueries(queryClient, tenantId, saved.room_id);
      showToast({
        message: t(m.runNowSucceeded, {
          name: routineDisplayName(saved, t(m.untitledAutomation)),
        }),
        tone: "success",
      });
    },
    onError: (cause, routine) => {
      showToast({
        message:
          cause instanceof Error && cause.message
            ? cause.message
            : t(m.runNowFailed, {
                name: routineDisplayName(routine, t(m.untitledAutomation)),
              }),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, routine) => {
      releaseRowLock(runningIdsRef, setRunningIds, routine.id);
    },
  });

  const deleteMutation = useMutation({
    onMutate: () => captureCleanupSession(queryClient, tenantId),
    mutationFn: async (routine: TeamHubScheduledRoutine) => {
      await deleteRoomRoutine(client, routine);
      return routine;
    },
    onSuccess: async (deleted, _routine, isCurrent) => {
      if (!isCurrent()) return;
      await invalidateRoutineQueries(queryClient, tenantId, deleted.room_id);
      if (!isCurrent()) return;
      const canOpen = () =>
        roomsByIdRef.current.has(deleted.room_id) && isCurrent();
      showToast({
        ...(canOpen()
          ? {
              durationMs: 8000,
              action: {
                label: t(cleanupMessages.view),
                onClick: () => {
                  if (!canOpen()) return;
                  void navigate(
                    `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(deleted.room_id)}/chat`,
                  );
                },
              },
            }
          : {}),
        message: t(cleanupMessages.removed, {
          name: routineDisplayName(deleted, t(m.untitledAutomation)),
        }),
        tone: "neutral",
      });
    },
    onError: (cause, routine, isCurrent) => {
      if (!isCurrent?.()) return;
      void invalidateRoutineQueries(queryClient, tenantId, routine.room_id);
      showToast({
        message:
          cause instanceof Error && cause.message
            ? cause.message
            : t(rm.deleteFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, routine) => {
      releaseRowLock(deletingIdsRef, setDeletingIds, routine.id);
    },
  });

  function handleToggle(target: TeamHubRoutine, nextEnabled = !target.enabled) {
    if (isRoutineTargetArchived(roomsByIdRef.current.get(target.room_id))) {
      return;
    }
    if (deletingIdsRef.current.has(target.id)) return;
    if (!acquireRowLock(togglingIdsRef, setTogglingIds, target.id)) return;
    toggleMutation.mutate({ enabled: nextEnabled, routine: target });
  }

  function handleRunNow(target: TeamHubScheduledRoutine) {
    if (isRoutineTargetArchived(roomsByIdRef.current.get(target.room_id))) {
      return;
    }
    if (deletingIdsRef.current.has(target.id)) return;
    if (!acquireRowLock(runningIdsRef, setRunningIds, target.id)) return;
    runNowMutation.mutate(target);
  }

  function handleDelete(target: TeamHubScheduledRoutine) {
    if (isRoutineTargetArchived(roomsByIdRef.current.get(target.room_id))) {
      return;
    }
    if (
      runningIdsRef.current.has(target.id) ||
      togglingIdsRef.current.has(target.id)
    ) {
      return;
    }
    if (!acquireRowLock(deletingIdsRef, setDeletingIds, target.id)) return;
    deleteMutation.mutate(target);
  }

  const statusTabs: ReadonlyArray<{
    readonly count: number;
    readonly id: RoutineFilterStatus;
    readonly label: string;
  }> = [
    { count: stats.total, id: "all", label: t(m.filterAll) },
    { count: stats.active, id: "active", label: t(m.filterActive) },
    { count: stats.paused, id: "paused", label: t(m.filterPaused) },
    { count: stats.eventWait, id: "event_wait", label: t(m.filterEventWait) },
    { count: stats.listeners, id: "listener", label: t(m.filterListeners) },
    { count: stats.done, id: "done", label: t(m.filterDone) },
  ];

  const handleResetFilters = () => {
    setSearchQuery("");
    setStatusFilter("all");
    setRoomFilter("all");
  };

  const sectionTabs: readonly SegmentedTab<AutomationsSectionTab>[] = useMemo(
    () => [
      { id: "automations", label: t(m.sectionAutomations) },
      { id: "webhooks", label: t(m.sectionWebhooks) },
      { id: "look-around", label: t(m.sectionLookAround) },
    ],
    [t],
  );

  const renderRow = (routine: TeamHubRoutine, showRoomBadge: boolean) => {
    const rawContext = resolveRoutineRoomContext(
      routine,
      roomsById,
      agentsByActorId,
    );
    const context = {
      ...rawContext,
      roomName:
        roomLabelsById.get(rawContext.roomId) ??
        roomLabelFor(rawContext.room, rawContext.roomId, t),
      wakeTargetName: rawContext.wakeTargetName
        ? agentDisplayName(rawContext.wakeTargetName, t)
        : undefined,
    };
    return (
      <RoutineListRow
        actionTarget={targets.get(routine.id)}
        client={client}
        context={context}
        deleting={deletingIds.has(routine.id)}
        key={routine.id}
        nowMs={nowMs}
        onDelete={handleDelete}
        onEdit={(target) => {
          if (isRoutineTargetArchived(roomsById.get(target.room_id))) return;
          setDialogState({ kind: "edit", routine: target });
        }}
        onOpenHistory={setHistoryRoutine}
        onRunNow={handleRunNow}
        onToggle={(target) => handleToggle(target)}
        quotaWait={quotaTasks.get(routine.id) ?? null}
        routine={routine}
        running={runningIds.has(routine.id)}
        showRoomBadge={showRoomBadge}
        tenantId={tenantId}
        toggling={togglingIds.has(routine.id)}
      />
    );
  };

  return (
    <main
      className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto bg-background [scrollbar-gutter:stable]"
      data-testid="global-routines-page"
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 px-4 py-5 sm:px-8 sm:py-7">
        {/* Keep the multi-row header (title, stats pills, actions, subtitle) in
            the page flow rather than DesktopBarTitle so Electron's 44px frame
            bar never clips the subtitle or crowds the window controls. */}
        <header
          className="flex flex-col gap-2"
          data-testid="routines-page-header"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <h1 className="order-1 text-2xl font-medium tracking-tight text-foreground">
              {t(m.title)}
            </h1>

            {!routinesQuery.isPending && !routinesQuery.isError ? (
              <div
                className="order-3 flex basis-full flex-wrap items-center gap-1.5 text-xs tabular-nums text-muted-foreground sm:order-2 sm:basis-auto"
                data-testid="routines-summary-stats"
              >
                <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-0.5 text-foreground">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-(--app-status-success-text)"
                  />
                  <span>{t(m.statActive, { count: stats.active })}</span>
                </span>
                {stats.paused > 0 ? (
                  <span className="inline-flex items-center rounded-full border border-border bg-card px-2.5 py-0.5">
                    {t(m.statPaused, { count: stats.paused })}
                  </span>
                ) : null}
                {stats.watching > 0 ? (
                  <span className="inline-flex items-center rounded-full border border-border bg-card px-2.5 py-0.5">
                    {t(m.statWatching, {
                      count: stats.watching,
                    })}
                  </span>
                ) : null}
              </div>
            ) : null}

            <div className="order-2 flex min-w-0 flex-wrap items-center gap-2 sm:order-3 sm:ml-auto">
              <Button
                aria-label={t(m.refreshRoutines)}
                disabled={routinesQuery.isFetching}
                onClick={() => void routinesQuery.refetch()}
                size="compactIcon"
                title={t(m.refreshRoutines)}
                tone="secondary"
                type="button"
              >
                <Icon
                  className={cn(
                    routinesQuery.isFetching && "motion-safe:animate-spin",
                  )}
                  icon={RefreshIcon}
                  size={14}
                />
              </Button>
              {teachTask ? (
                <Button
                  data-testid="teach-task-automations-entry"
                  onClick={() => teachTask.openStudio({ entry: "automations" })}
                  size="default"
                  title={t(teachTaskEntryMessages.automationsEntryTooltip)}
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={MagicWand01Icon} size={14} />
                  <span>{t(teachTaskEntryMessages.actionLabel)}</span>
                </Button>
              ) : null}
              <Button
                data-testid="global-new-routine-button"
                disabled={
                  creationRooms.length === 0 &&
                  ineligibleRooms.length === 0 &&
                  !roomsQuery.isPending
                }
                onClick={() => setDialogState({ kind: "pick-target" })}
                size="default"
                tone="primary"
                type="button"
              >
                <Icon icon={PlusSignIcon} size={14} />
                <span>{t(m.newRoutine)}</span>
              </Button>
            </div>
          </div>

          <p className="text-xs leading-5 text-muted-foreground">
            {t(m.subtitle)}
          </p>
        </header>
        <div data-testid="automations-section-tabs">
          <SegmentedTabs
            items={sectionTabs}
            label={t(m.sectionTabsLabel)}
            layout="responsive"
            onChange={setSectionTab}
            value={sectionTab}
          />
        </div>

        {sectionTab === "webhooks" ? (
          <Suspense fallback={<RoutinesTabCalmSkeleton layout="list" />}>
            <LazyAutomationsWebhooksTab tenantId={tenantId} />
          </Suspense>
        ) : sectionTab === "look-around" ? (
          <Suspense fallback={<RoutinesTabCalmSkeleton layout="grid" />}>
            <LazyAutomationsLookAroundTab
              agents={agents}
              rooms={rooms}
              tenantId={tenantId}
            />
          </Suspense>
        ) : (
          <>
            {/* Command-palette-style filter bar */}
            {!routinesQuery.isError ? (
              <section
                aria-label={t(a11y.filterToolbarLabel)}
                className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-card p-3 shadow-town-sm"
              >
                <div className="flex min-w-0 flex-col gap-2.5 lg:flex-row lg:items-center">
                  <RoutineSearchField
                    ariaLabel={t(m.searchAriaLabel)}
                    clearLabel={t(m.clearSearch)}
                    containerClassName="flex-1 bg-background focus-within:bg-card"
                    dataTestId="routines-search-input"
                    inputRef={searchInputRef}
                    onChange={setSearchQuery}
                    onKeyDown={(event) => {
                      if (
                        event.nativeEvent.isComposing ||
                        event.keyCode === 229
                      ) {
                        return;
                      }
                      if (event.key === "Escape" && searchQuery) {
                        event.preventDefault();
                        setSearchQuery("");
                      }
                    }}
                    placeholder={t(m.searchPlaceholder)}
                    role="searchbox"
                    shortcutHint="/"
                    value={searchQuery}
                  />

                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 lg:justify-end">
                    <Select
                      aria-label={t(m.filterTargetLabel)}
                      className="h-9 w-full min-w-0 max-w-full rounded-lg border border-border bg-background text-xs font-normal sm:w-auto sm:min-w-44 sm:max-w-64"
                      onValueChange={setRoomFilter}
                      value={effectiveRoomFilter}
                    >
                      <SelectItem value="all">
                        {t(m.filterAllTargets)}
                      </SelectItem>
                      {filterRoomOptions.map((option) => (
                        <SelectItem key={option.id} value={option.id}>
                          {option.label} ({option.count})
                        </SelectItem>
                      ))}
                    </Select>

                    <div
                      aria-label={t(m.viewModeLabel)}
                      className="inline-flex h-9 items-center rounded-lg border border-border bg-app-surface-soft p-0.5"
                      role="group"
                    >
                      <button
                        aria-pressed={viewMode === "grouped"}
                        className={cn(
                          "inline-flex h-full items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          viewMode === "grouped"
                            ? "bg-card text-foreground shadow-town-sm"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        data-testid="routines-view-grouped"
                        onClick={() => setViewMode("grouped")}
                        type="button"
                      >
                        <Icon icon={Layers01Icon} size={13} />
                        <span>{t(m.viewGrouped)}</span>
                      </button>
                      <button
                        aria-pressed={viewMode === "upcoming"}
                        className={cn(
                          "inline-flex h-full items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          viewMode === "upcoming"
                            ? "bg-card text-foreground shadow-town-sm"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        data-testid="routines-view-upcoming"
                        onClick={() => setViewMode("upcoming")}
                        type="button"
                      >
                        <Icon icon={ListViewIcon} size={13} />
                        <span>{t(m.viewUpcoming)}</span>
                      </button>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
                  <div
                    aria-label={t(m.filterStatusLabel)}
                    className="flex flex-wrap items-center gap-1"
                    role="group"
                  >
                    {statusTabs.map((tab) => {
                      const selected = statusFilter === tab.id;
                      return (
                        <button
                          aria-pressed={selected}
                          className={cn(
                            "inline-flex h-7 items-center gap-1.5 rounded-md border border-transparent px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            selected
                              ? "bg-primary text-primary-foreground"
                              : "text-muted-foreground hover:bg-accent hover:text-foreground",
                          )}
                          data-testid={`routines-filter-${tab.id}`}
                          key={tab.id}
                          onClick={() => setStatusFilter(tab.id)}
                          type="button"
                        >
                          <span>{tab.label}</span>
                          {tab.count > 0 || tab.id === "all" ? (
                            <span
                              className={cn(
                                "tabular-nums text-[11px]",
                                selected
                                  ? "text-primary-foreground/80"
                                  : "text-muted-foreground/80",
                              )}
                            >
                              {tab.count}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>

                  {hasActiveFilters ? (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <span className="tabular-nums">
                        {t(m.resultsShown, {
                          count: routines.length,
                          shown: filteredRoutines.length,
                          total: routines.length,
                        })}
                      </span>
                      <button
                        className="rounded-md px-1.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={handleResetFilters}
                        type="button"
                      >
                        {t(m.resetFilters)}
                      </button>
                    </div>
                  ) : null}
                </div>
              </section>
            ) : null}

            {/* Content states */}
            {routinesQuery.isPending ? (
              <RoutinesCalmSkeleton label={t(m.loadingRoutines)} />
            ) : routinesQuery.isError ? (
              <div
                className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card px-6 py-12 text-center shadow-town-sm"
                role="alert"
              >
                <p className="text-sm font-medium text-destructive">
                  {routinesQuery.error instanceof Error &&
                  routinesQuery.error.message
                    ? routinesQuery.error.message
                    : t(m.loadFailed)}
                </p>
                <Button
                  onClick={() => void routinesQuery.refetch()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(commonMessages.retry)}
                </Button>
              </div>
            ) : routines.length === 0 ? (
              <div
                className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card px-6 py-14 text-center shadow-town-sm"
                data-testid="routines-empty-state"
              >
                <span className="flex size-10 items-center justify-center rounded-xl border border-border bg-app-surface-soft text-muted-foreground">
                  <Icon icon={Clock01Icon} size={18} />
                </span>
                <div className="max-w-sm space-y-1">
                  <h2 className="text-sm font-medium text-foreground">
                    {t(m.emptyTitle)}
                  </h2>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {t(m.emptyBody)}
                  </p>
                </div>
                {creationRooms.length > 0 || ineligibleRooms.length > 0 ? (
                  <Button
                    className="mt-1"
                    onClick={() => setDialogState({ kind: "pick-target" })}
                    size="default"
                    tone="primary"
                    type="button"
                  >
                    <Icon icon={PlusSignIcon} size={14} />
                    <span>{t(m.newRoutine)}</span>
                  </Button>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t(m.emptyNoRoomsHint)}
                  </p>
                )}
              </div>
            ) : filteredRoutines.length === 0 ? (
              <div
                className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card px-6 py-12 text-center shadow-town-sm"
                data-testid="routines-empty-filtered"
              >
                <span className="flex size-9 items-center justify-center rounded-xl border border-border bg-app-surface-soft text-muted-foreground">
                  <Icon icon={Search01Icon} size={16} />
                </span>
                <div className="max-w-sm space-y-1">
                  <h2 className="text-sm font-medium text-foreground">
                    {t(m.emptyFilteredTitle)}
                  </h2>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {t(m.emptyFilteredBody)}
                  </p>
                </div>
                <Button
                  onClick={handleResetFilters}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.resetFilters)}
                </Button>
              </div>
            ) : viewMode === "grouped" ? (
              <div
                className="flex flex-col gap-5"
                data-testid="routines-grouped-view"
              >
                {groupedRoutines.map((group) => (
                  <RoutineRoomGroupSection
                    group={group}
                    key={group.roomId}
                    onAddRoutine={
                      group.room && !group.isArchived
                        ? () =>
                            setDialogState({
                              kind: "create",
                              room: group.room!,
                            })
                        : undefined
                    }
                    renderRow={(routine) => renderRow(routine, false)}
                    tenantId={tenantId}
                  />
                ))}
              </div>
            ) : (
              <section
                aria-label={t(m.viewUpcoming)}
                className="overflow-hidden rounded-xl border border-border bg-card shadow-town-sm"
                data-testid="routines-upcoming-view"
              >
                <ul className="divide-y divide-border/70">
                  {upcomingRoutines.map((routine) => renderRow(routine, true))}
                </ul>
              </section>
            )}

            {/* On-demand Selected Page Region setup preview (collapsed by default
                so the real filter bar and automation list stay above the fold). */}
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 shadow-town-sm">
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <span
                    aria-hidden="true"
                    className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-app-surface-soft text-muted-foreground"
                  >
                    <Icon icon={Target02Icon} size={14} />
                  </span>
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">
                      {t(m.selectionWatchTitle)}
                    </p>
                    <p className="mt-0.5 text-2xs leading-4 text-muted-foreground">
                      {t(hubs.selectionWatchDisclosureHint)}
                    </p>
                  </div>
                </div>
                <Button
                  aria-controls={selectionWatchPanelId}
                  aria-expanded={selectionWatchOpen}
                  data-testid="selection-watch-disclosure-trigger"
                  onClick={() => setSelectionWatchOpen((open) => !open)}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon
                    icon={
                      selectionWatchOpen ? ArrowDown01Icon : ArrowRight01Icon
                    }
                    size={13}
                  />
                  <span>
                    {t(
                      selectionWatchOpen
                        ? hubs.selectionWatchDisclosureFold
                        : hubs.selectionWatchDisclosureOpen,
                    )}
                  </span>
                </Button>
              </div>
              {selectionWatchOpen ? (
                <div id={selectionWatchPanelId}>
                  <BrowserSelectionWatchPanel
                    onEnableScheduledAutomation={openSelectionWatchAutomation}
                  />
                </div>
              ) : null}
            </div>
          </>
        )}
      </div>

      {dialogState?.kind === "pick-target" ? (
        <CreateRoutineTargetDialog
          ineligibleRooms={ineligibleRooms}
          labelsById={roomLabelsById}
          onClose={() => setDialogState(null)}
          onSelect={(room) => setDialogState({ kind: "create", room })}
          rooms={creationRooms}
        />
      ) : null}

      {dialogState?.kind === "create" ? (
        <RoutineDialog
          client={client}
          key={`${dialogState.room.id}:create:${dialogState.teachPrefill?.skillTitle ?? dialogState.routinePrefill?.name ?? "new"}`}
          initialPrefill={
            dialogState.teachPrefill
              ? {
                  name: dialogState.teachPrefill.skillTitle,
                  instruction: dialogState.teachPrefill.instruction,
                  mode: dialogState.teachPrefill.recommendedMode,
                  banner: (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {t(teachTaskMessages.automationPrefillBanner, {
                          passes: dialogState.teachPrefill.passedDryRunCount,
                          title: dialogState.teachPrefill.skillTitle,
                        })}
                      </span>
                      <button
                        className="shrink-0 font-medium underline underline-offset-2 hover:text-foreground"
                        onClick={() => {
                          setDialogState(null);
                          setSectionTab("webhooks");
                        }}
                        type="button"
                      >
                        {t(teachTaskMessages.automationPrefillOpenWebhooks)}
                      </button>
                    </div>
                  ),
                }
              : dialogState.routinePrefill
          }
          mentionActorId={
            dialogState.teachPrefill?.targetAgentActorId ??
            (dialogState.room.kind === "direct"
              ? dialogState.room.direct_peer?.id
              : undefined)
          }
          mentionOptions={dialogMentionOptions}
          onClose={() => setDialogState(null)}
          onSaved={async () => {
            await invalidateRoutineQueries(
              queryClient,
              tenantId,
              dialogState.room.id,
            );
            setDialogState(null);
          }}
          roomContext={(() => {
            const label =
              roomLabelsById.get(dialogState.room.id) ??
              roomLabelFor(dialogState.room, dialogState.room.id, t);
            const avatarRoom = localizedAvatarRoom(dialogState.room, label);
            return (
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  {avatarRoom ? <RoutineRoomAvatar room={avatarRoom} /> : null}
                  <span className="truncate text-xs font-medium text-foreground">
                    {t(m.creatingInTarget, {
                      name: label,
                    })}
                  </span>
                </div>
                {creationRooms.length > 1 ? (
                  <button
                    className="shrink-0 rounded-md px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setDialogState({ kind: "pick-target" })}
                    type="button"
                  >
                    {t(m.changeTarget)}
                  </button>
                ) : null}
              </div>
            );
          })()}
          roomId={dialogState.room.id}
          tenantId={tenantId}
        />
      ) : null}

      {dialogState?.kind === "edit" ? (
        <RoutineDialog
          client={client}
          key={`${dialogState.routine.room_id}:${dialogState.routine.id}`}
          mentionOptions={dialogMentionOptions}
          onClose={() => setDialogState(null)}
          onSaved={async () => {
            await invalidateRoutineQueries(
              queryClient,
              tenantId,
              dialogState.routine.room_id,
            );
            setDialogState(null);
          }}
          roomContext={(() => {
            const targetRoom = roomsById.get(dialogState.routine.room_id);
            const label =
              roomLabelsById.get(dialogState.routine.room_id) ??
              roomLabelFor(targetRoom, dialogState.routine.room_id, t);
            const avatarRoom = localizedAvatarRoom(targetRoom, label);
            return (
              <div className="flex items-center gap-2">
                {avatarRoom ? <RoutineRoomAvatar room={avatarRoom} /> : null}
                <span className="truncate text-xs font-medium text-foreground">
                  {t(m.creatingInTarget, { name: label })}
                </span>
              </div>
            );
          })()}
          roomId={dialogState.routine.room_id}
          routine={dialogState.routine}
          tenantId={tenantId}
        />
      ) : null}

      {historyRoutine ? (
        <RoutineRunsDrawer
          client={client}
          onClose={() => setHistoryRoutine(null)}
          roomArchived={isRoutineTargetArchived(
            roomsById.get(historyRoutine.room_id),
          )}
          routine={historyRoutine}
          tenantId={tenantId}
        />
      ) : null}
    </main>
  );
}

function RoutineRoomGroupSection({
  group,
  onAddRoutine,
  renderRow,
  tenantId,
}: {
  readonly group: RoutineGroup;
  readonly onAddRoutine?: () => void;
  readonly renderRow: (routine: TeamHubRoutine) => ReactNode;
  readonly tenantId: string;
}) {
  const t = useT();
  const roomHref = `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(group.roomId)}/chat`;
  const safeGroupName = group.roomName.trim().replace(/\s+/gu, " ");
  const avatarRoom = localizedAvatarRoom(group.room, group.roomName);

  return (
    <section
      aria-label={safeGroupName || undefined}
      className="flex flex-col gap-2"
      data-testid={`routines-group-${group.roomId}`}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex min-w-0 max-w-full flex-1 items-center gap-2.5">
          {avatarRoom ? <RoutineRoomAvatar room={avatarRoom} /> : null}
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-0.5">
            <h2
              className="min-w-0 max-w-full truncate text-sm font-medium text-foreground"
              title={group.roomName}
            >
              {group.roomName}
            </h2>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {t(m.groupCount, { count: group.routines.length })}
            </span>
            {group.isArchived ? (
              <StatusPill tone="warning">{t(m.groupArchivedBadge)}</StatusPill>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {onAddRoutine ? (
            <button
              aria-label={
                safeGroupName
                  ? t(a11y.groupAddRoutineInTarget, { target: safeGroupName })
                  : undefined
              }
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-readonly=""
              onClick={onAddRoutine}
              type="button"
            >
              <Icon icon={PlusSignIcon} size={12} />
              <span>{t(m.groupAddRoutine)}</span>
            </button>
          ) : null}
          <Link
            aria-label={
              safeGroupName
                ? t(a11y.groupOpenRoomInTarget, { target: safeGroupName })
                : undefined
            }
            className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-voice-readonly=""
            to={roomHref}
          >
            <span>{t(m.groupOpenRoom)}</span>
            <Icon icon={ArrowUpRight01Icon} size={12} />
          </Link>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-town-sm">
        <ul className="divide-y divide-border/70">
          {group.routines.map((routine) => renderRow(routine))}
        </ul>
      </div>
    </section>
  );
}
