import {
  AlarmClockIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  LayoutGridIcon,
  ListFilterIcon,
  MoreHorizontalIcon,
  PlusSignIcon,
  RefreshIcon,
  Search01Icon,
  Settings01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type CSSProperties,
  type KeyboardEvent,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { agentLookAroundConfigQueryKey } from "@/features/look-around/agent-look-around-section";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActor,
  TeamHubActorRef,
  TeamHubNeedsYouDecisionItem,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import {
  transitionWorkItemRequest,
  tenantWorkItemTargetQueryKey,
  tenantWorkItemsDashboardQueryPrefix,
} from "@/features/work-items/work-item-queries";
import { dashboardPath } from "@/features/work-items/work-item-routes";
import { isManagedTaskRunning } from "@/features/work-items/work-item-transitions";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import {
  builtInAgentSummary,
  displayAgentInstructions,
} from "../../members/agent-instruction-text";
import { liveCenterLayoutMessages } from "../../action-center/live-center-layout.messages";
import { needsYouInboxQueryKey } from "../../action-center/needs-you-query-key";
import { useNeedsYouInbox } from "../../action-center/use-needs-you-inbox";
import {
  roomWorkItemsQueryKey,
  useRoomWorkItems,
} from "../../chat/use-room-work-items";
import { ActorAvatar } from "../../members/actor-avatar";
import { AgentStatusDot } from "../../members/agent-status";
import { RoomAvatar } from "../../members/room-avatar";
import {
  roomQueryOptions,
  roomRoutinesQueryKey,
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "../../room-queries";
import { roomActionsMessages } from "../../room-actions.messages";
import { roomSurfaceMessages } from "../../room-surface.messages";
import { AgentTaskAutomationsSection } from "./agent-task-automations-section";
import {
  AgentTaskItemDetail,
  AgentTaskStandaloneDecisionDetail,
} from "./agent-task-item-detail";
import {
  AGENT_SIDEBAR_GROUP_ORDER,
  type AgentSidebarEntry,
  type AgentSidebarFilterState,
  type AgentSidebarGroupId,
  type AgentSidebarSnoozePreset,
  type AgentSidebarStatusFilter,
  buildAgentSidebarGroups,
  classifyAgentSidebarGroup,
  computeAgentSidebarSnoozeUntil,
  DEFAULT_AGENT_SIDEBAR_FILTER,
  extractFirstLineSummary,
  formatCompactFutureTime,
  formatCompactRelativeTime,
  isAgentSidebarFilterActive,
} from "./agent-task-sidebar-model";
import { agentTaskSidebarArchivedMessages as am } from "./agent-task-sidebar-archived.messages";
import { agentTaskSidebarMessages as m } from "./agent-task-sidebar.messages";
import { AgentTaskStatusIcon } from "./agent-task-status-icon";
import { AgentTaskUpNextSection } from "./agent-task-up-next-section";

const WorkItemCreateDialog = lazy(() =>
  import("@/features/work-items/work-item-create-dialog").then((module) => ({
    default: module.WorkItemCreateDialog,
  })),
);

const RELATIVE_TIME_TICK_MS = 30_000;
const INITIAL_CLOSED_LIMIT = 6;
const CLOSED_PAGE_STEP = 10;

const GROUP_LABEL_MESSAGES: Record<AgentSidebarGroupId, Message<string>> = {
  needs_you: m.groupNeedsYou,
  in_progress: m.groupInProgress,
  waiting: m.groupWaiting,
  planned: m.groupPlanned,
  closed: m.groupClosed,
};

const FILTER_STATUS_OPTIONS: readonly {
  id: AgentSidebarStatusFilter;
  label: Message<string>;
}[] = [
  { id: "all", label: m.filterAll },
  { id: "needs_you", label: m.groupNeedsYou },
  { id: "in_progress", label: m.groupInProgress },
  { id: "waiting", label: m.groupWaiting },
  { id: "planned", label: m.groupPlanned },
  { id: "closed", label: m.groupClosed },
];

export type AgentSettingsDestination =
  | "basic"
  | "connectors"
  | "look-around"
  | "memory"
  | "routines";

export interface AgentTaskSidebarPanelProps {
  agentActor?: TeamHubActor;
  currentActorId?: string;
  hidden?: boolean;
  isDirectRoom?: boolean;
  mentionOptions?: readonly TeamHubActorRef[];
  onOpenAgentSettings?: (tab?: AgentSettingsDestination) => void;
  onOpenRoomSettings?: () => void;
  roomArchived?: boolean;
  roomId: string;
  roomMembers?: readonly TeamHubActorRef[];
  roomName: string;
  tenantId: string;
}

/**
 * Orca Bot-inspired Agent Task Management Sidebar organically bound to Linger's
 * Work Items, Needs You Decisions, Routines, Agent Memory, and Look Around APIs.
 */
export function AgentTaskSidebarPanel({
  agentActor,
  currentActorId,
  hidden = false,
  isDirectRoom = Boolean(agentActor),
  mentionOptions = [],
  onOpenAgentSettings,
  onOpenRoomSettings,
  roomArchived = false,
  roomId,
  roomMembers = [],
  roomName,
  tenantId,
}: AgentTaskSidebarPanelProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [filter, setFilter] = useState<AgentSidebarFilterState>(
    DEFAULT_AGENT_SIDEBAR_FILTER,
  );
  const [filterOpen, setFilterOpen] = useState(false);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [selectedDecisionId, setSelectedDecisionId] = useState<string | null>(
    null,
  );
  const [collapsedGroups, setCollapsedGroups] = useState<
    ReadonlySet<AgentSidebarGroupId>
  >(() => new Set());
  const [closedLimit, setClosedLimit] = useState(INITIAL_CLOSED_LIMIT);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now);
  const [rowError, setRowError] = useState<string | null>(null);

  const filterPopoverRef = useRef<HTMLDivElement>(null);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const lastOpenedItemIdRef = useRef<string | null>(null);

  // Reset per-room view state when switching rooms.
  const [prevScopeKey, setPrevScopeKey] = useState(
    `${tenantId}:${roomId}:${agentActor?.id ?? ""}`,
  );
  const currentScopeKey = `${tenantId}:${roomId}:${agentActor?.id ?? ""}`;
  if (prevScopeKey !== currentScopeKey) {
    setPrevScopeKey(currentScopeKey);
    setSelectedItemId(null);
    setSelectedDecisionId(null);
    setFilter(DEFAULT_AGENT_SIDEBAR_FILTER);
    setClosedLimit(INITIAL_CLOSED_LIMIT);
    setCreateDialogOpen(false);
    setRowError(null);
  }

  // Clear open creation dialog state on transition into archived read-only mode
  // so restoring later never ghost-reopens a stale dialog.
  const [prevRoomArchived, setPrevRoomArchived] = useState(roomArchived);
  if (prevRoomArchived !== roomArchived) {
    setPrevRoomArchived(roomArchived);
    if (roomArchived) {
      setCreateDialogOpen(false);
    }
  }

  const roomQuery = useQuery({
    ...roomQueryOptions(client, tenantId, roomId),
    enabled: !hidden && roomArchived && Boolean(roomId),
    retry: false,
  });
  const assistantArchived = Boolean(
    roomArchived && roomQuery.data?.direct_peer_archived,
  );
  const directPeerDeleted = Boolean(
    roomArchived &&
    isDirectRoom &&
    roomQuery.data?.direct_peer_active === false &&
    !roomQuery.data?.direct_peer_archived,
  );

  const workItemsQuery = useRoomWorkItems({
    client,
    enabled: !hidden && Boolean(roomId),
    includeAssigned: true,
    roomId,
    tenantId,
  });

  const needsYouInbox = useNeedsYouInbox(tenantId, !hidden);

  const tenantAgentsQuery = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: !hidden && Boolean(agentActor),
  });
  const tenantAvailabilityQuery = useQuery({
    ...tenantAgentAvailabilityQueryOptions(client, tenantId),
    enabled: !hidden && Boolean(agentActor),
  });
  const lookAroundConfigQuery = useQuery({
    enabled: !hidden && !roomArchived && Boolean(agentActor?.id),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agents/{agentId}/look-around", {
          params: { path: { agentId: agentActor!.id, tenantId } },
        }),
      ),
    queryKey: agentLookAroundConfigQueryKey(tenantId, agentActor?.id ?? ""),
    retry: false,
  });
  const roomsQuery = useQuery({
    ...tenantRoomsQueryOptions(client, tenantId),
    enabled: createDialogOpen,
  });

  const agentRegistration = useMemo(
    () =>
      agentActor
        ? tenantAgentsQuery.data?.items.find(
            (reg) => reg.actor.id === agentActor.id,
          )
        : undefined,
    [agentActor, tenantAgentsQuery.data?.items],
  );
  const agentAvailability = useMemo(
    () =>
      agentActor
        ? tenantAvailabilityQuery.data?.items.find(
            (snap) => snap.actor_id === agentActor.id,
          )?.availability
        : undefined,
    [agentActor, tenantAvailabilityQuery.data?.items],
  );

  // Keep relative timestamps fresh while the sidebar is visible.
  useEffect(() => {
    if (hidden) return;
    const timer = window.setInterval(
      () => setNowMs(Date.now()),
      RELATIVE_TIME_TICK_MS,
    );
    return () => window.clearInterval(timer);
  }, [hidden]);

  // Dismiss filter popover on Escape or outside click.
  useEffect(() => {
    if (!filterOpen) return;
    const handleKeyDown = (event: KeyboardEvent | globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setFilterOpen(false);
        filterTriggerRef.current?.focus();
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        !filterPopoverRef.current?.contains(target) &&
        !filterTriggerRef.current?.contains(target)
      ) {
        setFilterOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [filterOpen]);

  const grouped = useMemo(
    () =>
      buildAgentSidebarGroups({
        agentActorId: agentActor?.id,
        filter,
        inbox: needsYouInbox.data,
        items: workItemsQuery.all,
        nowMs,
        roomId,
      }),
    [
      agentActor?.id,
      filter,
      needsYouInbox.data,
      nowMs,
      roomId,
      workItemsQuery.all,
    ],
  );

  const quickTransitionMutation = useMutation({
    mutationFn: (input: {
      item: TeamHubWorkItem;
      resolution?: NonNullable<TeamHubWorkItem["resolution"]>;
      state: TeamHubWorkItem["state"];
    }) =>
      transitionWorkItemRequest(client, input.item.id, {
        expectedVersion: input.item.version,
        resolution: input.resolution,
        state: input.state,
      }),
    onError: (err) => {
      setRowError(
        err instanceof Error && err.message ? err.message : t(m.mutationFailed),
      );
    },
    onSuccess: async (updated) => {
      setRowError(null);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: roomWorkItemsQueryKey(tenantId, roomId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantWorkItemsDashboardQueryPrefix(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantWorkItemTargetQueryKey(tenantId, updated.id),
        }),
        queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(tenantId),
        }),
      ]);
    },
  });

  const quickSnoozeMutation = useMutation({
    mutationFn: (input: {
      clear?: boolean;
      item: TeamHubWorkItem;
      preset?: AgentSidebarSnoozePreset;
    }) =>
      teamHubData(
        client.api.PATCH("/v0/work-items/{workItemId}", {
          body: input.clear
            ? { clear_snooze: true, expected_version: input.item.version }
            : {
                expected_version: input.item.version,
                snoozed_until: computeAgentSidebarSnoozeUntil(
                  input.preset ?? "later_today",
                ),
              },
          params: {
            header: {
              "Idempotency-Key": createTeamHubIdempotencyKey(),
            },
            path: { workItemId: input.item.id },
          },
        }),
      ),
    onError: (err) => {
      setRowError(
        err instanceof Error && err.message ? err.message : t(m.mutationFailed),
      );
    },
    onSuccess: async (updated) => {
      setRowError(null);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: roomWorkItemsQueryKey(tenantId, roomId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantWorkItemTargetQueryKey(tenantId, updated.id),
        }),
        queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(tenantId),
        }),
      ]);
    },
  });

  const triggerLookAroundMutation = useMutation({
    mutationFn: () =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
          {
            params: { path: { agentId: agentActor!.id, tenantId } },
          },
        ),
      ),
    onSuccess: async () => {
      if (!agentActor) return;
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: agentLookAroundConfigQueryKey(tenantId, agentActor.id),
        }),
        queryClient.invalidateQueries({
          queryKey: ["agent-look-around-suggestions", tenantId, agentActor.id],
        }),
      ]);
    },
  });

  const refreshAll = useCallback(async () => {
    setRowError(null);
    const tasks: Promise<unknown>[] = [
      workItemsQuery.refetch(),
      needsYouInbox.refresh(),
      queryClient.invalidateQueries({
        queryKey: roomRoutinesQueryKey(tenantId, roomId),
      }),
    ];
    if (agentActor?.id) {
      tasks.push(
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "agent-memory", agentActor.id],
        }),
        queryClient.invalidateQueries({
          queryKey: agentLookAroundConfigQueryKey(tenantId, agentActor.id),
        }),
        queryClient.invalidateQueries({
          queryKey: ["agent-look-around-suggestions", tenantId, agentActor.id],
        }),
      );
    }
    await Promise.all(tasks);
  }, [
    agentActor?.id,
    needsYouInbox,
    queryClient,
    roomId,
    tenantId,
    workItemsQuery,
  ]);

  const headerName = agentActor
    ? actorDisplayName(agentActor, t)
    : roomName || t(m.roomFallbackName);

  const headerSubtitle = useMemo(() => {
    if (roomArchived) return t(roomSurfaceMessages.roomArchived);
    const builtInSummary = builtInAgentSummary(
      agentRegistration?.instructions,
      t,
    );
    if (builtInSummary) return builtInSummary;
    const instructionsLine = extractFirstLineSummary(
      typeof agentRegistration?.instructions === "string"
        ? displayAgentInstructions(agentRegistration.instructions, t)
        : undefined,
    );
    if (instructionsLine) return instructionsLine;
    const firstNeedsYou = grouped.groups.needs_you[0]?.item.title;
    if (firstNeedsYou) return firstNeedsYou;
    const firstUnattached = grouped.unattachedDecisions[0]?.card.title;
    if (firstUnattached) return firstUnattached;
    const firstInProgress = grouped.groups.in_progress[0]?.item.title;
    if (firstInProgress) return firstInProgress;
    if (grouped.counts.waiting > 0) {
      return t(m.headerFocusWaiting, { count: grouped.counts.waiting });
    }
    if (agentAvailability?.label) return agentAvailability.label;
    return t(m.headerFocusIdle);
  }, [
    agentAvailability?.label,
    agentRegistration?.instructions,
    grouped.counts.waiting,
    grouped.groups.in_progress,
    grouped.groups.needs_you,
    grouped.unattachedDecisions,
    roomArchived,
    t,
  ]);

  const filterActive = isAgentSidebarFilterActive(filter);

  const selectedEntryIndex = selectedItemId
    ? grouped.all.findIndex((entry) => entry.id === selectedItemId)
    : -1;
  const fallbackSelectedItem =
    selectedEntryIndex < 0 && selectedItemId
      ? workItemsQuery.all.find((wi) => wi?.id === selectedItemId)
      : undefined;
  const selectedEntry: AgentSidebarEntry | undefined =
    selectedEntryIndex >= 0
      ? grouped.all[selectedEntryIndex]
      : fallbackSelectedItem
        ? {
            decisions: [],
            group: classifyAgentSidebarGroup(fallbackSelectedItem, false),
            id: fallbackSelectedItem.id,
            item: fallbackSelectedItem,
            snoozed: false,
            snoozedUntil: null,
          }
        : undefined;

  const selectedStandaloneDecision = selectedDecisionId
    ? grouped.unattachedDecisions.find(
        (decision) => decision.decision_id === selectedDecisionId,
      )
    : undefined;

  const handleOpenItem = useCallback((itemId: string) => {
    lastOpenedItemIdRef.current = itemId;
    setSelectedDecisionId(null);
    setSelectedItemId(itemId);
  }, []);

  const handleBackToList = useCallback(() => {
    setSelectedItemId(null);
    setSelectedDecisionId(null);
    const restoreId = lastOpenedItemIdRef.current;
    if (restoreId) {
      requestAnimationFrame(() => {
        rowRefs.current.get(restoreId)?.focus();
      });
    }
  }, []);

  const handleStepItem = useCallback(
    (delta: -1 | 1) => {
      if (selectedEntryIndex < 0) return;
      const next = grouped.all[selectedEntryIndex + delta];
      if (!next) return;
      lastOpenedItemIdRef.current = next.id;
      setSelectedItemId(next.id);
    },
    [grouped.all, selectedEntryIndex],
  );

  // Build flat keyboard-navigable order for visible work item rows.
  const visibleRowOrder = useMemo(() => {
    const ids: string[] = [];
    for (const groupId of AGENT_SIDEBAR_GROUP_ORDER) {
      if (collapsedGroups.has(groupId)) continue;
      const entries = grouped.groups[groupId];
      const shown =
        groupId === "closed" ? entries.slice(0, closedLimit) : entries;
      for (const entry of shown) {
        ids.push(entry.id);
      }
    }
    return ids;
  }, [closedLimit, collapsedGroups, grouped.groups]);

  const handleRowKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, itemId: string) => {
      if (isImeComposition(event)) return;
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const idx = visibleRowOrder.indexOf(itemId);
      if (idx < 0) return;
      const targetIdx =
        event.key === "ArrowDown"
          ? Math.min(visibleRowOrder.length - 1, idx + 1)
          : Math.max(0, idx - 1);
      const targetId = visibleRowOrder[targetIdx];
      if (targetId && targetId !== itemId) {
        event.preventDefault();
        rowRefs.current.get(targetId)?.focus();
      }
    },
    [visibleRowOrder],
  );

  const toggleGroupCollapsed = useCallback((groupId: AgentSidebarGroupId) => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  const moreMenuItems: ActionMenuItem[] = [
    {
      disabled: roomArchived,
      icon: <Icon icon={PlusSignIcon} size={14} />,
      label: t(m.newWorkItem),
      onSelect: () => {
        if (!roomArchived) setCreateDialogOpen(true);
      },
    },
    {
      icon: <Icon icon={RefreshIcon} size={14} />,
      label: t(m.refresh),
      onSelect: () => void refreshAll(),
    },
    {
      icon: <Icon icon={LayoutGridIcon} size={14} />,
      label: t(m.openWorkItemsBoard),
      onSelect: () => void navigate(dashboardPath(tenantId)),
      separatorBefore: true,
    },
    ...(!roomArchived && agentActor && lookAroundConfigQuery.data?.enabled
      ? [
          {
            disabled: triggerLookAroundMutation.isPending,
            icon: <Icon icon={SparklesIcon} size={14} />,
            label: t(m.triggerLookAround),
            onSelect: () => triggerLookAroundMutation.mutate(),
          },
        ]
      : []),
  ];

  const hasAnyItems =
    workItemsQuery.all.filter(
      (item): item is TeamHubWorkItem =>
        Boolean(item && typeof item === "object") && !item.archived_at,
    ).length > 0 || grouped.unattachedDecisions.length > 0;
  const hasVisibleMatches =
    grouped.all.length > 0 || grouped.unattachedDecisions.length > 0;
  const hasActiveWork =
    grouped.groups.needs_you.length > 0 ||
    grouped.unattachedDecisions.length > 0 ||
    grouped.groups.in_progress.length > 0;

  return (
    <div
      aria-label={t(m.panelLabel)}
      className={
        hidden
          ? "hidden"
          : "flex h-full min-h-0 flex-col bg-sidebar text-foreground"
      }
      data-testid="agent-task-sidebar-panel"
      hidden={hidden || undefined}
      inert={hidden || undefined}
    >
      {selectedEntry ? (
        <AgentTaskItemDetail
          currentActorId={currentActorId}
          entry={selectedEntry}
          index={selectedEntryIndex}
          nowMs={nowMs}
          onBack={handleBackToList}
          onOpenItem={handleOpenItem}
          onStep={handleStepItem}
          roomId={roomId}
          tenantId={tenantId}
          total={grouped.all.length}
        />
      ) : selectedStandaloneDecision ? (
        <AgentTaskStandaloneDecisionDetail
          agentName={headerName}
          currentActorId={currentActorId}
          decision={selectedStandaloneDecision}
          onBack={handleBackToList}
          tenantId={tenantId}
        />
      ) : (
        <div
          className="workspace-scrollbar relative flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-3 py-3 outline-none"
          data-testid="agent-task-sidebar-list"
        >
          {/* Compact Bot / Agent Header */}
          <header className="relative flex items-center gap-2.5 px-1">
            <div className="relative shrink-0">
              {agentActor ? (
                <>
                  <ActorAvatar
                    actorId={agentActor.id}
                    kind="agent"
                    name={headerName}
                    showTitle={false}
                    size="sm"
                  />
                  {agentAvailability &&
                  !assistantArchived &&
                  !directPeerDeleted ? (
                    <AgentStatusDot
                      availability={agentAvailability}
                      className="absolute -right-0.5 -bottom-0.5"
                    />
                  ) : null}
                </>
              ) : (
                <RoomAvatar members={[...roomMembers]} size="header" />
              )}
            </div>

            <div className="min-w-0 flex-1">
              <h2
                className="truncate text-sm leading-5 font-semibold text-foreground"
                title={headerName}
              >
                {headerName}
              </h2>
              <p
                className="truncate text-xs leading-4 text-muted-foreground"
                title={headerSubtitle}
              >
                {headerSubtitle}
              </p>
            </div>

            {/* Right-aligned compact icon toolbar: Filter, Settings, More */}
            <div className="flex shrink-0 items-center gap-0.5">
              <div className="relative">
                <button
                  aria-expanded={filterOpen}
                  aria-haspopup="dialog"
                  aria-label={t(
                    filterActive ? m.filterActiveLabel : m.filterItems,
                  )}
                  className={cn(
                    "relative flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    (filterOpen || filterActive) && "bg-accent text-foreground",
                  )}
                  data-testid="agent-task-filter-button"
                  onClick={() => setFilterOpen((open) => !open)}
                  ref={filterTriggerRef}
                  title={t(m.filterItems)}
                  type="button"
                >
                  <Icon icon={ListFilterIcon} size={15} />
                  {filterActive ? (
                    <span
                      aria-hidden="true"
                      className="absolute top-1 right-1 size-1.5 rounded-full bg-foreground"
                    />
                  ) : null}
                </button>

                {filterOpen ? (
                  <div
                    aria-label={t(m.filterItems)}
                    className="absolute top-full right-0 z-30 mt-1.5 w-64 rounded-xl border border-border bg-popover p-2.5 shadow-lg"
                    data-testid="agent-task-filter-popover"
                    ref={filterPopoverRef}
                    role="dialog"
                  >
                    <div className="relative mb-2">
                      <span className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground">
                        <Icon icon={Search01Icon} size={13} />
                      </span>
                      <input
                        aria-label={t(m.filterSearchLabel)}
                        className="h-8 w-full rounded-md border border-border bg-background pr-7 pl-7 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        onChange={(event) =>
                          setFilter((current) => ({
                            ...current,
                            query: event.target.value,
                          }))
                        }
                        placeholder={t(m.filterSearchPlaceholder)}
                        type="text"
                        value={filter.query}
                      />
                      {filter.query ? (
                        <button
                          aria-label={t(m.filterClearAll)}
                          className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                          onClick={() =>
                            setFilter((current) => ({ ...current, query: "" }))
                          }
                          type="button"
                        >
                          <Icon icon={Cancel01Icon} size={12} />
                        </button>
                      ) : null}
                    </div>

                    <p className="mb-1 px-1 text-[11px] font-medium text-muted-foreground">
                      {t(m.filterStatusHeading)}
                    </p>
                    <div className="flex flex-col gap-0.5">
                      {FILTER_STATUS_OPTIONS.map((option) => {
                        const selected = filter.status === option.id;
                        const count =
                          option.id === "all"
                            ? AGENT_SIDEBAR_GROUP_ORDER.reduce(
                                (sum, groupId) => sum + grouped.counts[groupId],
                                0,
                              )
                            : grouped.counts[option.id];
                        return (
                          <button
                            aria-pressed={selected}
                            className={cn(
                              "flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors hover:bg-accent",
                              selected
                                ? "bg-accent font-medium text-foreground"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                            key={option.id}
                            onClick={() =>
                              setFilter((current) => ({
                                ...current,
                                status: option.id,
                              }))
                            }
                            type="button"
                          >
                            <span className="flex items-center gap-2">
                              {option.id !== "all" ? (
                                <AgentTaskStatusIcon group={option.id} />
                              ) : (
                                <span
                                  aria-hidden="true"
                                  className="inline-block size-3"
                                />
                              )}
                              <span>{t(option.label)}</span>
                            </span>
                            <span className="text-[11px] tabular-nums text-muted-foreground">
                              {count}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="my-2 border-t border-border/70" />

                    <button
                      aria-checked={filter.showSnoozed}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      onClick={() =>
                        setFilter((current) => ({
                          ...current,
                          showSnoozed: !current.showSnoozed,
                        }))
                      }
                      role="switch"
                      type="button"
                    >
                      <span>{t(m.filterShowSnoozed)}</span>
                      <span
                        aria-hidden="true"
                        className={cn(
                          "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors",
                          filter.showSnoozed
                            ? "bg-foreground/85"
                            : "bg-muted-foreground/30",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-block size-3 rounded-full bg-background shadow-xs transition-transform",
                            filter.showSnoozed
                              ? "translate-x-3.5"
                              : "translate-x-0.5",
                          )}
                        />
                      </span>
                    </button>

                    {filterActive ? (
                      <button
                        className="mt-2 flex h-7 w-full items-center justify-center rounded-md border border-border text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        onClick={() => setFilter(DEFAULT_AGENT_SIDEBAR_FILTER)}
                        type="button"
                      >
                        {t(m.filterClearAll)}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {onOpenAgentSettings || onOpenRoomSettings ? (
                <button
                  aria-label={t(agentActor ? m.agentSettings : m.roomSettings)}
                  className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  data-testid="agent-task-settings-button"
                  onClick={() => {
                    if (agentActor && onOpenAgentSettings) {
                      onOpenAgentSettings("basic");
                    } else {
                      onOpenRoomSettings?.();
                    }
                  }}
                  title={t(agentActor ? m.agentSettings : m.roomSettings)}
                  type="button"
                >
                  <Icon icon={Settings01Icon} size={15} />
                </button>
              ) : null}

              <ActionMenu
                buttonClassName="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                items={moreMenuItems}
                label={t(m.moreActions)}
                placement="bottom-end"
                trigger={<Icon icon={MoreHorizontalIcon} size={15} />}
              />
            </div>
          </header>

          {/* Active filter chips */}
          {filterActive ? (
            <div className="flex flex-wrap items-center gap-1 px-1">
              {filter.status !== "all" ? (
                <FilterChip
                  label={t(GROUP_LABEL_MESSAGES[filter.status])}
                  onRemove={() =>
                    setFilter((current) => ({ ...current, status: "all" }))
                  }
                />
              ) : null}
              {!filter.showSnoozed ? (
                <FilterChip
                  label={t(m.filterShowSnoozed)}
                  onRemove={() =>
                    setFilter((current) => ({ ...current, showSnoozed: true }))
                  }
                />
              ) : null}
              {filter.query.trim() ? (
                <FilterChip
                  label={`"${filter.query.trim()}"`}
                  onRemove={() =>
                    setFilter((current) => ({ ...current, query: "" }))
                  }
                />
              ) : null}
            </div>
          ) : null}

          {rowError ? (
            <p className="px-2 text-xs text-[var(--app-danger)]" role="alert">
              {rowError}
            </p>
          ) : null}

          {/* Grouped High-Density Work Item List */}
          {workItemsQuery.isError ? (
            <div
              className="flex flex-col items-start gap-2 px-2 py-4 text-xs text-muted-foreground"
              role="alert"
            >
              <p className="text-[var(--app-danger)]">{t(m.loadFailed)}</p>
              <button
                className="rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
                onClick={() => void workItemsQuery.refetch()}
                type="button"
              >
                {t(commonMessages.retry)}
              </button>
            </div>
          ) : workItemsQuery.isPending && !hasAnyItems ? (
            <div className="flex flex-col gap-2 px-2 py-2" role="status">
              <div className="h-4 w-24 motion-safe:animate-pulse rounded bg-muted" />
              <div className="h-6 w-full motion-safe:animate-pulse rounded bg-muted/70" />
              <div className="h-6 w-5/6 motion-safe:animate-pulse rounded bg-muted/70" />
              <div className="h-6 w-4/5 motion-safe:animate-pulse rounded bg-muted/70" />
            </div>
          ) : !hasAnyItems ? (
            <div
              className="flex flex-col gap-1 px-2 py-3 text-left text-xs text-muted-foreground"
              data-testid="agent-work-items-empty-state"
            >
              <p className="text-[13px] font-medium text-foreground">
                {t(roomArchived ? am.emptyArchivedTitle : m.emptyNoItemsTitle)}
              </p>
              <p className="leading-4">
                {roomArchived
                  ? assistantArchived
                    ? t(am.emptyArchivedAssistantBody, { name: headerName })
                    : isDirectRoom
                      ? t(am.emptyArchivedConversationBody)
                      : t(am.emptyArchivedRoomBody)
                  : isDirectRoom
                    ? t(m.emptyNoItemsBody, { name: headerName })
                    : t(roomActionsMessages.roomWorkIdle)}
              </p>
            </div>
          ) : !hasVisibleMatches ? (
            <div className="flex flex-col items-start gap-2 px-2 py-3 text-xs text-muted-foreground">
              <p>
                {t(
                  filter.status === "needs_you"
                    ? m.emptyNeedsYouFiltered
                    : m.emptyFiltered,
                )}
              </p>
              <button
                className="rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
                onClick={() => setFilter(DEFAULT_AGENT_SIDEBAR_FILTER)}
                type="button"
              >
                {t(m.filterClearAll)}
              </button>
            </div>
          ) : (
            <div
              className="flex flex-col gap-2.5"
              style={
                {
                  "--agent-item-number-chars": grouped.maxNumberChars,
                } as CSSProperties
              }
            >
              {!filterActive && !hasActiveWork ? (
                <p
                  className="-mb-1 px-2 text-xs text-muted-foreground"
                  role="status"
                >
                  {t(m.emptyAllClear)}
                </p>
              ) : null}

              {AGENT_SIDEBAR_GROUP_ORDER.map((groupId) => {
                const entries = grouped.groups[groupId];
                const standalone =
                  groupId === "needs_you" ? grouped.unattachedDecisions : [];
                const totalInGroup = entries.length + standalone.length;
                if (totalInGroup === 0) return null;

                const isCollapsed = collapsedGroups.has(groupId);
                const visibleEntries =
                  groupId === "closed"
                    ? entries.slice(0, closedLimit)
                    : entries;
                const remainingClosed =
                  groupId === "closed"
                    ? Math.max(0, entries.length - closedLimit)
                    : 0;

                return (
                  <section
                    aria-label={t(GROUP_LABEL_MESSAGES[groupId])}
                    className="flex flex-col gap-0.5"
                    data-group={groupId}
                    data-testid={`agent-task-group-${groupId}`}
                    key={groupId}
                  >
                    <button
                      aria-expanded={!isCollapsed}
                      className="group/section flex h-7 min-w-0 items-center gap-1.5 rounded-sm px-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      onClick={() => toggleGroupCollapsed(groupId)}
                      type="button"
                    >
                      <span>{t(GROUP_LABEL_MESSAGES[groupId])}</span>
                      {groupId === "needs_you" || isCollapsed ? (
                        <span className="text-[11px] tabular-nums text-muted-foreground/80">
                          {totalInGroup}
                        </span>
                      ) : null}
                      <Icon
                        className="size-3 shrink-0 opacity-0 transition-opacity group-hover/section:opacity-100"
                        icon={isCollapsed ? ArrowRight01Icon : ArrowDown01Icon}
                        size={12}
                      />
                    </button>

                    {!isCollapsed ? (
                      <div className="flex flex-col" role="list">
                        {standalone.map((decision) => (
                          <StandaloneDecisionRow
                            decision={decision}
                            key={`decision:${decision.decision_id}`}
                            locale={locale}
                            nowMs={nowMs}
                            onOpen={() => {
                              setSelectedItemId(null);
                              setSelectedDecisionId(decision.decision_id);
                            }}
                          />
                        ))}
                        {visibleEntries.map((entry) => (
                          <WorkItemSidebarRow
                            entry={entry}
                            key={entry.id}
                            locale={locale}
                            nowMs={nowMs}
                            onClose={() =>
                              quickTransitionMutation.mutate({
                                item: entry.item,
                                resolution: "not_planned",
                                state: "resolved",
                              })
                            }
                            onDone={() =>
                              quickTransitionMutation.mutate({
                                item: entry.item,
                                resolution: "completed",
                                state: "resolved",
                              })
                            }
                            onKeyDown={(event) =>
                              handleRowKeyDown(event, entry.id)
                            }
                            onOpen={() => handleOpenItem(entry.id)}
                            onSnooze={(preset, clear) =>
                              quickSnoozeMutation.mutate({
                                clear,
                                item: entry.item,
                                preset,
                              })
                            }
                            registerRef={(node) => {
                              rowRefs.current.set(entry.id, node);
                            }}
                          />
                        ))}

                        {remainingClosed > 0 ? (
                          <button
                            className="flex h-7 w-full items-center rounded-sm pr-2 pl-8 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                            onClick={() =>
                              setClosedLimit(
                                (current) => current + CLOSED_PAGE_STEP,
                              )
                            }
                            type="button"
                          >
                            {t(m.showMoreClosed, { count: remainingClosed })}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </section>
                );
              })}
            </div>
          )}

          {/* Bottom Automations section (Tidy memory + Routines & Waits) */}
          <AgentTaskAutomationsSection
            agentActorId={agentActor?.id}
            agentName={headerName}
            assistantArchived={assistantArchived}
            isDirectRoom={isDirectRoom}
            mentionOptions={mentionOptions}
            nowMs={nowMs}
            onOpenMemory={
              agentActor && onOpenAgentSettings
                ? () => onOpenAgentSettings("memory")
                : undefined
            }
            roomArchived={roomArchived}
            roomId={roomId}
            tenantId={tenantId}
          />

          {/* Bottom Up Next (Look Around suggestions) section */}
          {agentActor && !roomArchived ? (
            <AgentTaskUpNextSection
              agentActorId={agentActor.id}
              onPromoted={handleOpenItem}
              tenantId={tenantId}
            />
          ) : null}
        </div>
      )}

      {createDialogOpen && !roomArchived ? (
        <Suspense fallback={null}>
          <WorkItemCreateDialog
            assigneeActorIds={agentActor ? [agentActor.id] : undefined}
            initial={{ description: "", originRoomId: roomId, title: "" }}
            onClose={() => setCreateDialogOpen(false)}
            onCreated={(created) => {
              handleOpenItem(created.id);
            }}
            rooms={roomsQuery.data?.items ?? []}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function FilterChip({
  label,
  onRemove,
}: {
  label: string;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  return (
    <span className="inline-flex h-6 max-w-full items-center gap-1 rounded-md border border-border bg-card pr-0.5 pl-2 text-xs text-foreground">
      <span className="min-w-0 truncate">{label}</span>
      <button
        aria-label={t(m.filterRemove, { name: label })}
        className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        data-voice-risk="never"
        onClick={onRemove}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={11} />
      </button>
    </span>
  );
}

function WorkItemSidebarRow({
  entry,
  locale,
  nowMs,
  onClose,
  onDone,
  onKeyDown,
  onOpen,
  onSnooze,
  registerRef,
}: {
  entry: AgentSidebarEntry;
  locale: string;
  nowMs: number;
  onClose: () => void;
  onDone: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  onOpen: () => void;
  onSnooze: (preset?: AgentSidebarSnoozePreset, clear?: boolean) => void;
  registerRef: (node: HTMLButtonElement | null) => void;
}) {
  const { t } = useTranslation();
  const { group, item, snoozed, snoozedUntil } = entry;
  const isClosed = group === "closed";
  const isRunningTask = isManagedTaskRunning(item);
  const relativeTime = formatCompactRelativeTime(
    item.updated_at,
    nowMs,
    locale,
  );
  const showDot =
    !snoozed &&
    (group === "needs_you" ||
      group === "in_progress" ||
      (group === "closed" &&
        Date.now() - Date.parse(item.updated_at) < 3_600_000));

  const rowTooltip =
    group === "waiting" && item.wait_reason
      ? `${item.title} — ${t(m.rowWaitingOn, { reason: item.wait_reason })}`
      : group === "needs_you"
        ? `${item.title} — ${t(m.rowNeedsDecision)}`
        : item.title;

  const actionLabel = (action: string) =>
    t(liveCenterLayoutMessages.rowAction, {
      action,
      target: `#${item.number} · ${item.title}`,
    });
  // Both actions resolve a work item. Neither dismisses the sidebar.
  const resolutionTitles = {
    completed: t(m.rowActionDone),
    notPlanned: t(m.rowActionClose),
  };

  const snoozeItems: ActionMenuItem[] = [
    {
      label: t(m.snoozeLaterToday),
      onSelect: () => onSnooze("later_today"),
    },
    {
      label: t(m.snoozeTomorrow),
      onSelect: () => onSnooze("tomorrow"),
    },
    {
      label: t(m.snoozeNextWeek),
      onSelect: () => onSnooze("next_week"),
    },
    ...(snoozed
      ? [
          {
            label: t(m.snoozeClear),
            onSelect: () => onSnooze(undefined, true),
            separatorBefore: true,
          },
        ]
      : []),
  ];

  return (
    <div
      className="group/item relative flex min-w-0 items-center gap-2 rounded-sm px-2 py-1 transition-colors hover:bg-accent focus-within:bg-accent has-[[aria-expanded=true]]:bg-accent"
      data-item-number={item.number}
      data-testid={`agent-task-row-${item.id}`}
      role="listitem"
    >
      <span className="flex h-5 w-4 shrink-0 items-center justify-center">
        <AgentTaskStatusIcon
          group={group}
          muted={snoozed}
          resolution={item.resolution}
        />
      </span>

      <button
        aria-label={t(m.openItem, { number: item.number, title: item.title })}
        className="flex min-w-0 flex-1 cursor-pointer items-center text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        data-voice-readonly=""
        onClick={onOpen}
        onKeyDown={onKeyDown}
        ref={registerRef}
        title={rowTooltip}
        type="button"
      >
        <span className="min-w-[calc(var(--agent-item-number-chars,3)*1ch+0.375rem)] shrink-0 pr-1.5 text-[13px] leading-5 tabular-nums text-muted-foreground">
          #{item.number}
        </span>

        <span
          className={cn(
            "min-w-0 flex-1 truncate text-[13px] leading-5",
            isClosed || snoozed ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {item.title}
        </span>

        <span
          className={cn(
            "ml-2 flex shrink-0 items-center gap-1.5",
            !isClosed &&
              "group-hover/item:invisible group-focus-within/item:invisible group-has-[[aria-expanded=true]]/item:invisible",
          )}
        >
          {showDot ? (
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-foreground/85"
            />
          ) : null}
          {snoozed && snoozedUntil ? (
            <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
              {t(m.rowSnoozedUntil, {
                when: formatCompactFutureTime(snoozedUntil, nowMs, locale),
              })}
            </span>
          ) : relativeTime ? (
            <span className="text-xs tabular-nums text-muted-foreground">
              {relativeTime}
            </span>
          ) : null}
        </span>
      </button>

      {!isClosed ? (
        <span className="pointer-events-none absolute inset-y-0 right-0 z-10 flex items-center rounded-r-sm bg-[linear-gradient(to_right,transparent,hsl(var(--town-accent))_18px)] pr-1 pl-6 opacity-0 transition-opacity duration-150 motion-reduce:transition-none group-hover/item:pointer-events-auto group-hover/item:opacity-100 group-focus-within/item:pointer-events-auto group-focus-within/item:opacity-100 group-has-[[aria-expanded=true]]/item:pointer-events-auto group-has-[[aria-expanded=true]]/item:opacity-100">
          <span className="inline-flex items-center gap-0.5 rounded-md bg-popover p-px shadow-sm ring-1 ring-border">
            {!isRunningTask ? (
              <button
                aria-label={actionLabel(resolutionTitles.completed)}
                className="flex size-6 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:bg-secondary focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                data-voice-risk="never"
                onClick={onDone}
                title={resolutionTitles.completed}
                type="button"
              >
                <Icon icon={CheckmarkCircle02Icon} size={13} />
              </button>
            ) : null}
            <ActionMenu
              buttonClassName="flex size-6 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:bg-secondary focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              data-voice-readonly=""
              items={snoozeItems}
              label={actionLabel(t(m.rowActionSnooze))}
              placement="bottom-end"
              trigger={<Icon icon={AlarmClockIcon} size={13} />}
            />
            {!isRunningTask ? (
              <button
                aria-label={actionLabel(resolutionTitles.notPlanned)}
                className="flex size-6 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:bg-secondary focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                data-voice-risk="never"
                onClick={onClose}
                title={resolutionTitles.notPlanned}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={13} />
              </button>
            ) : null}
          </span>
        </span>
      ) : null}
    </div>
  );
}

function StandaloneDecisionRow({
  decision,
  locale,
  nowMs,
  onOpen,
}: {
  decision: TeamHubNeedsYouDecisionItem;
  locale: string;
  nowMs: number;
  onOpen: () => void;
}) {
  const relativeTime = formatCompactRelativeTime(
    decision.created_at,
    nowMs,
    locale,
  );
  return (
    <div
      className="group/item relative flex min-w-0 items-center gap-2 rounded-sm px-2 py-1 transition-colors hover:bg-accent has-[:focus-visible]:bg-accent"
      data-testid={`agent-decision-row-${decision.decision_id}`}
      role="listitem"
    >
      <span className="flex h-5 w-4 shrink-0 items-center justify-center">
        <AgentTaskStatusIcon group="needs_you" muted={decision.snoozed} />
      </span>
      <button
        className="flex min-w-0 flex-1 cursor-pointer items-center text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onClick={onOpen}
        title={decision.card.title}
        type="button"
      >
        <span className="min-w-0 flex-1 truncate text-[13px] leading-5 text-foreground">
          {decision.card.title}
        </span>
        <span className="ml-2 flex shrink-0 items-center gap-1.5">
          {!decision.snoozed ? (
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-foreground/85"
            />
          ) : null}
          {relativeTime ? (
            <span className="text-xs tabular-nums text-muted-foreground">
              {relativeTime}
            </span>
          ) : null}
        </span>
      </button>
    </div>
  );
}
