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
  type CachedSnapshotTokenProvenance,
  OpsCanvasPreconditionUnresolvedError,
  type ParsedOpsCanvasETag,
  computeRawCanvasPersistenceSignature,
  getOpsCanvasTenantSyncStore,
  hasQueryAbandonedRefresh,
  isTenantEverTokenized,
  isValidStrongOpsCanvasToken,
  markQueryEverTokenized,
  markTenantEverTokenized,
  normalizeOpsCanvasSnapshot,
  opsCanvasSnapshotQueryKey,
  parseOpsCanvasETag,
  peekOpsCanvasTenantSyncStore,
  readQuerySnapshotTokenProvenance,
  recordQuerySnapshotTokenProvenance,
  resolveSnapshotBoundProvenance,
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
      pendingDebouncedCategory: null,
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
  // R11-04 & R11-05: Release ALL idle-only pending/failed resync demand when
  // the last visible subscriber unmounts and zero local edits exist, while
  // marking any warm cached Query in `abandonedRefreshQueries`.
  peekOpsCanvasTenantSyncStore(
    queryClient,
    tenantId,
  )?.releaseAbandonedIdleResyncOnLastUnmount();
}

function handleTenantSseSignal(
  queryClient: QueryClient,
  tenantId: string,
  controller: TenantSseController,
  signal: TeamHubEventSignal,
): void {
  if (!hasAnyVisibleSseSubscriber(controller)) return;

  const category = classifyOpsCanvasSignal(signal, tenantId);
  if (category === "none") return;

  if (category === "transport-resync" || category === "layout-critical") {
    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
    if (category === "transport-resync") {
      store.markTransportResync();
    } else {
      store.markPendingResync();
    }
    if (store.isQueueBusy()) {
      return;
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
    controller.pendingDebouncedCategory = null;
    if (!hasAnyVisibleSseSubscriber(controller)) return;

    const store = peekOpsCanvasTenantSyncStore(queryClient, tenantId);
    if (store?.isQueueBusy()) {
      if (debouncedCategory === "status-only") {
        store.markPendingNonLayoutRefresh();
      }
      return;
    }
    if (
      debouncedCategory === "layout-critical" &&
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

// Pillar 4 (R8-06) & R11-03/R12-02: Explicitly separate layout/topology-critical
// signals (`ops-canvas`, `room`, `agents`) from status-only signals (`work-items`,
// `room-run-status`, etc., or `ops-canvas` with explicit `scope: "status"` and
// exact `id === tenantId`). Missing, null, unknown, or `"layout"` scope ALWAYS
// conservatively defaults to `"layout-critical"` — never matching suffixed IDs.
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

type OpsCanvasSignalCategory =
  | "none"
  | "transport-resync"
  | "layout-critical"
  | "status-only";

function isExplicitStatusScopedOpsCanvasHint(
  hint: Extract<TeamHubEventSignal, { type: "resource.invalidated" }>["hint"],
  tenantId: string,
): boolean {
  const explicitScope = (hint as { readonly scope?: unknown }).scope;
  if (explicitScope !== "status") {
    return false;
  }
  return !hint.id || hint.id === tenantId;
}

function classifyOpsCanvasSignal(
  signal: TeamHubEventSignal,
  tenantId: string,
): OpsCanvasSignalCategory {
  if (signal.type === "stream.resync" || signal.type === "room.resync") {
    return "transport-resync";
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
  if (signal.hint.resource === "ops-canvas") {
    return isExplicitStatusScopedOpsCanvasHint(signal.hint, tenantId)
      ? "status-only"
      : "layout-critical";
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
        const res = await runtime.client.api.GET(
          "/v0/tenants/{tenantId}/ops-canvas/snapshot",
          {
            params: { path: { tenantId } },
            signal,
          },
        );
        const raw = res.data as OpsCanvasSnapshotResponse;
        const etagState = parseOpsCanvasETag(res.response);
        // R11-01: Never accept or release write locks from an aborted GET even
        // when the underlying transport resolves after signal cancellation.
        if (signal?.aborted) {
          return (
            queryClient.getQueryData<OpsCanvasSnapshotResponse>(
              opsCanvasSnapshotQueryKey(tenantId),
            ) ?? normalizeOpsCanvasSnapshot(raw)
          );
        }
        return store.ingestAuthoritativeSnapshot(raw, fetchTokens, {
          etagState,
        });
      } catch (err) {
        store.failAuthoritativeSnapshotFetch(fetchTokens.fetchEpoch, {
          aborted: Boolean(signal?.aborted),
        });
        throw err;
      } finally {
        store.endAuthoritativeSnapshotFetch(fetchTokens.fetchEpoch);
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

  // R10-01 & R11-02: Synchronously arm write-queue protection on warm remount
  // BEFORE paint or user pointer events whenever the cached Query requires a
  // replacement full-GET (tracked in Query-lifetime `abandonedRefreshQueries`
  // independent of TanStack's `isInvalidated` flag!).
  useLayoutEffect(() => {
    if (!enabled || !runtime) return;
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const cachedQuery = queryClient
      .getQueryCache()
      .find({ exact: true, queryKey: key });
    if (!cachedQuery || cachedQuery.state.data === undefined) return;
    const hasAbandonedMarker = hasQueryAbandonedRefresh(queryClient, tenantId);
    if (!hasAbandonedMarker && !cachedQuery.state.isInvalidated) return;
    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
    store.armStaleCacheRefetchLock();
    if (hasAbandonedMarker && !cachedQuery.state.isInvalidated) {
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: key,
        refetchType: "none",
      });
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

    // R10-01, R11-01 & R11-02 (<StrictMode> & partial setQueryData parity):
    // Re-arm write lock on effect attach and explicitly trigger an active
    // replacement full-GET if a manual partial setQueryData cleared
    // `isInvalidated` while unmounted so TanStack didn't auto-refetch on mount.
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const cachedQuery = queryClient
      .getQueryCache()
      .find({ exact: true, queryKey: key });
    if (cachedQuery && cachedQuery.state.data !== undefined) {
      const hasAbandonedMarker = hasQueryAbandonedRefresh(
        queryClient,
        tenantId,
      );
      if (hasAbandonedMarker || cachedQuery.state.isInvalidated) {
        const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
        store.armStaleCacheRefetchLock();
        if (hasAbandonedMarker && cachedQuery.state.fetchStatus === "idle") {
          void queryClient.invalidateQueries({
            exact: true,
            queryKey: key,
            refetchType: "active",
          });
        }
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

interface LayoutWriteSeqEntry {
  inFlight: number;
  seq: number;
}

const latestLayoutWriteSeqByClient = new WeakMap<
  QueryClient,
  Map<string, LayoutWriteSeqEntry>
>();
const layoutResponseETags = new WeakMap<object, ParsedOpsCanvasETag>();

function beginLayoutWriteSeq(
  queryClient: QueryClient,
  tenantId: string,
): number {
  let byTenant = latestLayoutWriteSeqByClient.get(queryClient);
  if (!byTenant) {
    byTenant = new Map<string, LayoutWriteSeqEntry>();
    latestLayoutWriteSeqByClient.set(queryClient, byTenant);
  }
  const prev = byTenant.get(tenantId);
  const seq = (prev?.seq ?? 0) + 1;
  byTenant.set(tenantId, {
    inFlight: (prev?.inFlight ?? 0) + 1,
    seq,
  });
  return seq;
}

function getLatestLayoutWriteSeq(
  queryClient: QueryClient,
  tenantId: string,
): number | undefined {
  return latestLayoutWriteSeqByClient.get(queryClient)?.get(tenantId)?.seq;
}

function endLayoutWriteSeq(queryClient: QueryClient, tenantId: string): void {
  const byTenant = latestLayoutWriteSeqByClient.get(queryClient);
  const entry = byTenant?.get(tenantId);
  if (!byTenant || !entry) return;
  entry.inFlight -= 1;
  if (entry.inFlight <= 0) {
    byTenant.delete(tenantId);
  }
}

export function getActiveLayoutWriteSeqTenantCount(
  queryClient: QueryClient,
): number {
  return latestLayoutWriteSeqByClient.get(queryClient)?.size ?? 0;
}

export type SaveOpsCanvasLayoutVariables =
  | OpsCanvasLayoutUpdateRequest
  | {
      readonly layout: OpsCanvasLayoutUpdateRequest;
      readonly expectedConcurrencyToken?: string | null;
      readonly sourceSnapshot?: OpsCanvasSnapshotResponse;
    };

function isWrappedSaveLayoutVariables(
  input: SaveOpsCanvasLayoutVariables,
): input is {
  readonly layout: OpsCanvasLayoutUpdateRequest;
  readonly expectedConcurrencyToken?: string | null;
  readonly sourceSnapshot?: OpsCanvasSnapshotResponse;
} {
  return (
    Boolean(input) &&
    typeof input === "object" &&
    "layout" in input &&
    !("nodes" in input)
  );
}

export function useSaveOpsCanvasLayout(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasLayout,
    unknown,
    SaveOpsCanvasLayoutVariables,
    {
      readonly baseSnapshot: OpsCanvasSnapshotResponse | undefined;
      readonly seq: number;
      readonly tenantId: string;
    }
  >({
    onMutate: () => {
      const seq = beginLayoutWriteSeq(queryClient, tenantId);
      const baseSnapshot = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      );
      return { baseSnapshot, seq, tenantId };
    },
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      // R18/R19 [P2-03 & P2-5]: NEVER blindly pair an independently constructed
      // request body with the store's latest concurrency token, and NEVER
      // silently degrade an unresolved `sourceSnapshot` or invalid explicit
      // `expectedConcurrencyToken` to an unconditional PUT!
      let body: OpsCanvasLayoutUpdateRequest;
      let expectedToken: string | null = null;
      let knownNodeIds: string[] | undefined;
      let knownGroupIds: string[] | undefined;
      if (isWrappedSaveLayoutVariables(variables)) {
        body = variables.layout;
        if (variables.expectedConcurrencyToken !== undefined) {
          const trimmed =
            typeof variables.expectedConcurrencyToken === "string"
              ? variables.expectedConcurrencyToken.trim()
              : "";
          if (!isValidStrongOpsCanvasToken(trimmed)) {
            throw new OpsCanvasPreconditionUnresolvedError();
          }
          expectedToken = trimmed;
        }
        // R20 [P2-05]: ALWAYS validate `sourceSnapshot` against live cache
        // identity and extract knownNodeIds/knownGroupIds EVEN WHEN an explicit
        // `expectedConcurrencyToken` was also supplied (rejecting stale or
        // disagreeing dual-input calls!).
        if (variables.sourceSnapshot !== undefined) {
          const provenance = resolveSnapshotBoundProvenance(
            queryClient,
            tenantId,
            variables.sourceSnapshot,
          );
          if (!provenance) {
            throw new OpsCanvasPreconditionUnresolvedError();
          }
          if (expectedToken !== null) {
            if (
              provenance.kind !== "tokenized" ||
              provenance.token !== expectedToken
            ) {
              throw new OpsCanvasPreconditionUnresolvedError();
            }
          } else if (provenance.kind === "tokenized") {
            expectedToken = provenance.token;
          }
          knownNodeIds = Array.isArray(variables.sourceSnapshot.nodes)
            ? variables.sourceSnapshot.nodes.map((n) => n.id)
            : [];
          knownGroupIds = [
            ...new Set([
              ...(variables.sourceSnapshot.layout?.groups ?? []).map(
                (g) => g.id,
              ),
              ...(variables.sourceSnapshot.zones ?? []).map((z) => z.zoneId),
            ]),
          ];
        }
      } else {
        body = variables;
      }
      const requestBody = {
        ...body,
        ...(expectedToken ? { expectedConcurrencyToken: expectedToken } : {}),
        ...(knownNodeIds ? { knownNodeIds } : {}),
        ...(knownGroupIds ? { knownGroupIds } : {}),
      } as OpsCanvasLayoutUpdateRequest;
      const res = await runtime.client.api.PUT(
        "/v0/tenants/{tenantId}/ops-canvas/layout",
        {
          body: requestBody,
          params: { path: { tenantId } },
        },
      );
      const saved = res.data as OpsCanvasLayout;
      const parsedETag = parseOpsCanvasETag(res.response);
      // R21 [P2-4]: Record strong ETag capability IMMEDIATELY upon parsing the
      // HTTP PUT response (BEFORE any stale/superseded sequence exit in
      // onSuccess!) so a superseded PUT A returning the first strong ETag
      // permanently marks (queryClient, tenantId) as tokenized!
      if (parsedETag.kind === "strong") {
        markTenantEverTokenized(queryClient, tenantId);
        markQueryEverTokenized(queryClient, tenantId);
        peekOpsCanvasTenantSyncStore(
          queryClient,
          tenantId,
        )?.recordObservedStrongTokenCapability();
      }
      if (saved && typeof saved === "object") {
        layoutResponseETags.set(saved, parsedETag);
      }
      return saved;
    },
    onSuccess: (layout, _variables, context) => {
      const store = peekOpsCanvasTenantSyncStore(queryClient, tenantId);
      const parsedETag: ParsedOpsCanvasETag =
        layout && typeof layout === "object"
          ? (layoutResponseETags.get(layout) ?? { kind: "absent" })
          : { kind: "absent" };
      // R20/R21 [P2-04 & P2-4]: Unconditionally record strong token capability
      // BEFORE stale-sequence suppression and even when ACK retains a newer
      // remote layout (clearing any stale `"tokenless"` provenance!).
      if (parsedETag.kind === "strong") {
        markTenantEverTokenized(queryClient, tenantId);
        markQueryEverTokenized(queryClient, tenantId);
        store?.recordObservedStrongTokenCapability();
      }
      // Ignore stale out-of-order PUT responses so a slower older save never
      // reverts a newer drag/resize layout already committed locally.
      if (
        context &&
        getLatestLayoutWriteSeq(queryClient, context.tenantId) !== context.seq
      ) {
        return;
      }
      const prevQueryState = readQuerySnapshotTokenProvenance(
        queryClient,
        tenantId,
      );
      const prevCacheBeforeWrite =
        queryClient.getQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(tenantId),
        );
      // R23 [F5]: Verify full projection identity and absence of external
      // replacement BEFORE binding `ackProvenance` onto the merged cache entry!
      const prevExactBoundProvenance = prevCacheBeforeWrite
        ? resolveSnapshotBoundProvenance(
            queryClient,
            tenantId,
            prevCacheBeforeWrite,
          )
        : null;
      const prevStoreExternallyInvalidated = Boolean(
        store?.isProvenanceInvalidatedByExternalWrite(),
      );
      let retainedNewerCachedLayout = false;
      let cacheTopologyOrIdentityReplaced =
        !prevExactBoundProvenance || prevStoreExternallyInvalidated;
      const nextCached = queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (current) => {
          if (!current) return current;
          const normalizedCurrent = normalizeOpsCanvasSnapshot(current);
          const normalizedBase = context?.baseSnapshot
            ? normalizeOpsCanvasSnapshot(context.baseSnapshot)
            : undefined;
          // If a newer SSE snapshot with a different layout arrived while this PUT was in flight,
          // retain the exact newer cached object & its existing provenance untouched!
          if (
            normalizedBase &&
            current !== context?.baseSnapshot &&
            !areCanvasLayoutsEqual(
              normalizedBase.layout,
              normalizedCurrent.layout,
            )
          ) {
            retainedNewerCachedLayout = true;
            return current;
          }
          if (
            normalizedBase &&
            current !== context?.baseSnapshot &&
            computeRawCanvasPersistenceSignature(normalizedBase) !==
              computeRawCanvasPersistenceSignature(normalizedCurrent)
          ) {
            cacheTopologyOrIdentityReplaced = true;
          }
          return { ...normalizedCurrent, layout };
        },
      );
      // R19 [P2-5]: When ACK retained a newer cached layout, NEVER overwrite
      // the newer layout's ETag provenance with this older PUT's ETag!
      if (retainedNewerCachedLayout) {
        return;
      }
      const canBindAckProvenance = !cacheTopologyOrIdentityReplaced;
      const nextToken =
        canBindAckProvenance && parsedETag.kind === "strong"
          ? parsedETag.token
          : null;
      store?.advanceWriteEpoch(layout, nextToken);
      if (!canBindAckProvenance) {
        store?.invalidateTokenProvenance();
      }
      if (nextCached) {
        const wasTokenized =
          prevQueryState.everTokenized ||
          isTenantEverTokenized(queryClient, tenantId);
        let ackProvenance: CachedSnapshotTokenProvenance | null = null;
        if (canBindAckProvenance) {
          if (parsedETag.kind === "strong") {
            ackProvenance = { kind: "tokenized", token: parsedETag.token };
          } else if (
            parsedETag.kind === "absent" &&
            !wasTokenized &&
            prevQueryState.provenance?.kind === "tokenless"
          ) {
            ackProvenance = { kind: "tokenless" };
          }
        }
        recordQuerySnapshotTokenProvenance(
          queryClient,
          tenantId,
          nextCached,
          ackProvenance,
        );
      }
    },
    onSettled: (_data, _error, _variables, context) => {
      if (context) {
        endLayoutWriteSeq(queryClient, context.tenantId);
      }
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
