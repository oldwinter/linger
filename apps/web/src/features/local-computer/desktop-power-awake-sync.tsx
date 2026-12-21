import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import { desktopPowerAwake } from "@/app/desktop-shell";
import { useRoomActivity } from "@/features/rooms/use-room-activity";

const HEARTBEAT_INTERVAL_MS = 20_000;

/**
 * Passively scans already-cached local-model queries for active downloads
 * without triggering any extra network requests.
 */
function readCachedDownloadingModelIds(
  queryClient: ReturnType<typeof useQueryClient>,
): readonly string[] {
  const ids = new Set<string>();
  for (const query of queryClient.getQueryCache().getAll()) {
    const data = query.state.data as
      | {
          readonly models?: ReadonlyArray<{
            readonly id?: unknown;
            readonly state?: unknown;
          }>;
          readonly items?: ReadonlyArray<{
            readonly id?: unknown;
            readonly state?: unknown;
          }>;
        }
      | undefined;
    if (!data || typeof data !== "object") continue;
    const lists = [data.models, data.items];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (
          entry &&
          typeof entry === "object" &&
          entry.state === "downloading" &&
          typeof entry.id === "string" &&
          entry.id.trim()
        ) {
          ids.add(`local-model-download:${entry.id.trim()}`);
        }
      }
    }
  }
  return [...ids].sort();
}

/**
 * Headless synchronizer mounted inside the desktop shell that forwards
 * actively executing Room/Task IDs (excluding tasks waiting for human
 * approval) and passively observed local model downloads to the main-process
 * Smart Power Awake Guard via `window.lingerDesktop.powerAwake.syncActiveRuns`.
 */
export function DesktopPowerAwakeSync({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const [bridge] = useState(desktopPowerAwake);
  const canSync = typeof bridge?.syncActiveRuns === "function";
  const queryClient = useQueryClient();
  const { runningRoomIds, runningTasks } = useRoomActivity(
    tenantId,
    Boolean(tenantId) && canSync,
    { intervalMs: 15_000 },
  );
  const [downloadingIds, setDownloadingIds] = useState<readonly string[]>(() =>
    canSync ? readCachedDownloadingModelIds(queryClient) : [],
  );

  useEffect(() => {
    if (!canSync) return;
    const refresh = () => {
      const next = readCachedDownloadingModelIds(queryClient);
      setDownloadingIds((prev) =>
        prev.length === next.length && prev.every((id, i) => id === next[i])
          ? prev
          : next,
      );
    };
    refresh();
    return queryClient.getQueryCache().subscribe(refresh);
  }, [canSync, queryClient]);

  const activeRunIds = useMemo(() => {
    if (!canSync) return [] as string[];
    const ids = new Set<string>();
    const waitingCoveredRooms = new Set<string>();
    const activeCoveredRooms = new Set<string>();

    for (const task of runningTasks) {
      if (task.status === "waiting_for_approval") {
        if (task.origin_room_id) waitingCoveredRooms.add(task.origin_room_id);
        if (task.assignee_room_id)
          waitingCoveredRooms.add(task.assignee_room_id);
        continue;
      }
      ids.add(`web:task:${task.task_id}`);
      if (task.origin_room_id) activeCoveredRooms.add(task.origin_room_id);
      if (task.assignee_room_id) activeCoveredRooms.add(task.assignee_room_id);
    }

    for (const roomId of runningRoomIds) {
      // Do not keep a room marked active if its only tracked task is waiting for approval.
      if (waitingCoveredRooms.has(roomId) && !activeCoveredRooms.has(roomId)) {
        continue;
      }
      ids.add(`web:room:${roomId}`);
    }

    for (const dlId of downloadingIds) {
      ids.add(dlId);
    }

    return [...ids].sort();
  }, [canSync, downloadingIds, runningRoomIds, runningTasks]);

  const serialized = activeRunIds.join("\n");

  useEffect(() => {
    if (!bridge || typeof bridge.syncActiveRuns !== "function") return;
    const ids = serialized ? serialized.split("\n") : [];
    void bridge.syncActiveRuns(ids).catch(() => undefined);
    if (ids.length === 0) return;
    const timer = window.setInterval(() => {
      void bridge.syncActiveRuns?.(ids).catch(() => undefined);
    }, HEARTBEAT_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [bridge, serialized]);

  useEffect(() => {
    if (!bridge || typeof bridge.syncActiveRuns !== "function") return;
    return () => {
      void bridge.syncActiveRuns?.([]).catch(() => undefined);
    };
  }, [bridge]);

  return null;
}

export default DesktopPowerAwakeSync;
