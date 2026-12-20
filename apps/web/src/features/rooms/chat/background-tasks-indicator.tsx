import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import type { QueryClient } from "@tanstack/react-query";

import { Icon } from "@/components/ui/icon";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { tenantRoomActivityQueryKey } from "../room-queries";
import { runtimeStatusMessages as m } from "../runtime-status/runtime-status.messages";
import type { TenantRunningTask } from "../use-room-activity";
import { CancelTaskButton } from "./cancel-task-button";
import { roomBackgroundTasksQueryKey } from "./use-room-background-tasks";
import { roomWorkItemsQueryKey } from "./use-room-work-items";

export const OPEN_ACTION_CENTER_EVENT = "linger:open-action-center";

export type OpenActionCenterTab = "needs-you" | "running";

/** Requests opening the global Action Center drawer on a specific tab. */
export function dispatchOpenActionCenter(tab: OpenActionCenterTab) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(OPEN_ACTION_CENTER_EVENT, {
      detail: { tab },
    }),
  );
}

/**
 * Orders Room background tasks with `waiting_for_approval` pinned first, then
 * oldest-started first within each priority group.
 */
export function sortBackgroundTasks(
  tasks: readonly TenantRunningTask[],
): TenantRunningTask[] {
  return tasks
    .map((task, index) => ({
      index,
      startedAt: Date.parse(task.started_at),
      task,
    }))
    .sort((left, right) => {
      const leftWaiting = left.task.status === "waiting_for_approval" ? 0 : 1;
      const rightWaiting = right.task.status === "waiting_for_approval" ? 0 : 1;
      if (leftWaiting !== rightWaiting) return leftWaiting - rightWaiting;
      if (
        !Number.isNaN(left.startedAt) &&
        !Number.isNaN(right.startedAt) &&
        left.startedAt !== right.startedAt
      ) {
        return left.startedAt - right.startedAt;
      }
      return left.index - right.index;
    })
    .map((entry) => entry.task);
}

/**
 * Cancels a background Task against its origin Room and invalidates Room
 * activity, Room Work Items, and Room background task caches.
 */
export async function cancelRoomBackgroundTask({
  client,
  queryClient,
  roomId,
  task,
  tenantId,
}: {
  client: Pick<TeamHubClient, "api">;
  queryClient: QueryClient | null | undefined;
  roomId: string;
  task: Pick<TenantRunningTask, "origin_room_id" | "task_id">;
  tenantId: string;
}) {
  const originRoomId = task.origin_room_id || roomId;
  await teamHubData(
    client.api.POST("/v0/rooms/{roomId}/background-tasks/{taskId}/cancel", {
      params: { path: { roomId: originRoomId, taskId: task.task_id } },
    }),
  );
  if (!queryClient) return;
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: tenantRoomActivityQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: roomWorkItemsQueryKey(tenantId, roomId),
    }),
    ...(originRoomId !== roomId
      ? [
          queryClient.invalidateQueries({
            queryKey: roomWorkItemsQueryKey(tenantId, originRoomId),
          }),
        ]
      : []),
    queryClient.invalidateQueries({
      queryKey: roomBackgroundTasksQueryKey(tenantId, originRoomId),
    }),
  ]);
}

/**
 * Upward-anchored popover rendered inside RoomExecutionDock listing every
 * deduplicated background Task associated with the current Room.
 */
export function BackgroundTasksPopover({
  id,
  now,
  onCancel,
  onClose,
  onOpen,
  onOpenActionCenter,
  roomId,
  roomNamesById,
  tasks,
}: {
  id: string;
  now: number;
  onCancel?: (task: TenantRunningTask) => Promise<void>;
  onClose: () => void;
  onOpen?: (task: TenantRunningTask) => void;
  onOpenActionCenter?: (tab: OpenActionCenterTab) => void;
  roomId?: string;
  roomNamesById?: Readonly<Record<string, string>>;
  tasks: readonly TenantRunningTask[];
}) {
  const t = useT();
  const sortedTasks = sortBackgroundTasks(tasks);
  const hasWaitingApproval = sortedTasks.some(
    (task) => task.status === "waiting_for_approval",
  );
  const actionCenterTab: OpenActionCenterTab = hasWaitingApproval
    ? "needs-you"
    : "running";

  return (
    <section
      aria-label={t(m.backgroundTasks)}
      className="absolute right-0 bottom-full z-30 mb-1.5 w-[min(420px,100%)] rounded-xl border border-border/70 bg-popover p-1.5 shadow-md"
      data-testid="background-tasks-popover"
      id={id}
    >
      <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-1.5">
        <p className="text-[12px] leading-[18px] font-[470] text-app-muted">
          {t(m.backgroundTasksWithCount, { count: sortedTasks.length })}
        </p>
        <button
          aria-label={t(m.openActionCenter)}
          className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[12px] leading-[18px] font-medium text-app-link transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
          onClick={() => {
            onClose();
            if (onOpenActionCenter) {
              onOpenActionCenter(actionCenterTab);
            } else {
              dispatchOpenActionCenter(actionCenterTab);
            }
          }}
          type="button"
        >
          <span>{t(m.actionCenterLink)}</span>
          <Icon icon={ArrowUpRight01Icon} size={12} />
        </button>
      </div>
      <ul className="flex max-h-[min(18rem,calc(100dvh-12rem))] flex-col gap-0.5 overflow-y-auto">
        {sortedTasks.map((task) => {
          const isWaiting = task.status === "waiting_for_approval";
          const isCrossRoom = Boolean(
            roomId && task.origin_room_id && task.origin_room_id !== roomId,
          );
          const originRoomName = isCrossRoom
            ? roomNamesById?.[task.origin_room_id]?.trim()
            : undefined;
          const subtitle =
            task.latest_summary?.trim() ||
            task.assignee_name?.trim() ||
            (isWaiting
              ? t(m.taskStatusWaitingApproval)
              : t(m.taskStatusRunning));

          return (
            <li
              className="flex items-center gap-1.5 rounded-md hover:bg-muted"
              key={task.task_id}
            >
              <button
                aria-label={t(m.openTask, { title: task.title })}
                className="flex min-w-0 flex-1 items-start gap-2.5 rounded-md py-1.5 pr-1 pl-2 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus disabled:cursor-default"
                disabled={!onOpen}
                onClick={() => {
                  onClose();
                  onOpen?.(task);
                }}
                type="button"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-1.5 inline-block size-2 shrink-0 rounded-full ring-2",
                    isWaiting
                      ? "bg-app-warning ring-(--app-status-warning-border)"
                      : "bg-app-info ring-(--app-info)/25",
                  )}
                  data-calm-status={isWaiting ? "attention" : "queued"}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm leading-5 font-medium text-app-ink">
                      {task.title}
                    </span>
                    {isWaiting ? (
                      <span className="inline-flex shrink-0 items-center rounded-full bg-(--app-status-warning-surface) px-1.5 py-0.5 text-[11px] leading-4 font-medium text-(--app-status-warning-text)">
                        {t(m.taskStatusWaitingApproval)}
                      </span>
                    ) : null}
                    {isCrossRoom ? (
                      <span className="inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 py-0.5 text-[11px] leading-4 text-app-muted">
                        {originRoomName
                          ? t(m.fromRoom, { room: originRoomName })
                          : t(m.delegatedFromOtherRoom)}
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-0.5 flex items-baseline justify-between gap-2 text-[12px] leading-[18px] text-app-muted">
                    <span className="min-w-0 truncate">{subtitle}</span>
                    <span className="shrink-0 tabular-nums">
                      {runningFor(task.started_at, now, t)}
                    </span>
                  </span>
                </span>
              </button>
              {onCancel ? (
                <span className="shrink-0 pr-1">
                  <CancelTaskButton
                    cancel={() => onCancel(task)}
                    title={task.title}
                  />
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** How long a Task has been running, in the coarsest unit that fits. */
export function runningFor(createdAt: string, now: number, t: Translate) {
  const minutes = Math.max(
    0,
    Math.floor((now - new Date(createdAt).getTime()) / 60_000),
  );
  if (minutes < 1) return t(commonMessages.justNow);
  if (minutes < 60) return t(m.runningMinutes, { minutes });
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? t(m.runningHours, { hours })
    : t(m.runningDays, { days: Math.floor(hours / 24) });
}
