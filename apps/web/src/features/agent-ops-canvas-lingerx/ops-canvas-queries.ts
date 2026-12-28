import {
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";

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
  consumeTenantAbandonedIdleSse,
  getOpsCanvasTenantSyncStore,
  hasTenantAbandonedIdleSse,
  markTenantAbandonedIdleSse,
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
// R10-02: Tight burst window for positively pairing 1:1 `work_item.changed`
// room events with their companion `ops-canvas` resource invalidation.
const OPS_CANVAS_COMPANION_BURST_WINDOW_MS = 150;
const OPS_CANVAS_MAX_COMPANION_TOKENS = 4;

type TeamHubRuntimeValue = NonNullable<
  ReturnType<typeof useOptionalTeamHubRuntime>
>;

interface TenantSseSubscriberEntry {
  readonly runtime: TeamHubRuntimeValue;
  visible: boolean;
}

interface TenantSseController {
  readonly subscribers: Map<symbol, TenantSseSubscriberEntry>;
  readonly runtimeSubscriptions: Map<
    TeamHubRuntimeValue,
    { count: number; unsubscribe: () => void }
  >;
  debounceTimer: number | undefined;
  pendingDebouncedCategory: "layout-critical" | "status-only" | null;
  pendingIdleGenuineSeq: number | null;
  pendingIdleCompanionSeq: number | null;
  pendingWorkItemCompanionTokens: number;
  lastWorkItemChangedAtMs: number;
  lastStandaloneOpsCanvasSignal: { seq: number; atMs: number } | null;
}

// R10-01: Per-(QueryClient, tenantId) ref-counted SSE controller so unmounting
// a secondary view NEVER cancels another view's debounce timer or clears resync
// demand, while unmounting the LAST subscriber cleans up 0/32 listeners cleanly.
const sseControllersByQueryClient = new WeakMap<
  QueryClient,
  Map<string, TenantSseController>
>();

function getOrCreateTenantSseController(
  queryClient: QueryClient,
  tenantId: string,
): TenantSseController {
  let byTenant = sseControllersByQueryClient.get(queryClient);
  if (!byTenant) {
    byTenant = new Map();
    sseControllersByQueryClient.set(queryClient, byTenant);
  }
  let controller = byTenant.get(tenantId);
  if (!controller) {
    controller = {
      debounceTimer: undefined,
      lastStandaloneOpsCanvasSignal: null,
      lastWorkItemChangedAtMs: 0,
      pendingDebouncedCategory: null,
      pendingIdleCompanionSeq: null,
      pendingIdleGenuineSeq: null,
      pendingWorkItemCompanionTokens: 0,
      runtimeSubscriptions: new Map(),
      subscribers: new Map(),
    };
    byTenant.set(tenantId, controller);
  }
  return controller;
}

function deleteTenantSseControllerIfEmpty(
  queryClient: QueryClient,
  tenantId: string,
  controller: TenantSseController,
): void {
  if (controller.subscribers.size > 0) return;
  for (const sub of controller.runtimeSubscriptions.values()) {
    sub.unsubscribe();
  }
  controller.runtimeSubscriptions.clear();
  const byTenant = sseControllersByQueryClient.get(queryClient);
  if (byTenant && byTenant.get(tenantId) === controller) {
    byTenant.delete(tenantId);
    if (byTenant.size === 0) {
      sseControllersByQueryClient.delete(queryClient);
    }
  }
}

function hasAnyVisibleSseSubscriber(controller: TenantSseController): boolean {
  for (const entry of controller.subscribers.values()) {
    if (entry.visible) return true;
  }
  return false;
}

function releaseIdleSseControllerDemand(
  queryClient: QueryClient,
  tenantId: string,
  controller: TenantSseController,
): void {
  if (controller.debounceTimer !== undefined) {
    window.clearTimeout(controller.debounceTimer);
    controller.debounceTimer = undefined;
  }
  controller.pendingDebouncedCategory = null;
  const abandonedGenuineSeq = controller.pendingIdleGenuineSeq;
  const abandonedCompanionSeq = controller.pendingIdleCompanionSeq;
  controller.pendingIdleGenuineSeq = null;
  controller.pendingIdleCompanionSeq = null;
  controller.lastStandaloneOpsCanvasSignal = null;
  controller.pendingWorkItemCompanionTokens = 0;

  if (abandonedGenuineSeq === null && abandonedCompanionSeq === null) {
    return;
  }
  const store = peekOpsCanvasTenantSyncStore(queryClient, tenantId);
  let releasedAny = false;
  if (abandonedGenuineSeq !== null) {
    if (store?.releaseAbandonedIdleSseResync(abandonedGenuineSeq)) {
      releasedAny = true;
    }
  }
  if (abandonedCompanionSeq !== null) {
    if (store?.releaseAbandonedIdleCompanionResync(abandonedCompanionSeq)) {
      releasedAny = true;
    }
  }
  if (releasedAny) {
    markTenantAbandonedIdleSse(queryClient, tenantId);
  }
}

function handleTenantSseSignal(
  queryClient: QueryClient,
  tenantId: string,
  controller: TenantSseController,
  signal: TeamHubEventSignal,
): void {
  if (!hasAnyVisibleSseSubscriber(controller)) return;

  const now = Date.now();
  const isWorkItemChanged =
    signal.type === "room.event" &&
    signal.event.event_type === "work_item.changed";

  if (isWorkItemChanged) {
    // R10-02: Support reverse-order synchronous burst (`ops-canvas` arrived
    // immediately before its paired `work_item.changed`): ONLY consume this
    // event via reverse reclassification if that unserviced standalone signal
    // was actually reclassified (non-null); otherwise always credit a companion
    // token for the imminent companion `ops-canvas` invalidation!
    let pairedReverse = false;
    const recentStandalone = controller.lastStandaloneOpsCanvasSignal;
    if (recentStandalone && now - recentStandalone.atMs <= 20) {
      controller.lastStandaloneOpsCanvasSignal = null;
      const reclassifiedCompanionSeq = peekOpsCanvasTenantSyncStore(
        queryClient,
        tenantId,
      )?.reclassifyRecentResyncAsCompanion(recentStandalone.seq);
      if (
        reclassifiedCompanionSeq !== null &&
        reclassifiedCompanionSeq !== undefined
      ) {
        pairedReverse = true;
        if (controller.pendingIdleGenuineSeq === recentStandalone.seq) {
          controller.pendingIdleGenuineSeq = null;
          controller.pendingIdleCompanionSeq = reclassifiedCompanionSeq;
        }
      }
    }
    if (!pairedReverse) {
      if (
        now - controller.lastWorkItemChangedAtMs >
        OPS_CANVAS_COMPANION_BURST_WINDOW_MS
      ) {
        controller.pendingWorkItemCompanionTokens = 0;
      }
      controller.pendingWorkItemCompanionTokens = Math.min(
        OPS_CANVAS_MAX_COMPANION_TOKENS,
        controller.pendingWorkItemCompanionTokens + 1,
      );
      controller.lastWorkItemChangedAtMs = now;
    }
  }

  const category = classifyOpsCanvasSignal(signal, tenantId);
  if (category === "none") return;

  if (category === "layout-critical") {
    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
    const isOpsCanvasResource =
      signal.type === "resource.invalidated" &&
      signal.hint.resource === "ops-canvas";
    const isPairedCompanion =
      isOpsCanvasResource &&
      controller.pendingWorkItemCompanionTokens > 0 &&
      now - controller.lastWorkItemChangedAtMs <=
        OPS_CANVAS_COMPANION_BURST_WINDOW_MS;

    if (isPairedCompanion) {
      controller.pendingWorkItemCompanionTokens -= 1;
      controller.lastStandaloneOpsCanvasSignal = null;
      if (store.isQueueBusy()) {
        store.markPendingCompanionResync();
        return;
      }
      controller.pendingIdleCompanionSeq = store.markPendingCompanionResync();
    } else {
      if (store.isQueueBusy()) {
        const seq = store.markPendingResync();
        controller.lastStandaloneOpsCanvasSignal = isOpsCanvasResource
          ? { atMs: now, seq }
          : null;
        return;
      }
      const seq = store.markIdleSsePendingResync();
      controller.pendingIdleGenuineSeq = seq;
      controller.lastStandaloneOpsCanvasSignal = isOpsCanvasResource
        ? { atMs: now, seq }
        : null;
    }
    controller.pendingDebouncedCategory = "layout-critical";
  } else if (controller.pendingDebouncedCategory !== "layout-critical") {
    controller.pendingDebouncedCategory = "status-only";
  }

  if (controller.debounceTimer !== undefined) {
    window.clearTimeout(controller.debounceTimer);
  }
  controller.debounceTimer = window.setTimeout(() => {
    controller.debounceTimer = undefined;
    const debouncedCategory = controller.pendingDebouncedCategory;
    const armedGenuineSeq = controller.pendingIdleGenuineSeq;
    const armedCompanionSeq = controller.pendingIdleCompanionSeq;
    controller.pendingDebouncedCategory = null;
    controller.pendingIdleGenuineSeq = null;
    controller.pendingIdleCompanionSeq = null;
    if (!hasAnyVisibleSseSubscriber(controller)) return;

    const store = peekOpsCanvasTenantSyncStore(queryClient, tenantId);
    if (store?.isQueueBusy()) {
      if (
        debouncedCategory === "status-only" &&
        armedGenuineSeq === null &&
        armedCompanionSeq === null
      ) {
        store.markPendingNonLayoutRefresh();
      }
      return;
    }
    if (
      debouncedCategory === "layout-critical" &&
      (armedGenuineSeq !== null || armedCompanionSeq !== null) &&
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
}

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
        store.failAuthoritativeSnapshotFetch(fetchTokens.fetchEpoch, {
          aborted: Boolean(signal?.aborted),
        });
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

  const subscriberTokenRef = useRef<symbol | null>(null);
  const visibleRef = useRef(visible);
  const wasHiddenRef = useRef(!visible);

  // R10-01: Synchronously arm write-queue protection on warm remount BEFORE
  // paint or user pointer events if an earlier last-subscriber unmount left
  // a stale invalidated cache awaiting its replacement GET.
  useLayoutEffect(() => {
    if (!enabled || !runtime) return;
    if (!hasTenantAbandonedIdleSse(queryClient, tenantId)) return;
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const cachedQuery = queryClient
      .getQueryCache()
      .find({ exact: true, queryKey: key });
    consumeTenantAbandonedIdleSse(queryClient, tenantId);
    if (
      cachedQuery &&
      cachedQuery.state.data !== undefined &&
      cachedQuery.state.isInvalidated
    ) {
      const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
      const armedSeq = store.armStaleCacheRefetchLock();
      const controller = getOrCreateTenantSseController(queryClient, tenantId);
      controller.pendingIdleGenuineSeq = armedSeq;
    }
  }, [enabled, queryClient, runtime, tenantId]);

  useEffect(() => {
    if (!enabled || !runtime) return;
    const token = Symbol("ops-canvas-sse-subscriber");
    subscriberTokenRef.current = token;
    const controller = getOrCreateTenantSseController(queryClient, tenantId);
    controller.subscribers.set(token, {
      runtime,
      visible: visibleRef.current,
    });

    // R10-01 (<StrictMode> parity): Also re-consume abandoned idle-SSE marker
    // on effect re-attach after StrictMode's synthetic mount->cleanup->remount.
    if (hasTenantAbandonedIdleSse(queryClient, tenantId)) {
      const key = opsCanvasSnapshotQueryKey(tenantId);
      const cachedQuery = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey: key });
      consumeTenantAbandonedIdleSse(queryClient, tenantId);
      if (
        cachedQuery &&
        cachedQuery.state.data !== undefined &&
        cachedQuery.state.isInvalidated
      ) {
        const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
        controller.pendingIdleGenuineSeq = store.armStaleCacheRefetchLock();
      }
    }

    const existingRuntimeSub = controller.runtimeSubscriptions.get(runtime);
    if (existingRuntimeSub) {
      existingRuntimeSub.count += 1;
    } else {
      const unsubscribe = runtime.events.subscribeSignals((signal) => {
        handleTenantSseSignal(queryClient, tenantId, controller, signal);
      });
      controller.runtimeSubscriptions.set(runtime, { count: 1, unsubscribe });
    }

    return () => {
      if (subscriberTokenRef.current === token) {
        subscriberTokenRef.current = null;
      }
      controller.subscribers.delete(token);
      const rtSub = controller.runtimeSubscriptions.get(runtime);
      if (rtSub) {
        rtSub.count -= 1;
        if (rtSub.count <= 0) {
          rtSub.unsubscribe();
          controller.runtimeSubscriptions.delete(runtime);
        }
      }
      // R10-01: ONLY release abandoned idle-SSE demand when NO visible
      // subscribers remain for this (queryClient, tenantId)!
      if (!hasAnyVisibleSseSubscriber(controller)) {
        releaseIdleSseControllerDemand(queryClient, tenantId, controller);
      }
      deleteTenantSseControllerIfEmpty(queryClient, tenantId, controller);
    };
  }, [enabled, queryClient, runtime, tenantId]);

  useEffect(() => {
    visibleRef.current = visible;
    if (!enabled) return;
    const token = subscriberTokenRef.current;
    const controller = sseControllersByQueryClient
      .get(queryClient)
      ?.get(tenantId);
    if (token && controller) {
      const entry = controller.subscribers.get(token);
      if (entry) {
        entry.visible = visible;
      }
    }
    if (visible && wasHiddenRef.current) {
      wasHiddenRef.current = false;
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(tenantId),
      });
    } else if (!visible) {
      wasHiddenRef.current = true;
      if (controller && !hasAnyVisibleSseSubscriber(controller)) {
        releaseIdleSseControllerDemand(queryClient, tenantId, controller);
      }
    }
  }, [enabled, queryClient, tenantId, visible]);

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
