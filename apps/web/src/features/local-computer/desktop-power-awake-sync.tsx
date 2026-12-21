import { useQueryClient, type Query } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { desktopComputer, desktopPowerAwake } from "@/app/desktop-shell";
import {
  localModelsQueryKey,
  type LocalModelsView,
} from "@/features/local-models/local-models-queries";
import { tenantRoomActivityQueryKey } from "@/features/rooms/room-queries";
import type { TenantRunningTask } from "@/features/rooms/use-room-activity";

const HEARTBEAT_INTERVAL_MS = 20_000;
const CACHE_FRESHNESS_MS = 60_000;

interface CachedRoomActivity {
  readonly running_room_ids?: readonly string[];
  readonly running_tasks?: readonly TenantRunningTask[];
}

function isQueryFresh(query: Query | undefined, nowMs: number): boolean {
  if (!query) return false;
  if (query.state.status !== "success") return false;
  const updatedAt = query.state.dataUpdatedAt;
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
  return nowMs - updatedAt <= CACHE_FRESHNESS_MS;
}

/**
 * Passively reads the current tenant's cached `room-activity` snapshot without
 * initiating any network fetch or polling timer.
 */
function readCachedRoomActivityIds(
  queryClient: ReturnType<typeof useQueryClient>,
  tenantId: string,
  nowMs: number,
): readonly string[] {
  const query = queryClient
    .getQueryCache()
    .find({ queryKey: tenantRoomActivityQueryKey(tenantId), exact: true });
  if (!isQueryFresh(query, nowMs)) return [];
  const data = query?.state.data as CachedRoomActivity | undefined;
  if (!data || typeof data !== "object") return [];

  const runningRoomIds = Array.isArray(data.running_room_ids)
    ? data.running_room_ids.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : [];
  const runningTasks = Array.isArray(data.running_tasks)
    ? data.running_tasks
    : [];

  const ids = new Set<string>();
  const waitingCoveredRooms = new Set<string>();
  const activeCoveredRooms = new Set<string>();

  for (const task of runningTasks) {
    if (!task || typeof task !== "object") continue;
    if (task.status === "waiting_for_approval") {
      if (task.origin_room_id) waitingCoveredRooms.add(task.origin_room_id);
      if (task.assignee_room_id) waitingCoveredRooms.add(task.assignee_room_id);
      continue;
    }
    if (typeof task.task_id === "string" && task.task_id.trim()) {
      ids.add(`web:task:${task.task_id.trim()}`);
    }
    if (task.origin_room_id) activeCoveredRooms.add(task.origin_room_id);
    if (task.assignee_room_id) activeCoveredRooms.add(task.assignee_room_id);
  }

  for (const roomId of runningRoomIds) {
    if (waitingCoveredRooms.has(roomId) && !activeCoveredRooms.has(roomId)) {
      continue;
    }
    ids.add(`web:room:${roomId}`);
  }

  return [...ids];
}

/**
 * Passively reads the current tenant's and current desktop's cached
 * `LocalModelsView` (`models[].model`) for actively downloading or loading
 * models without triggering any network request and without ever reading
 * another tenant's or remote computer's stale cache.
 */
function readCachedLocalModelDownloadIds(
  queryClient: ReturnType<typeof useQueryClient>,
  tenantId: string,
  localComputerId: string | undefined,
  nowMs: number,
): readonly string[] {
  if (!localComputerId) return [];
  const query = queryClient.getQueryCache().find({
    queryKey: localModelsQueryKey(tenantId, localComputerId),
    exact: true,
  });
  if (!isQueryFresh(query, nowMs)) return [];
  const data = query?.state.data as Partial<LocalModelsView> | undefined;
  if (!data || typeof data !== "object") return [];
  if (
    data.computer?.computer_id &&
    data.computer.computer_id !== localComputerId
  ) {
    return [];
  }
  if (data.available === false) return [];
  if (typeof data.observed_at === "string") {
    const observedMs = Date.parse(data.observed_at);
    if (
      Number.isFinite(observedMs) &&
      nowMs - observedMs > CACHE_FRESHNESS_MS
    ) {
      return [];
    }
  }
  const models = data.models;
  if (!Array.isArray(models)) return [];

  const ids = new Set<string>();
  for (const entry of models) {
    const model = entry?.model;
    if (!model || typeof model !== "object") continue;
    if (model.state !== "downloading" && model.state !== "loading") continue;
    const id = typeof model.id === "string" ? model.id.trim() : "";
    if (!id) continue;
    ids.add(`local-model-download:${id}`);
  }
  return [...ids];
}

function readPassiveActiveRunIds(
  queryClient: ReturnType<typeof useQueryClient>,
  tenantId: string,
  localComputerId: string | undefined,
  nowMs: number,
): readonly string[] {
  if (!tenantId) return [];
  const unique = new Set<string>([
    ...readCachedRoomActivityIds(queryClient, tenantId, nowMs),
    ...readCachedLocalModelDownloadIds(
      queryClient,
      tenantId,
      localComputerId,
      nowMs,
    ),
  ]);
  return [...unique].sort();
}

/**
 * Headless desktop-only synchronizer that passively forwards fresh, scoped
 * active Room/Task IDs (excluding `waiting_for_approval`) and local-machine
 * model downloads already present in React Query cache to the main-process
 * Smart Power Awake Guard. Performs zero network requests and zero polling.
 */
export function DesktopPowerAwakeSync({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const [bridge] = useState(desktopPowerAwake);
  const canSync =
    Boolean(tenantId) && typeof bridge?.syncActiveRuns === "function";
  const queryClient = useQueryClient();
  const [localComputerId, setLocalComputerId] = useState<string | undefined>(
    undefined,
  );

  // Resolve this desktop's enrolled computerId strictly via local IPC (zero network).
  useEffect(() => {
    if (!canSync) return;
    const computer = desktopComputer();
    if (!computer) return;
    let active = true;
    void computer
      .getStatus()
      .then((status) => {
        if (!active) return;
        const id =
          typeof status?.computerId === "string" && status.computerId.trim()
            ? status.computerId.trim()
            : undefined;
        setLocalComputerId(id);
      })
      .catch(() => undefined);
    const off =
      typeof computer.onStatus === "function"
        ? computer.onStatus((status) => {
            if (!active) return;
            const id =
              typeof status?.computerId === "string" && status.computerId.trim()
                ? status.computerId.trim()
                : undefined;
            setLocalComputerId(id);
          })
        : undefined;
    return () => {
      active = false;
      off?.();
    };
  }, [canSync]);

  useEffect(() => {
    if (!canSync || !bridge?.syncActiveRuns) return;
    let lastSerialized: string | undefined;

    const pushIfChanged = (force = false) => {
      const ids = readPassiveActiveRunIds(
        queryClient,
        tenantId,
        localComputerId,
        Date.now(),
      );
      const serialized = ids.join("\n");
      if (!force && serialized === lastSerialized) return;
      lastSerialized = serialized;
      void bridge.syncActiveRuns?.(ids).catch(() => undefined);
    };

    pushIfChanged(true);

    const unsubscribe = queryClient.getQueryCache().subscribe(() => {
      pushIfChanged(false);
    });

    // Re-evaluate cache freshness on heartbeat so only genuinely fresh cache
    // entries renew their renderer lease and stale entries drop cleanly.
    const heartbeat = window.setInterval(() => {
      const ids = readPassiveActiveRunIds(
        queryClient,
        tenantId,
        localComputerId,
        Date.now(),
      );
      const serialized = ids.join("\n");
      if (ids.length > 0 || serialized !== lastSerialized) {
        lastSerialized = serialized;
        void bridge.syncActiveRuns?.(ids).catch(() => undefined);
      }
    }, HEARTBEAT_INTERVAL_MS);

    return () => {
      unsubscribe();
      window.clearInterval(heartbeat);
    };
  }, [bridge, canSync, localComputerId, queryClient, tenantId]);

  useEffect(() => {
    if (!bridge || typeof bridge.syncActiveRuns !== "function") return;
    return () => {
      void bridge.syncActiveRuns?.([]).catch(() => undefined);
    };
  }, [bridge]);

  return null;
}

export default DesktopPowerAwakeSync;
