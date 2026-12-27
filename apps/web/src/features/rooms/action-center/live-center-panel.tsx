import {
  Cancel01Icon,
  LayoutGridIcon,
  ListFilterIcon,
  MoreHorizontalIcon,
  Note01Icon,
  PlusSignIcon,
  Pulse01Icon,
  RefreshIcon,
  Search01Icon,
  Shield01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  QueryClient,
  QueryClientContext,
  useQuery,
} from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { createPath, useLocation, useNavigate } from "react-router";

import type { ActionHomeItem } from "@/features/action-home/types";
import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { useExperimentalFeature } from "@/features/labs/use-labs";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouHerdrTerminalItem,
  TeamHubNeedsYouTrackingItem,
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubTenantAgent,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { dashboardPath } from "@/features/work-items/work-item-routes";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { tenantRoutinesQueryOptions } from "../../routines/routines-queries";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import {
  tenantAgentsQueryOptions,
  tenantRoutinesQueryKey,
} from "../room-queries";
import { openFailedRunActivityTab } from "../runtime-status/open-failed-run-activity-tab";
import {
  AGENT_SIDEBAR_GROUP_ORDER,
  type AgentSidebarGroupId,
} from "../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import { createSourceJumpState } from "../source-jump";
import * as panelTabs from "../task-sidebar/panel-tab-store";
import { PANEL_COLLECTION_TAB_TITLES } from "../task-sidebar/panel-tab-types";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import { useWorkingClock } from "../working-duration";
import {
  ACTION_CENTER_COMPLETED_TTL_MS,
  type RecentlyCompletedTask,
} from "../working-now";
import { ActionCenterFailureDistribution } from "./action-center-failure-distribution";
import type { ActionCenterTab } from "./action-center-summary";
import { actionCenterMessages as m } from "./action-center.messages";
import { HandoffBriefPanel } from "./handoff-brief-panel";
import { handoffBriefMessages as hm } from "./handoff-brief.messages";
import {
  LiveCenterAutomationsSection,
  selectLiveCenterAutomations,
} from "./live-center-automations";
import {
  LIVE_CENTER_DESKTOP_HEADER_CLASS,
  LIVE_CENTER_SIDEBAR_SHELL_CLASS,
} from "./live-center-boundary";
import {
  FILTER_KIND_OPTIONS,
  LiveCenterEmptyState,
  LiveCenterErrorState,
  LiveCenterFilterPopover,
  LiveCenterLoadingSkeleton,
  LiveCenterRecentlyCompletedSection,
  LiveCenterTabBar,
  type LiveCenterTabItem,
} from "./live-center-controls";
import {
  GROUP_LABEL_MESSAGES,
  LiveCenterInProgressGroup,
  LiveCenterNeedsYouGroup,
  LiveCenterSnoozedExtrasGroup,
  LiveCenterWorkGroup,
} from "./live-center-feed-groups";
import { liveCenterLayoutMessages as lm } from "./live-center-layout.messages";
import {
  buildLiveCenterModel,
  DEFAULT_LIVE_CENTER_FILTER,
  isLiveCenterFilterActive,
  type LiveCenterFilterState,
  type LiveCenterView,
  liveCenterWorkItemsQueryKey,
  liveCenterWorkItemsQueryOptions,
  resolveLiveCenterTargetForTab,
} from "./live-center-model";
import { LiveCenterNetworkStrip } from "./live-center-network-strip";
import { LiveCenterScheduleView } from "./live-center-panel-schedule";
import {
  resolveAllTabCount,
  resolveLiveCenterHeaderVisibility,
} from "./live-center-row-meta";
import {
  LiveCenterFilterChip,
  LiveCenterWorkItemRow,
  roomMessageHref,
} from "./live-center-rows";
import {
  LIVE_CENTER_TOOLBAR_ICON_BTN,
  sidebarMessages as tm,
  useDesktopComputer,
} from "./live-center-ui";
import {
  buildLiveCenterUnreadsModel,
  captureOptimisticRoomReadWatermark,
  clearRetainedReadNotification,
  clearRetainedReadNotificationForRoom,
  reconcileOptimisticRoomReads,
  selectUnreadNotificationItem,
  type OptimisticRoomReadWatermark,
  type RetainedReadNotification,
  type UnreadNotificationItem,
} from "./live-center-unreads";
import { liveCenterUnreadsMessages as um } from "./live-center-unreads.messages";
import { LiveCenterUnreadsView } from "./live-center-unreads-view";
import {
  LiveCenterUpNextSection,
  MAX_COMPACT_SUGGESTIONS,
  useLiveCenterUpNextData,
} from "./live-center-up-next";
import { useActivityPopoverDraftLookup } from "./popover-lingerx/activity-popover-drafts";
import {
  type ActivityPopoverTarget,
  activityPopoverTargetKey,
  type PopoverSuggestionTarget,
} from "./popover-lingerx/activity-popover-types";
import { useLiveCenterActions } from "./use-live-center-actions";
import { useNeedsYouInbox } from "./use-needs-you-inbox";
import { useRecentlyCompletedTasks } from "./use-recently-completed-tasks";

const LazyHerdrCoreComputerDialog = lazy(() =>
  import("@/features/herdr-core/herdr-core-computer-drawer").then((module) => ({
    default: module.HerdrCoreComputerDialog,
  })),
);
const LazyLiveCenterCheckupStrip = lazy(() =>
  import("@/features/local-models/health-checkup/checkup-global-surfaces").then(
    (module) => ({
      default: module.LiveCenterCheckupStrip,
    }),
  ),
);
const LazyLiveCenterActionHomeStrip = lazy(() =>
  import("@/features/action-home/action-home-hosts").then((module) => ({
    default: module.LiveCenterActionHomeStrip,
  })),
);

const LazyWorkItemCreateDialog = lazy(() =>
  import("@/features/work-items/work-item-create-dialog").then((module) => ({
    default: module.WorkItemCreateDialog,
  })),
);

const LazyLiveCenterLivePanelsDock = lazy(() =>
  import("@/features/pinned-widgets/live-center-live-panels-dock").then(
    (module) => ({
      default: module.LiveCenterLivePanelsDock,
    }),
  ),
);

const LazyActivityPopoverHost = lazy(
  () => import("./popover-lingerx/activity-popover-host"),
);

const EMPTY_RUNNING_TASKS: readonly TenantRunningTask[] = [];
const EMPTY_WORK_ITEMS: readonly TeamHubWorkItem[] = [];
const EMPTY_AGENTS: readonly TeamHubTenantAgent[] = [];
const EMPTY_ATTENTION_ENTRIES = [] as const;
const EMPTY_OPTIMISTIC_READ_WATERMARKS: ReadonlyMap<
  string,
  OptimisticRoomReadWatermark
> = new Map();
const RELATIVE_TIME_TICK_MS = 30_000;
const INITIAL_CLOSED_LIMIT = 6;
const CLOSED_PAGE_STEP = 10;

const detachedQueryClient = new QueryClient({
  defaultOptions: { queries: { enabled: false, retry: false } },
});

export interface ActionCenterTabRequest {
  seq: number;
  tab?: ActionCenterTab;
}

export interface LiveCenterPanelProps {
  accountId?: string;
  activeRoomId?: string;
  closeButtonRef?: RefObject<HTMLButtonElement | null>;
  currentActorId?: string;
  failedRoomIds: readonly string[];
  failedRoomsByRoomId?: ReadonlyMap<string, TenantFailedRoomRun>;
  initialTab?: ActionCenterTab;
  mode?: "sidebar" | "overlay";
  onClose?: () => void;
  onCollapse?: () => void;
  onNavigate?: () => void;
  onTaskCanceled?: (taskId: string) => void;
  onTaskCancelFailed?: (taskId: string) => void;
  recentlyCompletedTasks?: readonly RecentlyCompletedTask[];
  rooms: readonly TeamHubRoomListItem[];
  runningRoomIds: readonly string[];
  runningTasks?: readonly TenantRunningTask[];
  tabRequest?: ActionCenterTabRequest;
  tenantId: string;
  titleId?: string;
}

/**
 * Orca Bot Activity-aligned cross-agent Live Center sidebar panel.
 * Mounts directly inside the left secondary sidebar (keeping middle chat and
 * right sidebar completely intact) or inside the Simple Mode overlay drawer.
 */
export function LiveCenterPanel({
  accountId,
  activeRoomId,
  closeButtonRef,
  currentActorId,
  failedRoomIds,
  failedRoomsByRoomId,
  initialTab,
  mode = "sidebar",
  onClose,
  onCollapse,
  onNavigate,
  onTaskCanceled,
  onTaskCancelFailed,
  recentlyCompletedTasks,
  rooms,
  runningRoomIds,
  runningTasks = EMPTY_RUNNING_TASKS,
  tabRequest,
  tenantId,
  titleId: externalTitleId,
}: LiveCenterPanelProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const location = useLocation();
  const navigate = useNavigate();
  const generatedTitleId = useId();
  const titleId = externalTitleId ?? generatedTitleId;
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  const desktopComputer = useDesktopComputer();
  const canFetch = Boolean(
    runtime &&
    queryClient &&
    typeof runtime.client.api?.GET === "function" &&
    tenantId,
  );

  const requestedSeq = tabRequest?.seq ?? 0;
  const requestedTab = tabRequest?.tab ?? initialTab;
  const initialTarget = resolveLiveCenterTargetForTab(requestedTab);
  const isEveryday = Boolean(useInterfaceMode()?.simple);
  const pinnedCardsEnabled = useExperimentalFeature("tear-off-pinned-cards");

  const [rawView, setView] = useState<LiveCenterView>(initialTarget.view);
  const view: LiveCenterView =
    isEveryday && (rawView === "unreads" || rawView === "schedule")
      ? "all"
      : rawView;
  const [filter, setFilter] = useState<LiveCenterFilterState>(
    initialTarget.filter,
  );
  const [appliedSeq, setAppliedSeq] = useState(requestedSeq);
  const [appliedTenantId, setAppliedTenantId] = useState(tenantId);
  const [filterOpen, setFilterOpen] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [selectedTarget, setSelectedTarget] =
    useState<ActivityPopoverTarget | null>(null);
  const [retainedReadState, setRetainedReadState] = useState<{
    readonly notification: RetainedReadNotification | null;
    readonly tenantId: string;
  }>(() => ({ notification: null, tenantId }));
  const retainedReadNotification =
    retainedReadState.tenantId === tenantId
      ? retainedReadState.notification
      : null;
  const [selectedUnreadState, setSelectedUnreadState] = useState<{
    readonly id: string | null;
    readonly tenantId: string;
  }>(() => ({ id: null, tenantId }));
  const selectedUnreadId =
    selectedUnreadState.tenantId === tenantId ? selectedUnreadState.id : null;
  const [optimisticReadState, setOptimisticReadState] = useState<{
    readonly tenantId: string;
    readonly watermarks: ReadonlyMap<string, OptimisticRoomReadWatermark>;
  }>(() => ({ tenantId, watermarks: EMPTY_OPTIMISTIC_READ_WATERMARKS }));
  const optimisticReadWatermarks =
    optimisticReadState.tenantId === tenantId
      ? optimisticReadState.watermarks
      : EMPTY_OPTIMISTIC_READ_WATERMARKS;
  const [collapsedGroups, setCollapsedGroups] = useState<
    ReadonlySet<AgentSidebarGroupId>
  >(() => new Set<AgentSidebarGroupId>(["closed"]));
  const [closedLimit, setClosedLimit] = useState(INITIAL_CLOSED_LIMIT);
  const [completedExpanded, setCompletedExpanded] = useState(true);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [activeTerminal, setActiveTerminal] =
    useState<TeamHubNeedsYouHerdrTerminalItem | null>(null);
  const [hasActionHomeContent, setHasActionHomeContent] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now);

  const panelRef = useRef<HTMLElement>(null);
  const filterPopoverRef = useRef<HTMLDivElement>(null);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const lastOpenedItemIdRef = useRef<string | null>(null);
  const hasPopoverDraft = useActivityPopoverDraftLookup();

  if (tenantId !== appliedTenantId) {
    setAppliedTenantId(tenantId);
    setSelectedTarget(null);
    setRetainedReadState({
      notification: clearRetainedReadNotification(),
      tenantId,
    });
    setSelectedUnreadState({ id: null, tenantId });
    setOptimisticReadState({
      tenantId,
      watermarks: EMPTY_OPTIMISTIC_READ_WATERMARKS,
    });
  }

  if (requestedSeq !== appliedSeq) {
    const next = resolveLiveCenterTargetForTab(requestedTab);
    setAppliedSeq(requestedSeq);
    setView(next.view);
    setFilter(next.filter);
    setSelectedTarget(null);
    setRetainedReadState({
      notification: clearRetainedReadNotification(),
      tenantId,
    });
    setSelectedUnreadState({ id: null, tenantId });
  }

  useEffect(() => {
    const timer = window.setInterval(
      () => setNowMs(Date.now()),
      RELATIVE_TIME_TICK_MS,
    );
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!filterOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposition(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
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
    window.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [filterOpen]);

  const workItemsQuery = useQuery(
    {
      enabled: canFetch,
      queryFn: async (context): Promise<TeamHubWorkItem[]> => {
        if (!canFetch || !runtime) return [];
        const options = liveCenterWorkItemsQueryOptions(
          runtime.client,
          tenantId,
        );
        return typeof options.queryFn === "function"
          ? await options.queryFn(context)
          : [];
      },
      queryKey: liveCenterWorkItemsQueryKey(tenantId),
      refetchInterval: 30_000,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: true,
      retry: false,
      staleTime: 10_000,
    },
    queryClient ?? detachedQueryClient,
  );

  const agentsQuery = useQuery(
    {
      enabled: canFetch,
      queryFn: async (context) => {
        if (!canFetch || !runtime) {
          return {
            items: [] as TeamHubTenantAgent[],
            page: { has_more: false },
          };
        }
        const options = tenantAgentsQueryOptions(runtime.client, tenantId);
        return typeof options.queryFn === "function"
          ? await options.queryFn(context)
          : {
              items: [] as TeamHubTenantAgent[],
              page: { has_more: false },
            };
      },
      queryKey: ["teamhub", tenantId, "agents"] as const,
      retry: false,
      staleTime: 60_000,
    },
    queryClient ?? detachedQueryClient,
  );

  const routinesQuery = useQuery(
    {
      ...(canFetch && runtime
        ? tenantRoutinesQueryOptions(runtime.client, tenantId)
        : {
            queryFn: async () => ({
              items: [] as TeamHubRoutine[],
              page: { has_more: false },
            }),
            queryKey: tenantRoutinesQueryKey(tenantId),
          }),
      enabled: canFetch,
      retry: false,
      staleTime: 30_000,
    },
    queryClient ?? detachedQueryClient,
  );

  const inbox = useNeedsYouInbox(tenantId, true);

  const localCompleted = useRecentlyCompletedTasks({
    enabled: recentlyCompletedTasks === undefined,
    runningTasks,
    tenantId,
    ttlMs: ACTION_CENTER_COMPLETED_TTL_MS,
  });
  const effectiveRecentlyCompleted =
    recentlyCompletedTasks ?? localCompleted.items;

  const actions = useLiveCenterActions({
    canFetch,
    inbox,
    markIgnoredTask: localCompleted.markIgnoredTask,
    onTaskCanceled,
    onTaskCancelFailed,
    queryClient,
    refetchWorkItems: workItemsQuery.refetch,
    runtime,
    tenantId,
    unignoreTask: localCompleted.unignoreTask,
  });

  const clockTrackedIds = useMemo(
    () => [
      ...runningRoomIds,
      ...runningTasks.map((task) => task.task_id),
      ...effectiveRecentlyCompleted.map((task) => `done:${task.taskId}`),
    ],
    [effectiveRecentlyCompleted, runningRoomIds, runningTasks],
  );
  const workingClock = useWorkingClock(clockTrackedIds);

  const roomsById = useMemo(
    () => new Map(rooms.map((room) => [room.id, room] as const)),
    [rooms],
  );

  const effectiveFailedRoomsByRoomId = useMemo(() => {
    if (!failedRoomsByRoomId || actions.dismissedRunIds.size === 0) {
      return failedRoomsByRoomId;
    }
    const next = new Map<string, TenantFailedRoomRun>();
    for (const [roomId, failedRun] of failedRoomsByRoomId) {
      if (!actions.dismissedRunIds.has(failedRun.run_id)) {
        next.set(roomId, failedRun);
      }
    }
    return next;
  }, [actions.dismissedRunIds, failedRoomsByRoomId]);

  const effectiveFailedRoomIds = useMemo(() => {
    if (actions.dismissedRunIds.size === 0 || !failedRoomsByRoomId) {
      return failedRoomIds;
    }
    return failedRoomIds.filter((roomId) => {
      const failedRun = failedRoomsByRoomId.get(roomId);
      return !failedRun || !actions.dismissedRunIds.has(failedRun.run_id);
    });
  }, [actions.dismissedRunIds, failedRoomIds, failedRoomsByRoomId]);

  const model = useMemo(
    () =>
      buildLiveCenterModel({
        agents: agentsQuery.data?.items ?? EMPTY_AGENTS,
        failedRoomIds: effectiveFailedRoomIds,
        failedRoomsByRoomId: effectiveFailedRoomsByRoomId,
        filter,
        inbox: inbox.data,
        nowMs,
        rooms,
        runningRoomIds,
        runningTasks,
        workItems: workItemsQuery.data ?? EMPTY_WORK_ITEMS,
      }),
    [
      agentsQuery.data?.items,
      effectiveFailedRoomIds,
      effectiveFailedRoomsByRoomId,
      filter,
      inbox.data,
      nowMs,
      rooms,
      runningRoomIds,
      runningTasks,
      workItemsQuery.data,
    ],
  );

  const filterActive = isLiveCenterFilterActive(filter);
  const activeOptimisticReadWatermarks = useMemo(
    () => reconcileOptimisticRoomReads(optimisticReadWatermarks, rooms),
    [optimisticReadWatermarks, rooms],
  );
  useEffect(() => {
    if (activeOptimisticReadWatermarks !== optimisticReadWatermarks) {
      setOptimisticReadState((current) =>
        current.tenantId === tenantId
          ? { tenantId, watermarks: activeOptimisticReadWatermarks }
          : current,
      );
    }
  }, [activeOptimisticReadWatermarks, optimisticReadWatermarks, tenantId]);
  const unreadsModel = useMemo(
    () =>
      buildLiveCenterUnreadsModel({
        model,
        optimisticReadWatermarks: activeOptimisticReadWatermarks,
        query: filter.query,
        retainedRead: view === "unreads" ? retainedReadNotification : null,
        rooms,
        tenantId,
      }),
    [
      activeOptimisticReadWatermarks,
      filter.query,
      model,
      retainedReadNotification,
      rooms,
      tenantId,
      view,
    ],
  );
  useEffect(() => {
    if (unreadsModel.retainedReadSuperseded && retainedReadNotification) {
      setRetainedReadState((current) =>
        current.tenantId === tenantId
          ? { notification: clearRetainedReadNotification(), tenantId }
          : current,
      );
    }
  }, [retainedReadNotification, tenantId, unreadsModel.retainedReadSuperseded]);
  const handleSelectView = useCallback(
    (nextView: LiveCenterView) => {
      setView(nextView);
      if (nextView !== "unreads") {
        setRetainedReadState({
          notification: clearRetainedReadNotification(),
          tenantId,
        });
        setSelectedUnreadState({ id: null, tenantId });
      }
    },
    [tenantId],
  );
  const handleRefreshFeed = useCallback(async () => {
    setRetainedReadState({
      notification: clearRetainedReadNotification(),
      tenantId,
    });
    setSelectedUnreadState({ id: null, tenantId });
    setOptimisticReadState({
      tenantId,
      watermarks: EMPTY_OPTIMISTIC_READ_WATERMARKS,
    });
    await actions.handleRefreshAll();
  }, [actions, tenantId]);
  const upNextAgentOptions = useMemo(() => {
    const registrationsById = new Map<string, TeamHubTenantAgent>();
    for (const registration of agentsQuery.data?.items ?? EMPTY_AGENTS) {
      if (registration?.actor?.id) {
        registrationsById.set(registration.actor.id, registration);
      }
    }
    return model.agentOptions.map((option) => {
      const ownerActorId = registrationsById.get(option.actorId)?.created_by
        ?.id;
      return {
        ...option,
        canManage: Boolean(
          currentActorId && ownerActorId && ownerActorId === currentActorId,
        ),
      };
    });
  }, [agentsQuery.data?.items, currentActorId, model.agentOptions]);
  const selectedAgentOption = filter.agentActorId
    ? model.agentOptions.find((agent) => agent.actorId === filter.agentActorId)
    : undefined;

  const selectedTargetKey = selectedTarget
    ? activityPopoverTargetKey(selectedTarget)
    : null;

  const handleSelectTarget = useCallback((next: ActivityPopoverTarget) => {
    if (next.kind === "work_item") {
      lastOpenedItemIdRef.current = next.workItemId;
    } else {
      lastOpenedItemIdRef.current = activityPopoverTargetKey(next);
    }
    setSelectedTarget(next);
  }, []);

  const handleOpenItem = useCallback(
    (workItemId: string) => {
      handleSelectTarget({ kind: "work_item", workItemId });
    },
    [handleSelectTarget],
  );

  const handleSelectUnreadItem = useCallback(
    (item: UnreadNotificationItem) => {
      const targetTenantId = tenantId;
      const transition = selectUnreadNotificationItem(
        retainedReadNotification,
        item,
      );
      setRetainedReadState({
        notification: transition.nextRetained,
        tenantId: targetTenantId,
      });
      setSelectedUnreadState({ id: item.id, tenantId: targetTenantId });
      if (item.popoverTarget && canFetch) {
        handleSelectTarget(item.popoverTarget);
      }
      if (transition.shouldMarkRead && item.room) {
        const roomToMark = item.room;
        const watermark =
          transition.nextRetained?.watermark ??
          captureOptimisticRoomReadWatermark(roomToMark);
        setOptimisticReadState((current) => {
          const base =
            current.tenantId === targetTenantId
              ? current.watermarks
              : EMPTY_OPTIMISTIC_READ_WATERMARKS;
          const next = new Map(base);
          next.set(roomToMark.id, watermark);
          return { tenantId: targetTenantId, watermarks: next };
        });
        if (runtime) {
          void actions.handleMarkRoomRead(roomToMark, {
            onFailed: () => {
              setOptimisticReadState((current) => {
                if (
                  current.tenantId !== targetTenantId ||
                  current.watermarks.get(roomToMark.id) !== watermark
                ) {
                  return current;
                }
                const next = new Map(current.watermarks);
                next.delete(roomToMark.id);
                return { tenantId: targetTenantId, watermarks: next };
              });
              setRetainedReadState((current) => {
                if (current.tenantId !== targetTenantId) return current;
                const nextNotification = clearRetainedReadNotificationForRoom(
                  current.notification,
                  roomToMark.id,
                  watermark,
                );
                return nextNotification === current.notification
                  ? current
                  : {
                      notification: nextNotification,
                      tenantId: targetTenantId,
                    };
              });
            },
          });
        }
      }
    },
    [
      actions,
      canFetch,
      handleSelectTarget,
      retainedReadNotification,
      runtime,
      tenantId,
    ],
  );

  const handleClosePopover = useCallback(
    (options?: { restoreFocus?: boolean }) => {
      setSelectedTarget(null);
      if (options?.restoreFocus === false) {
        return;
      }
      const restoreId = lastOpenedItemIdRef.current;
      if (restoreId) {
        requestAnimationFrame(() => {
          const node = rowRefs.current.get(restoreId);
          if (node?.isConnected) {
            node.focus();
          }
        });
      }
    },
    [],
  );

  const handleExplicitJump = useCallback(() => {
    setSelectedTarget(null);
    onNavigate?.();
    if (mode === "overlay" && !onNavigate) {
      onClose?.();
    }
  }, [mode, onClose, onNavigate]);

  const handleJumpToHref = useCallback(
    (href: string, external: boolean) => {
      handleExplicitJump();
      if (external) {
        window.open(href, "_blank", "noopener,noreferrer");
        return;
      }
      void navigate(href, {
        replace: createPath(location) === href,
        state: createSourceJumpState(),
      });
    },
    [handleExplicitJump, location, navigate],
  );

  const handleJumpToRoom = useCallback(
    (roomId: string, messageId?: string, threadRootId?: string) => {
      handleExplicitJump();
      const targetHref = roomMessageHref(
        tenantId,
        roomId,
        messageId,
        roomsById,
        threadRootId,
      );
      void navigate(targetHref, {
        replace: createPath(location) === targetHref,
        state: createSourceJumpState(),
      });
    },
    [handleExplicitJump, location, navigate, roomsById, tenantId],
  );

  const handleOpenHandoffResult = useCallback(
    (workItemId: string) => {
      handleSelectTarget({ kind: "work_item", workItemId });
    },
    [handleSelectTarget],
  );

  const handleOpenHandoffApproval = useCallback(
    (decisionId: string) => {
      handleSelectTarget({ decisionId, kind: "decision" });
    },
    [handleSelectTarget],
  );

  const handleOpenHandoffConversation = useCallback(
    (roomId: string) => {
      for (const entry of model.attentionEntries) {
        if (entry.room.id === roomId) {
          handleSelectTarget({ kind: "attention_room", roomId });
          return;
        }
        const matchedThread = entry.threads.find(
          (child) => child.room.id === roomId,
        );
        if (matchedThread) {
          handleSelectTarget({
            kind: "attention_room",
            roomId: entry.room.id,
            threadId: matchedThread.room.id,
          });
          return;
        }
      }
      for (const entry of model.activeRoomRuns) {
        if (entry.room.id === roomId) {
          handleSelectTarget({ kind: "active_room", roomId });
          return;
        }
        const matchedThread = entry.threads.find(
          (thread) => thread.id === roomId,
        );
        if (matchedThread) {
          handleSelectTarget({
            kind: "active_room",
            roomId: entry.room.id,
            threadId: matchedThread.id,
          });
          return;
        }
      }
      if (roomsById.has(roomId)) {
        handleSelectTarget({ kind: "active_room", roomId });
        return;
      }
      setHandoffOpen(false);
      handleJumpToRoom(roomId);
    },
    [
      handleJumpToRoom,
      handleSelectTarget,
      model.activeRoomRuns,
      model.attentionEntries,
      roomsById,
    ],
  );

  const handleActionHomeReviewItem = useCallback(
    (item: ActionHomeItem): boolean => {
      if (item.decision?.decision_id) {
        handleSelectTarget({
          decisionId: item.decision.decision_id,
          kind: "decision",
        });
        return true;
      }
      if (item.work_item?.work_item_id) {
        handleSelectTarget({
          kind: "work_item",
          workItemId: item.work_item.work_item_id,
        });
        return true;
      }
      if (item.tracking_item?.tracking_item_id) {
        const matched = [
          ...model.dueTrackingItems,
          ...model.snoozedTrackingItems,
        ].find((entry) => entry.id === item.tracking_item?.tracking_item_id);
        handleSelectTarget({
          item: matched,
          kind: "tracking",
          trackingItemId: item.tracking_item.tracking_item_id,
        });
        return true;
      }
      if (item.look_around) {
        const agentOption = upNextAgentOptions.find(
          (option) => option.actorId === item.look_around?.agent_actor_id,
        );
        handleSelectTarget({
          agentActorId: item.look_around.agent_actor_id,
          agentName: agentOption?.displayName ?? item.context_label ?? "",
          canManage: agentOption?.canManage !== false,
          id: item.look_around.suggestion_id,
          kind: "suggestion",
          summary: item.fact,
          title: item.fact,
        });
        return true;
      }
      return false;
    },
    [
      handleSelectTarget,
      model.dueTrackingItems,
      model.snoozedTrackingItems,
      upNextAgentOptions,
    ],
  );

  const handleOpenRoomTerminals = useCallback(
    (roomId: string) => {
      if (!accountId) return;
      panelTabs.openPanelTabAndReveal(
        { accountId, roomId, tenantId },
        {
          kind: "terminals",
          title: PANEL_COLLECTION_TAB_TITLES.terminals,
        },
      );
    },
    [accountId, tenantId],
  );

  const handleOpenFailedRunLogs = useCallback(
    (failedRun: TenantFailedRoomRun, targetHref?: string) => {
      if (accountId) {
        openFailedRunActivityTab({ accountId, failedRun, tenantId });
        panelTabs.requestRoomPanelOpen(accountId, tenantId, failedRun.room_id);
      }
      handleExplicitJump();
      if (targetHref) {
        void navigate(targetHref, {
          replace: createPath(location) === targetHref,
          state: createSourceJumpState(),
        });
      }
    },
    [accountId, handleExplicitJump, location, navigate, tenantId],
  );

  const toggleGroupCollapsed = useCallback((groupId: AgentSidebarGroupId) => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  const hasNeedsYouContent =
    model.unattachedDecisions.length > 0 ||
    model.groups.needs_you.length > 0 ||
    model.blockedTerminals.length > 0 ||
    model.dueTrackingItems.length > 0 ||
    model.attentionEntries.length > 0;
  const hasSnoozedExtras =
    (view === "all" || view === "needs-you" || filter.snoozedOnly) &&
    (model.snoozedDecisions.length > 0 ||
      model.snoozedTerminals.length > 0 ||
      model.snoozedTrackingItems.length > 0);
  const hasInProgressContent =
    model.runningTasks.length > 0 ||
    model.activeRoomRuns.length > 0 ||
    model.groups.in_progress.length > 0;
  const actionHomeActive = canFetch && !filterActive && hasActionHomeContent;

  const { hideInProgressHeader, hideNeedsYouHeader } =
    resolveLiveCenterHeaderVisibility({
      actionHomeActive,
      filterActive,
      hasInProgressContent,
      hasNeedsYouContent,
      hasPlannedContent: model.groups.planned.length > 0,
      hasRecentlyCompleted: effectiveRecentlyCompleted.length > 0,
      hasSnoozedExtras,
      hasWaitingContent: model.groups.waiting.length > 0,
      view,
    });

  const visibleRowOrder = useMemo(() => {
    const ids: string[] = [];
    for (const groupId of AGENT_SIDEBAR_GROUP_ORDER) {
      const effectiveCollapsed =
        (groupId === "closed" && filter.status === "closed") ||
        (groupId === "in_progress" && hideInProgressHeader) ||
        (groupId === "needs_you" && hideNeedsYouHeader)
          ? false
          : collapsedGroups.has(groupId);
      if (effectiveCollapsed) continue;
      const entries = model.groups[groupId];
      const shown =
        groupId === "closed" ? entries.slice(0, closedLimit) : entries;
      for (const entry of shown) {
        ids.push(entry.id);
      }
    }
    return ids;
  }, [
    closedLimit,
    collapsedGroups,
    filter.status,
    hideInProgressHeader,
    hideNeedsYouHeader,
    model.groups,
  ]);

  const handleRowKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, itemId: string) => {
      if (isImeComposition(event) || event.defaultPrevented || selectedTarget) {
        return;
      }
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
    [selectedTarget, visibleRowOrder],
  );

  const visibleAutomations = useMemo(
    () =>
      selectLiveCenterAutomations({
        agentActorId: filter.agentActorId,
        nowMs,
        query: filter.query,
        rooms,
        routines: routinesQuery.data?.items,
      }),
    [
      filter.agentActorId,
      filter.query,
      nowMs,
      rooms,
      routinesQuery.data?.items,
    ],
  );

  const upNextData = useLiveCenterUpNextData({
    agentActorId: filter.agentActorId,
    agentOptions:
      canFetch && (view === "all" || view === "schedule")
        ? upNextAgentOptions
        : [],
    query: filter.query,
    queryClient: queryClient ?? detachedQueryClient,
    tenantId,
  });

  const selectableTargets = useMemo<ActivityPopoverTarget[]>(() => {
    const ordered: ActivityPopoverTarget[] = [];
    const seen = new Set<string>();
    const push = (candidate: ActivityPopoverTarget) => {
      const key = activityPopoverTargetKey(candidate);
      if (seen.has(key)) return;
      seen.add(key);
      ordered.push(candidate);
    };
    const isCollapsed = (groupId: AgentSidebarGroupId): boolean => {
      if (groupId === "closed" && filter.status === "closed") return false;
      if (groupId === "in_progress" && hideInProgressHeader) return false;
      if (groupId === "needs_you" && hideNeedsYouHeader) return false;
      return collapsedGroups.has(groupId);
    };

    if (view === "unreads") {
      for (const item of unreadsModel.items) {
        if (item.popoverTarget) {
          push(item.popoverTarget);
        }
      }
      return ordered;
    }

    if (view === "schedule") {
      for (const entry of visibleAutomations) {
        push({
          kind: "routine",
          roomId: entry.roomId,
          routine: entry.routine,
          routineId: entry.routine.id,
        });
      }
      for (const suggestion of upNextData.suggestions) {
        push({
          ...suggestion,
          kind: "suggestion",
        });
      }
      return ordered;
    }

    if ((view === "all" || view === "needs-you") && !isCollapsed("needs_you")) {
      for (const decision of model.unattachedDecisions) {
        push({ decisionId: decision.decision_id, kind: "decision" });
      }
      for (const entry of model.groups.needs_you) {
        push({
          fallbackItem: entry.item,
          kind: "work_item",
          workItemId: entry.id,
        });
      }
      for (const tracking of model.dueTrackingItems) {
        push({ item: tracking, kind: "tracking", trackingItemId: tracking.id });
      }
      for (const attention of model.attentionEntries) {
        push({ kind: "attention_room", roomId: attention.room.id });
        for (const child of attention.threads) {
          push({
            kind: "attention_room",
            roomId: attention.room.id,
            threadId: child.room.id,
          });
        }
      }
    }

    if ((view === "all" || view === "live") && !isCollapsed("in_progress")) {
      const inProgressIds = new Set(
        model.groups.in_progress.map((entry) => entry.id),
      );
      for (const task of model.runningTasks) {
        if (task.work_item_id && inProgressIds.has(task.work_item_id)) continue;
        push({ kind: "running_task", task });
      }
      for (const active of model.activeRoomRuns) {
        push({ kind: "active_room", roomId: active.room.id });
        for (const thread of active.threads) {
          push({
            kind: "active_room",
            roomId: active.room.id,
            threadId: thread.id,
          });
        }
      }
      for (const entry of model.groups.in_progress) {
        push({
          fallbackItem: entry.item,
          kind: "work_item",
          workItemId: entry.id,
        });
      }
    }

    if (view === "all") {
      if (!isCollapsed("waiting")) {
        for (const entry of model.groups.waiting) {
          push({
            fallbackItem: entry.item,
            kind: "work_item",
            workItemId: entry.id,
          });
        }
      }
      if (!isCollapsed("planned")) {
        for (const entry of model.groups.planned) {
          push({
            fallbackItem: entry.item,
            kind: "work_item",
            workItemId: entry.id,
          });
        }
      }
      if (hasSnoozedExtras) {
        for (const decision of model.snoozedDecisions) {
          push({ decisionId: decision.decision_id, kind: "decision" });
        }
        for (const tracking of model.snoozedTrackingItems) {
          push({
            item: tracking,
            kind: "tracking",
            trackingItemId: tracking.id,
          });
        }
      }
      for (const entry of visibleAutomations.slice(0, 6)) {
        push({
          kind: "routine",
          roomId: entry.roomId,
          routine: entry.routine,
          routineId: entry.routine.id,
        });
      }
      for (const suggestion of upNextData.suggestions.slice(
        0,
        MAX_COMPACT_SUGGESTIONS,
      )) {
        push({
          ...suggestion,
          kind: "suggestion",
        });
      }
      if (!isCollapsed("closed")) {
        for (const entry of model.groups.closed.slice(0, closedLimit)) {
          push({
            fallbackItem: entry.item,
            kind: "work_item",
            workItemId: entry.id,
          });
        }
      }
    } else if (view === "needs-you" && hasSnoozedExtras) {
      for (const decision of model.snoozedDecisions) {
        push({ decisionId: decision.decision_id, kind: "decision" });
      }
      for (const tracking of model.snoozedTrackingItems) {
        push({
          item: tracking,
          kind: "tracking",
          trackingItemId: tracking.id,
        });
      }
    }

    return ordered;
  }, [
    closedLimit,
    collapsedGroups,
    filter.status,
    hasSnoozedExtras,
    hideInProgressHeader,
    hideNeedsYouHeader,
    model,
    unreadsModel.items,
    upNextData.suggestions,
    view,
    visibleAutomations,
  ]);

  const automationsCount = useMemo(
    () =>
      selectLiveCenterAutomations({
        agentActorId: null,
        nowMs,
        query: "",
        rooms,
        routines: routinesQuery.data?.items,
      }).length,
    [nowMs, rooms, routinesQuery.data?.items],
  );

  const tabs: readonly LiveCenterTabItem[] = isEveryday
    ? [
        {
          count: resolveAllTabCount({
            live: model.counts.live,
            needsYou: model.counts.needsYou,
            totalOpen: model.counts.totalOpen,
          }),
          id: "all",
          label: t(m.viewAll),
        },
        {
          count: model.counts.needsYou,
          id: "needs-you",
          label: t(m.viewNeedsYou),
        },
        {
          count: model.counts.live,
          id: "live",
          label: t(m.viewLive),
          liveDot: model.counts.executing > 0 || model.summary.runningCount > 0,
        },
      ]
    : [
        {
          count: resolveAllTabCount({
            live: model.counts.live,
            needsYou: model.counts.needsYou,
            totalOpen: model.counts.totalOpen,
          }),
          id: "all",
          label: t(m.viewAll),
        },
        {
          count: model.counts.needsYou,
          id: "needs-you",
          label: t(m.viewNeedsYou),
        },
        {
          count: unreadsModel.badgeCount,
          id: "unreads",
          label: t(um.viewUnreads),
        },
        {
          count: model.counts.live,
          id: "live",
          label: t(m.viewLive),
          liveDot: model.counts.executing > 0 || model.summary.runningCount > 0,
        },
        { count: automationsCount, id: "schedule", label: t(m.viewSchedule) },
      ];

  const activeAgentCount = model.agentOptions.filter(
    (agent) => agent.count > 0,
  ).length;
  const subtitleText =
    model.counts.needsYou > 0 && model.counts.executing > 0
      ? t(lm.subtitleNeedsYouAndRunning, {
          needsYou: model.counts.needsYou,
          running: model.counts.executing,
        })
      : model.counts.needsYou > 0 && model.counts.live > 0
        ? t(m.liveSummarySubtitle, {
            needsYou: model.counts.needsYou,
            running: model.counts.live,
          })
        : model.counts.needsYou > 0
          ? activeAgentCount > 0
            ? t(lm.subtitleNeedsYouWithAgents, { count: activeAgentCount })
            : t(lm.subtitleNeedsYouQuiet)
          : model.counts.executing > 0
            ? activeAgentCount >= 2
              ? t(lm.subtitleRunningWithAgents, {
                  agents: activeAgentCount,
                  running: model.counts.executing,
                })
              : t(lm.subtitleRunningOnly, { running: model.counts.executing })
            : model.counts.live > 0
              ? activeAgentCount > 0
                ? t(lm.subtitleActiveAgents, { count: activeAgentCount })
                : t(lm.subtitleNoLiveRuns)
              : model.counts.totalOpen > 0
                ? activeAgentCount > 0
                  ? t(lm.subtitleNoLiveRunsWithAgents, {
                      count: activeAgentCount,
                    })
                  : t(lm.subtitleNoLiveRuns)
                : t(m.allClearSubtitle);

  const moreMenuItems: ActionMenuItem[] = [
    ...(canFetch
      ? [
          {
            icon: <Icon icon={PlusSignIcon} size={14} />,
            label: t(m.newWorkItem),
            onSelect: () => setCreateDialogOpen(true),
          },
        ]
      : []),
    {
      icon: <Icon icon={LayoutGridIcon} size={14} />,
      label: t(m.openWorkItemsBoard),
      onSelect: () => {
        handleExplicitJump();
        void navigate(dashboardPath(tenantId));
      },
    },
    {
      icon: <Icon icon={Shield01Icon} size={14} />,
      label: t(m.networkPrivacyMenu),
      onSelect: () => {
        handleExplicitJump();
        void navigate(
          `/t/${encodeURIComponent(tenantId)}/settings/system?tab=network`,
        );
      },
      separatorBefore: true,
    },
  ];

  const hasFailedAttention = model.attentionEntries.some(
    (entry) => entry.failed || entry.threads.some((child) => child.failed),
  );
  const historicalFailureDistribution =
    !hasFailedAttention && !filterActive ? (
      <ActionCenterFailureDistribution
        allowHistoricalOnly
        attentionEntries={EMPTY_ATTENTION_ENTRIES}
        queryClient={queryClient ?? undefined}
        runtime={runtime}
        tenantId={tenantId}
      />
    ) : null;
  const hasOpenAllViewContent =
    hasNeedsYouContent ||
    hasSnoozedExtras ||
    hasInProgressContent ||
    model.groups.waiting.length > 0 ||
    model.groups.planned.length > 0;
  const hasAllViewContent =
    hasOpenAllViewContent || model.groups.closed.length > 0;
  const hasLiveViewContent =
    hasInProgressContent || effectiveRecentlyCompleted.length > 0;
  const actionHomeStrip =
    canFetch && !filterActive ? (
      <Suspense fallback={null}>
        <LazyLiveCenterActionHomeStrip
          onHasItemsChange={setHasActionHomeContent}
          onNavigate={handleExplicitJump}
          onReviewItem={handleActionHomeReviewItem}
          tenantId={tenantId}
        />
      </Suspense>
    ) : null;

  const showInitialSkeleton =
    (inbox.isLoading &&
      ((view === "needs-you" && !hasNeedsYouContent) ||
        (view === "all" && !hasOpenAllViewContent))) ||
    (canFetch &&
      workItemsQuery.isPending &&
      !hasAllViewContent &&
      view !== "schedule");
  const showDedicatedInboxError =
    Boolean(inbox.error) &&
    ((view === "needs-you" && !hasNeedsYouContent) ||
      (view === "all" && !hasOpenAllViewContent));

  const toolbarActions = (
    <div className="flex shrink-0 items-center gap-0.5">
      <button
        aria-label={t(m.refreshAll)}
        className={cn(LIVE_CENTER_TOOLBAR_ICON_BTN, "disabled:opacity-50")}
        data-testid="live-center-refresh-button"
        disabled={actions.refreshing || inbox.isRefreshing}
        onClick={() => void handleRefreshFeed()}
        title={t(m.refreshAll)}
        type="button"
      >
        <Icon
          className={cn(
            (actions.refreshing || inbox.isRefreshing) &&
              "motion-safe:animate-spin",
          )}
          icon={RefreshIcon}
          size={14}
        />
      </button>

      <button
        aria-label={t(hm.actionAria)}
        className={cn(
          LIVE_CENTER_TOOLBAR_ICON_BTN,
          handoffOpen && "bg-accent text-foreground",
        )}
        data-testid="live-center-handoff-button"
        onClick={() => setHandoffOpen(true)}
        title={t(hm.action)}
        type="button"
      >
        <Icon icon={Note01Icon} size={14} />
      </button>

      <div className="relative">
        <button
          aria-expanded={filterOpen}
          aria-haspopup="dialog"
          aria-label={t(filterActive ? m.filterButtonActive : m.filterButton)}
          className={cn(
            LIVE_CENTER_TOOLBAR_ICON_BTN,
            (filterOpen || filterActive) && "bg-accent text-foreground",
          )}
          data-testid="live-center-filter-button"
          onClick={() => setFilterOpen((open) => !open)}
          ref={filterTriggerRef}
          title={t(m.filterButton)}
          type="button"
        >
          <Icon icon={ListFilterIcon} size={14} />
          {filterActive ? (
            <span
              aria-hidden="true"
              className="absolute top-1 right-1 size-1.5 rounded-full bg-foreground"
            />
          ) : null}
        </button>

        {filterOpen ? (
          <LiveCenterFilterPopover
            agentOptions={model.agentOptions}
            anchorRef={filterTriggerRef}
            counts={model.counts}
            filter={filter}
            filterActive={filterActive}
            popoverRef={filterPopoverRef}
            setFilter={setFilter}
          />
        ) : null}
      </div>

      <ActionMenu
        buttonClassName={LIVE_CENTER_TOOLBAR_ICON_BTN}
        items={moreMenuItems}
        label={t(m.moreActions)}
        placement="bottom-end"
        trigger={<Icon icon={MoreHorizontalIcon} size={14} />}
      />

      {mode === "overlay" && onClose ? (
        <button
          aria-label={t(m.closeDrawer)}
          className={cn(LIVE_CENTER_TOOLBAR_ICON_BTN, "ml-0.5")}
          data-voice-close="true"
          onClick={onClose}
          ref={closeButtonRef}
          title={t(m.closeDrawer)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      ) : null}
    </div>
  );

  const renderWorkItemRow = (entry: (typeof model.allWorkItems)[number]) => {
    const itemKey = `work_item:${entry.id}`;
    return (
      <LiveCenterWorkItemRow
        currentActorId={currentActorId}
        entry={entry}
        hasDraft={hasPopoverDraft(itemKey)}
        key={entry.id}
        locale={locale}
        nowMs={nowMs}
        onCloseItem={
          runtime
            ? () =>
                void actions.handleQuickTransition(
                  entry.item,
                  "resolved",
                  "not_planned",
                )
            : undefined
        }
        onDecisionSubmitted={actions.handleDecisionSubmitted}
        onDoneItem={
          runtime
            ? () =>
                void actions.handleQuickTransition(
                  entry.item,
                  "resolved",
                  "completed",
                )
            : undefined
        }
        onJumpToRoom={handleJumpToRoom}
        onKeyDown={(event) => handleRowKeyDown(event, entry.id)}
        onOpen={() =>
          handleSelectTarget({
            fallbackItem: entry.item,
            kind: "work_item",
            workItemId: entry.id,
          })
        }
        onResume={
          runtime
            ? () =>
                void actions.handleQuickTransition(entry.item, "in_progress")
            : undefined
        }
        onSnooze={
          runtime
            ? (preset, clear) =>
                void actions.handleQuickSnoozeWorkItem(
                  entry.item,
                  preset,
                  clear,
                )
            : undefined
        }
        pending={actions.busyWorkItemIds.has(entry.id)}
        registerRef={(node) => {
          rowRefs.current.set(entry.id, node);
        }}
        selected={selectedTargetKey === itemKey}
        tenantId={tenantId}
      />
    );
  };

  const handleInspectDecision = useCallback(
    (decisionId: string) => {
      handleSelectTarget({ decisionId, kind: "decision" });
    },
    [handleSelectTarget],
  );

  const handleSelectAttention = useCallback(
    (roomId: string, threadId?: string) => {
      handleSelectTarget({ kind: "attention_room", roomId, threadId });
    },
    [handleSelectTarget],
  );

  const handleSelectActiveRoom = useCallback(
    (roomId: string, threadId?: string) => {
      handleSelectTarget({ kind: "active_room", roomId, threadId });
    },
    [handleSelectTarget],
  );

  const handleSelectRunningTask = useCallback(
    (task: TenantRunningTask) => {
      handleSelectTarget({ kind: "running_task", task });
    },
    [handleSelectTarget],
  );

  const handleSelectTracking = useCallback(
    (item: TeamHubNeedsYouTrackingItem) => {
      handleSelectTarget({ item, kind: "tracking", trackingItemId: item.id });
    },
    [handleSelectTarget],
  );

  const handleSelectRoutine = useCallback(
    (entry: { roomId: string; routine: TeamHubRoutine }) => {
      handleSelectTarget({
        kind: "routine",
        roomId: entry.roomId,
        routine: entry.routine,
        routineId: entry.routine.id,
      });
    },
    [handleSelectTarget],
  );

  const handleSelectSuggestion = useCallback(
    (suggestion: PopoverSuggestionTarget) => {
      handleSelectTarget(suggestion);
    },
    [handleSelectTarget],
  );

  const renderNeedsYouBlock = () => (
    <LiveCenterNeedsYouGroup
      actions={actions}
      collapsed={collapsedGroups.has("needs_you")}
      currentActorId={currentActorId}
      desktopComputerId={desktopComputer?.status?.computerId}
      hasDraft={hasPopoverDraft}
      hideHeader={hideNeedsYouHeader}
      inbox={inbox}
      locale={locale}
      model={model}
      onExplicitJump={handleExplicitJump}
      onInspectDecision={handleInspectDecision}
      onJumpToHref={handleJumpToHref}
      onJumpToRoom={handleJumpToRoom}
      onOpenFailedRunLogs={handleOpenFailedRunLogs}
      onOpenRoomTerminals={handleOpenRoomTerminals}
      onOpenTerminal={setActiveTerminal}
      onSelectAttention={canFetch ? handleSelectAttention : undefined}
      onSelectTracking={canFetch ? handleSelectTracking : undefined}
      onToggleCollapse={() => toggleGroupCollapsed("needs_you")}
      queryClient={queryClient}
      renderWorkItemRow={renderWorkItemRow}
      roomsById={roomsById}
      runtime={runtime}
      selectedTargetKey={selectedTargetKey}
      tenantId={tenantId}
    />
  );

  const renderSnoozedExtrasBlock = () =>
    hasSnoozedExtras ? (
      <LiveCenterSnoozedExtrasGroup
        actions={actions}
        currentActorId={currentActorId}
        hasDraft={hasPopoverDraft}
        inbox={inbox}
        locale={locale}
        model={model}
        onExplicitJump={handleExplicitJump}
        onInspectDecision={handleInspectDecision}
        onJumpToHref={handleJumpToHref}
        onJumpToRoom={handleJumpToRoom}
        onOpenRoomTerminals={handleOpenRoomTerminals}
        onSelectTracking={canFetch ? handleSelectTracking : undefined}
        roomsById={roomsById}
        selectedTargetKey={selectedTargetKey}
        tenantId={tenantId}
      />
    ) : null;

  const renderInProgressBlock = () =>
    hasInProgressContent ? (
      <LiveCenterInProgressGroup
        canFetch={canFetch}
        collapsed={collapsedGroups.has("in_progress")}
        hasDraft={hasPopoverDraft}
        hideHeader={hideInProgressHeader}
        model={model}
        now={workingClock.now}
        onExplicitJump={handleExplicitJump}
        onInspectWorkItem={handleOpenItem}
        onJumpToRoom={handleJumpToRoom}
        onSelectActiveRoom={canFetch ? handleSelectActiveRoom : undefined}
        onSelectRunningTask={canFetch ? handleSelectRunningTask : undefined}
        onStopBackgroundTask={
          runtime ? actions.handleStopBackgroundTask : undefined
        }
        onStopRoomRuns={
          runtime ? (id) => void actions.handleStopRoomRuns(id) : undefined
        }
        onToggleCollapse={() => toggleGroupCollapsed("in_progress")}
        renderWorkItemRow={renderWorkItemRow}
        roomsById={roomsById}
        selectedTargetKey={selectedTargetKey}
        sinceByRoomId={workingClock.since}
        stoppingRoomIds={actions.stoppingRoomIds}
        stoppingTaskIds={actions.stoppingTaskIds}
        tenantId={tenantId}
      />
    ) : null;

  const renderWorkGroupBlock = (groupId: "waiting" | "planned" | "closed") => (
    <LiveCenterWorkGroup
      closedLimit={closedLimit}
      collapsed={
        groupId === "closed" && filter.status === "closed"
          ? false
          : collapsedGroups.has(groupId)
      }
      entries={model.groups[groupId]}
      groupId={groupId}
      onShowMoreClosed={() =>
        setClosedLimit((current) => current + CLOSED_PAGE_STEP)
      }
      onToggleCollapse={() => toggleGroupCollapsed(groupId)}
      renderWorkItemRow={renderWorkItemRow}
    />
  );

  const handoffPanel = (
    <HandoffBriefPanel
      failedRooms={[
        ...new Map(
          [...(effectiveFailedRoomsByRoomId?.values() ?? [])].map((failed) => [
            failed.run_id,
            failed,
          ]),
        ).values(),
      ]}
      inbox={inbox.data}
      onClose={() => setHandoffOpen(false)}
      onOpenApproval={handleOpenHandoffApproval}
      onOpenConversation={handleOpenHandoffConversation}
      onOpenResult={handleOpenHandoffResult}
      runningTasks={runningTasks}
      tenantId={tenantId}
      workItems={workItemsQuery.data ?? EMPTY_WORK_ITEMS}
    />
  );

  const panelBody = (
    <>
      {mode === "sidebar" && onCollapse ? (
        <header
          aria-label={t(m.title)}
          className={LIVE_CENTER_DESKTOP_HEADER_CLASS}
          role="toolbar"
        >
          <span
            aria-hidden="true"
            className="hidden size-8 shrink-0 md:inline-block"
            data-chat-list-toggle-slot=""
            data-desktop-no-drag=""
          />
          <div className="ml-auto flex shrink-0 items-center">
            {toolbarActions}
          </div>
        </header>
      ) : null}

      <div className="live-center-sidebar-surface flex min-h-0 flex-1 flex-col">
        {mode === "sidebar" && onCollapse ? (
          <div className="flex shrink-0 items-center gap-2 px-3 pt-2.5 pb-2">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-app-surface-soft text-foreground">
              <Icon icon={Pulse01Icon} size={14} />
            </span>
            <div className="min-w-0 flex-1">
              <h2
                className="truncate text-sm leading-5 font-semibold text-foreground"
                id={titleId}
              >
                {t(m.title)}
              </h2>
              <p className="truncate text-[11px] leading-4 text-muted-foreground">
                {subtitleText}
              </p>
            </div>
          </div>
        ) : (
          <header className="flex shrink-0 items-center gap-2 px-3 pt-3 pb-2">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-app-surface-soft text-foreground">
              <Icon icon={Pulse01Icon} size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <h2
                className="truncate text-sm leading-5 font-semibold text-foreground"
                id={titleId}
              >
                {t(m.title)}
              </h2>
              <p className="truncate text-[11px] leading-4 text-muted-foreground">
                {subtitleText}
              </p>
            </div>
            {toolbarActions}
          </header>
        )}

        <div className="flex shrink-0 flex-col gap-2 border-b border-border/75 px-3 pb-2.5">
          <div className="relative">
            <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground">
              <Icon icon={Search01Icon} size={13} />
            </span>
            <input
              aria-label={t(m.searchLabel)}
              className="h-8 w-full rounded-lg border border-border/80 bg-app-surface-soft/75 pr-7 pl-7.5 text-xs text-foreground placeholder:text-app-placeholder transition-colors focus:border-ring focus:bg-background focus:outline-none"
              data-testid="live-center-search"
              onChange={(event) =>
                setFilter((current) => ({
                  ...current,
                  query: event.target.value,
                }))
              }
              onKeyDown={(event) => {
                if (isImeComposition(event)) return;
                if (event.key === "Escape" && filter.query) {
                  event.preventDefault();
                  event.stopPropagation();
                  setFilter((current) => ({ ...current, query: "" }));
                }
              }}
              placeholder={t(m.searchPlaceholder)}
              type="text"
              value={filter.query}
            />
            {filter.query ? (
              <button
                aria-label={t(m.clearSearch)}
                className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={() =>
                  setFilter((current) => ({ ...current, query: "" }))
                }
                type="button"
              >
                <Icon icon={Cancel01Icon} size={11} />
              </button>
            ) : null}
          </div>

          <LiveCenterTabBar
            onSelectView={handleSelectView}
            tabs={tabs}
            titleId={titleId}
            view={view}
          />

          {filterActive ? (
            <div className="flex flex-wrap items-center gap-1">
              {filter.status !== "all" ? (
                <LiveCenterFilterChip
                  label={t(GROUP_LABEL_MESSAGES[filter.status])}
                  onRemove={() =>
                    setFilter((current) => ({ ...current, status: "all" }))
                  }
                />
              ) : null}
              {selectedAgentOption ? (
                <LiveCenterFilterChip
                  label={selectedAgentOption.displayName}
                  onRemove={() =>
                    setFilter((current) => ({
                      ...current,
                      agentActorId: null,
                    }))
                  }
                />
              ) : null}
              {filter.kind !== "all" ? (
                <LiveCenterFilterChip
                  label={t(
                    FILTER_KIND_OPTIONS.find((opt) => opt.id === filter.kind)!
                      .label,
                  )}
                  onRemove={() =>
                    setFilter((current) => ({ ...current, kind: "all" }))
                  }
                />
              ) : null}
              {filter.snoozedOnly ? (
                <LiveCenterFilterChip
                  label={t(m.filterSnoozedOnly)}
                  onRemove={() =>
                    setFilter((current) => ({
                      ...current,
                      snoozedOnly: false,
                    }))
                  }
                />
              ) : null}
              {!filter.showSnoozed ? (
                <LiveCenterFilterChip
                  label={t(tm.filterShowSnoozed)}
                  onRemove={() =>
                    setFilter((current) => ({
                      ...current,
                      showSnoozed: true,
                    }))
                  }
                />
              ) : null}
            </div>
          ) : null}
        </div>

        <div
          aria-labelledby={`${titleId}-tab-${view}`}
          className="workspace-scrollbar min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-2.5"
          data-testid="live-center-feed"
          role="tabpanel"
        >
          {actions.actionError ? (
            <p
              className="mb-2.5 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-2 text-xs text-(--app-status-danger-text)"
              role="alert"
            >
              {actions.actionError}
            </p>
          ) : null}

          {actions.actionStatus ? (
            <p
              className="mb-2.5 flex items-center gap-1.5 rounded-lg border border-border bg-app-surface-soft px-2.5 py-1.5 text-xs font-medium text-foreground"
              role="status"
            >
              <Icon
                className="shrink-0 text-app-success"
                icon={Tick02Icon}
                size={13}
              />
              <span>{actions.actionStatus}</span>
            </p>
          ) : null}

          {inbox.error && !showDedicatedInboxError ? (
            <div
              className="mb-2.5 flex items-center justify-between gap-2 rounded-lg border border-border bg-app-surface-soft px-2.5 py-2 text-xs text-muted-foreground"
              role="alert"
            >
              <span>{t(m.loadFailed)}</span>
              <button
                className="shrink-0 rounded-md border border-border bg-card px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
                onClick={() => void inbox.refresh()}
                type="button"
              >
                {t(commonMessages.retry)}
              </button>
            </div>
          ) : null}

          {showInitialSkeleton ? (
            <LiveCenterLoadingSkeleton />
          ) : showDedicatedInboxError ? (
            <LiveCenterErrorState
              onRetry={() => void inbox.refresh()}
              retrying={inbox.isRefreshing}
            />
          ) : view === "all" ? (
            <div className="flex flex-col gap-3.5">
              {actionHomeStrip}
              {renderNeedsYouBlock()}
              {renderInProgressBlock()}
              {renderWorkGroupBlock("waiting")}
              {renderWorkGroupBlock("planned")}
              {renderSnoozedExtrasBlock()}

              {!hasAllViewContent && !actionHomeActive ? (
                <LiveCenterEmptyState
                  description={
                    filterActive
                      ? t(m.emptyFilteredDescription)
                      : t(m.emptyDescription)
                  }
                  onClearFilter={
                    filterActive
                      ? () => setFilter(DEFAULT_LIVE_CENTER_FILTER)
                      : undefined
                  }
                  title={
                    filterActive ? t(m.emptyFilteredTitle) : t(m.emptyTitle)
                  }
                />
              ) : null}
              {historicalFailureDistribution}

              <LiveCenterAutomationsSection
                agentActorId={filter.agentActorId}
                compact
                hasDraft={hasPopoverDraft}
                nowMs={nowMs}
                onJumpToRoom={handleJumpToRoom}
                onSelectRoutine={canFetch ? handleSelectRoutine : undefined}
                onViewAll={() => setView("schedule")}
                query={filter.query}
                rooms={rooms}
                selectedTargetKey={selectedTargetKey}
                tenantId={tenantId}
              />

              <LiveCenterUpNextSection
                agentActorId={filter.agentActorId}
                agentOptions={upNextAgentOptions}
                compact
                hasDraft={hasPopoverDraft}
                onPromoted={handleOpenItem}
                onSelectSuggestion={
                  canFetch ? handleSelectSuggestion : undefined
                }
                onViewAll={() => setView("schedule")}
                query={filter.query}
                selectedTargetKey={selectedTargetKey}
                tenantId={tenantId}
              />

              {!isEveryday && pinnedCardsEnabled ? (
                <Suspense fallback={null}>
                  <LazyLiveCenterLivePanelsDock
                    onNavigate={handleExplicitJump}
                    rooms={rooms}
                    tenantId={tenantId}
                  />
                </Suspense>
              ) : null}

              {renderWorkGroupBlock("closed")}

              <LiveCenterNetworkStrip
                onNavigate={handleExplicitJump}
                tenantId={tenantId}
              />
              <Suspense fallback={null}>
                <LazyLiveCenterCheckupStrip
                  onNavigate={handleExplicitJump}
                  tenantId={tenantId}
                />
              </Suspense>
            </div>
          ) : view === "needs-you" ? (
            <div className="flex flex-col gap-3.5">
              {actionHomeStrip}
              {renderNeedsYouBlock()}
              {renderSnoozedExtrasBlock()}
              {!hasNeedsYouContent && !hasSnoozedExtras && !actionHomeActive ? (
                <LiveCenterEmptyState
                  actionLabel={
                    model.counts.live > 0 && !filterActive
                      ? t(m.viewRunningTab)
                      : undefined
                  }
                  description={
                    filterActive
                      ? t(m.emptyFilteredDescription)
                      : model.counts.live > 0
                        ? t(m.emptyNeedsYouRunningDescription, {
                            count: model.counts.live,
                          })
                        : t(m.emptyDescription)
                  }
                  onAction={
                    model.counts.live > 0 && !filterActive
                      ? () => setView("live")
                      : undefined
                  }
                  onClearFilter={
                    filterActive
                      ? () => setFilter(DEFAULT_LIVE_CENTER_FILTER)
                      : undefined
                  }
                  title={
                    filterActive
                      ? t(m.emptyFilteredTitle)
                      : t(m.emptyNeedsYouTitle)
                  }
                />
              ) : null}
              {historicalFailureDistribution}
            </div>
          ) : view === "unreads" ? (
            <div className="flex flex-col gap-3.5">
              <LiveCenterUnreadsView
                filterActive={filterActive}
                nowMs={nowMs}
                onClearFilter={() => setFilter(DEFAULT_LIVE_CENTER_FILTER)}
                onJumpToRoom={handleJumpToRoom}
                onOpenTerminal={setActiveTerminal}
                onSelectItem={handleSelectUnreadItem}
                selectedTargetKey={selectedTargetKey}
                selectedUnreadId={selectedUnreadId}
                unreads={unreadsModel}
              />
            </div>
          ) : view === "live" ? (
            <div className="flex flex-col gap-3.5">
              {renderInProgressBlock()}

              {effectiveRecentlyCompleted.length > 0 ? (
                <LiveCenterRecentlyCompletedSection
                  expanded={completedExpanded}
                  items={effectiveRecentlyCompleted}
                  now={workingClock.now}
                  onInspectWorkItem={canFetch ? handleOpenItem : undefined}
                  onNavigate={handleExplicitJump}
                  onToggle={() => setCompletedExpanded((open) => !open)}
                  roomsById={roomsById}
                  tenantId={tenantId}
                />
              ) : null}

              {!hasLiveViewContent ? (
                <LiveCenterEmptyState
                  description={
                    filterActive
                      ? t(m.emptyFilteredDescription)
                      : t(m.emptyRunningDescription)
                  }
                  onClearFilter={
                    filterActive
                      ? () => setFilter(DEFAULT_LIVE_CENTER_FILTER)
                      : undefined
                  }
                  title={
                    filterActive
                      ? t(m.emptyFilteredTitle)
                      : t(m.emptyRunningTitle)
                  }
                />
              ) : null}

              <LiveCenterNetworkStrip
                alwaysShow
                onNavigate={handleExplicitJump}
                tenantId={tenantId}
              />
              <Suspense fallback={null}>
                <LazyLiveCenterCheckupStrip
                  onNavigate={handleExplicitJump}
                  tenantId={tenantId}
                />
              </Suspense>
            </div>
          ) : (
            <LiveCenterScheduleView
              agentActorId={filter.agentActorId}
              agentOptions={upNextAgentOptions}
              hasDraft={hasPopoverDraft}
              nowMs={nowMs}
              onClearFilter={() => setFilter(DEFAULT_LIVE_CENTER_FILTER)}
              onJumpToRoom={handleJumpToRoom}
              onPromoted={handleOpenItem}
              onSelectRoutine={canFetch ? handleSelectRoutine : undefined}
              onSelectSuggestion={canFetch ? handleSelectSuggestion : undefined}
              query={filter.query}
              rooms={rooms}
              routines={routinesQuery.data?.items}
              routinesLoading={routinesQuery.isLoading && !routinesQuery.data}
              selectedTargetKey={selectedTargetKey}
              tenantId={tenantId}
            />
          )}
        </div>
      </div>
    </>
  );

  const dialogs = (
    <>
      {createDialogOpen && canFetch ? (
        <Suspense fallback={null}>
          <LazyWorkItemCreateDialog
            assigneeActorIds={
              filter.agentActorId ? [filter.agentActorId] : undefined
            }
            initial={{
              description: "",
              originRoomId: activeRoomId ?? rooms[0]?.id ?? "",
              title: "",
            }}
            onClose={() => setCreateDialogOpen(false)}
            onCreated={(created) => {
              handleOpenItem(created.id);
            }}
            rooms={[...rooms]}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}

      {activeTerminal ? (
        <Suspense fallback={null}>
          <LazyHerdrCoreComputerDialog
            computerId={activeTerminal.computer_id}
            computerName={activeTerminal.computer_name}
            initialAddress={activeTerminal.address}
            isDesktopLocalComputer={Boolean(
              desktopComputer?.status?.computerId &&
              desktopComputer.status.computerId === activeTerminal.computer_id,
            )}
            onClose={() => setActiveTerminal(null)}
            teamHubApi={runtime?.client.api}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
      {selectedTarget && canFetch ? (
        <Suspense fallback={null}>
          <LazyActivityPopoverHost
            actions={actions}
            activeRoomId={activeRoomId}
            anchorRef={panelRef}
            currentActorId={currentActorId}
            inbox={inbox}
            mode={mode}
            model={model}
            nowMs={nowMs}
            onClose={handleClosePopover}
            onExplicitJump={handleExplicitJump}
            onJumpToRoom={handleJumpToRoom}
            onOpenFailedRunLogs={handleOpenFailedRunLogs}
            onSelectTarget={handleSelectTarget}
            roomsById={roomsById}
            routines={routinesQuery.data?.items ?? []}
            selectableTargets={selectableTargets}
            sinceByRoomId={workingClock.since}
            target={selectedTarget}
            tenantId={tenantId}
            workItems={workItemsQuery.data ?? EMPTY_WORK_ITEMS}
            workingNow={workingClock.now}
          />
        </Suspense>
      ) : null}
    </>
  );

  if (mode === "overlay") {
    return (
      <div
        className="relative flex h-full min-h-0 flex-col bg-card"
        data-testid="live-center-panel"
        ref={(node) => {
          panelRef.current = node;
        }}
      >
        {handoffOpen ? handoffPanel : panelBody}
        {dialogs}
      </div>
    );
  }

  return (
    <section
      aria-label={t(m.title)}
      className={LIVE_CENTER_SIDEBAR_SHELL_CLASS}
      data-testid="live-center-panel"
      data-voice-area="sidebar"
      ref={panelRef}
    >
      {handoffOpen ? handoffPanel : panelBody}
      {dialogs}
    </section>
  );
}
