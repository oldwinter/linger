import { useQueryClient, type Query } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { desktopComputer, desktopPowerAwake } from "@/app/desktop-shell";
import {
  localModelsQueryKey,
  type LocalModelsView,
} from "@/features/local-models/local-models-queries";
import { roomBackgroundTasksQueryKey } from "@/features/rooms/room-queries";
import type { TeamHubRoomBackgroundTask } from "@/features/teamhub/teamhub-types";

const HEARTBEAT_INTERVAL_MS = 20_000;
const CACHE_FRESHNESS_MS = 60_000;
const ACTIVE_BACKGROUND_TASK_LIVE_STATUSES = new Set([
  "running",
  "loading_local_model",
]);

interface CachedRoomBackgroundTasks {
  readonly items?: readonly TeamHubRoomBackgroundTask[];
}

function isQueryFresh(query: Query | undefined, nowMs: number): boolean {
  if (!query) return false;
  if (query.state.status !== "success") return false;
  const updatedAt = query.state.dataUpdatedAt;
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
  return nowMs - updatedAt <= CACHE_FRESHNESS_MS;
}

/**
 * Passively reads the current tenant's cached `room/{roomId}/background-tasks`
 * snapshots without initiating any network fetch or polling timer. Emits only
 * tasks whose live status is explicitly `"running"` or `"loading_local_model"`,
 * strictly excluding `pending`, `queued`, `yielded`, `waiting_background`,
 * `waiting_for_approval`, malformed statusless entries, and coarse room-level
 * activity lamps (`room-activity`).
 */
function readCachedExecutingBackgroundTaskIds(
  queryClient: ReturnType<typeof useQueryClient>,
  tenantId: string,
  nowMs: number,
): readonly string[] {
  const sampleKey = roomBackgroundTasksQueryKey(tenantId, "__room__");
  const roomIndex = sampleKey.length - 2;
  const prefix = sampleKey.slice(0, roomIndex);
  const tail = sampleKey[sampleKey.length - 1];
  const queries = queryClient.getQueryCache().findAll({ queryKey: prefix });

  const ids = new Set<string>();
  for (const query of queries) {
    if (
      query.queryKey.length !== sampleKey.length ||
      query.queryKey[sampleKey.length - 1] !== tail
    ) {
      continue;
    }
    if (!isQueryFresh(query, nowMs)) continue;
    const data = query.state.data as CachedRoomBackgroundTasks | undefined;
    if (!data || typeof data !== "object" || !Array.isArray(data.items)) {
      continue;
    }
    for (const item of data.items) {
      if (!item || typeof item !== "object") continue;
      if (
        typeof item.status !== "string" ||
        !ACTIVE_BACKGROUND_TASK_LIVE_STATUSES.has(item.status)
      ) {
        continue;
      }
      if (typeof item.id === "string" && item.id.trim()) {
        ids.add(`task:${item.id.trim()}`);
      }
    }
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
    ...readCachedExecutingBackgroundTaskIds(queryClient, tenantId, nowMs),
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
    try {
      void Promise.resolve(computer.getStatus())
        .then((status) => {
          if (!active) return;
          const id =
            typeof status?.computerId === "string" && status.computerId.trim()
              ? status.computerId.trim()
              : undefined;
          setLocalComputerId(id);
        })
        .catch(() => undefined);
    } catch {
      // Degrade cleanly if preload computer.getStatus throws synchronously.
    }
    let off: unknown;
    if (typeof computer.onStatus === "function") {
      try {
        off = computer.onStatus((status) => {
          if (!active) return;
          const id =
            typeof status?.computerId === "string" && status.computerId.trim()
              ? status.computerId.trim()
              : undefined;
          setLocalComputerId(id);
        });
      } catch {
        // Degrade cleanly if preload computer.onStatus throws synchronously.
      }
    }
    return () => {
      active = false;
      if (typeof off === "function") {
        try {
          (off as () => void)();
        } catch {
          // Ignore preload unsubscribe errors on unmount.
        }
      }
    };
  }, [canSync]);

  useEffect(() => {
    if (!canSync || !bridge?.syncActiveRuns) return;
    let lastSerialized: string | undefined;

    const pushIds = (ids: readonly string[]) => {
      try {
        void Promise.resolve(bridge.syncActiveRuns?.(ids)).catch(
          () => undefined,
        );
      } catch {
        // Degrade cleanly if preload syncActiveRuns throws synchronously.
      }
    };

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
      pushIds(ids);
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
        pushIds(ids);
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
      try {
        void Promise.resolve(bridge.syncActiveRuns?.([])).catch(
          () => undefined,
        );
      } catch {
        // Ignore preload sync errors on unmount.
      }
    };
  }, [bridge]);

  return null;
}

export default DesktopPowerAwakeSync;
