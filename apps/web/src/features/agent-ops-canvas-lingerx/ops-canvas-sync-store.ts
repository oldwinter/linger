import type { QueryClient } from "@tanstack/react-query";

import { areCanvasLayoutsEqual } from "./ops-canvas-model";
import type {
  OpsCanvasLayout,
  OpsCanvasSnapshotResponse,
} from "./ops-canvas-types";
import {
  computeRawCanvasPersistenceSignature,
  normalizeOpsCanvasSnapshot,
} from "./sync-store/layout-math";
import { SyncStoreMemberTransitions } from "./sync-store/member-transitions";
import {
  isTenantEverTokenized,
  readQuerySnapshotTokenProvenance,
  recordQuerySnapshotTokenProvenance,
  resolveSnapshotBoundProvenance,
} from "./sync-store/provenance-registry";
import {
  type CachedSnapshotTokenProvenance,
  type OpsCanvasErrorHandler,
  type ParsedOpsCanvasETag,
  opsCanvasSnapshotQueryKey,
} from "./sync-store/types";

export {
  computeRawCanvasPersistenceSignature,
  mutateZoneMemberInSnapshot,
  normalizeOpsCanvasSnapshot,
  patchZoneMemberConfirmedInSnapshot,
  sameViewport,
} from "./sync-store/layout-math";
export {
  clearQueryAbandonedRefresh,
  hasQueryAbandonedRefresh,
  isTenantEverTokenized,
  markQueryAbandonedRefresh,
  markQueryEverTokenized,
  markTenantEverTokenized,
  readQuerySnapshotTokenProvenance,
  recordQuerySnapshotTokenProvenance,
  resolveSnapshotBoundConcurrencyToken,
  resolveSnapshotBoundProvenance,
} from "./sync-store/provenance-registry";
export {
  OpsCanvasLayoutConflictError,
  OpsCanvasPreconditionUnresolvedError,
  extractOpsCanvasETag,
  isOpsCanvasLayoutConflictError,
  isValidStrongOpsCanvasToken,
  opsCanvasSnapshotQueryKey,
  parseOpsCanvasETag,
  type CachedSnapshotTokenProvenance,
  type InspectorZoneMemberParams,
  type OpsCanvasErrorHandler,
  type ParsedOpsCanvasETag,
  type PendingLayoutPutContext,
  type ProjectedCanvasLayout,
  type StagedOrdinaryGroupOp,
  type ZoneMembershipDropParams,
} from "./sync-store/types";

/**
 * QueryClient-scoped per-tenant synchronization store (R4-R6).
 *
 * Core invariants:
 * 1. Single live store identity per `(QueryClient, tenantId)` via deferred idle
 *    eviction so React 19 `<StrictMode>` mount/cleanup/remount never splits stores (F04).
 * 2. Strict separation between confirmed server state (observed via QueryCache +
 *    read/write epochs) and optimistic UI display overlays (speculative zone
 *    memberships, drop coordinates, staged ordinary-group ops — F01-F11).
 */
export class OpsCanvasTenantSyncStore extends SyncStoreMemberTransitions {
  constructor(
    queryClient: QueryClient,
    tenantId: string,
    onIdleEvict?: () => void,
  ) {
    super(queryClient, tenantId, onIdleEvict);
    this.initializeStore();
  }
}

const storesByQueryClient = new WeakMap<
  QueryClient,
  Map<string, OpsCanvasTenantSyncStore>
>();

// R11-02 & R11-06: Query-lifetime WeakMap keyed directly on TanStack's `Query`
// object instance. Holds ZERO strong references to tenant IDs or Query objects
// (automatically GC-reclaimed on `gcTime: 0` eviction -> 0/32 leaked tenant IDs)
// AND survives partial `setQueryData` writes that clear TanStack's `isInvalidated`
// flag until a genuine non-aborted authoritative full-GET completes!

export function peekOpsCanvasTenantSyncStore(
  queryClient: QueryClient,
  tenantId: string,
): OpsCanvasTenantSyncStore | undefined {
  return storesByQueryClient.get(queryClient)?.get(tenantId);
}

/**
 * R24 [P2-3]: Store-aware atomic ACK commit for public `useSaveOpsCanvasLayout`.
 * Executes `setQueryData` inside the subscribed store's internal write guard
 * (when a store exists, without allocating one when absent) so consecutive valid
 * saves never self-trigger external-write provenance invalidation, while still
 * keeping provenance `null` after genuine external/topological replacement (`F5`).
 */
export function commitPublicSaveOpsCanvasLayoutAck(
  queryClient: QueryClient,
  tenantId: string,
  params: {
    readonly baseSnapshot: OpsCanvasSnapshotResponse | undefined;
    readonly layout: OpsCanvasLayout;
    readonly parsedETag: ParsedOpsCanvasETag;
  },
): void {
  const store = peekOpsCanvasTenantSyncStore(queryClient, tenantId);
  const queryKey = opsCanvasSnapshotQueryKey(tenantId);
  const prevCacheBeforeWrite =
    queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
  if (!prevCacheBeforeWrite) {
    return;
  }
  const normalizedPrev = normalizeOpsCanvasSnapshot(prevCacheBeforeWrite);
  const normalizedBase = params.baseSnapshot
    ? normalizeOpsCanvasSnapshot(params.baseSnapshot)
    : undefined;
  // R25 [F1]: Inspect the live Query snapshot BEFORE any cache write. If the
  // cached layout already moved on (e.g. external replacement after eviction),
  // skip `setCacheInternally` / `setQueryData` completely so neither the
  // snapshot nor its provenance is touched!
  if (
    normalizedBase &&
    prevCacheBeforeWrite !== params.baseSnapshot &&
    !areCanvasLayoutsEqual(normalizedBase.layout, normalizedPrev.layout)
  ) {
    return;
  }

  const prevQueryState = readQuerySnapshotTokenProvenance(
    queryClient,
    tenantId,
  );
  const prevExactBoundProvenance = resolveSnapshotBoundProvenance(
    queryClient,
    tenantId,
    prevCacheBeforeWrite,
  );
  const prevStoreExternallyInvalidated = Boolean(
    store?.isProvenanceInvalidatedByExternalWrite(),
  );
  const cacheTopologyOrIdentityReplaced =
    !prevExactBoundProvenance ||
    prevStoreExternallyInvalidated ||
    Boolean(
      normalizedBase &&
      prevCacheBeforeWrite !== params.baseSnapshot &&
      computeRawCanvasPersistenceSignature(normalizedBase) !==
        computeRawCanvasPersistenceSignature(normalizedPrev),
    );

  const updater = (
    current: OpsCanvasSnapshotResponse | undefined,
  ): OpsCanvasSnapshotResponse | undefined => {
    if (!current) return current;
    return { ...normalizeOpsCanvasSnapshot(current), layout: params.layout };
  };

  const nextCached = store
    ? store.commitPublicHookCacheUpdate(queryClient, updater)
    : queryClient.setQueryData<OpsCanvasSnapshotResponse>(queryKey, updater);

  const canBindAckProvenance = !cacheTopologyOrIdentityReplaced;
  const wasTokenized =
    prevQueryState.everTokenized ||
    isTenantEverTokenized(queryClient, tenantId);
  let ackProvenance: CachedSnapshotTokenProvenance | null = null;
  if (canBindAckProvenance) {
    if (params.parsedETag.kind === "strong") {
      ackProvenance = { kind: "tokenized", token: params.parsedETag.token };
    } else if (
      params.parsedETag.kind === "absent" &&
      !wasTokenized &&
      prevQueryState.provenance?.kind === "tokenless"
    ) {
      ackProvenance = { kind: "tokenless" };
    }
  }

  // R25 [F1]: Bind final Query provenance BEFORE notifying store subscribers
  // so no synchronous subscriber inside `notify()` ever transiently observes
  // `nextCached` paired with the old token!
  if (nextCached) {
    recordQuerySnapshotTokenProvenance(
      queryClient,
      tenantId,
      nextCached,
      ackProvenance,
    );
  }
  if (store) {
    store.applyPublicHookAckState(
      params.layout,
      ackProvenance,
      canBindAckProvenance,
      nextCached,
    );
  }
}

export function registerOpsCanvasErrorConsumer(
  queryClient: QueryClient,
  tenantId: string,
  consumer: OpsCanvasErrorHandler,
): () => void {
  return getOpsCanvasTenantSyncStore(
    queryClient,
    tenantId,
  ).registerErrorConsumer(consumer);
}

export function getOpsCanvasTenantSyncStore(
  queryClient: QueryClient,
  tenantId: string,
): OpsCanvasTenantSyncStore {
  let byTenant = storesByQueryClient.get(queryClient);
  if (!byTenant) {
    byTenant = new Map();
    storesByQueryClient.set(queryClient, byTenant);
  }
  let store = byTenant.get(tenantId);
  if (store) {
    store.cancelPendingEviction();
    return store;
  }
  store = new OpsCanvasTenantSyncStore(queryClient, tenantId, () => {
    const currentMap = storesByQueryClient.get(queryClient);
    if (currentMap && currentMap.get(tenantId) === store) {
      currentMap.delete(tenantId);
      if (currentMap.size === 0) {
        storesByQueryClient.delete(queryClient);
      }
    }
  });
  byTenant.set(tenantId, store);
  return store;
}
