import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import { actionHomeFeedQueryKey } from "@/features/action-home/action-home-query-keys";
import { isRunWorking } from "@/features/teamhub/run-status";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouItemKind,
  TeamHubRoomListItem,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import {
  tenantWorkItemsDashboardQueryPrefix,
  tenantWorkItemTargetQueryKey,
  transitionWorkItemRequest,
} from "@/features/work-items/work-item-queries";
import { useTranslation } from "@/i18n/use-translation";

import { roomBackgroundTasksQueryKey } from "../chat/use-room-background-tasks";
import { markRoomReadRequest, roomMarkReadCursor } from "../room-mark-read";
import {
  roomRunStatusesQueryKey,
  tenantRoomActivityQueryKey,
  tenantRoomsQueryKey,
  tenantRoutinesQueryKey,
} from "../room-queries";
import {
  type AgentSidebarSnoozePreset,
  computeAgentSidebarSnoozeUntil,
} from "../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import type { TenantRunningTask } from "../use-room-activity";
import { actionCenterMessages as m } from "./action-center.messages";
import { liveCenterWorkItemsQueryKey } from "./live-center-model";
import { createTeamHubIdempotencyKey } from "./live-center-ui";
import {
  type NeedsYouInboxController,
  needsYouInboxQueryKey,
  type SnoozePresetId,
} from "./use-needs-you-inbox";

export function markReadCursorForRoom(
  room: TeamHubRoomListItem,
): number | undefined {
  const cursor = roomMarkReadCursor(room);
  if (cursor !== undefined) return cursor;
  if (
    room.unread_mention_count > 0 &&
    Number.isSafeInteger(room.latest_room_seq) &&
    room.latest_room_seq > room.read_through_room_seq
  ) {
    return room.latest_room_seq;
  }
  return undefined;
}

/**
 * Encapsulates Live Center mutations (work-item transitions/snooze, run/task
 * cancellation, mark-read, inbox snooze/unsnooze, and unified refresh).
 */
export type LiveCenterActions = ReturnType<typeof useLiveCenterActions>;

export function useLiveCenterActions({
  canFetch,
  inbox,
  markIgnoredTask,
  onTaskCanceled,
  onTaskCancelFailed,
  queryClient,
  refetchWorkItems,
  runtime,
  tenantId,
  unignoreTask,
}: {
  canFetch: boolean;
  inbox: NeedsYouInboxController;
  markIgnoredTask: (taskId: string) => void;
  onTaskCanceled?: (taskId: string) => void;
  onTaskCancelFailed?: (taskId: string) => void;
  queryClient: QueryClient | undefined;
  refetchWorkItems: () => Promise<unknown>;
  runtime: TeamHubRuntime | null;
  tenantId: string;
  unignoreTask: (taskId: string) => void;
}) {
  const { t } = useTranslation();
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busyWorkItemIds, setBusyWorkItemIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [stoppingRoomIds, setStoppingRoomIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [stoppingTaskIds, setStoppingTaskIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [markingReadRoomIds, setMarkingReadRoomIds] = useState<Set<string>>(
    () => new Set(),
  );
  const busyWorkItemIdsRef = useRef<Set<string>>(new Set());
  const stoppingRoomIdsRef = useRef<Set<string>>(new Set());
  const stoppingTaskIdsRef = useRef<Set<string>>(new Set());
  const markingReadRoomIdsRef = useRef<Set<string>>(new Set());
  const refreshingRef = useRef(false);

  useEffect(() => {
    if (!actionStatus) return;
    const timer = window.setTimeout(() => setActionStatus(null), 4_000);
    return () => window.clearTimeout(timer);
  }, [actionStatus]);

  const handleDecisionSubmitted = useCallback(() => {
    setActionError(null);
    setActionStatus(t(m.decisionSubmitted));
  }, [t]);

  const runInboxAction = useCallback(
    async (action: () => Promise<void>) => {
      setActionError(null);
      try {
        await action();
      } catch {
        setActionError(t(m.actionFailed));
      }
    },
    [t],
  );

  const withBusyWorkItem = useCallback(
    async (itemId: string, action: () => Promise<void>) => {
      if (busyWorkItemIdsRef.current.has(itemId)) return;
      busyWorkItemIdsRef.current.add(itemId);
      setBusyWorkItemIds((current) => {
        const next = new Set(current);
        next.add(itemId);
        return next;
      });
      try {
        await action();
      } finally {
        busyWorkItemIdsRef.current.delete(itemId);
        setBusyWorkItemIds((current) => {
          const next = new Set(current);
          next.delete(itemId);
          return next;
        });
      }
    },
    [],
  );

  const invalidateWorkItemCaches = useCallback(
    async (workItemId?: string) => {
      if (!queryClient) return;
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: liveCenterWorkItemsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantWorkItemsDashboardQueryPrefix(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: actionHomeFeedQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "work-items"],
        }),
        ...(workItemId
          ? [
              queryClient.invalidateQueries({
                queryKey: tenantWorkItemTargetQueryKey(tenantId, workItemId),
              }),
            ]
          : []),
      ]);
    },
    [queryClient, tenantId],
  );

  const handleQuickTransition = useCallback(
    async (
      item: TeamHubWorkItem,
      state: TeamHubWorkItem["state"],
      resolution?: NonNullable<TeamHubWorkItem["resolution"]>,
    ) => {
      if (!runtime) return;
      setActionError(null);
      await withBusyWorkItem(item.id, async () => {
        try {
          await transitionWorkItemRequest(runtime.client, item.id, {
            expectedVersion: item.version,
            resolution,
            state,
          });
          await invalidateWorkItemCaches(item.id);
        } catch {
          setActionError(t(m.actionFailed));
        }
      });
    },
    [invalidateWorkItemCaches, runtime, t, withBusyWorkItem],
  );

  const handleQuickSnoozeWorkItem = useCallback(
    async (
      item: TeamHubWorkItem,
      preset?: AgentSidebarSnoozePreset,
      clear?: boolean,
    ) => {
      if (!runtime) return;
      setActionError(null);
      await withBusyWorkItem(item.id, async () => {
        try {
          await teamHubData(
            runtime.client.api.PATCH("/v0/work-items/{workItemId}", {
              body: clear
                ? { clear_snooze: true, expected_version: item.version }
                : {
                    expected_version: item.version,
                    snoozed_until: computeAgentSidebarSnoozeUntil(
                      preset ?? "later_today",
                    ),
                  },
              params: {
                header: {
                  "Idempotency-Key": createTeamHubIdempotencyKey(),
                },
                path: { workItemId: item.id },
              },
            }),
          );
          await invalidateWorkItemCaches(item.id);
        } catch {
          setActionError(t(m.actionFailed));
        }
      });
    },
    [invalidateWorkItemCaches, runtime, t, withBusyWorkItem],
  );

  const handleStopBackgroundTask = useCallback(
    async (task: TenantRunningTask) => {
      if (!runtime || stoppingTaskIdsRef.current.has(task.task_id)) return;
      stoppingTaskIdsRef.current.add(task.task_id);
      setActionError(null);
      markIgnoredTask(task.task_id);
      onTaskCanceled?.(task.task_id);
      setStoppingTaskIds((current) => {
        const next = new Set(current);
        next.add(task.task_id);
        return next;
      });
      try {
        await teamHubData(
          runtime.client.api.POST(
            "/v0/rooms/{roomId}/background-tasks/{taskId}/cancel",
            {
              params: {
                path: { roomId: task.origin_room_id, taskId: task.task_id },
              },
            },
          ),
        );
        if (queryClient) {
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: tenantRoomActivityQueryKey(tenantId),
            }),
            queryClient.invalidateQueries({
              queryKey: roomBackgroundTasksQueryKey(
                tenantId,
                task.origin_room_id,
              ),
            }),
            queryClient.invalidateQueries({
              queryKey: needsYouInboxQueryKey(tenantId),
            }),
            queryClient.invalidateQueries({
              queryKey: actionHomeFeedQueryKey(tenantId),
            }),
          ]);
        }
      } catch {
        unignoreTask(task.task_id);
        onTaskCancelFailed?.(task.task_id);
        setActionError(t(m.stopTaskFailed));
      } finally {
        stoppingTaskIdsRef.current.delete(task.task_id);
        setStoppingTaskIds((current) => {
          const next = new Set(current);
          next.delete(task.task_id);
          return next;
        });
      }
    },
    [
      markIgnoredTask,
      onTaskCanceled,
      onTaskCancelFailed,
      queryClient,
      runtime,
      t,
      tenantId,
      unignoreTask,
    ],
  );

  const handleStopRoomRuns = useCallback(
    async (roomId: string) => {
      if (!runtime || stoppingRoomIdsRef.current.has(roomId)) return;
      stoppingRoomIdsRef.current.add(roomId);
      setActionError(null);
      setStoppingRoomIds((current) => {
        const next = new Set(current);
        next.add(roomId);
        return next;
      });
      try {
        const statuses = await teamHubData(
          runtime.client.api.GET("/v0/rooms/{roomId}/run-statuses", {
            params: { path: { roomId } },
          }),
        );
        const working = (statuses.items ?? []).filter(isRunWorking);
        await Promise.all(
          working.map((run) =>
            teamHubData(
              runtime.client.api.POST(
                "/v0/rooms/{roomId}/runs/{runId}/cancel",
                {
                  params: { path: { roomId, runId: run.run_id } },
                  body: { request_id: createTeamHubIdempotencyKey() },
                },
              ),
            ),
          ),
        );
        if (queryClient) {
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: tenantRoomActivityQueryKey(tenantId),
            }),
            queryClient.invalidateQueries({
              queryKey: roomRunStatusesQueryKey(tenantId, roomId),
            }),
          ]);
        }
      } catch {
        setActionError(t(m.stopRunFailed));
      } finally {
        stoppingRoomIdsRef.current.delete(roomId);
        setStoppingRoomIds((current) => {
          const next = new Set(current);
          next.delete(roomId);
          return next;
        });
      }
    },
    [queryClient, runtime, t, tenantId],
  );

  const handleMarkRoomRead = useCallback(
    async (room: TeamHubRoomListItem) => {
      const cursor = markReadCursorForRoom(room);
      if (
        !runtime ||
        cursor === undefined ||
        markingReadRoomIdsRef.current.has(room.id)
      ) {
        return;
      }
      markingReadRoomIdsRef.current.add(room.id);
      setActionError(null);
      setMarkingReadRoomIds((current) => {
        const next = new Set(current);
        next.add(room.id);
        return next;
      });
      try {
        await markRoomReadRequest(runtime.client, {
          roomId: room.id,
          throughRoomSeq: cursor,
        });
        if (queryClient) {
          await queryClient.invalidateQueries({
            queryKey: tenantRoomsQueryKey(tenantId),
          });
        }
      } catch {
        setActionError(t(m.markAsReadFailed));
      } finally {
        markingReadRoomIdsRef.current.delete(room.id);
        setMarkingReadRoomIds((current) => {
          const next = new Set(current);
          next.delete(room.id);
          return next;
        });
      }
    },
    [queryClient, runtime, t, tenantId],
  );

  const handleRefreshAll = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setActionError(null);
    setRefreshing(true);
    try {
      const tasks: Promise<unknown>[] = [inbox.refresh()];
      if (canFetch) {
        tasks.push(refetchWorkItems());
      }
      if (queryClient) {
        tasks.push(
          queryClient.invalidateQueries({
            queryKey: tenantRoomActivityQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: ["teamhub", tenantId, "rooms"],
          }),
          queryClient.invalidateQueries({
            queryKey: tenantRoutinesQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: ["agent-look-around-suggestions", tenantId],
          }),
          queryClient.invalidateQueries({
            queryKey: actionHomeFeedQueryKey(tenantId),
          }),
        );
      }
      await Promise.allSettled(tasks);
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }, [canFetch, inbox, queryClient, refetchWorkItems, tenantId]);

  const handleSnooze = useCallback(
    (itemKind: TeamHubNeedsYouItemKind, itemId: string) =>
      async (preset: SnoozePresetId) => {
        await runInboxAction(() => inbox.snoozeItem(itemKind, itemId, preset));
      },
    [inbox, runInboxAction],
  );

  const handleUnsnooze = useCallback(
    (itemKind: TeamHubNeedsYouItemKind, itemId: string) => async () => {
      await runInboxAction(() => inbox.unsnoozeItem(itemKind, itemId));
    },
    [inbox, runInboxAction],
  );

  return {
    actionError,
    actionStatus,
    busyWorkItemIds,
    handleDecisionSubmitted,
    handleMarkRoomRead,
    handleQuickSnoozeWorkItem,
    handleQuickTransition,
    handleRefreshAll,
    handleSnooze,
    handleStopBackgroundTask,
    handleStopRoomRuns,
    handleUnsnooze,
    markingReadRoomIds,
    refreshing,
    stoppingRoomIds,
    stoppingTaskIds,
  };
}
