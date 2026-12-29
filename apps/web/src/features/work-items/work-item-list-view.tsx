import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Flag01Icon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefCallback,
} from "react";
import { Link } from "react-router";

import { navigationScrollBehavior } from "@/app/scroll-behavior";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import type {
  TeamHubRoomListItem,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { formatLocale, type Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { WorkItemWaitingInlineBasis } from "./clarity-lingerx/work-item-waiting-basis-card";
import { WorkItemCardMenu } from "./work-item-card-menu";
import { WorkItemSpecialistBadge } from "./work-item-delegated-specialist";
import { WorkItemExecutionBadge } from "./work-item-execution-badge";
import { formatWorkItemDate } from "./work-item-format";
import {
  workItemPriorityBadgeClassName,
  workItemPriorityLabel,
} from "./work-item-labels";
import { WorkItemMandateNote } from "./work-item-mandate-note";
import { dashboardWorkItemPath } from "./work-item-routes";
import { workItemStoryPath } from "./work-item-story";
import {
  dashboardDisplayColumnFor,
  type DashboardColumnId,
} from "./work-item-transitions";
import type { useWorkItemSelection } from "./use-work-item-selection";
import { workItemsMessages as m } from "./work-items.messages";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

const MOBILE_LIST_MEDIA_QUERY = "(max-width: 639.98px)";

function matchesMobileListViewport(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia(MOBILE_LIST_MEDIA_QUERY).matches;
}

/**
 * Display priority for Grouped Focus List sections: Waiting items surface first
 * so approval-blocked and externally waiting work is immediately visible.
 */
export const LIST_STATUS_GROUP_ORDER: readonly DashboardColumnId[] = [
  "waiting",
  "in-progress",
  "todo",
  "done",
  "closed",
];

export interface WorkItemStatusGroup {
  id: DashboardColumnId;
  items: TeamHubWorkItem[];
}

export interface WorkItemStatusCount {
  count: number;
  id: DashboardColumnId;
  label: string;
}

/**
 * Groups items by their unified display bucket in focus priority order while
 * dropping 0-count groups so sparse states never render empty placeholder boxes.
 */
export function groupWorkItemsForList(
  items: readonly TeamHubWorkItem[],
): WorkItemStatusGroup[] {
  const buckets = new Map<DashboardColumnId, TeamHubWorkItem[]>();
  for (const item of items) {
    const bucketId = dashboardDisplayColumnFor(item);
    const list = buckets.get(bucketId);
    if (list) {
      list.push(item);
    } else {
      buckets.set(bucketId, [item]);
    }
  }
  const groups: WorkItemStatusGroup[] = [];
  for (const id of LIST_STATUS_GROUP_ORDER) {
    const groupItems = buckets.get(id);
    if (groupItems && groupItems.length > 0) {
      groups.push({ id, items: groupItems });
    }
  }
  return groups;
}

export interface WorkItemListViewProps {
  archiveCompletedCount?: number;
  calmBanner?: boolean;
  collapsedGroups?: ReadonlySet<DashboardColumnId>;
  compactForDrawer?: boolean;
  focusedCardRef: RefCallback<HTMLAnchorElement>;
  focusedWorkItemId?: string;
  items: readonly TeamHubWorkItem[];
  keyboardFocusId?: string;
  onArchiveCompleted?: () => void;
  onDuplicate: (item: TeamHubWorkItem) => void;
  onExpandGroup?: (groupId: DashboardColumnId) => void;
  onLoadMore?: () => void;
  onPeek: (item: TeamHubWorkItem, card: HTMLAnchorElement) => void;
  onQuickCreate?: () => void;
  onResolve?: (item: TeamHubWorkItem) => void;
  onToggleGroup?: (groupId: DashboardColumnId) => void;
  onViewAllCompleted?: () => void;
  originRoomLabel: (item: TeamHubWorkItem) => string;
  recentCompletedItems?: readonly TeamHubWorkItem[];
  remainingCount?: number;
  rooms: readonly TeamHubRoomListItem[];
  search: string;
  selection: Pick<
    ReturnType<typeof useWorkItemSelection>,
    | "allSelected"
    | "deselectAll"
    | "isSelected"
    | "pending"
    | "selectAll"
    | "toggle"
  > &
    Partial<ReturnType<typeof useWorkItemSelection>>;
  statusCounts?: readonly WorkItemStatusCount[];
  tenantId: string;
  totalCompletedCount?: number;
}

/**
 * Grouped Focus List view of Dashboard Work Items: hides 0-count status groups
 * behind a compact 1-line status overview strip, pins Waiting first with subtle
 * amber emphasis, supports collapsible "Recently completed" preview and calm
 * state continuity, and adapts gracefully beside the 400px detail drawer.
 */
export function WorkItemListView({
  archiveCompletedCount = 0,
  calmBanner = false,
  collapsedGroups: controlledCollapsedGroups,
  compactForDrawer = false,
  focusedCardRef,
  focusedWorkItemId,
  items,
  keyboardFocusId,
  onArchiveCompleted,
  onDuplicate,
  onExpandGroup,
  onLoadMore,
  onPeek,
  onQuickCreate,
  onResolve,
  onToggleGroup,
  onViewAllCompleted,
  originRoomLabel,
  recentCompletedItems,
  remainingCount = 0,
  rooms,
  search,
  selection,
  statusCounts,
  tenantId,
  totalCompletedCount,
}: WorkItemListViewProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const roomsById = new Map(rooms.map((room) => [room.id, room] as const));
  const [internalCollapsedGroups, setInternalCollapsedGroups] = useState<
    ReadonlySet<DashboardColumnId>
  >(() => new Set());
  const [recentCompletedOpen, setRecentCompletedOpen] = useState(true);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    matchesMobileListViewport(),
  );
  const groupRowRefs = useRef<Map<DashboardColumnId, HTMLTableRowElement>>(
    new Map(),
  );
  const mobileGroupRefs = useRef<Map<DashboardColumnId, HTMLElement>>(
    new Map(),
  );
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [hasRightOverflow, setHasRightOverflow] = useState(false);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mediaQuery = window.matchMedia(MOBILE_LIST_MEDIA_QUERY);
    const syncViewport = () => setIsMobileViewport(mediaQuery.matches);
    syncViewport();
    mediaQuery.addEventListener?.("change", syncViewport);
    return () => mediaQuery.removeEventListener?.("change", syncViewport);
  }, []);

  const updateRightOverflow = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    setHasRightOverflow(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
  }, []);

  useEffect(() => {
    updateRightOverflow();
    const el = scrollContainerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => updateRightOverflow());
    observer.observe(el);
    return () => observer.disconnect();
  }, [items.length, updateRightOverflow]);

  const collapsedGroups = controlledCollapsedGroups ?? internalCollapsedGroups;
  const groups = groupWorkItemsForList(items);

  function handleToggleGroup(groupId: DashboardColumnId) {
    if (onToggleGroup) {
      onToggleGroup(groupId);
      return;
    }
    setInternalCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }

  function handleJumpToGroup(groupId: DashboardColumnId) {
    if (collapsedGroups.has(groupId)) {
      if (onExpandGroup) {
        onExpandGroup(groupId);
      } else {
        handleToggleGroup(groupId);
      }
    }
    const desktopNode = groupRowRefs.current.get(groupId);
    const mobileNode = mobileGroupRefs.current.get(groupId);
    const target =
      desktopNode && desktopNode.offsetParent !== null
        ? desktopNode
        : (mobileNode ?? desktopNode);
    target?.scrollIntoView?.({
      behavior: navigationScrollBehavior(),
      block: "nearest",
    });
  }

  const idColumnClass = compactForDrawer
    ? "hidden w-16 whitespace-nowrap px-3 py-2.5 2xl:table-cell"
    : "hidden w-16 whitespace-nowrap px-3 py-2.5 md:table-cell";
  const assigneesColumnClass = compactForDrawer
    ? "hidden whitespace-nowrap px-3 py-2.5 xl:table-cell"
    : "hidden whitespace-nowrap px-3 py-2.5 md:table-cell";
  const originRoomColumnClass = compactForDrawer
    ? "hidden whitespace-nowrap px-3 py-2.5 2xl:table-cell"
    : "hidden whitespace-nowrap px-3 py-2.5 lg:table-cell";
  const executionColumnClass = compactForDrawer
    ? "hidden whitespace-nowrap px-3 py-2.5 2xl:table-cell"
    : "hidden whitespace-nowrap px-3 py-2.5 lg:table-cell";
  const updatedColumnClass = compactForDrawer
    ? "hidden whitespace-nowrap px-3 py-2.5 2xl:table-cell"
    : "hidden whitespace-nowrap px-3 py-2.5 lg:table-cell";

  return (
    <div className="workspace-scrollbar min-h-0 flex-1 overflow-auto p-3 sm:p-5">
      {calmBanner ? (
        <div
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-app-border bg-(--app-status-success-surface) px-3.5 py-2.5 text-sm"
          data-testid="dashboard-calm-banner"
          role="status"
        >
          <span className="inline-flex items-center gap-2 font-medium text-(--app-status-success-text)">
            <Icon className="shrink-0" icon={CheckmarkCircle02Icon} size={16} />
            <span>{t(vm.allClearBanner)}</span>
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {onArchiveCompleted && archiveCompletedCount > 0 ? (
              <Button
                data-voice-risk="never"
                disabled={selection.pending || selection.undoing}
                onClick={onArchiveCompleted}
                size="compact"
                tone="secondary"
              >
                {t(vm.archiveCompleted, { count: archiveCompletedCount })}
              </Button>
            ) : null}
            {onQuickCreate ? (
              <Button onClick={onQuickCreate} size="compact" tone="secondary">
                <Icon icon={PlusSignIcon} size={14} />
                <span>{t(m.newIssue)}</span>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {!calmBanner && statusCounts && statusCounts.length > 0 ? (
        <div
          aria-label={t(vm.statusOverview)}
          className="mb-3 flex flex-wrap items-center gap-1.5 text-xs"
          data-testid="dashboard-status-overview"
          role="region"
        >
          {statusCounts.map((entry) => {
            const hasItems = entry.count > 0;
            return (
              <span className="inline-flex items-center gap-1" key={entry.id}>
                {hasItems ? (
                  <button
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus",
                      entry.id === "waiting"
                        ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text) hover:opacity-90"
                        : "border-app-border bg-card text-app-ink hover:bg-app-hover",
                    )}
                    data-status-chip={entry.id}
                    onClick={() => handleJumpToGroup(entry.id)}
                    type="button"
                  >
                    <span
                      className="work-item-rail-dot"
                      data-status={entry.id}
                    />
                    <span>{entry.label}</span>
                    <span className="tabular-nums opacity-80">
                      {entry.count}
                    </span>
                  </button>
                ) : (
                  <span
                    className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-app-muted opacity-75"
                    data-status-chip={entry.id}
                  >
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full border border-current"
                    />
                    <span>{entry.label}</span>
                    <span className="tabular-nums">0</span>
                  </span>
                )}
                {entry.id === "todo" && onQuickCreate ? (
                  <button
                    aria-label={t(vm.quickCreateTodo)}
                    className="inline-flex size-6 items-center justify-center rounded-md border border-app-border bg-card text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                    onClick={onQuickCreate}
                    title={t(m.newIssue)}
                    type="button"
                  >
                    <Icon icon={PlusSignIcon} size={12} />
                  </button>
                ) : null}
              </span>
            );
          })}
        </div>
      ) : null}

      {isMobileViewport ? (
        <div
          className="space-y-3 sm:hidden"
          data-testid="work-items-mobile-cards"
        >
          {groups.map((group) => {
            const isCollapsed = collapsedGroups.has(group.id);
            const groupLabel = statusGroupLabel(group.id, t);
            return (
              <section
                className="space-y-2"
                data-mobile-status-group={group.id}
                key={group.id}
                ref={(node) => {
                  if (node) mobileGroupRefs.current.set(group.id, node);
                  else mobileGroupRefs.current.delete(group.id);
                }}
              >
                <div
                  className={cn(
                    "flex items-center justify-between rounded-xl border border-app-border px-3 py-2",
                    group.id === "waiting"
                      ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface)/60"
                      : "bg-muted/35",
                  )}
                >
                  <button
                    aria-expanded={!isCollapsed}
                    aria-label={t(vm.toggleGroup, { group: groupLabel })}
                    className="inline-flex min-h-8 items-center gap-2 rounded-md text-xs font-semibold text-app-ink hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                    onClick={() => handleToggleGroup(group.id)}
                    type="button"
                  >
                    <Icon
                      icon={isCollapsed ? ArrowRight01Icon : ArrowDown01Icon}
                      size={14}
                    />
                    <ListStatusBadge status={group.id} />
                    <span className="tabular-nums text-muted-foreground">
                      {group.items.length}
                    </span>
                  </button>
                </div>
                {!isCollapsed ? (
                  <ul className="space-y-2">
                    {group.items.map((item) => {
                      const status = dashboardDisplayColumnFor(item);
                      const originRoom = item.origin_room_id
                        ? roomsById.get(item.origin_room_id)
                        : undefined;
                      const selected = selection.isSelected(item.id);
                      const isFocused = item.id === focusedWorkItemId;
                      const isKeyboardFocused = item.id === keyboardFocusId;
                      const assignees = Array.isArray(item.assignees)
                        ? item.assignees
                        : [];
                      return (
                        <li
                          className={cn(
                            "rounded-xl border border-app-border bg-card p-3 shadow-xs transition-colors",
                            selected && "bg-app-selected/40",
                            isFocused && "bg-app-selected/60",
                          )}
                          data-keyboard-focused={
                            isKeyboardFocused ? "true" : undefined
                          }
                          data-mobile-work-item-card={item.id}
                          key={item.id}
                        >
                          <div className="flex items-center gap-2">
                            <input
                              aria-label={t(vm.selectItem, {
                                title: item.title,
                              })}
                              checked={selected}
                              className="size-4 shrink-0 cursor-pointer accent-primary"
                              onChange={() => selection.toggle(item.id)}
                              type="checkbox"
                            />
                            <span className="text-xs font-medium tabular-nums text-muted-foreground">
                              #{item.number}
                            </span>
                            <ListStatusBadge status={status} />
                            <span
                              className={cn(
                                "inline-flex border px-1.5 py-0.5 text-xs font-medium leading-4 [border-radius:var(--app-pill-radius)]",
                                workItemPriorityBadgeClassName(item.priority),
                              )}
                              data-priority={item.priority}
                            >
                              {workItemPriorityLabel(item.priority, t)}
                            </span>
                            <div className="ml-auto shrink-0">
                              <WorkItemCardMenu
                                item={item}
                                onDuplicate={onDuplicate}
                                onResolve={onResolve}
                                tenantId={tenantId}
                              />
                            </div>
                          </div>

                          <div className="mt-2 min-w-0">
                            <Link
                              aria-current={isFocused ? "location" : undefined}
                              className="block rounded-sm text-sm font-medium leading-snug text-foreground [overflow-wrap:anywhere] hover:underline focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              data-keyboard-focus={
                                isKeyboardFocused ? "true" : undefined
                              }
                              data-mobile-work-item-link={item.id}
                              data-work-item-id={item.id}
                              onClick={(event) => {
                                if (
                                  event.button !== 0 ||
                                  event.metaKey ||
                                  event.ctrlKey ||
                                  event.shiftKey ||
                                  event.altKey
                                ) {
                                  return;
                                }
                                event.preventDefault();
                                onPeek(item, event.currentTarget);
                              }}
                              ref={isFocused ? focusedCardRef : undefined}
                              to={{
                                pathname: dashboardWorkItemPath(
                                  tenantId,
                                  item.id,
                                ),
                                search,
                              }}
                            >
                              {item.title}
                            </Link>
                            <WorkItemSpecialistBadge
                              className="mt-1 max-w-full"
                              item={item}
                            />
                            {item.goal_id ? (
                              <Link
                                className="mt-1.5 inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                to={`/t/${encodeURIComponent(tenantId)}/goals?goal=${encodeURIComponent(item.goal_id)}`}
                              >
                                <Icon
                                  className="shrink-0"
                                  icon={Flag01Icon}
                                  size={11}
                                />
                                <span className="truncate">
                                  {item.goal_title || t(m.openGoal)}
                                </span>
                              </Link>
                            ) : null}
                            <WorkItemWaitingInlineBasis
                              item={item}
                              locale={locale}
                            />
                            {item.mandate ? (
                              <WorkItemMandateNote
                                className="mt-1"
                                mandate={item.mandate}
                              />
                            ) : null}
                          </div>

                          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-app-border/60 pt-2 text-xs text-muted-foreground">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              {assignees.length ? (
                                <span
                                  aria-label={t(m.assignedTo, {
                                    names: assignees
                                      .map(({ actor }) =>
                                        actorDisplayName(actor, t),
                                      )
                                      .join(", "),
                                  })}
                                  className="flex items-center -space-x-1"
                                  role="group"
                                >
                                  {assignees.slice(0, 4).map(({ actor }) => (
                                    <span
                                      className="rounded-full ring-2 ring-card"
                                      key={actor.id}
                                      title={actorDisplayName(actor, t)}
                                    >
                                      <ActorAvatar
                                        actorId={actor.id}
                                        kind={actor.kind}
                                        name={actorDisplayName(actor, t)}
                                        size="micro"
                                      />
                                    </span>
                                  ))}
                                </span>
                              ) : (
                                <span>{t(m.unassigned)}</span>
                              )}
                              {originRoom ? (
                                <Link
                                  className="max-w-36 truncate font-medium text-app-link hover:underline"
                                  to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(originRoom.id)}/chat`}
                                >
                                  {originRoomLabel(item)}
                                </Link>
                              ) : (
                                <span className="max-w-36 truncate">
                                  {originRoomLabel(item)}
                                </span>
                              )}
                              {item.task_execution ? (
                                <WorkItemExecutionBadge
                                  execution={item.task_execution}
                                  t={t}
                                />
                              ) : null}
                            </div>
                            <time
                              className="shrink-0 tabular-nums"
                              dateTime={item.updated_at}
                            >
                              {formatWorkItemDate(item.updated_at, locale)}
                            </time>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="relative hidden overflow-hidden rounded-xl border border-app-border bg-card shadow-xs sm:block">
          <div
            className="overflow-x-auto"
            data-testid="work-items-list-scroll"
            onScroll={updateRightOverflow}
            ref={scrollContainerRef}
          >
            <table
              aria-label={t(vm.workItemsList)}
              className={cn(
                "w-full border-collapse text-left text-sm",
                !compactForDrawer && "lg:min-w-[960px]",
              )}
            >
              <thead>
                <tr className="border-b border-app-border bg-muted/40 text-xs font-medium text-muted-foreground">
                  <th className="w-9 px-2 py-2.5 sm:w-10 sm:px-3">
                    <input
                      aria-label={t(vm.selectAllItems)}
                      checked={items.length > 0 && selection.allSelected}
                      className="size-4 cursor-pointer accent-primary"
                      disabled={selection.pending || items.length === 0}
                      onChange={() =>
                        selection.allSelected
                          ? selection.deselectAll()
                          : selection.selectAll()
                      }
                      type="checkbox"
                    />
                  </th>
                  <th className={idColumnClass}>{t(vm.columnId)}</th>
                  <th
                    className={cn(
                      "min-w-0 px-2 py-2.5 sm:px-3",
                      !compactForDrawer && "md:min-w-[14rem]",
                    )}
                  >
                    {t(vm.columnTitle)}
                  </th>
                  <th className="whitespace-nowrap px-2 py-2.5 sm:px-3">
                    {t(vm.columnStatus)}
                  </th>
                  <th className="hidden whitespace-nowrap px-2 py-2.5 min-[380px]:table-cell sm:px-3">
                    {t(vm.columnPriority)}
                  </th>
                  <th className={assigneesColumnClass}>
                    {t(vm.columnAssignees)}
                  </th>
                  <th className={originRoomColumnClass}>
                    {t(vm.columnOriginRoom)}
                  </th>
                  <th className={executionColumnClass}>
                    {t(vm.columnExecution)}
                  </th>
                  <th className={updatedColumnClass}>{t(vm.columnUpdated)}</th>
                  <th className="whitespace-nowrap px-2 py-2.5 text-right sm:px-3">
                    {t(vm.columnActions)}
                  </th>
                </tr>
              </thead>
              {groups.map((group) => {
                const isCollapsed = collapsedGroups.has(group.id);
                const groupLabel = statusGroupLabel(group.id, t);
                return (
                  <tbody
                    className="divide-y divide-app-border"
                    data-status-group={group.id}
                    key={group.id}
                  >
                    <tr
                      className={cn(
                        "border-t border-app-border",
                        group.id === "waiting"
                          ? "border-t-2 border-t-(--app-status-warning-border) bg-(--app-status-warning-surface)/50"
                          : "bg-muted/25",
                      )}
                      ref={(node) => {
                        if (node) groupRowRefs.current.set(group.id, node);
                        else groupRowRefs.current.delete(group.id);
                      }}
                    >
                      <td className="px-2 py-1.5 sm:px-3" colSpan={10}>
                        <button
                          aria-expanded={!isCollapsed}
                          aria-label={t(vm.toggleGroup, { group: groupLabel })}
                          className="inline-flex items-center gap-2 rounded-md py-0.5 text-xs font-semibold text-app-ink hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                          onClick={() => handleToggleGroup(group.id)}
                          type="button"
                        >
                          <Icon
                            icon={
                              isCollapsed ? ArrowRight01Icon : ArrowDown01Icon
                            }
                            size={14}
                          />
                          <ListStatusBadge status={group.id} />
                          <span className="tabular-nums text-muted-foreground">
                            {group.items.length}
                          </span>
                        </button>
                      </td>
                    </tr>
                    {!isCollapsed
                      ? group.items.map((item) => {
                          const status = dashboardDisplayColumnFor(item);
                          const originRoom = item.origin_room_id
                            ? roomsById.get(item.origin_room_id)
                            : undefined;
                          const selected = selection.isSelected(item.id);
                          const isFocused = item.id === focusedWorkItemId;
                          const isKeyboardFocused = item.id === keyboardFocusId;
                          const assignees = Array.isArray(item.assignees)
                            ? item.assignees
                            : [];
                          return (
                            <tr
                              className={cn(
                                "work-item-list-row transition-colors hover:bg-app-hover/60",
                                selected && "bg-app-selected/40",
                                isFocused && "bg-app-selected/60",
                              )}
                              data-keyboard-focused={
                                isKeyboardFocused ? "true" : undefined
                              }
                              key={item.id}
                            >
                              <td className="px-2 py-2.5 align-middle sm:px-3">
                                <input
                                  aria-label={t(vm.selectItem, {
                                    title: item.title,
                                  })}
                                  checked={selected}
                                  className="size-4 cursor-pointer accent-primary"
                                  onChange={() => selection.toggle(item.id)}
                                  type="checkbox"
                                />
                              </td>
                              <td
                                className={cn(
                                  idColumnClass,
                                  "align-middle text-xs font-medium tabular-nums text-muted-foreground",
                                )}
                              >
                                #{item.number}
                              </td>
                              <td
                                className={cn(
                                  "min-w-0 max-w-[11.5rem] px-2 py-2.5 align-middle sm:max-w-sm sm:px-3",
                                  !compactForDrawer && "md:min-w-[14rem]",
                                )}
                              >
                                <Link
                                  aria-current={
                                    isFocused ? "location" : undefined
                                  }
                                  className="block rounded-sm font-medium text-foreground [overflow-wrap:anywhere] hover:underline focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                  data-keyboard-focus={
                                    isKeyboardFocused ? "true" : undefined
                                  }
                                  data-work-item-id={item.id}
                                  onClick={(event) => {
                                    if (
                                      event.button !== 0 ||
                                      event.metaKey ||
                                      event.ctrlKey ||
                                      event.shiftKey ||
                                      event.altKey
                                    ) {
                                      return;
                                    }
                                    event.preventDefault();
                                    onPeek(item, event.currentTarget);
                                  }}
                                  ref={isFocused ? focusedCardRef : undefined}
                                  to={{
                                    pathname: dashboardWorkItemPath(
                                      tenantId,
                                      item.id,
                                    ),
                                    search,
                                  }}
                                >
                                  {item.title}
                                </Link>
                                <WorkItemSpecialistBadge
                                  className="mt-1 max-w-[10.5rem] sm:max-w-full"
                                  item={item}
                                />
                                {item.goal_id ? (
                                  <Link
                                    className="mt-1 inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    to={`/t/${encodeURIComponent(tenantId)}/goals?goal=${encodeURIComponent(item.goal_id)}`}
                                  >
                                    <Icon
                                      className="shrink-0"
                                      icon={Flag01Icon}
                                      size={11}
                                    />
                                    <span className="truncate">
                                      {item.goal_title || t(m.openGoal)}
                                    </span>
                                  </Link>
                                ) : null}
                                <WorkItemWaitingInlineBasis
                                  item={item}
                                  locale={locale}
                                />
                                {item.mandate ? (
                                  <WorkItemMandateNote
                                    className="mt-0.5"
                                    mandate={item.mandate}
                                  />
                                ) : null}
                              </td>
                              <td className="whitespace-nowrap px-2 py-2.5 align-middle sm:px-3">
                                <ListStatusBadge status={status} />
                              </td>
                              <td className="hidden whitespace-nowrap px-2 py-2.5 align-middle min-[380px]:table-cell sm:px-3">
                                <span
                                  className={cn(
                                    "inline-flex border px-1.5 py-0.5 text-xs font-medium leading-4 [border-radius:var(--app-pill-radius)]",
                                    workItemPriorityBadgeClassName(
                                      item.priority,
                                    ),
                                  )}
                                  data-priority={item.priority}
                                >
                                  {workItemPriorityLabel(item.priority, t)}
                                </span>
                              </td>
                              <td
                                className={cn(
                                  assigneesColumnClass,
                                  "align-middle",
                                )}
                              >
                                {assignees.length ? (
                                  <span
                                    aria-label={t(m.assignedTo, {
                                      names: assignees
                                        .map(({ actor }) =>
                                          actorDisplayName(actor, t),
                                        )
                                        .join(", "),
                                    })}
                                    className="flex items-center -space-x-1"
                                    role="group"
                                  >
                                    {assignees.slice(0, 4).map(({ actor }) => (
                                      <span
                                        className="rounded-full ring-2 ring-card"
                                        key={actor.id}
                                        title={actorDisplayName(actor, t)}
                                      >
                                        <ActorAvatar
                                          actorId={actor.id}
                                          kind={actor.kind}
                                          name={actorDisplayName(actor, t)}
                                          size="micro"
                                        />
                                      </span>
                                    ))}
                                  </span>
                                ) : (
                                  <span className="text-xs text-muted-foreground">
                                    {t(m.unassigned)}
                                  </span>
                                )}
                              </td>
                              <td
                                className={cn(
                                  originRoomColumnClass,
                                  "max-w-36 truncate align-middle text-xs",
                                )}
                              >
                                {originRoom ? (
                                  <Link
                                    className="font-medium text-app-link hover:underline"
                                    to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(originRoom.id)}/chat`}
                                  >
                                    {originRoomLabel(item)}
                                  </Link>
                                ) : (
                                  <span className="text-muted-foreground">
                                    {originRoomLabel(item)}
                                  </span>
                                )}
                              </td>
                              <td
                                className={cn(
                                  executionColumnClass,
                                  "align-middle",
                                )}
                              >
                                {item.task_execution ? (
                                  <WorkItemExecutionBadge
                                    execution={item.task_execution}
                                    t={t}
                                  />
                                ) : (
                                  <span className="text-xs text-muted-foreground">
                                    —
                                  </span>
                                )}
                              </td>
                              <td
                                className={cn(
                                  updatedColumnClass,
                                  "align-middle text-xs tabular-nums text-muted-foreground",
                                )}
                              >
                                <time dateTime={item.updated_at}>
                                  {formatWorkItemDate(item.updated_at, locale)}
                                </time>
                              </td>
                              <td className="whitespace-nowrap px-2 py-2.5 align-middle text-right sm:px-3">
                                <div className="inline-flex items-center justify-end gap-2">
                                  {!compactForDrawer ? (
                                    <Link
                                      aria-label={t(m.whatHappenedFor, {
                                        title: item.title,
                                      })}
                                      className="hidden rounded-sm text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:inline"
                                      to={workItemStoryPath(tenantId, item.id)}
                                    >
                                      {t(m.whatHappened)}
                                    </Link>
                                  ) : null}
                                  <WorkItemCardMenu
                                    item={item}
                                    onDuplicate={onDuplicate}
                                    onResolve={onResolve}
                                    tenantId={tenantId}
                                  />
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      : null}
                  </tbody>
                );
              })}
            </table>
          </div>
          {hasRightOverflow ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-card via-card/70 to-transparent"
              data-testid="work-items-list-scroll-fade"
            />
          ) : null}
        </div>
      )}

      {remainingCount > 0 && onLoadMore ? (
        <div className="mt-3 flex justify-center">
          <Button onClick={onLoadMore} size="compact" tone="secondary">
            {t(vm.showMoreItems, { count: remainingCount })}
          </Button>
        </div>
      ) : null}

      {!calmBanner &&
      recentCompletedItems &&
      recentCompletedItems.length > 0 ? (
        <section
          aria-label={t(vm.recentlyCompleted)}
          className="mt-5"
          data-testid="recently-completed-preview"
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
            <button
              aria-expanded={recentCompletedOpen}
              className="inline-flex items-center gap-2 rounded-md py-0.5 text-xs font-semibold text-app-ink hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              onClick={() => setRecentCompletedOpen((open) => !open)}
              type="button"
            >
              <Icon
                icon={recentCompletedOpen ? ArrowDown01Icon : ArrowRight01Icon}
                size={14}
              />
              <span className="work-item-rail-dot" data-status="done" />
              <span>{t(vm.recentlyCompleted)}</span>
              <span className="font-normal tabular-nums text-muted-foreground">
                {t(vm.recentlyCompletedSummary, {
                  shown: recentCompletedItems.length,
                  total: totalCompletedCount ?? recentCompletedItems.length,
                })}
              </span>
            </button>
            {onViewAllCompleted ? (
              <button
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-app-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                onClick={onViewAllCompleted}
                type="button"
              >
                <span>
                  {t(vm.viewAllCompleted, {
                    count: totalCompletedCount ?? recentCompletedItems.length,
                  })}
                </span>
                <span aria-hidden="true">→</span>
              </button>
            ) : null}
          </div>
          {recentCompletedOpen ? (
            <ul className="divide-y divide-app-border rounded-xl border border-app-border bg-card/80 shadow-xs">
              {recentCompletedItems.map((item) => {
                const status = dashboardDisplayColumnFor(item);
                const originRoom = item.origin_room_id
                  ? roomsById.get(item.origin_room_id)
                  : undefined;
                return (
                  <li
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm transition-colors hover:bg-app-hover/50"
                    key={item.id}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <span className="hidden shrink-0 text-xs font-medium tabular-nums text-muted-foreground sm:inline">
                        #{item.number}
                      </span>
                      <Link
                        className="min-w-0 truncate rounded-sm font-medium text-foreground hover:underline focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(event) => {
                          if (
                            event.button !== 0 ||
                            event.metaKey ||
                            event.ctrlKey ||
                            event.shiftKey ||
                            event.altKey
                          ) {
                            return;
                          }
                          event.preventDefault();
                          onPeek(item, event.currentTarget);
                        }}
                        to={{
                          pathname: dashboardWorkItemPath(tenantId, item.id),
                          search,
                        }}
                      >
                        {item.title}
                      </Link>
                    </div>
                    <div className="flex shrink-0 items-center gap-2.5 text-xs">
                      <ListStatusBadge status={status} />
                      <span
                        className={cn(
                          "hidden border px-1.5 py-0.5 font-medium leading-4 [border-radius:var(--app-pill-radius)] sm:inline-flex",
                          workItemPriorityBadgeClassName(item.priority),
                        )}
                        data-priority={item.priority}
                      >
                        {workItemPriorityLabel(item.priority, t)}
                      </span>
                      {!compactForDrawer && originRoom ? (
                        <Link
                          className="hidden max-w-32 truncate font-medium text-app-link hover:underline lg:inline"
                          to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(originRoom.id)}/chat`}
                        >
                          {originRoomLabel(item)}
                        </Link>
                      ) : null}
                      {!compactForDrawer ? (
                        <time
                          className="hidden tabular-nums text-muted-foreground lg:inline"
                          dateTime={item.updated_at}
                        >
                          {formatWorkItemDate(item.updated_at, locale)}
                        </time>
                      ) : null}
                      <WorkItemCardMenu
                        item={item}
                        onDuplicate={onDuplicate}
                        onResolve={onResolve}
                        tenantId={tenantId}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function statusGroupLabel(status: DashboardColumnId, t: Translate): string {
  if (status === "todo") return t(m.columnTodo);
  if (status === "in-progress") return t(m.columnInProgress);
  if (status === "waiting") return t(m.columnWaiting);
  if (status === "done") return t(m.columnDone);
  return t(m.columnClosed);
}

function ListStatusBadge({ status }: { status: DashboardColumnId }) {
  const { t } = useTranslation();
  return (
    <span
      className={cn(
        "work-item-status",
        status === "waiting" && "town-badge-warning",
      )}
      data-status={status}
    >
      <span>{statusGroupLabel(status, t)}</span>
    </span>
  );
}
