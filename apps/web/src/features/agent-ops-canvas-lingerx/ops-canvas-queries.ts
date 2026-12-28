import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";

import { adapt } from "@/features/agent-tower-lingerx/tower-data-adapter";
import { useLiveStudioSnapshot } from "@/features/live-studio/queries";
import { useNeedsYouInbox } from "@/features/rooms/action-center/use-needs-you-inbox";
import {
  anotherMeQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/bootstrap-queries";
import { useRoomActivity } from "@/features/rooms/use-room-activity";
import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  type TeamHubClient,
  TeamHubError,
} from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  areCanvasLayoutsEqual,
  buildLegacyFallbackSnapshot,
  generateQueueOperationId,
  sanitizeDetailReason,
} from "./ops-canvas-model";
import {
  getOpsCanvasTenantSyncStore,
  normalizeOpsCanvasSnapshot,
  opsCanvasSnapshotQueryKey,
  peekOpsCanvasTenantSyncStore,
} from "./ops-canvas-sync-store";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  ObsidianJsonCanvasDocument,
  OpsCanvasActionError,
  OpsCanvasLayout,
  OpsCanvasLayoutUpdateRequest,
  OpsCanvasQueueAfterCancelResponse,
  OpsCanvasQueueAfterMutationResponse,
  OpsCanvasSnapshotResponse,
} from "./ops-canvas-types";

const OPS_CANVAS_SSE_COALESCE_MS = 250;

export { opsCanvasSnapshotQueryKey };

// Pillar 4 (R8-06): Explicitly separate layout/topology-critical signals from
// non-layout status signals so continuous `work_item.changed` ticks never arm
// layout resync or starve queued layout PUT persistence.
const OPS_CANVAS_LAYOUT_CRITICAL_RESOURCES = new Set<string>([
  "ops-canvas",
  "room",
  "agents",
]);

const OPS_CANVAS_STATUS_ONLY_RESOURCES = new Set<string>([
  "room-run-status",
  "room-background-tasks",
  "work-items",
  "computers",
  "herdr-core",
  "directory",
]);

type OpsCanvasSignalCategory = "none" | "layout-critical" | "status-only";

function classifyOpsCanvasSignal(
  signal: TeamHubEventSignal,
  tenantId: string,
): OpsCanvasSignalCategory {
  if (signal.type === "stream.resync" || signal.type === "room.resync") {
    return "layout-critical";
  }
  if (signal.type === "room.event") {
    const kind = signal.event.event_type;
    if (
      kind === "agent_run.status_changed" ||
      kind === "card.changed" ||
      kind === "work_item.changed"
    ) {
      return "status-only";
    }
    return "none";
  }
  if (signal.hint.tenant_id && signal.hint.tenant_id !== tenantId) {
    return "none";
  }
  if (OPS_CANVAS_LAYOUT_CRITICAL_RESOURCES.has(signal.hint.resource)) {
    return "layout-critical";
  }
  if (OPS_CANVAS_STATUS_ONLY_RESOURCES.has(signal.hint.resource)) {
    return "status-only";
  }
  return "none";
}

/** True when Track B1 Ops Canvas endpoints are unavailable or not deployed. */
export function isOpsCanvasFallbackError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    (error.status === 404 ||
      error.status === 501 ||
      error.status === 503 ||
      error.code === "OPS_CANVAS_UNAVAILABLE")
  );
}

/** Extracts structured Track B1 error code and sanitized detail reason. */
export function extractOpsCanvasError(error: unknown): OpsCanvasActionError {
  if (error instanceof TeamHubError) {
    const firstDetail =
      Array.isArray(error.details) && error.details.length > 0
        ? (error.details[0] as { reason?: unknown } | undefined)
        : undefined;
    return {
      code: error.code,
      detailReason: sanitizeDetailReason(firstDetail?.reason),
    };
  }
  return { code: "UNKNOWN" };
}

/**
 * Loads `GET /v0/tenants/{tenantId}/ops-canvas/snapshot`, coalesces TeamHub SSE
 * invalidation hints with a 250ms debounce, and pauses background invalidations
 * while `document.visibilityState === "hidden"`.
 */
export function useOpsCanvasSnapshot(tenantId: string, visible: boolean) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const enabled = Boolean(runtime && tenantId);

  const query = useQuery<OpsCanvasSnapshotResponse>({
    enabled,
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
      const fetchTokens = store.beginAuthoritativeSnapshotFetch();
      try {
        const raw = await teamHubData(
          runtime.client.api.GET("/v0/tenants/{tenantId}/ops-canvas/snapshot", {
            params: { path: { tenantId } },
            signal,
          }),
        );
        return store.ingestAuthoritativeSnapshot(raw, fetchTokens);
      } catch (err) {
        store.failAuthoritativeSnapshotFetch(fetchTokens.fetchEpoch);
        throw err;
      } finally {
        store.endAuthoritativeSnapshotFetch();
      }
    },
    queryKey: opsCanvasSnapshotQueryKey(tenantId),
    refetchInterval: false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: visible,
    retry: (failureCount, error) =>
      !isOpsCanvasFallbackError(error) && failureCount < 1,
    select: (data) => normalizeOpsCanvasSnapshot(data),
    staleTime: 4_000,
  });

  const visibleRef = useRef(visible);
  const wasHiddenRef = useRef(!visible);
  const debounceTimerRef = useRef<number | undefined>(undefined);
  const pendingDebouncedIdleSseSeqRef = useRef<number | null>(null);

  useEffect(() => {
    visibleRef.current = visible;
    if (visible && wasHiddenRef.current && enabled) {
      wasHiddenRef.current = false;
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(tenantId),
      });
    } else if (!visible) {
      wasHiddenRef.current = true;
      if (debounceTimerRef.current !== undefined) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      const abandonedSeq = pendingDebouncedIdleSseSeqRef.current;
      pendingDebouncedIdleSseSeqRef.current = null;
      if (abandonedSeq !== null) {
        const store = peekOpsCanvasTenantSyncStore(queryClient, tenantId);
        const released = store?.releaseAbandonedIdleSseResync(abandonedSeq);
        const key = opsCanvasSnapshotQueryKey(tenantId);
        if (released && queryClient.getQueryData(key) !== undefined) {
          void queryClient.invalidateQueries({
            exact: true,
            queryKey: key,
            refetchType: "none",
          });
        }
      }
    }
  }, [enabled, queryClient, tenantId, visible]);

  useEffect(() => {
    if (!enabled || !runtime) return;

    const scheduleRefresh = (category: "layout-critical" | "status-only") => {
      if (!visibleRef.current) return;
      if (category === "layout-critical") {
        // Pillar 3, Idle-SSE & R9-03: Synchronously arm layout resync demand on
        // every layout-critical signal (whether queue is busy OR idle) so an
        // immediate drag waits for the fresh GET; track idle-debounced token so
        // immediate unmount before 250ms releases abandoned demand cleanly.
        const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
        if (store.isQueueBusy()) {
          store.markPendingResync();
          return;
        }
        pendingDebouncedIdleSseSeqRef.current =
          store.markIdleSsePendingResync();
      }
      if (debounceTimerRef.current !== undefined) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = undefined;
        const armedIdleSeq = pendingDebouncedIdleSseSeqRef.current;
        pendingDebouncedIdleSseSeqRef.current = null;
        if (!visibleRef.current) return;
        const store = peekOpsCanvasTenantSyncStore(queryClient, tenantId);
        if (store?.isQueueBusy()) {
          if (category === "status-only" && armedIdleSeq === null) {
            store.markPendingNonLayoutRefresh();
          }
          return;
        }
        if (
          category === "layout-critical" &&
          armedIdleSeq !== null &&
          store &&
          !store.hasPendingResync()
        ) {
          return;
        }
        void queryClient.invalidateQueries({
          exact: true,
          queryKey: opsCanvasSnapshotQueryKey(tenantId),
        });
      }, OPS_CANVAS_SSE_COALESCE_MS);
    };

    const unsubscribe = runtime.events.subscribeSignals((signal) => {
      const category = classifyOpsCanvasSignal(signal, tenantId);
      if (category !== "none") {
        scheduleRefresh(category);
      }
    });

    return () => {
      unsubscribe();
      if (debounceTimerRef.current !== undefined) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      // R9-03: Release abandoned idle-SSE resync demand if unmounting before
      // the 250ms debounce fired, so idle eviction cleans up 0/32 listeners AND
      // marks any warm cached query stale (`refetchType: "none"`) for immediate
      // replacement GET on warm remount.
      const abandonedSeq = pendingDebouncedIdleSseSeqRef.current;
      pendingDebouncedIdleSseSeqRef.current = null;
      if (abandonedSeq !== null) {
        const store = peekOpsCanvasTenantSyncStore(queryClient, tenantId);
        const released = store?.releaseAbandonedIdleSseResync(abandonedSeq);
        const key = opsCanvasSnapshotQueryKey(tenantId);
        if (released && queryClient.getQueryData(key) !== undefined) {
          void queryClient.invalidateQueries({
            exact: true,
            queryKey: key,
            refetchType: "none",
          });
        }
      }
    };
  }, [enabled, queryClient, runtime, tenantId]);

  const fallbackActive = isOpsCanvasFallbackError(query.error);
  const fallbackCode =
    query.error instanceof TeamHubError
      ? query.error.code
      : fallbackActive
        ? "OPS_CANVAS_UNAVAILABLE"
        : null;

  return {
    ...query,
    fallbackActive,
    fallbackCode,
  };
}

/**
 * Only fetches legacy Studio/Room feeds when the Track B1 Ops Canvas snapshot
 * returns 404/501/503, adapting them into a read-only overview via `adapt(...)`.
 */
export function useLegacyOpsCanvasFallback(
  client: TeamHubClient,
  tenantId: string,
  enabled: boolean,
  visible: boolean,
  simple: boolean,
): OpsCanvasSnapshotResponse | undefined {
  const t = useT();
  const active = Boolean(enabled && tenantId);

  const agentsQuery = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: active,
  });
  const roomsQuery = useQuery({
    ...tenantRoomsQueryOptions(client, tenantId),
    enabled: active,
  });
  const anotherMeQuery = useQuery({
    ...anotherMeQueryOptions(client, tenantId),
    enabled: active,
  });
  const studioSnapshot = useLiveStudioSnapshot(tenantId, active && visible);
  const inbox = useNeedsYouInbox(tenantId, active && visible);
  const activity = useRoomActivity(tenantId, active && visible);

  return useMemo(() => {
    if (!active) return undefined;
    const adapted = adapt({
      agents: agentsQuery.data?.items,
      rooms: roomsQuery.data?.items ?? [],
      lead: anotherMeQuery.data?.agent_actor_id,
      leadRoom: anotherMeQuery.data?.room_id,
      snapshot: studioSnapshot.data,
      activity: {
        runningRoomIds: activity.runningRoomIds,
        runningTasks: activity.runningTasks,
        failedRooms: activity.failedRooms,
        failedRoomIds: activity.failedRoomIds,
      },
      inbox: inbox.data,
      clothes: {},
      simple,
      home: t(m.everydayTitle),
      fallback: t(
        simple ? m.untitledAgentEveryday : m.untitledAgentEngineering,
      ),
      untitled: t(m.untitledRoom),
    });
    return buildLegacyFallbackSnapshot(adapted);
  }, [
    active,
    activity.failedRoomIds,
    activity.failedRooms,
    activity.runningRoomIds,
    activity.runningTasks,
    agentsQuery.data?.items,
    anotherMeQuery.data?.agent_actor_id,
    anotherMeQuery.data?.room_id,
    inbox.data,
    roomsQuery.data?.items,
    simple,
    studioSnapshot.data,
    t,
  ]);
}

const latestLayoutWriteSeqByTenant = new Map<string, number>();

export function useSaveOpsCanvasLayout(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasLayout,
    unknown,
    OpsCanvasLayoutUpdateRequest,
    {
      readonly baseSnapshot: OpsCanvasSnapshotResponse | undefined;
      readonly seq: number;
      readonly tenantId: string;
    }
  >({
    onMutate: () => {
      const seq = (latestLayoutWriteSeqByTenant.get(tenantId) ?? 0) + 1;
      latestLayoutWriteSeqByTenant.set(tenantId, seq);
      const baseSnapshot = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      );
      return { baseSnapshot, seq, tenantId };
    },
    mutationFn: async (body) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.PUT("/v0/tenants/{tenantId}/ops-canvas/layout", {
          body,
          params: { path: { tenantId } },
        }),
      );
    },
    onSuccess: (layout, _variables, context) => {
      // Ignore stale out-of-order PUT responses so a slower older save never
      // reverts a newer drag/resize layout already committed locally.
      if (
        context &&
        latestLayoutWriteSeqByTenant.get(context.tenantId) !== context.seq
      ) {
        return;
      }
      const store = peekOpsCanvasTenantSyncStore(queryClient, tenantId);
      store?.advanceWriteEpoch(layout);
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (current) => {
          if (!current) return current;
          const normalizedCurrent = normalizeOpsCanvasSnapshot(current);
          const normalizedBase = context?.baseSnapshot
            ? normalizeOpsCanvasSnapshot(context.baseSnapshot)
            : undefined;
          // If a newer SSE snapshot with a different layout arrived while this PUT was in flight,
          // do not regress the newer remote snapshot layout with this older response.
          if (
            normalizedBase &&
            current !== context?.baseSnapshot &&
            !areCanvasLayoutsEqual(
              normalizedBase.layout,
              normalizedCurrent.layout,
            )
          ) {
            return normalizedCurrent;
          }
          return { ...normalizedCurrent, layout };
        },
      );
    },
  });
}

export function useCreateOpsCanvasQueueAfter(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasQueueAfterMutationResponse,
    unknown,
    {
      readonly waitForNodeId: string;
      readonly queuedNodeId: string;
      readonly note?: string;
      readonly operationId?: string;
    }
  >({
    mutationFn: async (input) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/ops-canvas/queue-after",
          {
            body: {
              operationId: input.operationId ?? generateQueueOperationId(),
              waitForNodeId: input.waitForNodeId,
              queuedNodeId: input.queuedNodeId,
              ...(input.note ? { note: input.note } : {}),
            },
            params: { path: { tenantId } },
          },
        ),
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(tenantId),
      });
    },
  });
}

export function useCancelOpsCanvasQueueAfter(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<OpsCanvasQueueAfterCancelResponse, unknown, string>({
    mutationFn: async (ruleId) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.DELETE(
          "/v0/tenants/{tenantId}/ops-canvas/queue-after/{ruleId}",
          {
            params: { path: { tenantId, ruleId } },
          },
        ),
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(tenantId),
      });
    },
  });
}

/**
 * Downloads the server-whitelisted, redacted Obsidian JSON Canvas 1.0 document
 * as `lingerx-ops-canvas.canvas` and immediately revokes the temporary Blob URL.
 */
export async function exportOpsCanvasDocument(
  client: TeamHubClient,
  tenantId: string,
  shouldCommit: () => boolean = () => true,
): Promise<ObsidianJsonCanvasDocument | null> {
  const doc = await teamHubData(
    client.api.GET("/v0/tenants/{tenantId}/ops-canvas/export.canvas", {
      params: { path: { tenantId } },
    }),
  );
  if (!shouldCommit()) {
    return null;
  }
  if (
    typeof document !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const blob = new Blob([JSON.stringify(doc, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "lingerx-ops-canvas.canvas";
      anchor.rel = "noopener";
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return doc;
}
