import {
  Activity01Icon,
  AlertCircleIcon,
  CheckListIcon,
  Clock01Icon,
  FilterHorizontalIcon,
  Flag01Icon,
  Message01Icon,
  SidebarLeft01Icon,
  Tick02Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { useMemo } from "react";

import { Icon } from "@/components/ui/icon";
import {
  secondaryNavigationHeaderClass,
  secondaryNavigationTitleClass,
} from "@/components/ui/secondary-navigation";
import { useSecondaryNavigationWidth } from "@/components/ui/use-sidebar-width";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useHasUnifiedSidebarToggle } from "@/features/rooms/primary-navigation/shell-navigation-bridge";
import {
  WORKSPACE_HEADING_ICON_SIZE,
  workspaceNavRowClass,
  workspaceNavRowCurrentClass,
  workspaceNavRowIdleClass,
} from "@/features/library/workspace-sidebar-styles";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  clearWorkItemDashboardFilters,
  hasWorkItemDashboardNarrowingFilters,
  WORK_ITEM_DASHBOARD_STATES,
  type WorkItemDashboardFilters,
  type WorkItemDashboardState,
} from "./work-item-dashboard-filters";
import { workItemPriorityLabel } from "./work-item-labels";
import {
  NO_SOURCE_ROOM_FILTER,
  type WorkItemRoomOption,
} from "./work-item-room-filter";
import type { WorkItemDashboardScope } from "./work-item-view-mode";
import { workItemsViewMessages as vm } from "./work-items-view.messages";
import { workItemsMessages as m } from "./work-items.messages";

export interface WorkItemGoalOption {
  id: string;
  label: string;
}

export interface WorkItemsSidebarProps {
  activeCount: number;
  allCount: number;
  completedCount: number;
  currentActorId?: string;
  effectiveScope: WorkItemDashboardScope;
  filters: WorkItemDashboardFilters;
  goalOptions?: readonly WorkItemGoalOption[];
  items: readonly TeamHubWorkItem[];
  mobileOpen?: boolean;
  onCollapse: () => void;
  onMobileClose?: () => void;
  onUpdateFilters: (next: WorkItemDashboardFilters) => void;
  onUpdateScope: (
    scope: WorkItemDashboardScope,
    options?: { clearState?: boolean },
  ) => void;
  roomOptions: readonly WorkItemRoomOption[];
  tenantId: string;
}

const STATE_LABELS: Record<WorkItemDashboardState, Message<string>> = {
  open: m.columnTodo,
  in_progress: m.columnInProgress,
  waiting: m.columnWaiting,
  resolved: m.stateResolved,
};

const STATE_DOT_CLASS: Record<WorkItemDashboardState, string> = {
  open: "bg-app-muted/60",
  in_progress: "bg-app-info",
  waiting: "bg-app-warning",
  resolved: "bg-app-success",
};

function rowButtonClass(active: boolean) {
  return cn(
    workspaceNavRowClass,
    "w-full text-left max-md:min-h-11",
    active ? workspaceNavRowCurrentClass : workspaceNavRowIdleClass,
  );
}

/**
 * Persistent left secondary navigation panel for the Work Items Dashboard,
 * sharing width, header height, and row tokens with Library and Wiki sidebars.
 */
export function WorkItemsSidebar({
  activeCount,
  allCount,
  completedCount,
  currentActorId,
  effectiveScope,
  filters,
  goalOptions = [],
  items,
  mobileOpen = false,
  onCollapse,
  onMobileClose,
  onUpdateFilters,
  onUpdateScope,
  roomOptions,
  tenantId,
}: WorkItemsSidebarProps) {
  const t = useT();
  const isSimpleMode = useInterfaceMode()?.simple ?? false;
  const hasUnifiedToggle = useHasUnifiedSidebarToggle();
  const navigationWidth = useSecondaryNavigationWidth(tenantId);
  const hasNarrowingFilters = hasWorkItemDashboardNarrowingFilters(filters);

  const counts = useMemo(() => {
    const byState: Record<WorkItemDashboardState, number> = {
      open: 0,
      in_progress: 0,
      waiting: 0,
      resolved: 0,
    };
    const byRoom = new Map<string, number>();
    const byGoal = new Map<string, number>();
    let mine = 0;
    let unassigned = 0;
    let waitingApproval = 0;
    let running = 0;
    let failed = 0;
    let urgent = 0;

    for (const item of items) {
      byState[item.state] = (byState[item.state] ?? 0) + 1;
      const roomKey = item.origin_room_id || NO_SOURCE_ROOM_FILTER;
      byRoom.set(roomKey, (byRoom.get(roomKey) ?? 0) + 1);
      if (item.goal_id) {
        byGoal.set(item.goal_id, (byGoal.get(item.goal_id) ?? 0) + 1);
      }
      const assignees = Array.isArray(item.assignees) ? item.assignees : [];
      if (assignees.length === 0) {
        unassigned += 1;
      } else if (
        currentActorId &&
        assignees.some((assignee) => assignee?.actor?.id === currentActorId)
      ) {
        mine += 1;
      }
      const status = item.task_execution?.status;
      if (status === "waiting_for_approval") waitingApproval += 1;
      if (status === "running") running += 1;
      if (status === "failed") failed += 1;
      if (item.priority === "urgent") urgent += 1;
    }

    return {
      byGoal,
      byRoom,
      byState,
      failed,
      mine,
      running,
      unassigned,
      urgent,
      waitingApproval,
    };
  }, [currentActorId, items]);

  const scopeRows: readonly {
    count: number;
    icon: typeof CheckListIcon;
    id: WorkItemDashboardScope;
    label: string;
  }[] = [
    {
      count: activeCount,
      icon: CheckListIcon,
      id: "active",
      label: t(vm.scopeActive),
    },
    {
      count: completedCount,
      icon: Tick02Icon,
      id: "completed",
      label: t(vm.scopeCompleted),
    },
    {
      count: allCount,
      icon: FilterHorizontalIcon,
      id: "all",
      label: t(vm.scopeAll),
    },
  ];

  const focusRows = [
    {
      active: filters.assignment === "mine",
      count: counts.mine,
      icon: UserIcon,
      id: "mine",
      label: t(m.assignmentMine),
      onToggle: () =>
        onUpdateFilters({
          ...filters,
          assignment: filters.assignment === "mine" ? "all" : "mine",
        }),
    },
    {
      active: filters.assignment === "unassigned",
      count: counts.unassigned,
      icon: UserIcon,
      id: "unassigned",
      label: t(m.assignmentUnassigned),
      onToggle: () =>
        onUpdateFilters({
          ...filters,
          assignment:
            filters.assignment === "unassigned" ? "all" : "unassigned",
        }),
    },
    {
      active: filters.execution === "waiting_for_approval",
      count: counts.waitingApproval,
      icon: Clock01Icon,
      id: "waiting_for_approval",
      label: t(m.executionWaitingForApproval),
      onToggle: () =>
        onUpdateFilters({
          ...filters,
          execution:
            filters.execution === "waiting_for_approval"
              ? ""
              : "waiting_for_approval",
        }),
    },
    {
      active: filters.execution === "running",
      count: counts.running,
      engineeringOnly: true,
      icon: Activity01Icon,
      id: "running",
      label: t(m.executionAgentRunning),
      onToggle: () =>
        onUpdateFilters({
          ...filters,
          execution: filters.execution === "running" ? "" : "running",
        }),
    },
    {
      active: filters.execution === "failed",
      count: counts.failed,
      engineeringOnly: true,
      icon: AlertCircleIcon,
      id: "failed",
      label: t(m.executionAgentFailed),
      onToggle: () =>
        onUpdateFilters({
          ...filters,
          execution: filters.execution === "failed" ? "" : "failed",
        }),
    },
    {
      active: filters.priority === "urgent",
      count: counts.urgent,
      icon: AlertCircleIcon,
      id: "urgent",
      label: workItemPriorityLabel("urgent", t),
      onToggle: () =>
        onUpdateFilters({
          ...filters,
          priority: filters.priority === "urgent" ? "" : "urgent",
        }),
    },
  ] as const;

  return (
    <>
      <aside
        aria-label={t(vm.dashboardSidebar)}
        className={cn(
          "workspace-scrollbar shrink-0 overflow-y-auto bg-app-surface px-2 pb-4 md:block md:w-[calc(var(--sidebar-width)+20px)] md:pl-[10px] md:pr-[18px]",
          mobileOpen
            ? "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:block max-md:w-[min(300px,85vw)] max-md:shadow-xl"
            : "max-md:hidden",
        )}
        data-dashboard-sidebar=""
        data-voice-area="sidebar"
        data-voice-scroll="sidebar"
        ref={navigationWidth.styleRef}
        style={navigationWidth.style}
      >
        <header
          className={`${secondaryNavigationHeaderClass} sticky top-0 z-10 bg-app-surface`}
        >
          <span className={secondaryNavigationTitleClass}>
            {t(m.dashboard)}
          </span>
          <div className="flex items-center gap-1">
            {hasNarrowingFilters ? (
              <button
                className="rounded-md px-1.5 py-1 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                data-voice-risk="confirm"
                onClick={() => {
                  onUpdateFilters(clearWorkItemDashboardFilters(filters));
                  onMobileClose?.();
                }}
                type="button"
              >
                {t(vm.sidebarResetFilters)}
              </button>
            ) : null}
            {!hasUnifiedToggle ? (
              <button
                aria-label={t(vm.hideDashboardSidebar)}
                className="hidden size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus md:inline-flex"
                data-voice-close
                onClick={onCollapse}
                title={t(vm.hideDashboardSidebar)}
                type="button"
              >
                <Icon icon={SidebarLeft01Icon} size={15} />
              </button>
            ) : null}
          </div>
        </header>

        <div className="space-y-5 pt-2">
          <section
            aria-label={t(vm.sidebarViewsHeading)}
            className="space-y-0.5"
          >
            <h2 className="px-2 pb-1.5 text-xs font-medium text-app-muted">
              {t(vm.sidebarViewsHeading)}
            </h2>
            {scopeRows.map((row) => {
              const selected = effectiveScope === row.id && !filters.state;
              return (
                <button
                  aria-pressed={selected}
                  className={rowButtonClass(selected)}
                  key={row.id}
                  onClick={() => {
                    onUpdateScope(row.id, { clearState: true });
                    onMobileClose?.();
                  }}
                  type="button"
                >
                  <Icon
                    className={
                      selected ? "shrink-0" : "shrink-0 text-app-muted"
                    }
                    icon={row.icon}
                    size={WORKSPACE_HEADING_ICON_SIZE}
                  />
                  <span className="min-w-0 flex-1 truncate">{row.label}</span>
                  <span className="shrink-0 text-xs tabular-nums text-app-muted">
                    {row.count}
                  </span>
                </button>
              );
            })}
          </section>

          <section
            aria-label={t(vm.sidebarFocusHeading)}
            className="space-y-0.5"
          >
            <h2 className="px-2 pb-1.5 text-xs font-medium text-app-muted">
              {t(vm.sidebarFocusHeading)}
            </h2>
            {focusRows
              .filter(
                (row) =>
                  !isSimpleMode ||
                  !("engineeringOnly" in row && row.engineeringOnly) ||
                  row.active,
              )
              .map((row) => (
                <button
                  aria-pressed={row.active}
                  className={rowButtonClass(row.active)}
                  key={row.id}
                  onClick={() => {
                    row.onToggle();
                    onMobileClose?.();
                  }}
                  type="button"
                >
                  <Icon
                    className={
                      row.active ? "shrink-0" : "shrink-0 text-app-muted"
                    }
                    icon={row.icon}
                    size={WORKSPACE_HEADING_ICON_SIZE}
                  />
                  <span className="min-w-0 flex-1 truncate">{row.label}</span>
                  {row.count > 0 ? (
                    <span className="shrink-0 text-xs tabular-nums text-app-muted">
                      {row.count}
                    </span>
                  ) : null}
                </button>
              ))}
          </section>

          <section
            aria-label={t(vm.sidebarStatusHeading)}
            className="space-y-0.5"
          >
            <h2 className="px-2 pb-1.5 text-xs font-medium text-app-muted">
              {t(vm.sidebarStatusHeading)}
            </h2>
            {WORK_ITEM_DASHBOARD_STATES.map((state) => {
              const selected = filters.state === state;
              const count = counts.byState[state] ?? 0;
              return (
                <button
                  aria-pressed={selected}
                  className={rowButtonClass(selected)}
                  key={state}
                  onClick={() => {
                    onUpdateFilters({
                      ...filters,
                      state: selected ? "" : state,
                    });
                    onMobileClose?.();
                  }}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className="inline-flex size-4 shrink-0 items-center justify-center"
                  >
                    <span
                      className={`size-1.5 rounded-full ${STATE_DOT_CLASS[state]}`}
                    />
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {t(STATE_LABELS[state])}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-app-muted">
                    {count}
                  </span>
                </button>
              );
            })}
          </section>

          {goalOptions.length > 0 ? (
            <section
              aria-label={t(vm.sidebarGoalsSection)}
              className="space-y-0.5"
            >
              <h2 className="px-2 pb-1.5 text-xs font-medium text-app-muted">
                {t(vm.sidebarGoalsHeading)}
              </h2>
              <button
                aria-pressed={!filters.goal}
                className={rowButtonClass(!filters.goal)}
                onClick={() => {
                  onUpdateFilters({ ...filters, goal: "" });
                  onMobileClose?.();
                }}
                type="button"
              >
                <Icon
                  className={
                    !filters.goal ? "shrink-0" : "shrink-0 text-app-muted"
                  }
                  icon={Flag01Icon}
                  size={WORKSPACE_HEADING_ICON_SIZE}
                />
                <span className="min-w-0 flex-1 truncate">{t(m.allGoals)}</span>
              </button>
              {goalOptions.map((option) => {
                const selected = filters.goal === option.id;
                const count = counts.byGoal.get(option.id) ?? 0;
                return (
                  <button
                    aria-pressed={selected}
                    className={rowButtonClass(selected)}
                    key={option.id}
                    onClick={() => {
                      onUpdateFilters({
                        ...filters,
                        goal: selected ? "" : option.id,
                      });
                      onMobileClose?.();
                    }}
                    type="button"
                  >
                    <Icon
                      className={
                        selected ? "shrink-0" : "shrink-0 text-app-muted"
                      }
                      icon={Flag01Icon}
                      size={WORKSPACE_HEADING_ICON_SIZE}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {option.label}
                    </span>
                    {count > 0 ? (
                      <span className="shrink-0 text-xs tabular-nums text-app-muted">
                        {count}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </section>
          ) : null}

          {roomOptions.length > 0 ? (
            <section
              aria-label={t(vm.sidebarRoomsSection)}
              className="space-y-0.5"
            >
              <h2 className="px-2 pb-1.5 text-xs font-medium text-app-muted">
                {t(vm.sidebarRoomsHeading)}
              </h2>
              <button
                aria-pressed={!filters.room}
                className={rowButtonClass(!filters.room)}
                onClick={() => {
                  onUpdateFilters({ ...filters, room: "" });
                  onMobileClose?.();
                }}
                type="button"
              >
                <Icon
                  className={
                    !filters.room ? "shrink-0" : "shrink-0 text-app-muted"
                  }
                  icon={Message01Icon}
                  size={WORKSPACE_HEADING_ICON_SIZE}
                />
                <span className="min-w-0 flex-1 truncate">{t(m.allRooms)}</span>
              </button>
              {roomOptions.map((option) => {
                const selected = filters.room === option.id;
                const count = counts.byRoom.get(option.id) ?? 0;
                return (
                  <button
                    aria-pressed={selected}
                    className={rowButtonClass(selected)}
                    key={option.id}
                    onClick={() => {
                      onUpdateFilters({
                        ...filters,
                        room: selected ? "" : option.id,
                      });
                      onMobileClose?.();
                    }}
                    type="button"
                  >
                    <Icon
                      className={
                        selected ? "shrink-0" : "shrink-0 text-app-muted"
                      }
                      icon={Message01Icon}
                      size={WORKSPACE_HEADING_ICON_SIZE}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {option.label}
                    </span>
                    {count > 0 ? (
                      <span className="shrink-0 text-xs tabular-nums text-app-muted">
                        {count}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </section>
          ) : null}
        </div>
      </aside>
      <div className="relative hidden w-px shrink-0 bg-border md:block">
        <div
          {...navigationWidth.handleProps}
          aria-label={t(vm.resizeDashboardSidebar)}
        />
      </div>
    </>
  );
}
