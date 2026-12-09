import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import { tenantRoomActivityQueryKey } from "./room-queries";

export type TenantRunningTask = components["schemas"]["TenantRunningTask"];
export type TenantFailedRoomRun = components["schemas"]["TenantFailedRoomRun"];

const emptyRoomIds: readonly string[] = [];
const emptyFailedRooms: readonly TenantFailedRoomRun[] = [];
const emptyFailedRoomsByRoomId: ReadonlyMap<string, TenantFailedRoomRun> =
  new Map();
const emptyRunningTasks: readonly TenantRunningTask[] = [];
const emptyRunningTasksByRoom: ReadonlyMap<
  string,
  readonly TenantRunningTask[]
> = new Map();

/**
 * Indexes failed Rooms by both their visible parent `room_id` and (when
 * different) their Thread `status_room_id`, so both parent Room rows and child
 * Thread rows can surface rich failure diagnostics.
 */
export function indexFailedRoomsById(
  failedRooms: readonly TenantFailedRoomRun[],
): ReadonlyMap<string, TenantFailedRoomRun> {
  if (failedRooms.length === 0) return emptyFailedRoomsByRoomId;
  const indexed = new Map<string, TenantFailedRoomRun>();
  for (const failed of failedRooms) {
    indexed.set(failed.room_id, failed);
    if (failed.status_room_id && failed.status_room_id !== failed.room_id) {
      indexed.set(failed.status_room_id, failed);
    }
  }
  return indexed;
}

/**
 * Indexes running background Tasks by every Room row that should reflect them
 * (both `origin_room_id` and `assignee_room_id`), deduplicating each Task per
 * Room by `task_id` while preserving oldest-first server order.
 */
export function groupRunningTasksByRoom(
  tasks: readonly TenantRunningTask[],
): ReadonlyMap<string, readonly TenantRunningTask[]> {
  if (tasks.length === 0) return emptyRunningTasksByRoom;
  const grouped = new Map<string, TenantRunningTask[]>();
  const seenByRoom = new Map<string, Set<string>>();

  const attach = (roomId: string | undefined, task: TenantRunningTask) => {
    if (!roomId) return;
    let seen = seenByRoom.get(roomId);
    if (!seen) {
      seen = new Set<string>();
      seenByRoom.set(roomId, seen);
    }
    if (seen.has(task.task_id)) return;
    seen.add(task.task_id);
    const list = grouped.get(roomId);
    if (list) {
      list.push(task);
    } else {
      grouped.set(roomId, [task]);
    }
  };

  for (const task of tasks) {
    attach(task.origin_room_id, task);
    if (
      task.assignee_room_id &&
      task.assignee_room_id !== task.origin_room_id
    ) {
      attach(task.assignee_room_id, task);
    }
  }
  return grouped;
}

export function useRoomActivity(
  tenantId: string,
  enabled: boolean,
  options?: { intervalMs?: number },
) {
  const { client } = useTeamHubRuntime();
  const intervalMs = options?.intervalMs ?? 5_000;
  const activity = useQuery({
    queryKey: tenantRoomActivityQueryKey(tenantId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/room-activity", {
          params: { path: { tenantId } },
          signal,
        }),
      ),
    enabled,
    staleTime: 5_000,
    refetchInterval: intervalMs,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
    retry: false,
  });

  const healthy =
    enabled &&
    !activity.isError &&
    !activity.isPaused &&
    Boolean(activity.data);

  const runningRoomIds = healthy
    ? (activity.data?.running_room_ids ?? emptyRoomIds)
    : emptyRoomIds;
  const rawFailedRoomIds = healthy
    ? (activity.data?.failed_room_ids ?? emptyRoomIds)
    : emptyRoomIds;
  const rawFailedRooms = healthy
    ? (activity.data?.failed_rooms ?? emptyFailedRooms)
    : emptyFailedRooms;
  const runningTasks = healthy
    ? (activity.data?.running_tasks ?? emptyRunningTasks)
    : emptyRunningTasks;

  const failedRoomIds = useMemo(() => {
    if (rawFailedRoomIds.length === 0) return emptyRoomIds;
    if (runningRoomIds.length === 0) return rawFailedRoomIds;
    const runningRooms = new Set(runningRoomIds);
    return rawFailedRoomIds.filter((roomId) => !runningRooms.has(roomId));
  }, [rawFailedRoomIds, runningRoomIds]);

  const failedRooms = useMemo(() => {
    if (rawFailedRooms.length === 0) return emptyFailedRooms;
    if (runningRoomIds.length === 0) return rawFailedRooms;
    const runningRooms = new Set(runningRoomIds);
    return rawFailedRooms.filter((item) => !runningRooms.has(item.room_id));
  }, [rawFailedRooms, runningRoomIds]);

  const failedRoomsByRoomId = useMemo(
    () => indexFailedRoomsById(failedRooms),
    [failedRooms],
  );

  const runningTasksByRoom = useMemo(
    () => groupRunningTasksByRoom(runningTasks),
    [runningTasks],
  );

  return {
    failedRoomIds,
    failedRooms,
    failedRoomsByRoomId,
    isHealthy: healthy,
    runningRoomIds,
    runningTasks,
    runningTasksByRoom,
  };
}
