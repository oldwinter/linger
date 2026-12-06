import type { RefCallback } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import type {
  TeamHubRoomListItem,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { formatLocale, type Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { WorkItemCardMenu } from "./work-item-card-menu";
import { WorkItemSpecialistBadge } from "./work-item-delegated-specialist";
import { formatWorkItemDate } from "./work-item-format";
import {
  workItemPriorityBadgeClassName,
  workItemPriorityLabel,
} from "./work-item-labels";
import { dashboardWorkItemPath } from "./work-item-routes";
import { workItemStoryPath } from "./work-item-story";
import {
  dashboardColumnFor,
  type DashboardColumnId,
} from "./work-item-transitions";
import type { useWorkItemSelection } from "./use-work-item-selection";
import { workItemsMessages as m } from "./work-items.messages";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

export interface WorkItemListViewProps {
  focusedCardRef: RefCallback<HTMLAnchorElement>;
  focusedWorkItemId?: string;
  items: readonly TeamHubWorkItem[];
  onDuplicate: (item: TeamHubWorkItem) => void;
  onLoadMore?: () => void;
  onPeek: (item: TeamHubWorkItem, card: HTMLAnchorElement) => void;
  onResolve?: (item: TeamHubWorkItem) => void;
  originRoomLabel: (item: TeamHubWorkItem) => string;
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
  tenantId: string;
}

/** Crisp, scannable table view of Dashboard Work Items with full selection and actions. */
export function WorkItemListView({
  focusedCardRef,
  focusedWorkItemId,
  items,
  onDuplicate,
  onLoadMore,
  onPeek,
  onResolve,
  originRoomLabel,
  remainingCount = 0,
  rooms,
  search,
  selection,
  tenantId,
}: WorkItemListViewProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const roomsById = new Map(rooms.map((room) => [room.id, room] as const));

  return (
    <div className="workspace-scrollbar min-h-0 flex-1 overflow-auto p-3 sm:p-5">
      <div className="overflow-x-auto rounded-xl border border-app-border bg-card shadow-xs">
        <table
          aria-label={t(vm.workItemsList)}
          className="w-full border-collapse text-left text-sm lg:min-w-[960px]"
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
              <th className="hidden w-16 whitespace-nowrap px-3 py-2.5 md:table-cell">
                {t(vm.columnId)}
              </th>
              <th className="min-w-0 px-2 py-2.5 sm:px-3 md:min-w-[14rem]">
                {t(vm.columnTitle)}
              </th>
              <th className="whitespace-nowrap px-2 py-2.5 sm:px-3">
                {t(vm.columnStatus)}
              </th>
              <th className="hidden whitespace-nowrap px-2 py-2.5 min-[380px]:table-cell sm:px-3">
                {t(vm.columnPriority)}
              </th>
              <th className="hidden whitespace-nowrap px-3 py-2.5 md:table-cell">
                {t(vm.columnAssignees)}
              </th>
              <th className="hidden whitespace-nowrap px-3 py-2.5 lg:table-cell">
                {t(vm.columnOriginRoom)}
              </th>
              <th className="hidden whitespace-nowrap px-3 py-2.5 lg:table-cell">
                {t(vm.columnExecution)}
              </th>
              <th className="hidden whitespace-nowrap px-3 py-2.5 lg:table-cell">
                {t(vm.columnUpdated)}
              </th>
              <th className="whitespace-nowrap px-2 py-2.5 text-right sm:px-3">
                {t(vm.columnActions)}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-app-border">
            {items.map((item) => {
              const status = dashboardColumnFor(item);
              const originRoom = item.origin_room_id
                ? roomsById.get(item.origin_room_id)
                : undefined;
              const selected = selection.isSelected(item.id);
              const isFocused = item.id === focusedWorkItemId;
              return (
                <tr
                  className={cn(
                    "transition-colors hover:bg-app-hover/60",
                    selected && "bg-app-selected/40",
                    isFocused && "bg-app-selected/60",
                  )}
                  key={item.id}
                >
                  <td className="px-2 py-2.5 align-middle sm:px-3">
                    <input
                      aria-label={t(vm.selectItem, { title: item.title })}
                      checked={selected}
                      className="size-4 cursor-pointer accent-primary"
                      onChange={() => selection.toggle(item.id)}
                      type="checkbox"
                    />
                  </td>
                  <td className="hidden whitespace-nowrap px-3 py-2.5 align-middle text-xs font-medium tabular-nums text-muted-foreground md:table-cell">
                    #{item.number}
                  </td>
                  <td className="min-w-0 max-w-[11.5rem] px-2 py-2.5 align-middle sm:max-w-sm sm:px-3 md:min-w-[14rem]">
                    <Link
                      aria-current={isFocused ? "location" : undefined}
                      className="block font-medium text-foreground [overflow-wrap:anywhere] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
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
                        pathname: dashboardWorkItemPath(tenantId, item.id),
                        search,
                      }}
                    >
                      {item.title}
                    </Link>
                    <WorkItemSpecialistBadge
                      className="mt-1 max-w-[10.5rem] sm:max-w-full"
                      item={item}
                    />
                  </td>
                  <td className="whitespace-nowrap px-2 py-2.5 align-middle sm:px-3">
                    <ListStatusBadge status={status} />
                  </td>
                  <td className="hidden whitespace-nowrap px-2 py-2.5 align-middle min-[380px]:table-cell sm:px-3">
                    <span
                      className={cn(
                        "inline-flex border px-1.5 py-0.5 text-xs font-medium leading-4 [border-radius:var(--app-pill-radius)]",
                        workItemPriorityBadgeClassName(item.priority),
                      )}
                      data-priority={item.priority}
                    >
                      {workItemPriorityLabel(item.priority, t)}
                    </span>
                  </td>
                  <td className="hidden px-3 py-2.5 align-middle md:table-cell">
                    {item.assignees.length ? (
                      <span
                        aria-label={t(m.assignedTo, {
                          names: item.assignees
                            .map(({ actor }) => actor.display_name)
                            .join(", "),
                        })}
                        className="flex items-center -space-x-1"
                        role="group"
                      >
                        {item.assignees.slice(0, 4).map(({ actor }) => (
                          <span
                            className="rounded-full ring-2 ring-card"
                            key={actor.id}
                            title={actor.display_name}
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
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {t(m.unassigned)}
                      </span>
                    )}
                  </td>
                  <td className="hidden max-w-36 truncate px-3 py-2.5 align-middle text-xs lg:table-cell">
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
                  <td className="hidden whitespace-nowrap px-3 py-2.5 align-middle lg:table-cell">
                    {item.task_execution ? (
                      <ExecutionBadge
                        status={item.task_execution.status}
                        t={t}
                      />
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </td>
                  <td className="hidden whitespace-nowrap px-3 py-2.5 align-middle text-xs tabular-nums text-muted-foreground lg:table-cell">
                    <time dateTime={item.updated_at}>
                      {formatWorkItemDate(item.updated_at, locale)}
                    </time>
                  </td>
                  <td className="whitespace-nowrap px-2 py-2.5 align-middle text-right sm:px-3">
                    <div className="inline-flex items-center justify-end gap-2">
                      <Link
                        className="hidden text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:inline"
                        to={workItemStoryPath(tenantId, item.id)}
                      >
                        {t(m.whatHappened)}
                      </Link>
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
            })}
          </tbody>
        </table>
      </div>
      {remainingCount > 0 && onLoadMore ? (
        <div className="mt-3 flex justify-center">
          <Button onClick={onLoadMore} size="compact" tone="secondary">
            {t(vm.showMoreItems, { count: remainingCount })}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function ListStatusBadge({ status }: { status: DashboardColumnId }) {
  const { t } = useTranslation();
  const label =
    status === "todo"
      ? t(m.columnTodo)
      : status === "in-progress"
        ? t(m.columnInProgress)
        : status === "waiting"
          ? t(m.columnWaiting)
          : status === "done"
            ? t(m.columnDone)
            : t(m.columnClosed);
  return (
    <span
      className={cn(
        "work-item-status",
        status === "waiting" && "town-badge-warning",
      )}
      data-status={status}
    >
      <span>{label}</span>
    </span>
  );
}

function ExecutionBadge({
  status,
  t,
}: {
  status: NonNullable<TeamHubWorkItem["task_execution"]>["status"];
  t: Translate;
}) {
  const label =
    status === "running"
      ? t(m.executionAgentRunning)
      : status === "waiting_for_approval"
        ? t(m.executionWaitingForApproval)
        : status === "failed"
          ? t(m.executionAgentFailed)
          : status === "canceled"
            ? t(m.executionAgentCanceled)
            : t(m.executionAgentIdle);
  const toneClass =
    status === "failed"
      ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
      : status === "waiting_for_approval"
        ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
        : status === "running"
          ? "border-(--app-mention-surface) bg-(--app-mention-surface) text-(--app-mention-text)"
          : "border-app-border bg-muted text-muted-foreground";
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium",
        toneClass,
      )}
    >
      {label}
    </span>
  );
}
