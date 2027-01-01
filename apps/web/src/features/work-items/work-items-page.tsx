import { useQuery } from "@tanstack/react-query";
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckListIcon,
  FactoryIcon,
  FilterHorizontalIcon,
  Flag01Icon,
  KanbanIcon,
  ListViewIcon,
  PlusSignIcon,
  Search01Icon,
  SidebarLeftIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { commitmentMessages } from "@/features/commitments/commitments.messages";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT, useTranslation } from "@/i18n/use-translation";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefCallback,
} from "react";
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { NavigationDrawer } from "@/components/ui/navigation-drawer";
import { Select, SelectItem } from "@/components/ui/select";
import { useSecondarySidebarCollapsed } from "@/components/ui/use-sidebar-width";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useHasUnifiedSidebarToggle } from "@/features/rooms/primary-navigation/shell-navigation-bridge";
import { cn } from "@/lib/cn";
import {
  anotherMeQueryOptions,
  teamHubIdentityQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { AuthenticatedRouteLoading } from "@/features/rooms/route-loading-surface";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { teamHubErrorText } from "@/features/teamhub/teamhub-error-text";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { formatSafeUiError } from "@/lib/safe-error-detail";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type {
  TeamHubAnotherMe,
  TeamHubRoomListItem,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

import { DayPlannerAction } from "./day-planner/day-planner-action";
import {
  clearWorkItemDashboardFilters,
  createWorkItemDashboardFilters,
  currentDashboardActorId,
  hasWorkItemDashboardFilters,
  hasWorkItemDashboardNarrowingFilters,
  matchesWorkItemText,
  WORK_ITEM_DASHBOARD_ASSIGNMENTS,
  WORK_ITEM_DASHBOARD_EXECUTION_STATUSES,
  WORK_ITEM_DASHBOARD_PRIORITIES,
  workItemDashboardFiltersSearch,
  type WorkItemDashboardAssignment,
  type WorkItemDashboardExecutionStatus,
  type WorkItemDashboardFilters,
  type WorkItemDashboardPriority,
  type WorkItemDashboardState,
} from "./work-item-dashboard-filters";
import { workItemBoardCsv } from "./work-item-board-csv";
import { WorkItemBoardExportMenu } from "./work-item-board-export-menu";
import {
  workItemPairPath,
  type WorkItemPairNavigationState,
} from "./work-item-pair";
import {
  useWorkItemKeyboardNav,
  workItemElementById,
} from "./work-item-board-keyboard";
import { workItemBoardMarkdown } from "./work-item-board-markdown";
import { WorkItemCardMenu } from "./work-item-card-menu";
import {
  isWorkItemCloseGuardError,
  useWorkItemBoardDragState,
  WorkItemBoardQuickResolveBar,
  WorkItemBoardStatusBanners,
} from "./work-item-close-guard";
import { WorkItemSpecialistBadge } from "./work-item-delegated-specialist";
import { WorkItemCreateDialog } from "./work-item-create-dialog";
import { workItemDuplicateDraft } from "./work-item-duplicate";
import { WorkItemExecutionBadge } from "./work-item-execution-badge";
import { workItemActionError } from "./work-item-failure";
import {
  workItemPriorityBadgeClassName,
  workItemPriorityLabel,
} from "./work-item-labels";
import {
  groupWorkItemsForList,
  LIST_STATUS_GROUP_ORDER,
  WorkItemListView,
  type WorkItemStatusCount,
} from "./work-item-list-view";
import { WorkItemMandateNote } from "./work-item-mandate-note";
import { WorkItemMoreMenu } from "./work-item-more-menu";
import { WorkItemPeek } from "./work-item-peek";
import {
  tenantWorkItemTargetQueryOptions,
  tenantWorkItemsDashboardQueryOptions,
} from "./work-item-queries";
import { WorkItemDetailDrawer } from "./work-item-detail-drawer";
import { formatWorkItemDate } from "./work-item-format";
import { dashboardPath, dashboardWorkItemPath } from "./work-item-routes";
import { workItemStoryPath } from "./work-item-story";
import {
  createWorkItemRoomFilterModel,
  type WorkItemRoomDisplayOptions,
  workItemRoomDisplayName,
} from "./work-item-room-filter";
import { WorkItemSelectionCopyLinks } from "./work-item-selection-copy";
import {
  createWorkItemDashboardSort,
  DEFAULT_WORK_ITEM_DASHBOARD_SORT,
  sortWorkItems,
  WORK_ITEM_DASHBOARD_SORTS,
  workItemDashboardSortSearch,
  type WorkItemDashboardSort,
} from "./work-item-sort";
import {
  dashboardDisplayColumnFor,
  isManagedTaskRunning,
  isResolvableWorkItem,
  isStaleNonRunningManagedTask,
  workItemTransitionForColumn,
  type DashboardColumnId,
} from "./work-item-transitions";
import { leadUnmetPromises } from "./work-item-unmet-promise";
import {
  parseExplicitWorkItemViewMode,
  parseWorkItemDashboardScope,
  readStoredWorkItemViewMode,
  resolveWorkItemViewMode,
  workItemDashboardTabSearch,
  workItemDashboardViewSearch,
  writeStoredWorkItemViewMode,
  type WorkItemDashboardScope,
  type WorkItemViewMode,
} from "./work-item-view-mode";
import { useWorkItemSelection } from "./use-work-item-selection";
import { WorkItemsSidebar } from "./work-items-sidebar";
import { workItemsMessages as m } from "./work-items.messages";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

const CommitmentDialog = lazy(
  () => import("@/features/commitments/commitment-dialog"),
);

const WorkItemsFactoryView = lazy(() =>
  import("./factory/work-items-factory-view").then((mod) => ({
    default: mod.WorkItemsFactoryView,
  })),
);

interface DashboardColumn {
  id: DashboardColumnId;
  label: Message<string>;
}

const dashboardColumns: readonly DashboardColumn[] = [
  { id: "todo", label: m.columnTodo },
  { id: "in-progress", label: m.columnInProgress },
  { id: "waiting", label: m.columnWaiting },
  { id: "done", label: m.columnDone },
  { id: "closed", label: m.columnClosed },
];

const dashboardColumnById = new Map<DashboardColumnId, DashboardColumn>(
  dashboardColumns.map((column) => [column.id, column] as const),
);

const stateFilterMessages: Record<WorkItemDashboardState, Message<string>> = {
  open: m.columnTodo,
  in_progress: m.columnInProgress,
  waiting: m.columnWaiting,
  resolved: m.stateResolved,
};

const COMPLETED_PAGE_SIZE = 25;
const RECENT_COMPLETED_PREVIEW_LIMIT = 5;

const ACTIVE_COLUMN_IDS = new Set<DashboardColumnId>([
  "todo",
  "in-progress",
  "waiting",
]);
const COMPLETED_COLUMN_IDS = new Set<DashboardColumnId>(["done", "closed"]);

interface BatchConfirmState {
  items: TeamHubWorkItem[];
  kind: "archive" | "resolve";
}

/** One column's cards in the order the board shows them. */
interface BoardSection {
  column: DashboardColumn;
  items: TeamHubWorkItem[];
  totalCount: number;
}

const executionMessages: Record<
  WorkItemDashboardExecutionStatus,
  Message<string>
> = {
  canceled: m.executionAgentCanceled,
  failed: m.executionAgentFailed,
  idle: m.executionAgentIdle,
  running: m.executionAgentRunning,
  waiting_for_approval: m.executionWaitingForApproval,
};

const assignmentMessages: Record<
  WorkItemDashboardAssignment,
  Message<string>
> = {
  all: m.assignmentAll,
  mine: m.assignmentMine,
  unassigned: m.assignmentUnassigned,
};

const sortMessages: Record<WorkItemDashboardSort, Message<string>> = {
  newest: m.sortNewest,
  priority: m.sortPriority,
  updated: m.sortUpdated,
};

/**
 * Picks the initial narrow-screen (`<768px`) board column, preferring populated
 * Waiting / In progress columns over an empty Todo column.
 */
export function defaultMobileBoardColumn(
  sections: readonly Pick<BoardSection, "column" | "totalCount">[],
): DashboardColumnId {
  for (const id of LIST_STATUS_GROUP_ORDER) {
    const match = sections.find(
      (section) => section.column.id === id && section.totalCount > 0,
    );
    if (match) return match.column.id;
  }
  const firstPopulated = sections.find((section) => section.totalCount > 0);
  if (firstPopulated) return firstPopulated.column.id;
  const inProgress = sections.find(
    (section) => section.column.id === "in-progress",
  );
  return inProgress?.column.id ?? sections[0]?.column.id ?? "todo";
}

export function WorkItemsPage() {
  const { client } = useTeamHubRuntime();
  const location = useLocation();
  const navigate = useNavigate();
  const params = useParams();
  const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
  const initialSelectedIds = (
    (location.state ?? null) as WorkItemPairNavigationState | null
  )?.selectedIds;
  const focusedWorkItemId = params.workItemId;
  const focusedCardRef = useCallback<RefCallback<HTMLAnchorElement>>(
    (card) => {
      if (focusedWorkItemId) card?.focus();
    },
    [focusedWorkItemId],
  );
  const [peekWorkItem, setPeekWorkItem] = useState<TeamHubWorkItem>();
  const [prevFocusedWorkItemId, setPrevFocusedWorkItemId] =
    useState(focusedWorkItemId);
  // Navigating to a route-driven Work Item (e.g. right after creating an issue)
  // closes any open Peek so both detail surfaces never overlap.
  if (prevFocusedWorkItemId !== focusedWorkItemId) {
    setPrevFocusedWorkItemId(focusedWorkItemId);
    if (focusedWorkItemId && peekWorkItem) {
      setPeekWorkItem(undefined);
    }
  }
  // The card menu's Duplicate opens the create dialog on a copy of that Item.
  const [duplicateItem, setDuplicateItem] = useState<TeamHubWorkItem>();
  const peekTrigger = useRef<HTMLAnchorElement | null>(null);
  useEffect(() => {
    if (!peekWorkItem) return;
    // Leaving the peek, however it closes, puts the reader back on its card. A
    // transition can move the card to another column, replacing its element, so
    // fall back to the card that now carries the Item.
    return () => {
      const trigger = peekTrigger.current?.isConnected
        ? peekTrigger.current
        : workItemElementById(peekWorkItem.id);
      trigger?.focus();
    };
  }, [peekWorkItem]);
  const [searchParams, setSearchParams] = useSearchParams();
  const filters = createWorkItemDashboardFilters(searchParams);
  const sort = createWorkItemDashboardSort(searchParams.get("sort"));
  const explicitUrlView = parseExplicitWorkItemViewMode(
    searchParams.get("view"),
  );
  const storedViewMode = readStoredWorkItemViewMode();
  const viewMode = resolveWorkItemViewMode(
    searchParams.get("view"),
    storedViewMode,
  );
  const preserveExplicitView = Boolean(
    explicitUrlView && explicitUrlView !== storedViewMode,
  );
  const explicitScope = parseWorkItemDashboardScope(searchParams.get("tab"));
  const buildDashboardSearch = useCallback(
    (
      nextFilters: WorkItemDashboardFilters,
      nextSort: WorkItemDashboardSort,
      nextViewMode: WorkItemViewMode,
      nextScope: WorkItemDashboardScope | undefined,
      explicitView = preserveExplicitView,
    ) =>
      workItemDashboardTabSearch(
        workItemDashboardViewSearch(
          workItemDashboardSortSearch(
            workItemDashboardFiltersSearch(nextFilters),
            nextSort,
          ),
          nextViewMode,
          { explicit: explicitView },
        ),
        nextScope,
      ),
    [preserveExplicitView],
  );
  const dashboardSearch = buildDashboardSearch(
    filters,
    sort,
    viewMode,
    explicitScope,
  );
  const closeDetail = useCallback(() => {
    void navigate({
      pathname: dashboardPath(tenantId),
      search: dashboardSearch,
    });
  }, [dashboardSearch, navigate, tenantId]);
  function openPeek(item: TeamHubWorkItem, card: HTMLAnchorElement) {
    peekTrigger.current = card;
    setPeekWorkItem(item);
    if (focusedWorkItemId) {
      void navigate(
        { pathname: dashboardPath(tenantId), search: dashboardSearch },
        { replace: true },
      );
    }
  }
  const day = useLocalDay();
  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const currentActorId = identityQuery.data
    ? currentDashboardActorId(identityQuery.data, tenantId)
    : undefined;
  const workItemsQuery = useQuery({
    ...tenantWorkItemsDashboardQueryOptions(
      client,
      tenantId,
      filters,
      currentActorId,
    ),
    // Mine cannot be requested before the identity names the current Actor.
    enabled: filters.assignment !== "mine" || identityQuery.isSuccess,
  });
  const focusedWorkItemQuery = useQuery({
    ...tenantWorkItemTargetQueryOptions(
      client,
      tenantId,
      focusedWorkItemId ?? "",
    ),
    enabled: Boolean(focusedWorkItemId),
  });
  const roomsQuery = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const anotherMeQuery = useQuery(anotherMeQueryOptions(client, tenantId));

  const hasFocusedInBoard = Boolean(
    focusedWorkItemId &&
    workItemsQuery.data?.items.some((item) => item.id === focusedWorkItemId),
  );
  if (
    workItemsQuery.isPending ||
    identityQuery.isPending ||
    roomsQuery.isPending ||
    (focusedWorkItemId && !hasFocusedInBoard && focusedWorkItemQuery.isPending)
  ) {
    return <WorkItemsLoading />;
  }
  const queryError =
    workItemsQuery.error ??
    identityQuery.error ??
    focusedWorkItemQuery.error ??
    roomsQuery.error;
  if (queryError) {
    return (
      <WorkItemsError
        error={queryError}
        isRetrying={
          workItemsQuery.isFetching ||
          identityQuery.isFetching ||
          focusedWorkItemQuery.isFetching ||
          roomsQuery.isFetching
        }
        onRetry={() => {
          if (workItemsQuery.isError) void workItemsQuery.refetch();
          if (identityQuery.isError) void identityQuery.refetch();
          if (focusedWorkItemQuery.isError) void focusedWorkItemQuery.refetch();
          if (roomsQuery.isError) void roomsQuery.refetch();
        }}
      />
    );
  }

  const data = workItemsQuery.data;
  const rooms = roomsQuery.data;
  if (!data || !rooms) return <WorkItemsLoading />;
  const items = mergeFocusedWorkItem(data.items, focusedWorkItemQuery.data);
  const focusedWorkItem = focusedWorkItemId
    ? items.find((item) => item.id === focusedWorkItemId)
    : undefined;

  function updateFilters(next: WorkItemDashboardFilters) {
    let nextScope = explicitScope;
    if (next.state === "resolved" && nextScope === "active") {
      nextScope = "completed";
    } else if (
      next.state &&
      next.state !== "resolved" &&
      nextScope === "completed"
    ) {
      nextScope = "active";
    }
    setSearchParams(buildDashboardSearch(next, sort, viewMode, nextScope), {
      replace: true,
    });
  }

  // A new order is a step the reader can undo, so it pushes a history entry.
  function updateSort(next: WorkItemDashboardSort) {
    setSearchParams(
      buildDashboardSearch(filters, next, viewMode, explicitScope),
    );
  }

  function updateViewMode(next: WorkItemViewMode) {
    writeStoredWorkItemViewMode(next);
    setSearchParams(
      buildDashboardSearch(filters, sort, next, explicitScope, false),
      { replace: true },
    );
  }

  function updateScope(
    next: WorkItemDashboardScope,
    options?: { clearState?: boolean },
  ) {
    const shouldClearState =
      options?.clearState ||
      (next === "active" && filters.state === "resolved") ||
      (next === "completed" &&
        Boolean(filters.state) &&
        filters.state !== "resolved");
    const nextFilters = shouldClearState
      ? { ...filters, state: "" as const }
      : filters;
    setSearchParams(buildDashboardSearch(nextFilters, sort, viewMode, next), {
      replace: true,
    });
  }

  return (
    <WorkItemsLoadedView
      accountId={identityQuery.data?.account.id}
      anotherMe={anotherMeQuery.data}
      currentActorId={currentActorId}
      dashboardSearch={dashboardSearch}
      day={day}
      duplicateItem={duplicateItem}
      explicitScope={explicitScope}
      filters={filters}
      focusedCardRef={focusedCardRef}
      focusedWorkItem={focusedWorkItem}
      focusedWorkItemId={focusedWorkItemId}
      initialSelectedIds={initialSelectedIds}
      items={items}
      onCloseDetail={closeDetail}
      onCloseDuplicate={() => setDuplicateItem(undefined)}
      onClosePeek={() => setPeekWorkItem(undefined)}
      onDuplicate={setDuplicateItem}
      onPeek={openPeek}
      onUpdateFilters={updateFilters}
      onUpdateScope={updateScope}
      onUpdateSort={updateSort}
      onUpdateViewMode={updateViewMode}
      peekWorkItem={peekWorkItem}
      rooms={rooms.items}
      roomDisplayOptions={
        anotherMeQuery.data?.room_id
          ? { anotherMe: { roomId: anotherMeQuery.data.room_id } }
          : undefined
      }
      sort={sort}
      tenantId={tenantId}
      viewMode={viewMode}
    />
  );
}

function WorkItemsLoadedView({
  accountId,
  anotherMe,
  currentActorId,
  dashboardSearch,
  day,
  duplicateItem,
  explicitScope,
  filters,
  focusedCardRef,
  focusedWorkItem,
  focusedWorkItemId,
  initialSelectedIds,
  items,
  onCloseDetail,
  onCloseDuplicate,
  onClosePeek,
  onDuplicate,
  onPeek,
  onUpdateFilters,
  onUpdateScope,
  onUpdateSort,
  onUpdateViewMode,
  peekWorkItem,
  rooms,
  roomDisplayOptions,
  sort,
  tenantId,
  viewMode,
}: {
  accountId?: string;
  anotherMe?: TeamHubAnotherMe;
  currentActorId?: string;
  dashboardSearch: string;
  day: Date;
  duplicateItem?: TeamHubWorkItem;
  explicitScope?: WorkItemDashboardScope;
  filters: WorkItemDashboardFilters;
  focusedCardRef: RefCallback<HTMLAnchorElement>;
  focusedWorkItem?: TeamHubWorkItem;
  focusedWorkItemId?: string;
  initialSelectedIds?: readonly string[];
  items: TeamHubWorkItem[];
  onCloseDetail: () => void;
  onCloseDuplicate: () => void;
  onClosePeek: () => void;
  onDuplicate: (item: TeamHubWorkItem) => void;
  onPeek: (item: TeamHubWorkItem, card: HTMLAnchorElement) => void;
  onUpdateFilters: (next: WorkItemDashboardFilters) => void;
  onUpdateScope: (
    next: WorkItemDashboardScope,
    options?: { clearState?: boolean },
  ) => void;
  onUpdateSort: (next: WorkItemDashboardSort) => void;
  onUpdateViewMode: (next: WorkItemViewMode) => void;
  peekWorkItem?: TeamHubWorkItem;
  rooms: TeamHubRoomListItem[];
  roomDisplayOptions?: WorkItemRoomDisplayOptions;
  sort: WorkItemDashboardSort;
  tenantId: string;
  viewMode: WorkItemViewMode;
}) {
  const t = useT();
  const [closedExpanded, setClosedExpanded] = useState(true);
  const [searchParams, setSearchParams] = useSearchParams();
  const wantsCreateFromQuery = searchParams.get("new") === "1";
  const [createDialogOpen, setCreateDialogOpen] =
    useState(wantsCreateFromQuery);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [commitmentsOpen, setCommitmentsOpen] = useState(false);
  const boardDrag = useWorkItemBoardDragState({ t, tenantId });
  const holdBoardOpenForDrag = viewMode === "board" && boardDrag.isBusy;

  useEffect(() => {
    if (!wantsCreateFromQuery) return;
    setCreateDialogOpen(true);
    const next = new URLSearchParams(searchParams);
    next.delete("new");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, wantsCreateFromQuery]);

  useEffect(() => {
    function handleCreateShortcut(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.key.toLowerCase() !== "c"
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        document.querySelector(
          'dialog[open], [role="dialog"][aria-modal="true"], [role="menu"]',
        )
      ) {
        return;
      }
      event.preventDefault();
      setCreateDialogOpen(true);
    }
    window.addEventListener("keydown", handleCreateShortcut);
    return () => window.removeEventListener("keydown", handleCreateShortcut);
  }, []);
  const [collapsedListGroups, setCollapsedListGroups] = useState<
    ReadonlySet<DashboardColumnId>
  >(() => new Set());
  const [completedVisibleLimit, setCompletedVisibleLimit] =
    useState(COMPLETED_PAGE_SIZE);
  const [batchConfirm, setBatchConfirm] = useState<BatchConfirmState | null>(
    null,
  );

  const secondaryMoreCount =
    Number(filters.archived) +
    Number(sort !== DEFAULT_WORK_ITEM_DASHBOARD_SORT);
  const activeSecondaryFilterCount =
    Number(Boolean(filters.room)) +
    Number(Boolean(filters.goal)) +
    Number(Boolean(filters.state)) +
    Number(Boolean(filters.priority)) +
    Number(filters.assignment !== "all") +
    Number(Boolean(filters.execution)) +
    secondaryMoreCount;
  const roomFilter = createWorkItemRoomFilterModel(
    rooms,
    items,
    t,
    roomDisplayOptions,
  );
  const goalOptions = useMemo(() => {
    const byId = new Map<string, string>();
    for (const item of items) {
      if (item.goal_id) {
        byId.set(item.goal_id, item.goal_title || item.goal_id);
      }
    }
    if (filters.goal && !byId.has(filters.goal)) {
      byId.set(filters.goal, filters.goal);
    }
    return [...byId.entries()]
      .map(([id, label]) => ({ id, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [filters.goal, items]);
  const selectedGoalLabel = filters.goal
    ? (goalOptions.find((option) => option.id === filters.goal)?.label ??
      filters.goal)
    : "";
  const filteredItems = items.filter(
    (item) =>
      matchesWorkItemText(item, filters.text) &&
      roomFilter.matches(item, filters.room) &&
      (!filters.goal || item.goal_id === filters.goal) &&
      (!filters.state || item.state === filters.state) &&
      (filters.assignment !== "unassigned" ||
        (Array.isArray(item.assignees) ? item.assignees.length === 0 : true)),
  );
  const orderedItems = sortWorkItems(filteredItems, sort);
  const activeItems = orderedItems.filter((item) => item.state !== "resolved");
  const completedItems = orderedItems.filter(
    (item) => item.state === "resolved",
  );
  const effectiveScope: WorkItemDashboardScope =
    explicitScope ??
    (filters.state === "resolved"
      ? "completed"
      : filters.archived ||
          Boolean(filters.goal) ||
          focusedWorkItem?.state === "resolved"
        ? "all"
        : "active");
  const resetPagingKey = `${effectiveScope}|${dashboardSearch}`;
  const [prevResetPagingKey, setPrevResetPagingKey] = useState(resetPagingKey);
  if (prevResetPagingKey !== resetPagingKey) {
    setPrevResetPagingKey(resetPagingKey);
    setCompletedVisibleLimit(COMPLETED_PAGE_SIZE);
  }
  const visibleColumns = dashboardColumns.filter((column) => {
    if (effectiveScope === "active") return ACTIVE_COLUMN_IDS.has(column.id);
    if (effectiveScope === "completed") {
      return COMPLETED_COLUMN_IDS.has(column.id);
    }
    return true;
  });
  const scopedItems =
    effectiveScope === "active"
      ? activeItems
      : effectiveScope === "completed"
        ? completedItems
        : orderedItems;
  const staleNonRunningTasks =
    effectiveScope === "active" && !filters.archived
      ? activeItems.filter(isStaleNonRunningManagedTask)
      : [];
  const hasActiveFilters = hasWorkItemDashboardFilters(filters);
  const showFilterBar = items.length > 0 || hasActiveFilters;
  const commitmentsAction =
    accountId && currentActorId
      ? {
          label: t(commitmentMessages.title),
          open: () => setCommitmentsOpen(true),
        }
      : undefined;
  const showClearFilters = hasWorkItemDashboardNarrowingFilters(filters);
  // Empty columns would look like missing data, so any active filter that
  // hides every card says why and offers one way back.
  const filtersHideBoard = hasActiveFilters && filteredItems.length === 0;
  // The columns render these exact lists, so the copied Markdown and CSV match them.
  const fullBoardSections = visibleColumns.map((column) => {
    const columnItems = scopedItems.filter(
      (item) => dashboardDisplayColumnFor(item) === column.id,
    );
    const orderedColumnItems =
      column.id === "todo" && sort === DEFAULT_WORK_ITEM_DASHBOARD_SORT
        ? leadUnmetPromises(columnItems, currentActorId, day)
        : columnItems;
    return {
      column,
      items: orderedColumnItems,
    };
  });
  const boardSections: BoardSection[] = fullBoardSections.map(
    ({ column, items: columnItems }) => {
      const capped = COMPLETED_COLUMN_IDS.has(column.id)
        ? columnItems.slice(0, completedVisibleLimit)
        : columnItems;
      return {
        column,
        items: capped,
        totalCount: columnItems.length,
      };
    },
  );
  // In List view, Active scope with 0 active items and existing completed items
  // transitions directly into the Calm State banner + Completed ledger.
  const isListCalmState =
    viewMode === "list" &&
    effectiveScope === "active" &&
    activeItems.length === 0 &&
    completedItems.length > 0 &&
    !filtersHideBoard;
  const listVisibleItems = useMemo(() => {
    if (isListCalmState) {
      return completedItems.slice(0, completedVisibleLimit);
    }
    if (effectiveScope === "completed") {
      return scopedItems.slice(0, completedVisibleLimit);
    }
    // Build from fullBoardSections so Todo still leads with unmet promises.
    const byColumn = new Map(
      fullBoardSections.map(
        ({ column, items: colItems }) => [column.id, colItems] as const,
      ),
    );
    const ordered: TeamHubWorkItem[] = [];
    for (const id of LIST_STATUS_GROUP_ORDER) {
      const colItems = byColumn.get(id);
      if (colItems?.length) ordered.push(...colItems);
    }
    return ordered;
  }, [
    completedItems,
    completedVisibleLimit,
    effectiveScope,
    fullBoardSections,
    isListCalmState,
    scopedItems,
  ]);
  const listRemainingCount = isListCalmState
    ? Math.max(0, completedItems.length - listVisibleItems.length)
    : effectiveScope === "completed"
      ? Math.max(0, scopedItems.length - listVisibleItems.length)
      : 0;
  const listStatusCounts: WorkItemStatusCount[] = useMemo(() => {
    const scopeIds = LIST_STATUS_GROUP_ORDER.filter((id) => {
      if (effectiveScope === "active") return ACTIVE_COLUMN_IDS.has(id);
      if (effectiveScope === "completed") return COMPLETED_COLUMN_IDS.has(id);
      return true;
    });
    const counts = new Map<DashboardColumnId, number>();
    for (const item of scopedItems) {
      const colId = dashboardDisplayColumnFor(item);
      counts.set(colId, (counts.get(colId) ?? 0) + 1);
    }
    return scopeIds.map((id) => ({
      count: counts.get(id) ?? 0,
      id,
      label: t(dashboardColumnById.get(id)!.label),
    }));
  }, [effectiveScope, scopedItems, t]);
  const recentCompletedItems =
    effectiveScope === "active" &&
    !hasActiveFilters &&
    activeItems.length > 0 &&
    completedItems.length > 0
      ? completedItems.slice(0, RECENT_COMPLETED_PREVIEW_LIMIT)
      : undefined;

  // Visible items in exact DOM order across List, Board, and Factory so selection
  // and keyboard navigation automatically skip collapsed rails and hidden groups.
  const shownItems = useMemo(() => {
    if (filtersHideBoard) return [];
    if (viewMode === "factory") return orderedItems;
    if (viewMode === "list") {
      return groupWorkItemsForList(listVisibleItems).flatMap((group) =>
        collapsedListGroups.has(group.id) ? [] : group.items,
      );
    }
    return boardSections.flatMap(({ column, items: columnItems }) =>
      column.id === "closed" && !closedExpanded ? [] : columnItems,
    );
  }, [
    boardSections,
    closedExpanded,
    collapsedListGroups,
    filtersHideBoard,
    listVisibleItems,
    orderedItems,
    viewMode,
  ]);
  const keyboardFocusId = useWorkItemKeyboardNav(shownItems, onPeek, {
    enabled:
      viewMode !== "factory" && !filtersHideBoard && shownItems.length > 0,
  });
  const selection = useWorkItemSelection({
    initialSelectedIds,
    items: shownItems,
    tenantId,
  });
  const hasSelection = selection.count > 0;
  const exportSections = fullBoardSections.map(
    ({ column, items: columnItems }) => ({
      items: columnItems,
      label: t(column.label),
    }),
  );
  const boardMarkdown = workItemBoardMarkdown({
    filters: activeFilterLabels(filters, roomFilter.options, goalOptions, t),
    origin: window.location.origin,
    sections: exportSections,
    sortLabel: t(sortMessages[sort]),
    tenantId,
  });
  const boardCsv = workItemBoardCsv({
    origin: window.location.origin,
    roomLabel: roomFilter.originLabel,
    sections: exportSections,
    tenantId,
  });
  const navigate = useNavigate();
  const handleOpenWorkItem = useCallback(
    (targetId: string) => {
      void navigate({
        pathname: dashboardWorkItemPath(tenantId, targetId),
        search: dashboardSearch,
      });
    },
    [dashboardSearch, navigate, tenantId],
  );
  const handleResolveOne = (item: TeamHubWorkItem) => {
    void selection.resolveItems([item]);
  };
  const handleConfirmBatch = () => {
    if (!batchConfirm) return;
    const { items: targetItems, kind } = batchConfirm;
    setBatchConfirm(null);
    if (kind === "resolve") {
      void selection.resolveItems(targetItems);
    } else {
      void selection.archiveItems(targetItems);
    }
  };
  const handleToggleListGroup = (groupId: DashboardColumnId) => {
    setCollapsedListGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };
  const handleExpandListGroup = (groupId: DashboardColumnId) => {
    setCollapsedListGroups((current) => {
      if (!current.has(groupId)) return current;
      const next = new Set(current);
      next.delete(groupId);
      return next;
    });
  };
  const scopeTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const scopeTabs: readonly {
    count: number;
    id: WorkItemDashboardScope;
    label: string;
  }[] = [
    { count: activeItems.length, id: "active", label: t(vm.scopeActive) },
    {
      count: completedItems.length,
      id: "completed",
      label: t(vm.scopeCompleted),
    },
    { count: orderedItems.length, id: "all", label: t(vm.scopeAll) },
  ];
  function handleScopeTabKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (scopeTabs.length === 0) return;
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % scopeTabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + scopeTabs.length) % scopeTabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = scopeTabs.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const target = scopeTabs[nextIndex];
    if (!target) return;
    scopeTabRefs.current[nextIndex]?.focus();
    onUpdateScope(target.id);
  }
  const detailDrawerOpen = Boolean(focusedWorkItem && !peekWorkItem);
  const isSimpleMode = useInterfaceMode()?.simple ?? false;
  const hasUnifiedToggle = useHasUnifiedSidebarToggle();
  const [sidebarCollapsed, setSidebarCollapsed] = useSecondarySidebarCollapsed(
    tenantId,
    "dashboard",
  );
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia("(max-width: 639.98px)").matches;
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return undefined;
    }
    const media = window.matchMedia("(max-width: 639.98px)");
    const sync = () => setIsMobileViewport(media.matches);
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);

  useEffect(() => {
    if (hasUnifiedToggle) return;
    function onKeyDown(event: KeyboardEvent) {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.key !== "\\"
      ) {
        return;
      }
      event.preventDefault();
      setSidebarCollapsed(!sidebarCollapsed);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasUnifiedToggle, setSidebarCollapsed, sidebarCollapsed]);

  const hasMobileViewsActive = showClearFilters || effectiveScope !== "active";
  const sidebarVisible = !sidebarCollapsed || mobileSidebarOpen;

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-app-canvas">
      {sidebarVisible ? (
        <NavigationDrawer
          ariaLabel={t(vm.dashboardSidebar)}
          closeLabel={t(vm.closeDashboardSidebar)}
          mobileBreakpoint="md"
          onClose={() => setMobileSidebarOpen(false)}
          open={mobileSidebarOpen}
        >
          <WorkItemsSidebar
            activeCount={activeItems.length}
            allCount={orderedItems.length}
            completedCount={completedItems.length}
            currentActorId={currentActorId}
            effectiveScope={effectiveScope}
            filters={filters}
            goalOptions={goalOptions}
            items={items}
            mobileOpen={mobileSidebarOpen}
            onCollapse={() => setSidebarCollapsed(true)}
            onMobileClose={() => setMobileSidebarOpen(false)}
            onUpdateFilters={onUpdateFilters}
            onUpdateScope={onUpdateScope}
            roomOptions={roomFilter.options}
            tenantId={tenantId}
          />
        </NavigationDrawer>
      ) : null}
      <main className="work-items-surface flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-app-canvas">
        <header className="work-items-header shrink-0 px-4 py-3 sm:px-8">
          {/* Row 1: Title + count + scope tabs on left; View toggle + Export + mobile Views + New issue on right. */}
          {/* On narrow screens (<sm), Title + Views + New issue share Row 1 and List|Board + Export share Row 2 with no orphan wrap. */}
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2.5">
            <div className="contents sm:flex sm:flex-wrap sm:items-center sm:gap-3">
              <div className="order-1 flex min-w-0 items-center gap-2 sm:order-none sm:gap-2.5">
                {sidebarCollapsed && !hasUnifiedToggle ? (
                  <button
                    aria-expanded={false}
                    aria-label={t(vm.showDashboardSidebar)}
                    className="hidden size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus md:inline-flex"
                    data-testid="expand-dashboard-sidebar"
                    onClick={() => setSidebarCollapsed(false)}
                    title={t(vm.showDashboardSidebar)}
                    type="button"
                  >
                    <Icon icon={SidebarLeftIcon} size={16} />
                  </button>
                ) : null}
                <h1 className="truncate text-lg font-medium tracking-tight text-foreground sm:text-2xl">
                  {t(m.dashboard)}
                </h1>
                <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-app-muted sm:px-2 sm:text-xs">
                  {filteredItems.length === items.length
                    ? t(m.itemCount, { count: items.length })
                    : t(m.filteredCount, {
                        count: items.length,
                        shown: filteredItems.length,
                      })}
                </span>
              </div>
              {showFilterBar && viewMode !== "factory" ? (
                <div
                  aria-label={t(vm.scopeTabs)}
                  className={cn(
                    "order-4 inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg bg-muted p-[3px] max-sm:hidden sm:order-none",
                    !sidebarCollapsed && "md:hidden",
                  )}
                  role="tablist"
                >
                  {scopeTabs.map((tab, index) => {
                    const selected = tab.id === effectiveScope;
                    return (
                      <button
                        aria-selected={selected}
                        className={cn(
                          "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          selected
                            ? "bg-card text-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        key={tab.id}
                        onClick={() => onUpdateScope(tab.id)}
                        onKeyDown={(event) =>
                          handleScopeTabKeyDown(event, index)
                        }
                        ref={(node) => {
                          scopeTabRefs.current[index] = node;
                        }}
                        role="tab"
                        tabIndex={selected ? 0 : -1}
                        type="button"
                      >
                        <span>{tab.label}</span>
                        <span className="tabular-nums opacity-75">
                          ({tab.count})
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
            <div className="contents sm:flex sm:flex-wrap sm:items-center sm:gap-2">
              {!isMobileViewport ? (
                <div className="hidden sm:contents">
                  <div
                    aria-label={t(vm.viewMode)}
                    className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-[3px]"
                    role="group"
                  >
                    <button
                      aria-pressed={viewMode === "list"}
                      className={cn(
                        "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        viewMode === "list"
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => onUpdateViewMode("list")}
                      type="button"
                    >
                      <Icon icon={ListViewIcon} size={14} />
                      <span>{t(vm.viewList)}</span>
                    </button>
                    <button
                      aria-pressed={viewMode === "board"}
                      className={cn(
                        "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        viewMode === "board"
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => onUpdateViewMode("board")}
                      type="button"
                    >
                      <Icon icon={KanbanIcon} size={14} />
                      <span>{t(vm.viewBoard)}</span>
                    </button>
                    <button
                      aria-pressed={viewMode === "factory"}
                      className={cn(
                        "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        viewMode === "factory"
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => onUpdateViewMode("factory")}
                      type="button"
                    >
                      <Icon icon={FactoryIcon} size={14} />
                      <span>{t(vm.viewFactory)}</span>
                    </button>
                  </div>
                  {!isSimpleMode ? (
                    <WorkItemBoardExportMenu
                      csv={boardCsv}
                      csvDisabled={!filteredItems.length}
                      filters={filters}
                      markdown={boardMarkdown}
                      scope={effectiveScope}
                      sort={sort}
                      tenantId={tenantId}
                      viewMode={viewMode}
                    />
                  ) : null}
                </div>
              ) : null}
              <div className="order-2 flex shrink-0 items-center gap-1.5 sm:order-none sm:contents">
                <button
                  aria-expanded={mobileSidebarOpen}
                  aria-haspopup="dialog"
                  className={cn(
                    buttonClassName({
                      className: "rounded-lg px-2 sm:px-2.5 md:hidden",
                      size: "compact",
                      tone: "secondary",
                    }),
                    hasMobileViewsActive &&
                      "border-app-focus/50 bg-app-selected/60 text-app-ink",
                  )}
                  data-testid="mobile-views-trigger"
                  onClick={() => setMobileSidebarOpen(true)}
                  type="button"
                >
                  <Icon icon={FilterHorizontalIcon} size={14} />
                  <span>{t(vm.mobileViewsButton)}</span>
                  {hasMobileViewsActive ? (
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full bg-foreground"
                      data-testid="mobile-views-active-dot"
                    />
                  ) : null}
                </button>
                <Button
                  className="rounded-lg"
                  onClick={() => setCreateDialogOpen(true)}
                  size="compact"
                  tone="primary"
                >
                  {t(m.newIssue)}
                </Button>
              </div>
            </div>
          </div>

          {/* Row 2: Compact search + primary filter pills + More popover (Archived, Sort). */}
          {showFilterBar &&
          (viewMode !== "factory" || hasActiveFilters || isMobileViewport) ? (
            <div
              aria-label={t(m.filters)}
              className="mt-2.5 flex flex-wrap items-center gap-2"
              role="group"
            >
              <label className="select-pill min-h-9 min-w-0 flex-1 cursor-text pr-1.5 focus-within:ring-2 focus-within:ring-app-focus sm:w-52 sm:flex-none">
                <Icon icon={Search01Icon} size={14} />
                <input
                  aria-label={t(m.filterByTitle)}
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-app-placeholder"
                  onChange={(event) =>
                    onUpdateFilters({ ...filters, text: event.target.value })
                  }
                  onKeyDown={(event) => {
                    if (
                      event.nativeEvent.isComposing ||
                      event.keyCode === 229
                    ) {
                      return;
                    }
                    if (event.key === "Escape" && filters.text) {
                      event.preventDefault();
                      event.stopPropagation();
                      onUpdateFilters({ ...filters, text: "" });
                    }
                  }}
                  placeholder={t(m.filterByTitle)}
                  role="searchbox"
                  type="text"
                  value={filters.text}
                />
                {filters.text ? (
                  <button
                    aria-label={t(m.clearTitleFilter)}
                    className="flex size-8 shrink-0 items-center justify-center rounded-sm text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                    onClick={() => onUpdateFilters({ ...filters, text: "" })}
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={12} />
                  </button>
                ) : null}
              </label>
              <div className="inline-flex shrink-0 items-center gap-1.5 sm:hidden">
                {isMobileViewport ? (
                  <div
                    aria-label={t(vm.viewMode)}
                    className="inline-flex h-9 items-center gap-0.5 rounded-lg bg-muted p-[3px]"
                    role="group"
                  >
                    <button
                      aria-label={t(vm.viewList)}
                      aria-pressed={viewMode === "list"}
                      className={cn(
                        "inline-flex size-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        viewMode === "list"
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => onUpdateViewMode("list")}
                      title={t(vm.viewList)}
                      type="button"
                    >
                      <Icon icon={ListViewIcon} size={14} />
                    </button>
                    <button
                      aria-label={t(vm.viewBoard)}
                      aria-pressed={viewMode === "board"}
                      className={cn(
                        "inline-flex size-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        viewMode === "board"
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => onUpdateViewMode("board")}
                      title={t(vm.viewBoard)}
                      type="button"
                    >
                      <Icon icon={KanbanIcon} size={14} />
                    </button>
                    <button
                      aria-label={t(vm.viewFactory)}
                      aria-pressed={viewMode === "factory"}
                      className={cn(
                        "inline-flex size-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        viewMode === "factory"
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => onUpdateViewMode("factory")}
                      title={t(vm.viewFactory)}
                      type="button"
                    >
                      <Icon icon={FactoryIcon} size={14} />
                    </button>
                  </div>
                ) : null}
                <button
                  aria-expanded={mobileFiltersOpen}
                  className="select-pill min-h-9 shrink-0"
                  onClick={() => setMobileFiltersOpen((open) => !open)}
                  type="button"
                >
                  {activeSecondaryFilterCount > 0
                    ? t(m.filtersCount, { count: activeSecondaryFilterCount })
                    : t(m.filtersButton)}
                </button>
              </div>
              <div
                className={cn(
                  "w-full flex-wrap items-center gap-2 sm:contents",
                  mobileFiltersOpen ? "flex" : "hidden",
                )}
              >
                <Select
                  aria-label={t(m.room)}
                  onValueChange={(room) =>
                    onUpdateFilters({ ...filters, room })
                  }
                  value={filters.room}
                  variant="pill"
                >
                  <SelectItem value="">{t(m.allRooms)}</SelectItem>
                  {roomFilter.options.map((option) => (
                    <SelectItem key={option.id} value={option.id}>
                      {option.label}
                    </SelectItem>
                  ))}
                </Select>
                <Select
                  aria-label={t(m.priority)}
                  onValueChange={(priority) =>
                    onUpdateFilters({
                      ...filters,
                      priority: priority as WorkItemDashboardPriority | "",
                    })
                  }
                  value={filters.priority}
                  variant="pill"
                >
                  <SelectItem value="">{t(m.allPriorities)}</SelectItem>
                  {WORK_ITEM_DASHBOARD_PRIORITIES.map((priority) => (
                    <SelectItem key={priority} value={priority}>
                      {workItemPriorityLabel(priority, t)}
                    </SelectItem>
                  ))}
                </Select>
                <Select
                  aria-label={t(m.assignment)}
                  onValueChange={(assignment) =>
                    onUpdateFilters({
                      ...filters,
                      assignment: assignment as WorkItemDashboardAssignment,
                    })
                  }
                  value={filters.assignment}
                  variant="pill"
                >
                  {WORK_ITEM_DASHBOARD_ASSIGNMENTS.map((assignment) => (
                    <SelectItem key={assignment} value={assignment}>
                      {t(assignmentMessages[assignment])}
                    </SelectItem>
                  ))}
                </Select>
                {!isSimpleMode || filters.execution ? (
                  <Select
                    aria-label={t(m.execution)}
                    onValueChange={(execution) =>
                      onUpdateFilters({
                        ...filters,
                        execution: execution as
                          | WorkItemDashboardExecutionStatus
                          | "",
                      })
                    }
                    value={filters.execution}
                    variant="pill"
                  >
                    <SelectItem value="">{t(m.allExecutionStates)}</SelectItem>
                    {WORK_ITEM_DASHBOARD_EXECUTION_STATUSES.map((execution) => (
                      <SelectItem key={execution} value={execution}>
                        {t(executionMessages[execution])}
                      </SelectItem>
                    ))}
                  </Select>
                ) : null}
                {!isSimpleMode && mobileFiltersOpen ? (
                  <div className="sm:hidden">
                    <WorkItemBoardExportMenu
                      csv={boardCsv}
                      csvDisabled={!filteredItems.length}
                      filters={filters}
                      markdown={boardMarkdown}
                      scope={effectiveScope}
                      sort={sort}
                      tenantId={tenantId}
                      viewMode={viewMode}
                    />
                  </div>
                ) : null}
                {filters.goal ? (
                  <button
                    aria-label={t(m.clearGoalFilter)}
                    className="select-pill border-app-focus/50 bg-app-selected/60 text-app-ink"
                    onClick={() => onUpdateFilters({ ...filters, goal: "" })}
                    type="button"
                  >
                    <Icon icon={Flag01Icon} size={12} />
                    <span>
                      {t(m.filterGoalSummary, { name: selectedGoalLabel })}
                    </span>
                    <Icon icon={Cancel01Icon} size={12} />
                  </button>
                ) : null}
                {filters.state ? (
                  <button
                    aria-label={t(vm.clearStatusFilter)}
                    className="select-pill border-app-focus/50 bg-app-selected/60 text-app-ink"
                    onClick={() => onUpdateFilters({ ...filters, state: "" })}
                    type="button"
                  >
                    <span>
                      {t(m.filterStateSummary, {
                        label: t(stateFilterMessages[filters.state]),
                      })}
                    </span>
                    <Icon icon={Cancel01Icon} size={12} />
                  </button>
                ) : null}
                <WorkItemMoreMenu
                  count={secondaryMoreCount}
                  dialogAction={commitmentsAction}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-app-muted">
                      {t(m.archived)}
                    </span>
                    <button
                      aria-pressed={filters.archived}
                      className={cn(
                        "select-pill",
                        filters.archived &&
                          "border-app-focus/50 bg-app-selected/60 text-app-ink",
                      )}
                      data-voice-readonly=""
                      onClick={() =>
                        onUpdateFilters({
                          ...filters,
                          archived: !filters.archived,
                        })
                      }
                      type="button"
                    >
                      {t(m.archived)}
                    </button>
                  </div>
                  <div className="space-y-1">
                    <span className="block text-xs font-medium text-app-muted">
                      {t(m.sort)}
                    </span>
                    <Select
                      aria-label={t(m.sort)}
                      className="w-full"
                      onValueChange={(value) =>
                        onUpdateSort(createWorkItemDashboardSort(value))
                      }
                      value={sort}
                      variant="pill"
                    >
                      {WORK_ITEM_DASHBOARD_SORTS.map((option) => (
                        <SelectItem key={option} value={option}>
                          {t(sortMessages[option])}
                        </SelectItem>
                      ))}
                    </Select>
                  </div>
                </WorkItemMoreMenu>
                {showClearFilters ? (
                  <button
                    className="select-pill"
                    onClick={() =>
                      onUpdateFilters(clearWorkItemDashboardFilters(filters))
                    }
                    type="button"
                  >
                    {t(m.clearFilters)}
                  </button>
                ) : null}
                {!hasSelection && shownItems.length > 0 ? (
                  <button
                    className="select-pill"
                    disabled={selection.pending}
                    onClick={selection.selectAll}
                    title={t(m.selectAllTitle)}
                    type="button"
                  >
                    {t(m.selectAll)}
                  </button>
                ) : null}
                {effectiveScope === "completed" &&
                !filters.archived &&
                completedItems.length > 0 ? (
                  <div className="sm:ml-auto">
                    <Button
                      data-voice-risk="never"
                      disabled={selection.pending || selection.undoing}
                      onClick={() =>
                        setBatchConfirm({
                          items: completedItems,
                          kind: "archive",
                        })
                      }
                      size="compact"
                      tone="secondary"
                    >
                      {t(vm.archiveCompleted, { count: completedItems.length })}
                    </Button>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </header>

        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {staleNonRunningTasks.length > 0 &&
            !filtersHideBoard &&
            viewMode !== "factory" ? (
              <div
                className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-app-border bg-muted/40 px-5 py-2 text-xs sm:px-8"
                data-testid="stale-tasks-cleanup-banner"
                role="region"
              >
                <span className="tabular-nums text-app-body">
                  {t(vm.staleTasksNotice, {
                    count: staleNonRunningTasks.length,
                  })}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    data-voice-risk="never"
                    disabled={selection.pending || selection.undoing}
                    onClick={() =>
                      setBatchConfirm({
                        items: staleNonRunningTasks,
                        kind: "resolve",
                      })
                    }
                    size="compact"
                    tone="secondary"
                  >
                    {t(vm.markAllComplete)}
                  </Button>
                  <Button
                    data-voice-risk="never"
                    disabled={selection.pending || selection.undoing}
                    onClick={() =>
                      setBatchConfirm({
                        items: staleNonRunningTasks,
                        kind: "archive",
                      })
                    }
                    size="compact"
                    tone="ghost"
                  >
                    {t(vm.archiveAll)}
                  </Button>
                </div>
              </div>
            ) : null}
            {filtersHideBoard ? (
              <section
                aria-label={t(m.noMatchingItems)}
                className="flex min-h-0 flex-1 items-center justify-center px-6 py-12 text-center"
              >
                <div role="status">
                  <h2 className="text-sm font-semibold text-app-ink">
                    {t(m.noMatchingItems)}
                  </h2>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {t(
                      filters.text.trim()
                        ? m.noMatchingTitleHint
                        : m.noMatchingFiltersHint,
                    )}
                  </p>
                  <Button
                    className="mt-4"
                    onClick={() =>
                      onUpdateFilters(clearWorkItemDashboardFilters(filters))
                    }
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.clearFilters)}
                  </Button>
                </div>
              </section>
            ) : viewMode === "factory" ? (
              <Suspense fallback={<WorkItemsLoading />}>
                <WorkItemsFactoryView
                  anotherMe={anotherMe}
                  dashboardSearch={dashboardSearch}
                  items={orderedItems}
                  onPeek={onPeek}
                  onQuickCreate={() => setCreateDialogOpen(true)}
                  originRoomLabel={roomFilter.originLabel}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : items.length > 0 &&
              scopedItems.length === 0 &&
              !holdBoardOpenForDrag &&
              !isListCalmState &&
              (!hasActiveFilters ||
                (effectiveScope === "active" && completedItems.length > 0)) ? (
              <>
                <WorkItemSelectionBar
                  search={dashboardSearch}
                  selection={selection}
                  shownItems={shownItems}
                  tenantId={tenantId}
                />
                <section className="flex min-h-0 flex-1 items-center justify-center px-6 py-12 text-center">
                  <div role="status">
                    <h2 className="text-sm font-semibold text-app-ink">
                      {t(
                        effectiveScope === "completed"
                          ? vm.noCompletedItems
                          : vm.noActiveItems,
                      )}
                    </h2>
                    <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                      {effectiveScope === "completed"
                        ? t(vm.noCompletedItemsHint)
                        : t(vm.allItemsCompletedHint, {
                            count: completedItems.length,
                          })}
                    </p>
                    <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                      {effectiveScope === "active" &&
                      completedItems.length > 0 ? (
                        <Button
                          onClick={() => onUpdateScope("completed")}
                          size="compact"
                          tone="secondary"
                        >
                          {t(vm.viewCompletedTab, {
                            count: completedItems.length,
                          })}
                        </Button>
                      ) : null}
                      {effectiveScope === "active" ? (
                        <Button
                          className="rounded-lg"
                          onClick={() => setCreateDialogOpen(true)}
                          size="compact"
                          tone="ghost"
                        >
                          <Icon icon={PlusSignIcon} size={14} />
                          <span>{t(m.newIssue)}</span>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </section>
              </>
            ) : items.length || showFilterBar ? (
              viewMode === "list" ? (
                <>
                  <WorkItemSelectionBar
                    search={dashboardSearch}
                    selection={selection}
                    shownItems={shownItems}
                    tenantId={tenantId}
                  />
                  <WorkItemListView
                    archiveCompletedCount={
                      isListCalmState && !filters.archived
                        ? completedItems.length
                        : 0
                    }
                    calmBanner={isListCalmState}
                    collapsedGroups={collapsedListGroups}
                    compactForDrawer={detailDrawerOpen}
                    focusedCardRef={focusedCardRef}
                    focusedWorkItemId={focusedWorkItemId}
                    items={listVisibleItems}
                    keyboardFocusId={keyboardFocusId}
                    onArchiveCompleted={
                      isListCalmState && !filters.archived
                        ? () =>
                            setBatchConfirm({
                              items: completedItems,
                              kind: "archive",
                            })
                        : undefined
                    }
                    onDuplicate={onDuplicate}
                    onExpandGroup={handleExpandListGroup}
                    onLoadMore={
                      listRemainingCount > 0
                        ? () =>
                            setCompletedVisibleLimit(
                              (current) => current + COMPLETED_PAGE_SIZE,
                            )
                        : undefined
                    }
                    onPeek={onPeek}
                    onQuickCreate={() => setCreateDialogOpen(true)}
                    onResolve={handleResolveOne}
                    onToggleGroup={handleToggleListGroup}
                    onViewAllCompleted={() => onUpdateScope("completed")}
                    originRoomLabel={roomFilter.originLabel}
                    recentCompletedItems={recentCompletedItems}
                    remainingCount={listRemainingCount}
                    rooms={rooms}
                    search={dashboardSearch}
                    selection={selection}
                    statusCounts={
                      isSimpleMode && (!sidebarCollapsed || isMobileViewport)
                        ? undefined
                        : listStatusCounts
                    }
                    tenantId={tenantId}
                    totalCompletedCount={completedItems.length}
                  />
                </>
              ) : (
                <WorkItemBoard
                  boardDrag={boardDrag}
                  closedExpanded={closedExpanded}
                  effectiveScope={effectiveScope}
                  focusedCardRef={focusedCardRef}
                  focusedWorkItemId={focusedWorkItemId}
                  keyboardFocusId={keyboardFocusId}
                  onDuplicate={onDuplicate}
                  onLoadMoreCompleted={() =>
                    setCompletedVisibleLimit(
                      (current) => current + COMPLETED_PAGE_SIZE,
                    )
                  }
                  onOpenWorkItem={handleOpenWorkItem}
                  onPeek={onPeek}
                  onQuickCreate={() => setCreateDialogOpen(true)}
                  onResolve={handleResolveOne}
                  onSetClosedExpanded={setClosedExpanded}
                  originRoomLabel={roomFilter.originLabel}
                  search={dashboardSearch}
                  sections={boardSections}
                  selection={selection}
                  shownItems={shownItems}
                  tenantId={tenantId}
                />
              )
            ) : (
              <section className="flex min-h-0 flex-1 items-center justify-center px-6 py-12 text-center">
                <div className="w-full max-w-md rounded-xl border border-border bg-muted/25 px-8 py-10">
                  <span className="mx-auto flex size-10 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground">
                    <Icon icon={CheckListIcon} size={16} />
                  </span>
                  <h2 className="mt-4 text-sm font-medium text-app-ink">
                    {t(m.noWorkItems)}
                  </h2>
                  <p className="mx-auto mt-1.5 max-w-xs text-xs leading-relaxed text-muted-foreground">
                    {t(m.emptyBoardHint)}
                  </p>
                  <div className="mt-5 flex flex-wrap justify-center gap-2">
                    {commitmentsAction && (
                      <Button
                        aria-haspopup="dialog"
                        onClick={commitmentsAction.open}
                      >
                        {commitmentsAction.label}
                      </Button>
                    )}
                    <Button
                      className="rounded-lg"
                      onClick={() => setCreateDialogOpen(true)}
                      size="default"
                      tone="primary"
                    >
                      {t(m.newIssue)}
                    </Button>
                  </div>
                </div>
              </section>
            )}
          </div>
          {detailDrawerOpen && focusedWorkItem ? (
            <WorkItemDetailDrawer
              currentActorId={currentActorId}
              item={focusedWorkItem}
              onClose={onCloseDetail}
              onOpenWorkItem={handleOpenWorkItem}
              originRoomLabel={roomFilter.originLabel(focusedWorkItem)}
              rooms={rooms}
              search={dashboardSearch}
              statusBadge={
                <WorkItemStatus
                  status={dashboardDisplayColumnFor(focusedWorkItem)}
                />
              }
              tenantId={tenantId}
            />
          ) : null}
        </div>

        {peekWorkItem ? (
          <WorkItemPeek
            key={peekWorkItem.id}
            onClose={onClosePeek}
            onOpenWorkItem={handleOpenWorkItem}
            originRoomLabel={roomFilter.originLabel(peekWorkItem)}
            rooms={rooms}
            search={dashboardSearch}
            tenantId={tenantId}
            workItem={peekWorkItem}
          />
        ) : null}
        {commitmentsOpen && accountId && currentActorId && (
          <Suspense
            fallback={<span role="status">{t(commonMessages.loading)}</span>}
          >
            <CommitmentDialog
              key={JSON.stringify([accountId, tenantId, currentActorId])}
              accountId={accountId}
              actorId={currentActorId}
              rooms={rooms}
              tenantId={tenantId}
              onClose={() => setCommitmentsOpen(false)}
            />
          </Suspense>
        )}
        {createDialogOpen ? (
          <WorkItemCreateDialog
            onClose={() => setCreateDialogOpen(false)}
            roomLabel={(room) =>
              workItemRoomDisplayName(room, t, roomDisplayOptions)
            }
            rooms={rooms}
            tenantId={tenantId}
          />
        ) : null}
        {duplicateItem ? (
          <WorkItemCreateDialog
            initial={workItemDuplicateDraft(duplicateItem)}
            key={duplicateItem.id}
            onClose={onCloseDuplicate}
            roomLabel={(room) =>
              workItemRoomDisplayName(room, t, roomDisplayOptions)
            }
            rooms={rooms}
            tenantId={tenantId}
          />
        ) : null}
        {batchConfirm ? (
          <ModalDialog
            footer={
              <div className="flex items-center justify-end gap-2">
                <Button
                  onClick={() => setBatchConfirm(null)}
                  size="compact"
                  tone="secondary"
                >
                  {t(commonMessages.cancel)}
                </Button>
                <Button
                  data-voice-risk="never"
                  onClick={handleConfirmBatch}
                  size="compact"
                  tone="primary"
                >
                  {t(
                    batchConfirm.kind === "resolve"
                      ? vm.markAllComplete
                      : m.archive,
                  )}
                </Button>
              </div>
            }
            onCancel={() => setBatchConfirm(null)}
            onClose={() => setBatchConfirm(null)}
            size="sm"
            title={t(
              batchConfirm.kind === "resolve"
                ? vm.confirmResolveTitle
                : vm.confirmArchiveTitle,
              { count: batchConfirm.items.length },
            )}
          >
            <p className="px-5 py-4 text-sm leading-6 text-app-muted">
              {t(
                batchConfirm.kind === "resolve"
                  ? vm.confirmResolveDescription
                  : vm.confirmArchiveDescription,
              )}
            </p>
          </ModalDialog>
        ) : null}
      </main>
    </div>
  );
}

/**
 * Adaptive Auto-Rail Kanban board: empty columns (and a collapsed Closed
 * column) collapse into 48px vertical rails with click-to-pin, drag-over drop
 * affordance, and a `+` quick-create trigger on Todo, while a single expanded
 * active column switches to a multi-column responsive card grid.
 */
function WorkItemBoard({
  boardDrag,
  closedExpanded,
  effectiveScope,
  focusedCardRef,
  focusedWorkItemId,
  keyboardFocusId,
  onDuplicate,
  onLoadMoreCompleted,
  onOpenWorkItem,
  onPeek,
  onQuickCreate,
  onResolve,
  onSetClosedExpanded,
  originRoomLabel,
  search,
  sections,
  selection,
  shownItems,
  tenantId,
}: {
  boardDrag: ReturnType<typeof useWorkItemBoardDragState>;
  closedExpanded: boolean;
  effectiveScope: WorkItemDashboardScope;
  focusedCardRef: RefCallback<HTMLAnchorElement>;
  focusedWorkItemId?: string;
  keyboardFocusId?: string;
  onDuplicate: (item: TeamHubWorkItem) => void;
  onLoadMoreCompleted: () => void;
  onOpenWorkItem?: (workItemId: string) => void;
  onPeek: (item: TeamHubWorkItem, card: HTMLAnchorElement) => void;
  onQuickCreate: () => void;
  onResolve: (item: TeamHubWorkItem) => void;
  onSetClosedExpanded: (
    updater: boolean | ((expanded: boolean) => boolean),
  ) => void;
  originRoomLabel: (item: TeamHubWorkItem) => string;
  search: string;
  sections: BoardSection[];
  selection: ReturnType<typeof useWorkItemSelection>;
  shownItems: TeamHubWorkItem[];
  tenantId: string;
}) {
  const t = useT();
  const {
    closeGuard,
    dragError,
    setDragError: onSetDragError,
    transitionMutation,
  } = boardDrag;
  const [draggingItemId, setDraggingItemId] = useState<string | null>(null);
  const [dragOverColumn, setDragOverColumn] =
    useState<DashboardColumnId | null>(null);
  const [pinnedExpandedColumns, setPinnedExpandedColumns] = useState<
    ReadonlySet<DashboardColumnId>
  >(() => new Set());
  const [selectedMobileColumn, setSelectedMobileColumn] =
    useState<DashboardColumn["id"]>();
  const columnTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const focusedItemColumn = focusedWorkItemId
    ? sections.find(({ items }) =>
        items.some((item) => item.id === focusedWorkItemId),
      )?.column.id
    : undefined;
  const fallbackColumn = defaultMobileBoardColumn(sections);
  const activeMobileColumn: DashboardColumn["id"] =
    selectedMobileColumn &&
    sections.some(({ column }) => column.id === selectedMobileColumn)
      ? selectedMobileColumn
      : (focusedItemColumn ?? fallbackColumn);
  const hasSelection = selection.count > 0;
  const draggedItem = draggingItemId
    ? shownItems.find((item) => item.id === draggingItemId)
    : undefined;

  function canDropInColumn(columnId: DashboardColumnId) {
    if (!draggedItem) return true;
    return workItemTransitionForColumn(draggedItem, columnId) !== null;
  }

  function isColumnCollapsedRail(section: BoardSection): boolean {
    const { column, totalCount } = section;
    const activeDragHover =
      dragOverColumn === column.id && canDropInColumn(column.id);
    if (column.id === "closed" && !closedExpanded) {
      return !activeDragHover;
    }
    return (
      totalCount === 0 &&
      !pinnedExpandedColumns.has(column.id) &&
      !activeDragHover
    );
  }

  function pinColumnExpanded(columnId: DashboardColumnId) {
    if (columnId === "closed" && !closedExpanded) {
      onSetClosedExpanded(true);
    }
    setPinnedExpandedColumns((current) => {
      if (current.has(columnId)) return current;
      const next = new Set(current);
      next.add(columnId);
      return next;
    });
  }

  function unpinColumnExpanded(columnId: DashboardColumnId) {
    setPinnedExpandedColumns((current) => {
      if (!current.has(columnId)) return current;
      const next = new Set(current);
      next.delete(columnId);
      return next;
    });
  }

  function handleColumnDrop(
    event: ReactDragEvent<HTMLElement>,
    columnId: DashboardColumnId,
  ) {
    event.preventDefault();
    const droppedId =
      draggingItemId ??
      event.dataTransfer?.getData("application/x-linger-work-item") ??
      event.dataTransfer?.getData("text/plain") ??
      "";
    setDraggingItemId(null);
    setDragOverColumn(null);
    if (!droppedId) return;
    const item = shownItems.find((candidate) => candidate.id === droppedId);
    if (!item) return;
    const spec = workItemTransitionForColumn(item, columnId);
    if (!spec) return;
    onSetDragError(null);
    closeGuard.setBlock(null);
    if (columnId === "closed" && !closedExpanded) {
      onSetClosedExpanded(true);
    }
    transitionMutation.mutate(
      {
        expectedVersion: item.version,
        resolution: spec.resolution,
        state: spec.state,
        workItemId: item.id,
      },
      {
        onError: (cause) => {
          if (spec.state === "resolved" && isWorkItemCloseGuardError(cause)) {
            closeGuard.setBlock({
              error: cause,
              item,
              resolution: spec.resolution,
            });
            return;
          }
          onSetDragError(
            workItemActionError(cause, t(vm.dragTransitionFailed), t),
          );
        },
      },
    );
  }

  function selectMobileColumn(columnId: DashboardColumn["id"]) {
    setSelectedMobileColumn(columnId);
    if (columnId === "closed") onSetClosedExpanded(true);
    const target = sections.find(({ column }) => column.id === columnId);
    if (target && target.totalCount === 0) {
      pinColumnExpanded(columnId);
    }
  }

  function handleColumnTabKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % sections.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + sections.length) % sections.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = sections.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const target = sections[nextIndex];
    if (!target) return;
    columnTabRefs.current[nextIndex]?.focus();
    selectMobileColumn(target.column.id);
  }

  useEffect(() => {
    const activeIndex = sections.findIndex(
      ({ column }) => column.id === activeMobileColumn,
    );
    if (activeIndex < 0) return;
    columnTabRefs.current[activeIndex]?.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
    });
  }, [activeMobileColumn, sections]);

  const showQuickResolveDropBar =
    effectiveScope === "active" &&
    draggingItemId !== null &&
    (canDropInColumn("done") || canDropInColumn("closed"));

  const sectionRailStates = sections.map((section) =>
    isColumnCollapsedRail(section),
  );
  const expandedColumnCount = sectionRailStates.filter(
    (collapsed) => !collapsed,
  ).length;
  const gridTemplateColumns = sectionRailStates
    .map((collapsed) => (collapsed ? "48px" : "minmax(300px, 1fr)"))
    .join(" ");

  return (
    <>
      <WorkItemSelectionBar
        search={search}
        selection={selection}
        shownItems={shownItems}
        tenantId={tenantId}
      />
      <WorkItemBoardStatusBanners
        closeGuardBlock={closeGuard.block}
        dragError={dragError}
        forceClosing={closeGuard.submitting}
        onDismissCloseGuard={() => closeGuard.setBlock(null)}
        onDismissDragError={() => onSetDragError(null)}
        onForceClose={(reason) => void closeGuard.forceClose(reason)}
        onOpenWorkItem={onOpenWorkItem}
      />
      {showQuickResolveDropBar ? (
        <WorkItemBoardQuickResolveBar
          canDropInColumn={canDropInColumn}
          dragOverColumn={dragOverColumn}
          onDropColumn={handleColumnDrop}
          onSetDragOverColumn={setDragOverColumn}
        />
      ) : null}
      <div
        aria-label={t(m.boardColumns)}
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-app-border px-4 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:hidden"
        role="tablist"
      >
        {sections.map(({ column, totalCount }, index) => {
          const selected = column.id === activeMobileColumn;
          return (
            <button
              aria-selected={selected}
              className={cn(
                "inline-flex min-h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                selected
                  ? "bg-app-selected text-app-ink"
                  : "text-muted-foreground hover:bg-app-hover hover:text-foreground",
              )}
              key={column.id}
              onClick={() => selectMobileColumn(column.id)}
              onKeyDown={(event) => handleColumnTabKeyDown(event, index)}
              ref={(node) => {
                columnTabRefs.current[index] = node;
              }}
              role="tab"
              tabIndex={selected ? 0 : -1}
              type="button"
            >
              <span>{t(column.label)}</span>
              <span className="tabular-nums opacity-75">({totalCount})</span>
            </button>
          );
        })}
      </div>
      <div className="work-items-board workspace-scrollbar min-h-0 flex-1 overflow-x-auto overflow-y-hidden p-4 sm:p-5">
        <div
          className="work-items-board-grid"
          style={{ "--board-cols": gridTemplateColumns } as CSSProperties}
        >
          {sections.map(({ column, items, totalCount }, index) => {
            const collapsedRail = sectionRailStates[index] ?? false;
            const isPinnedEmpty =
              totalCount === 0 && pinnedExpandedColumns.has(column.id);
            const isWideSingleColumn =
              !collapsedRail && expandedColumnCount === 1;
            return (
              <WorkItemColumn
                canAcceptDrop={canDropInColumn(column.id)}
                closedExpanded={closedExpanded}
                collapsedRail={collapsedRail}
                column={column}
                dragOver={dragOverColumn === column.id}
                draggingItemId={draggingItemId}
                focusedCardRef={focusedCardRef}
                focusedWorkItemId={focusedWorkItemId}
                isPinnedEmpty={isPinnedEmpty}
                isSelected={selection.isSelected}
                isWideSingleColumn={isWideSingleColumn}
                items={items}
                key={column.id}
                keyboardFocusId={keyboardFocusId}
                mobileActive={column.id === activeMobileColumn}
                onCardDragEnd={() => {
                  setDraggingItemId(null);
                  setDragOverColumn(null);
                }}
                onCardDragStart={(itemId) => {
                  onSetDragError(null);
                  setDraggingItemId(itemId);
                }}
                onColumnDragLeave={() => {
                  setDragOverColumn((current) =>
                    current === column.id ? null : current,
                  );
                }}
                onColumnDragOver={() => setDragOverColumn(column.id)}
                onColumnDrop={(event) => handleColumnDrop(event, column.id)}
                onDuplicate={onDuplicate}
                onExpandRail={() => pinColumnExpanded(column.id)}
                onLoadMore={
                  totalCount > items.length ? onLoadMoreCompleted : undefined
                }
                onPeek={onPeek}
                onQuickCreate={onQuickCreate}
                onResolve={onResolve}
                onToggleClosed={() =>
                  onSetClosedExpanded((expanded) => !expanded)
                }
                onToggleSelected={selection.toggle}
                onUnpinRail={() => unpinColumnExpanded(column.id)}
                originRoomLabel={originRoomLabel}
                search={search}
                selectionActive={hasSelection}
                tenantId={tenantId}
                totalCount={totalCount}
              />
            );
          })}
        </div>
      </div>
    </>
  );
}

/** Shared selection toolbar rendered above either the Board or List view. */
function WorkItemSelectionBar({
  search,
  selection,
  shownItems,
  tenantId,
}: {
  search: string;
  selection: ReturnType<typeof useWorkItemSelection>;
  shownItems: readonly TeamHubWorkItem[];
  tenantId: string;
}) {
  const t = useT();
  const hasSelection = selection.count > 0;
  if (!hasSelection && !selection.outcome) return null;
  const { allSelected } = selection;
  const selectedItems = shownItems.filter((item) =>
    selection.isSelected(item.id),
  );
  const [left, right] = selectedItems;

  return (
    <div
      aria-label={t(m.selectionLabel)}
      className={cn(
        "flex shrink-0 flex-wrap items-center gap-2 border-b border-app-border px-5 py-2 text-sm sm:px-8",
        !hasSelection && selection.outcome ? "bg-app-surface-soft/50" : "",
      )}
      role="group"
    >
      {hasSelection ? (
        <span className="tabular-nums text-app-body">
          {t(m.selectedCount, { count: selection.count })}
        </span>
      ) : null}
      {hasSelection && shownItems.length > 0 ? (
        <Button
          disabled={selection.pending}
          onClick={allSelected ? selection.deselectAll : selection.selectAll}
          size="compact"
          title={t(allSelected ? m.clearSelectionTitle : m.selectAllTitle)}
          tone="secondary"
        >
          {t(allSelected ? m.deselectAll : m.selectAll)}
        </Button>
      ) : null}
      {hasSelection && shownItems.length > 0 ? (
        <WorkItemSelectionCopyLinks
          disabled={selection.pending}
          items={selectedItems}
          tenantId={tenantId}
        />
      ) : null}
      <DayPlannerAction
        disabled={selection.pending || selection.undoing}
        items={shownItems}
        selected={selectedItems}
        tenantId={tenantId}
      />
      {selectedItems.length === 2 && left && right ? (
        <Link
          className={buttonClassName({ size: "compact" })}
          state={
            {
              boardSearch: search,
              selectedIds: [left.id, right.id],
            } satisfies WorkItemPairNavigationState
          }
          to={workItemPairPath(tenantId, left.id, right.id, search)}
        >
          {t(m.readSideBySide)}
        </Link>
      ) : null}
      {hasSelection && selectedItems.some(isResolvableWorkItem) ? (
        <Button
          data-voice-risk="never"
          disabled={selection.undoing}
          loading={selection.pending}
          onClick={() => void selection.resolveSelected()}
          size="compact"
          tone="secondary"
        >
          {t(vm.markComplete)}
        </Button>
      ) : null}
      {hasSelection ? (
        <Button
          data-voice-risk="never"
          disabled={selection.undoing}
          loading={selection.pending}
          onClick={() => void selection.archive()}
          size="compact"
          tone="secondary"
        >
          {t(m.archive)}
        </Button>
      ) : null}
      {hasSelection ? (
        <Button
          disabled={selection.pending || selection.undoing}
          onClick={selection.clear}
          size="compact"
          tone="ghost"
        >
          {t(m.clear)}
        </Button>
      ) : null}
      {selection.outcome ? (
        <div className="flex flex-wrap items-center gap-2.5">
          <p
            className={
              selection.outcome.failed
                ? "font-medium text-(--app-status-danger-text)"
                : "font-medium text-app-ink"
            }
            role={selection.outcome.failed ? "alert" : "status"}
          >
            {selection.outcome.message}
          </p>
          {selection.canUndo ? (
            <Button
              data-voice-risk="never"
              disabled={selection.pending}
              loading={selection.undoing}
              onClick={() => void selection.undo()}
              size="compact"
              tone="secondary"
            >
              {t(selection.undoing ? vm.undoing : vm.undoAction)}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function mergeFocusedWorkItem(
  items: TeamHubWorkItem[],
  focusedItem?: TeamHubWorkItem,
) {
  if (!focusedItem) return items;
  const focusedIndex = items.findIndex((item) => item.id === focusedItem.id);
  if (focusedIndex < 0) return [...items, focusedItem];
  if (items[focusedIndex]!.version >= focusedItem.version) return items;
  return items.map((item, index) =>
    index === focusedIndex ? focusedItem : item,
  );
}

/** The filters in force, named the way the header names them. */
const priorityMessages: Record<WorkItemDashboardPriority, Message<string>> = {
  high: m.priorityHigh,
  low: m.priorityLow,
  medium: m.priorityMedium,
  urgent: m.priorityUrgent,
};

function activeFilterLabels(
  filters: WorkItemDashboardFilters,
  roomOptions: readonly { id: string; label: string }[],
  goalOptions: readonly { id: string; label: string }[],
  t: ReturnType<typeof useT>,
) {
  const labels: string[] = [];
  if (filters.room) {
    labels.push(
      t(m.filterRoomSummary, {
        name:
          roomOptions.find((option) => option.id === filters.room)?.label ??
          filters.room,
      }),
    );
  }
  if (filters.goal) {
    labels.push(
      t(m.filterGoalSummary, {
        name:
          goalOptions.find((option) => option.id === filters.goal)?.label ??
          filters.goal,
      }),
    );
  }
  if (filters.state) {
    labels.push(
      t(m.filterStateSummary, {
        label: t(stateFilterMessages[filters.state]),
      }),
    );
  }
  if (filters.priority) {
    labels.push(
      t(m.filterPrioritySummary, {
        label: t(priorityMessages[filters.priority]),
      }),
    );
  }
  if (filters.assignment !== "all") {
    labels.push(
      t(m.filterAssignmentSummary, {
        label: t(assignmentMessages[filters.assignment]),
      }),
    );
  }
  if (filters.execution) {
    labels.push(
      t(m.filterExecutionSummary, {
        label: t(executionMessages[filters.execution]),
      }),
    );
  }
  if (filters.text.trim()) {
    labels.push(t(m.filterTitleSummary, { text: filters.text.trim() }));
  }
  if (filters.archived) labels.push(t(m.archived));
  return labels;
}

function WorkItemsLoading() {
  return <AuthenticatedRouteLoading pathname="/dashboard" rooms={[]} />;
}

function WorkItemsError({
  error,
  isRetrying,
  onRetry,
}: {
  error: Error;
  isRetrying: boolean;
  onRetry: () => void;
}) {
  const t = useT();
  const forbidden = error instanceof TeamHubError && error.status === 403;
  return (
    <main
      aria-label={t(m.dashboardError)}
      className="work-items-surface flex min-h-0 flex-1 items-center justify-center bg-app-canvas px-6 py-12 text-center"
      role="alert"
    >
      <div className="max-w-md">
        <h1 className="text-lg text-app-ink">
          {t(forbidden ? m.accessDenied : m.dashboardUnavailable)}
        </h1>
        <p className="mt-2 text-sm leading-6 text-app-muted">
          {error instanceof TeamHubError
            ? teamHubErrorText(error, t)
            : formatSafeUiError(error, t(m.loadFailed))}
        </p>
        <Button className="mt-5" disabled={isRetrying} onClick={onRetry}>
          {isRetrying ? t(m.tryingAgain) : t(commonMessages.tryAgain)}
        </Button>
      </div>
    </main>
  );
}

function WorkItemColumn({
  canAcceptDrop,
  closedExpanded,
  collapsedRail,
  column,
  dragOver,
  draggingItemId,
  focusedCardRef,
  focusedWorkItemId,
  isPinnedEmpty,
  isSelected,
  isWideSingleColumn,
  items,
  keyboardFocusId,
  mobileActive,
  onCardDragEnd,
  onCardDragStart,
  onColumnDragLeave,
  onColumnDragOver,
  onColumnDrop,
  onDuplicate,
  onExpandRail,
  onLoadMore,
  onPeek,
  onQuickCreate,
  onResolve,
  onToggleClosed,
  onToggleSelected,
  onUnpinRail,
  originRoomLabel,
  search,
  selectionActive,
  tenantId,
  totalCount,
}: {
  canAcceptDrop: boolean;
  closedExpanded: boolean;
  collapsedRail: boolean;
  column: DashboardColumn;
  dragOver: boolean;
  draggingItemId: string | null;
  focusedCardRef: RefCallback<HTMLAnchorElement>;
  focusedWorkItemId?: string;
  isPinnedEmpty: boolean;
  isSelected: (workItemId: string) => boolean;
  isWideSingleColumn: boolean;
  items: TeamHubWorkItem[];
  /** The card the board's keys marked, which scrolls and Enter opens. */
  keyboardFocusId?: string;
  /** Whether this column is the active full-width tab below the md breakpoint. */
  mobileActive: boolean;
  onCardDragEnd: () => void;
  onCardDragStart: (workItemId: string) => void;
  onColumnDragLeave: () => void;
  onColumnDragOver: () => void;
  onColumnDrop: (event: ReactDragEvent<HTMLElement>) => void;
  onDuplicate: (item: TeamHubWorkItem) => void;
  onExpandRail: () => void;
  onLoadMore?: () => void;
  onPeek: (item: TeamHubWorkItem, card: HTMLAnchorElement) => void;
  onQuickCreate: () => void;
  onResolve: (item: TeamHubWorkItem) => void;
  onToggleClosed: () => void;
  onToggleSelected: (workItemId: string) => void;
  onUnpinRail: () => void;
  originRoomLabel: (item: TeamHubWorkItem) => string;
  search: string;
  /** Whether any card is selected, which keeps every checkbox in view. */
  selectionActive: boolean;
  tenantId: string;
  totalCount: number;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const isClosed = column.id === "closed";
  const remainingCount = Math.max(0, totalCount - items.length);
  const isEligibleDropHint = draggingItemId !== null && canAcceptDrop;
  const columnLabel = t(column.label);

  const dragHandlers = {
    onDragLeave: (event: ReactDragEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        onColumnDragLeave();
      }
    },
    onDragOver: (event: ReactDragEvent<HTMLElement>) => {
      if (!canAcceptDrop) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      onColumnDragOver();
    },
    onDrop: onColumnDrop,
  };

  if (collapsedRail) {
    const expandLabel =
      isClosed && !closedExpanded
        ? t(m.expandClosed)
        : t(vm.expandColumnRail, { column: columnLabel, count: totalCount });
    return (
      <section
        aria-label={columnLabel}
        className={cn(
          "work-item-column-rail min-h-0 min-w-0 flex-col items-center justify-between px-1 py-2.5",
          mobileActive ? "flex" : "hidden md:flex",
          isEligibleDropHint &&
            !dragOver &&
            "border border-dashed border-app-focus/60",
          dragOver && canAcceptDrop && "bg-accent/35 ring-2 ring-app-focus",
        )}
        data-collapsed-rail="true"
        data-drop-eligible={isEligibleDropHint ? "true" : undefined}
        data-drop-target={dragOver && canAcceptDrop ? "true" : undefined}
        {...dragHandlers}
      >
        <button
          aria-expanded="false"
          aria-label={expandLabel}
          className="flex w-full flex-1 flex-col items-center gap-2 rounded-lg py-1 text-xs font-medium text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          onClick={onExpandRail}
          title={expandLabel}
          type="button"
        >
          <span className="work-item-rail-dot" data-status={column.id} />
          <span className="work-item-rail-label">{columnLabel}</span>
          <span className="tabular-nums text-[11px] opacity-80">
            {totalCount}
          </span>
        </button>
        {column.id === "todo" ? (
          <button
            aria-label={t(vm.quickCreateTodo)}
            className="mt-1 inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-app-border bg-card text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            onClick={onQuickCreate}
            title={t(m.newIssue)}
            type="button"
          >
            <Icon icon={PlusSignIcon} size={14} />
          </button>
        ) : null}
      </section>
    );
  }

  return (
    <section
      aria-label={columnLabel}
      className={cn(
        "work-item-column min-h-0 min-w-0 flex-col rounded-xl transition-colors",
        mobileActive ? "flex" : "hidden md:flex",
        column.id === "waiting" &&
          totalCount > 0 &&
          "border-t-2 border-t-(--app-status-warning-border)",
        isEligibleDropHint &&
          !dragOver &&
          "border border-dashed border-app-focus/50",
        dragOver && canAcceptDrop && "bg-accent/30 ring-2 ring-app-focus",
      )}
      data-drop-eligible={isEligibleDropHint ? "true" : undefined}
      data-drop-target={dragOver && canAcceptDrop ? "true" : undefined}
      {...dragHandlers}
    >
      <header className="flex h-11 shrink-0 items-center justify-between px-2">
        <span className="flex min-w-0 items-center gap-1.5">
          <h2>
            <WorkItemStatus status={column.id} />
          </h2>
          <span className="text-xs tabular-nums text-muted-foreground">
            {totalCount}
          </span>
        </span>
        {isClosed ? (
          <Button
            aria-controls="work-item-column-closed-items"
            aria-expanded={closedExpanded}
            aria-label={t(closedExpanded ? m.collapseClosed : m.expandClosed)}
            onClick={onToggleClosed}
            size="compactIcon"
            title={t(closedExpanded ? m.collapseClosed : m.expandClosed)}
            tone="ghost"
          >
            {closedExpanded ? (
              <Icon icon={ArrowDown01Icon} size={14} />
            ) : (
              <Icon icon={ArrowRight01Icon} size={14} />
            )}
          </Button>
        ) : isPinnedEmpty ? (
          <Button
            aria-expanded="true"
            aria-label={t(vm.collapseColumn, { column: columnLabel })}
            onClick={onUnpinRail}
            size="compactIcon"
            title={t(vm.collapseColumn, { column: columnLabel })}
            tone="ghost"
          >
            <Icon icon={ArrowDown01Icon} size={14} />
          </Button>
        ) : null}
      </header>
      {!isClosed || closedExpanded ? (
        <ul
          className={cn(
            "work-item-column-cards workspace-scrollbar min-h-0 flex-1 overflow-y-auto px-1 pb-2",
            isWideSingleColumn ? "px-2" : "space-y-2",
          )}
          data-wide={isWideSingleColumn ? "true" : undefined}
          id={isClosed ? "work-item-column-closed-items" : undefined}
        >
          {items.length === 0 ? (
            <li className="col-span-full flex flex-col items-center justify-center rounded-lg border border-dashed border-app-border/80 px-3 py-6 text-center text-xs text-app-muted">
              <span>
                {dragOver && canAcceptDrop
                  ? t(vm.dropToColumn, { column: columnLabel })
                  : t(vm.emptyColumnHint, { column: columnLabel })}
              </span>
              {column.id === "todo" && !(dragOver && canAcceptDrop) ? (
                <Button
                  className="mt-2.5 rounded-lg"
                  onClick={onQuickCreate}
                  size="compact"
                  tone="secondary"
                >
                  <Icon icon={PlusSignIcon} size={14} />
                  <span>{t(m.newIssue)}</span>
                </Button>
              ) : null}
            </li>
          ) : null}
          {items.map((item) => (
            <li className="group/card relative" key={item.id}>
              <Link
                aria-label={item.title}
                aria-current={
                  item.id === focusedWorkItemId ? "location" : undefined
                }
                className={cn(
                  "work-item-card block px-3 py-2.5 text-app-ink outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  !isManagedTaskRunning(item) &&
                    "cursor-grab active:cursor-grabbing",
                  draggingItemId === item.id && "opacity-50",
                )}
                data-keyboard-focus={
                  item.id === keyboardFocusId ? "true" : undefined
                }
                data-work-item-id={item.id}
                draggable={!isManagedTaskRunning(item)}
                onClick={(event) => {
                  // A plain click peeks at the Item; keyboard activation does
                  // the same. Modified clicks keep the full page for a new tab.
                  if (
                    event.button !== 0 ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey
                  )
                    return;
                  event.preventDefault();
                  onPeek(item, event.currentTarget);
                }}
                onDragEnd={onCardDragEnd}
                onDragStart={(event) => {
                  if (isManagedTaskRunning(item)) {
                    event.preventDefault();
                    return;
                  }
                  event.dataTransfer?.setData(
                    "application/x-linger-work-item",
                    item.id,
                  );
                  event.dataTransfer?.setData("text/plain", item.id);
                  if (event.dataTransfer) {
                    event.dataTransfer.effectAllowed = "move";
                  }
                  onCardDragStart(item.id);
                }}
                ref={item.id === focusedWorkItemId ? focusedCardRef : undefined}
                to={{
                  pathname: dashboardWorkItemPath(tenantId, item.id),
                  search,
                }}
              >
                <span className="flex min-h-6 items-start justify-between gap-2 pr-14">
                  <span className="min-w-0 [overflow-wrap:anywhere] text-sm font-semibold leading-5">
                    {item.title}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 border px-1.5 py-0.5 text-[12px] font-medium leading-4 [border-radius:var(--app-pill-radius)]",
                      workItemPriorityBadgeClassName(item.priority),
                    )}
                    data-priority={item.priority}
                  >
                    {workItemPriorityLabel(item.priority, t)}
                  </span>
                </span>
                <span className="mt-2 flex min-w-0 items-center justify-between gap-2">
                  <span className="work-item-creator inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] font-medium leading-4 text-app-accent-text">
                    {item.created_by ? (
                      <>
                        <ActorAvatar
                          actorId={item.created_by.id}
                          kind={item.created_by.kind}
                          name={actorDisplayName(item.created_by, t)}
                          size="micro"
                        />
                        <span className="[overflow-wrap:anywhere]">
                          {actorDisplayName(item.created_by, t)}
                        </span>
                      </>
                    ) : (
                      <span>—</span>
                    )}
                  </span>
                  {Array.isArray(item.assignees) && item.assignees.length ? (
                    <span
                      aria-label={t(m.assignedTo, {
                        names: item.assignees
                          .map(({ actor }) => actorDisplayName(actor, t))
                          .join(", "),
                      })}
                      className="flex shrink-0 -space-x-1"
                      role="group"
                    >
                      {item.assignees.slice(0, 4).map(({ actor }) => (
                        <span
                          className="rounded-full ring-2 ring-app-surface"
                          key={actor.id}
                        >
                          <ActorAvatar
                            actorId={actor.id}
                            kind={actor.kind}
                            name={actor.display_name}
                            size="micro"
                          />
                        </span>
                      ))}
                    </span>
                  ) : null}
                </span>
                {item.task_execution &&
                item.task_execution.status !== "idle" ? (
                  <span className="mt-2 block">
                    <WorkItemExecutionBadge
                      execution={item.task_execution}
                      t={t}
                    />
                  </span>
                ) : null}
                <WorkItemSpecialistBadge className="mt-2" item={item} />
                {dashboardDisplayColumnFor(item) === "waiting" &&
                item.wait_reason ? (
                  <span className="mt-2 line-clamp-2 text-[12px] leading-4 text-app-muted [overflow-wrap:anywhere]">
                    {item.wait_reason}
                  </span>
                ) : null}
                {item.mandate ? (
                  <WorkItemMandateNote
                    className="mt-2"
                    mandate={item.mandate}
                  />
                ) : null}
                {item.goal_id ? (
                  <span className="mt-2 inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-foreground">
                    <Icon className="shrink-0" icon={Flag01Icon} size={11} />
                    <span className="truncate">
                      {item.goal_title || t(m.goal)}
                    </span>
                  </span>
                ) : null}
                <span className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 pt-2 text-[12px] leading-4 text-app-subtle">
                  <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {originRoomLabel(item)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="shrink-0 tabular-nums">
                      {t(item.kind === "issue" ? m.issueNumber : m.taskNumber, {
                        number: String(item.number),
                      })}
                    </span>
                  </span>
                  <time
                    className="shrink-0 tabular-nums"
                    dateTime={item.updated_at}
                  >
                    {formatWorkItemDate(item.updated_at, locale)}
                  </time>
                </span>
              </Link>
              {/* Kept aligned with row 1 so the checkbox never collides with row-2 assignee avatars. */}
              <div className="pointer-events-none absolute right-2 top-2 flex items-center gap-1">
                <span
                  className={cn(
                    "flex size-6 items-center justify-center",
                    selectionActive
                      ? "pointer-events-auto opacity-100"
                      : "opacity-0 transition-opacity group-focus-within/card:pointer-events-auto group-focus-within/card:opacity-100 group-hover/card:pointer-events-auto group-hover/card:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
                  )}
                >
                  <input
                    aria-label={t(vm.selectItem, { title: item.title })}
                    checked={isSelected(item.id)}
                    className="size-4 cursor-pointer accent-primary"
                    onChange={() => onToggleSelected(item.id)}
                    type="checkbox"
                  />
                </span>
                <span className="opacity-0 transition-opacity group-focus-within/card:pointer-events-auto group-focus-within/card:opacity-100 group-hover/card:pointer-events-auto group-hover/card:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
                  <WorkItemCardMenu
                    item={item}
                    onDuplicate={onDuplicate}
                    onResolve={onResolve}
                    tenantId={tenantId}
                  />
                </span>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 px-1 pb-0.5">
                <Link
                  aria-label={t(m.whatHappenedFor, { title: item.title })}
                  className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-card/80 px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={workItemStoryPath(tenantId, item.id)}
                >
                  <span>{t(m.whatHappened)}</span>
                  <Icon icon={ArrowRight01Icon} size={12} />
                </Link>
                {item.goal_id ? (
                  <Link
                    aria-label={t(m.openGoalFor, {
                      title: item.goal_title || item.title,
                    })}
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/80 bg-card/80 px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    to={`/t/${encodeURIComponent(tenantId)}/goals?goal=${encodeURIComponent(item.goal_id)}`}
                  >
                    <Icon className="shrink-0" icon={Flag01Icon} size={11} />
                    <span className="truncate">{t(m.openGoal)}</span>
                  </Link>
                ) : null}
              </div>
            </li>
          ))}
          {remainingCount > 0 && onLoadMore ? (
            <li className="col-span-full pt-1 text-center">
              <Button onClick={onLoadMore} size="compact" tone="secondary">
                {t(vm.showMoreItems, { count: remainingCount })}
              </Button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </section>
  );
}

function WorkItemStatus({ status }: { status: DashboardColumn["id"] }) {
  const t = useT();
  const column = dashboardColumns.find((candidate) => candidate.id === status)!;

  return (
    <span
      className={cn(
        "work-item-status",
        status === "waiting" && "town-badge-warning",
      )}
      data-status={status}
    >
      <span>{t(column.label)}</span>
    </span>
  );
}

/** The local day, replaced when that day ends so an unmet promise can lead. */
function useLocalDay() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const next = new Date(now);
    next.setHours(24, 0, 0, 0);
    const timer = window.setTimeout(
      () => setNow(new Date()),
      Math.max(0, next.getTime() - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [now]);
  return now;
}
