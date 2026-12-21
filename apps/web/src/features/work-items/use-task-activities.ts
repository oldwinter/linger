import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { reportTeamHubAuthenticationRequired } from "@/features/teamhub/teamhub-authentication";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubTaskActivityPage,
  TeamHubRunStatus,
  TeamHubTaskExecution,
} from "@/features/teamhub/teamhub-types";
import { roomMessagesQueryKey } from "@/features/rooms/room-queries";
import type { RuntimeActivityLifecycle } from "@/features/rooms/runtime-status/runtime-activity-path";
import { tenantWorkItemTargetQueryOptions } from "./work-item-queries";

export function taskActivitiesQueryKey(tenantId: string, taskId: string) {
  return ["teamhub", tenantId, "task-activities", taskId] as const;
}

/** Resolves the Task and its selected Run into the same display lifecycle. */
export function taskExecutionLifecycle(
  execution?: { status: TeamHubTaskExecution["status"] | "completed" } | null,
  runStatus?: Pick<TeamHubRunStatus, "status" | "stop_reason">,
) {
  const status = execution?.status;
  let lifecycle: RuntimeActivityLifecycle;
  if (runStatus?.status === "completed" || status === "completed") {
    lifecycle = "ended";
  } else if (status === "failed" || status === "canceled") {
    lifecycle = "interrupted";
  } else if (runStatus?.status === "aborted") {
    lifecycle =
      runStatus.stop_reason === "task_terminal" ? "ended" : "interrupted";
  } else if (status === "waiting_for_approval") {
    lifecycle = "paused";
  } else if (
    status === "running" ||
    (status === undefined && runStatus?.status === "active")
  ) {
    lifecycle = "active";
  } else {
    lifecycle = "ended";
  }
  return {
    active: lifecycle === "active",
    paused: lifecycle === "paused",
    stopped: lifecycle === "interrupted",
    lifecycle,
  };
}

export function isTaskActivityNotFound(error: unknown) {
  return error instanceof TeamHubError && error.status === 404;
}

async function optionalTaskRead<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (isTaskActivityNotFound(error)) return null;
    throw error;
  }
}

export function useTaskActivities({
  tenantId,
  taskId,
  enabled,
}: {
  tenantId: string;
  taskId: string;
  enabled: boolean;
}) {
  const { client, runStatuses } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [connectedRoom, setConnectedRoom] = useState<string>();
  const isStreamConnected = Boolean(connectedRoom);
  const itemQueryOptions = tenantWorkItemTargetQueryOptions(
    client,
    tenantId,
    taskId,
  );
  const item = useQuery({
    ...itemQueryOptions,
    enabled,
    refetchInterval: enabled && !isStreamConnected ? 2_000 : false,
    refetchIntervalInBackground: false,
  });
  const execution = useQuery({
    queryKey: ["teamhub", tenantId, "task-execution", taskId],
    queryFn: () =>
      optionalTaskRead(() =>
        teamHubData(
          client.api.GET("/v0/tasks/{taskId}/execution", {
            params: { path: { taskId } },
          }),
        ),
      ),
    enabled: enabled && Boolean(item.data),
    // A delegated Task has no terminal state: its Meta can wake an idle,
    // failed or canceled Task at any time. While the SSE run-status stream is
    // connected, skip redundant polling and rely on SSE invalidation; fall back
    // to polling only while disconnected/reconnecting.
    refetchInterval: (query) => {
      if (!enabled || query.state.data === null || isStreamConnected) {
        return false;
      }
      const { active, paused } = taskExecutionLifecycle(query.state.data);
      return !query.state.data || active || paused ? 2_000 : 10_000;
    },
    refetchIntervalInBackground: false,
  });
  const activities = useInfiniteQuery({
    queryKey: taskActivitiesQueryKey(tenantId, taskId),
    queryFn: ({ pageParam, signal }) =>
      client.workItems.listActivities(
        taskId,
        { cursor: pageParam, limit: 50 },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next_cursor,
    enabled: enabled && Boolean(item.data),
    retry: (count, error) => !isTaskActivityNotFound(error) && count < 2,
    refetchInterval: (query) => {
      if (!enabled || isTaskActivityNotFound(query.state.error)) return false;
      const page = query.state.data?.pages[0];
      return page?.work_room_id && connectedRoom !== page.work_room_id
        ? 2_000
        : false;
    },
    refetchIntervalInBackground: false,
  });
  const roomId = !activities.error
    ? activities.data?.pages[0]?.work_room_id
    : undefined;

  // Resource identity alone owns the subscription. Every snapshot, including an
  // empty reconnect snapshot, recovers completed Run Statuses from persisted history.
  useEffect(() => {
    if (!enabled || !roomId) return;
    let refresh: ReturnType<typeof setTimeout> | undefined;
    let previousFingerprint: string | undefined;
    let pendingMetadataRefresh = false;
    const key = taskActivitiesQueryKey(tenantId, taskId);
    const workItemKey = tenantWorkItemTargetQueryOptions(
      client,
      tenantId,
      taskId,
    ).queryKey;
    const executionKey = ["teamhub", tenantId, "task-execution", taskId];
    const conversationKey = ["teamhub", tenantId, "task-conversation", taskId];
    const unsubscribe = runStatuses.subscribe({
      roomId,
      onSessionExpired: reportTeamHubAuthenticationRequired,
      onError: () => setConnectedRoom(undefined),
      onCollection: (items) => {
        setConnectedRoom(roomId);
        const fingerprint = items
          .map(
            (runStatus) =>
              `${runStatus.id}:${runStatus.status}:${runStatus.revision}:${runStatus.stop_reason ?? ""}`,
          )
          .join("|");
        if (
          previousFingerprint !== undefined &&
          previousFingerprint !== fingerprint
        ) {
          pendingMetadataRefresh = true;
        }
        previousFingerprint = fingerprint;
        const updates = new Map(
          items.map((runStatus) => [runStatus.id, runStatus]),
        );
        queryClient.setQueryData<InfiniteData<TeamHubTaskActivityPage>>(
          key,
          (current) =>
            current
              ? {
                  ...current,
                  pages: current.pages.map((page) => ({
                    ...page,
                    active_items: page.active_items.map((runStatus) =>
                      newerRunStatus(runStatus, updates.get(runStatus.id)),
                    ),
                    history_items: page.history_items.map((runStatus) =>
                      newerRunStatus(runStatus, updates.get(runStatus.id)),
                    ),
                  })),
                }
              : current,
        );
        if (refresh !== undefined) return;
        refresh = setTimeout(() => {
          refresh = undefined;
          const shouldRefreshMetadata = pendingMetadataRefresh;
          pendingMetadataRefresh = false;
          void queryClient.invalidateQueries({ queryKey: key });
          void queryClient.invalidateQueries({
            queryKey: roomMessagesQueryKey(tenantId, roomId),
          });
          if (shouldRefreshMetadata) {
            void queryClient.invalidateQueries({ queryKey: workItemKey });
            void queryClient.invalidateQueries({ queryKey: executionKey });
            void queryClient.invalidateQueries({ queryKey: conversationKey });
          }
        }, 100);
      },
    });
    return () => {
      unsubscribe();
      if (refresh !== undefined) clearTimeout(refresh);
      setConnectedRoom((current) => (current === roomId ? undefined : current));
    };
  }, [client, enabled, runStatuses, queryClient, roomId, taskId, tenantId]);

  const runStatusesById = new Map<string, TeamHubRunStatus>();
  for (const page of activities.data?.pages ?? []) {
    for (const runStatus of [...page.active_items, ...page.history_items]) {
      runStatusesById.set(
        runStatus.id,
        newerRunStatus(runStatus, runStatusesById.get(runStatus.id)),
      );
    }
  }
  return {
    item,
    execution,
    activities,
    roomId,
    runStatuses: [...runStatusesById.values()],
    connected: connectedRoom === roomId && Boolean(roomId),
  };
}

function newerRunStatus(
  runStatus: TeamHubRunStatus,
  update?: TeamHubRunStatus,
) {
  return update && update.revision > runStatus.revision ? update : runStatus;
}
