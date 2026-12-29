import type { QueryClient } from "@tanstack/react-query";

import type {
  OpsCanvasActionError,
  OpsCanvasSnapshotResponse,
} from "../ops-canvas-types";

import {
  type CachedSnapshotTokenProvenance,
  opsCanvasSnapshotQueryKey,
} from "./types";

const abandonedRefreshQueries = new WeakMap<object, true>();

// R24 [P2-6]: Query-lifetime WeakMap stashing an undelivered conflict across
// zero-delay idle store eviction when a view unmounts before its in-flight PUT
// settles and a replacement view later remounts onto the still-warm Query.
export const pendingUndeliveredConflictByQuery = new WeakMap<
  object,
  OpsCanvasActionError
>();

interface QuerySnapshotTokenRecord {
  data: OpsCanvasSnapshotResponse | null;
  everTokenized: boolean;
  provenance: CachedSnapshotTokenProvenance | null;
}

// R18/R19 [P2-03 & P2-4]: Query-lifetime WeakMap binding concurrency token
// provenance directly to TanStack's Query instance + originating cached
// snapshot data, plus a QueryClient-scoped set of tenants that have ever
// observed a strong ETag (preventing silent downgrade to `"tokenless"`).
export const querySnapshotTokenRecords = new WeakMap<
  object,
  QuerySnapshotTokenRecord
>();

const tokenizedTenantsByQueryClient = new WeakMap<QueryClient, Set<string>>();

export function markTenantEverTokenized(
  queryClient: QueryClient,
  tenantId: string,
): void {
  let set = tokenizedTenantsByQueryClient.get(queryClient);
  if (!set) {
    set = new Set<string>();
    tokenizedTenantsByQueryClient.set(queryClient, set);
  }
  set.add(tenantId);
}

export function markQueryEverTokenized(
  queryClient: QueryClient,
  tenantId: string,
): void {
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  if (!cachedQuery) return;
  const prev = querySnapshotTokenRecords.get(cachedQuery);
  if (!prev) {
    querySnapshotTokenRecords.set(cachedQuery, {
      data: null,
      everTokenized: true,
      provenance: null,
    });
    return;
  }
  if (prev.provenance?.kind === "tokenless") {
    querySnapshotTokenRecords.set(cachedQuery, {
      data: null,
      everTokenized: true,
      provenance: null,
    });
    return;
  }
  if (!prev.everTokenized) {
    querySnapshotTokenRecords.set(cachedQuery, {
      ...prev,
      everTokenized: true,
    });
  }
}

export function isTenantEverTokenized(
  queryClient: QueryClient,
  tenantId: string,
): boolean {
  return Boolean(tokenizedTenantsByQueryClient.get(queryClient)?.has(tenantId));
}

export function bindQuerySnapshotTokenProvenance(
  query: object,
  data: OpsCanvasSnapshotResponse,
  provenance: CachedSnapshotTokenProvenance | null,
): void {
  const prev = querySnapshotTokenRecords.get(query);
  const everTokenized =
    Boolean(prev?.everTokenized) || provenance?.kind === "tokenized";
  querySnapshotTokenRecords.set(query, {
    data,
    everTokenized,
    provenance,
  });
}

export function invalidateQuerySnapshotTokenOnExternalWrite(
  query: object,
  data: OpsCanvasSnapshotResponse,
): void {
  const prev = querySnapshotTokenRecords.get(query);
  if (!prev) return;
  if (prev.data === data) return;
  // On a confirmed legacy tokenless server (`!everTokenized` and prior
  // authoritative GET already confirmed `"tokenless"`), partial cache patches
  // keep `"tokenless"` for queue writes while clearing `rec.data` so strict
  // `sourceSnapshot` identity checks still reject unverified snapshots.
  // On any tokenized server (`everTokenized === true`), ANY external write
  // clears provenance to `null` (forcing guarded authoritative refresh).
  if (!prev.everTokenized && prev.provenance?.kind === "tokenless") {
    querySnapshotTokenRecords.set(query, {
      data: null,
      everTokenized: false,
      provenance: { kind: "tokenless" },
    });
    return;
  }
  querySnapshotTokenRecords.set(query, {
    data: null,
    everTokenized: prev.everTokenized,
    provenance: null,
  });
}

export function recordQuerySnapshotTokenProvenance(
  queryClient: QueryClient,
  tenantId: string,
  data: OpsCanvasSnapshotResponse,
  provenance: CachedSnapshotTokenProvenance | null,
): void {
  if (provenance?.kind === "tokenized") {
    markTenantEverTokenized(queryClient, tenantId);
  }
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  if (!cachedQuery) return;
  bindQuerySnapshotTokenProvenance(cachedQuery, data, provenance);
}

export function readQuerySnapshotTokenProvenance(
  queryClient: QueryClient,
  tenantId: string,
): {
  readonly everTokenized: boolean;
  readonly provenance: CachedSnapshotTokenProvenance | null;
} {
  const clientTokenized = isTenantEverTokenized(queryClient, tenantId);
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  if (!cachedQuery) {
    return { everTokenized: clientTokenized, provenance: null };
  }
  const rec = querySnapshotTokenRecords.get(cachedQuery);
  if (!rec) {
    return { everTokenized: clientTokenized, provenance: null };
  }
  const everTokenized = clientTokenized || rec.everTokenized;
  const liveData = cachedQuery.state.data as
    | OpsCanvasSnapshotResponse
    | undefined;
  if (liveData && rec.data === liveData && rec.provenance) {
    if (everTokenized && rec.provenance.kind === "tokenless") {
      return { everTokenized: true, provenance: null };
    }
    return { everTokenized, provenance: rec.provenance };
  }
  if (!everTokenized && rec.provenance?.kind === "tokenless") {
    return { everTokenized: false, provenance: rec.provenance };
  }
  return { everTokenized, provenance: null };
}

export function resolveSnapshotBoundProvenance(
  queryClient: QueryClient,
  tenantId: string,
  sourceSnapshot: OpsCanvasSnapshotResponse,
): CachedSnapshotTokenProvenance | null {
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  if (!cachedQuery) return null;
  const liveData = cachedQuery.state.data as
    | OpsCanvasSnapshotResponse
    | undefined;
  // R20 [P2-05]: STRICTLY enforce live cache identity (`cachedQuery.state.data === sourceSnapshot`)
  // so stale original references after store eviction + external setQueryData(B)
  // NEVER resolve (neither to a stale token nor to unconditional "tokenless")!
  if (!liveData || liveData !== sourceSnapshot) {
    return null;
  }
  const rec = querySnapshotTokenRecords.get(cachedQuery);
  if (!rec || rec.data !== sourceSnapshot || !rec.provenance) {
    return null;
  }
  if (
    rec.provenance.kind === "tokenless" &&
    (rec.everTokenized || isTenantEverTokenized(queryClient, tenantId))
  ) {
    return null;
  }
  return rec.provenance;
}

export function resolveSnapshotBoundConcurrencyToken(
  queryClient: QueryClient,
  tenantId: string,
  sourceSnapshot: OpsCanvasSnapshotResponse,
): string | null {
  const prov = resolveSnapshotBoundProvenance(
    queryClient,
    tenantId,
    sourceSnapshot,
  );
  return prov?.kind === "tokenized" ? prov.token : null;
}

export function markQueryAbandonedRefresh(
  queryClient: QueryClient,
  tenantId: string,
): void {
  const key = opsCanvasSnapshotQueryKey(tenantId);
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: key });
  if (!cachedQuery || cachedQuery.state.data === undefined) {
    return;
  }
  abandonedRefreshQueries.set(cachedQuery, true);
  void queryClient.invalidateQueries({
    exact: true,
    queryKey: key,
    refetchType: "none",
  });
}

export function hasQueryAbandonedRefresh(
  queryClient: QueryClient,
  tenantId: string,
): boolean {
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  return Boolean(cachedQuery && abandonedRefreshQueries.has(cachedQuery));
}

export function clearQueryAbandonedRefresh(
  queryClient: QueryClient,
  tenantId: string,
): void {
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  if (cachedQuery) {
    abandonedRefreshQueries.delete(cachedQuery);
  }
}

/**
 * R8-07: Non-creating lookup for late mutation callbacks / error rollbacks.
 * Returns `undefined` if no store currently exists for `(queryClient, tenantId)`
 * without allocating a store or attaching a `QueryCache` listener.
 */
