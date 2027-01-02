import type { QueryClient } from "@tanstack/react-query";

import type {
  OpsCanvasActionError,
  OpsCanvasGroupGeometry,
  OpsCanvasLens,
  OpsCanvasNodeGeometry,
  OpsCanvasSnapshotResponse,
  OpsCanvasViewport,
} from "../ops-canvas-types";

import { computeRawCanvasPersistenceSignature } from "./layout-math";
import {
  bindQuerySnapshotTokenProvenance,
  invalidateQuerySnapshotTokenOnExternalWrite,
  querySnapshotTokenRecords,
  readQuerySnapshotTokenProvenance,
} from "./provenance-registry";
import {
  type ActiveZoneStepObserver,
  type AxisPairDelta,
  type CachedSnapshotTokenProvenance,
  type FieldDelta,
  type GroupMemberOpDelta,
  type InFlightFieldTracker,
  type InFlightGroupCreateTracker,
  type InFlightMemberTracker,
  type InFlightPosTracker,
  type InFlightSizeTracker,
  type MemberTransitionState,
  type OpsCanvasErrorHandler,
  type OptimisticLifecycleHiddenZone,
  type PendingLayoutPutContext,
  type PendingUncertainPutContext,
  type SizePairDelta,
  type SuspendedFallbackPromotion,
  isMatchingSnapshotKey,
  opsCanvasSnapshotQueryKey,
} from "./types";

export abstract class SyncStoreCore {
  readonly tenantId: string;
  protected readonly queryClient: QueryClient;
  protected readonly onIdleEvict?: () => void;
  protected unsubscribeQueryCache: (() => void) | null = null;
  protected evictTimer: ReturnType<typeof setTimeout> | null = null;
  protected statusRefreshRetryTimer: ReturnType<typeof setTimeout> | null =
    null;
  protected isInternalCacheWrite = false;
  protected lastObservedRawSnapshot: OpsCanvasSnapshotResponse | null = null;

  protected version = 0;
  protected listeners = new Set<() => void>();
  // R23 [F8]: Active tenant-scoped error consumers (newest-first delivery so
  // an unmounted view's captured callback can never consume a conflict meant
  // for a mounted replacement view).
  protected errorConsumers: OpsCanvasErrorHandler[] = [];

  protected opSeq = 0;
  protected writeEpoch = 0;
  // Pillar 1 (R8-01..04), R9-01 & R11-01: Explicit monotonic full-GET
  // fetchEpoch counters & active epoch set (100% independent of JS object
  // identity / TanStack structuralSharing / aborted older fetches).
  protected fetchSeq = 0;
  protected latestActiveFetchEpoch = 0;
  protected lastAcceptedAuthoritativeFetchEpoch = 0;
  protected lastAcceptedAuthoritativeEntry: {
    readonly fetchEpoch: number;
    readonly provenance: CachedSnapshotTokenProvenance | null;
    readonly snapshot: OpsCanvasSnapshotResponse;
    readonly writeEpoch: number;
  } | null = null;
  protected lastAcceptedConcurrencyToken: string | null = null;
  // R18/R20/R21 [P2-03 & P2-3]: Token provenance bound strictly to the current
  // authoritative snapshot + full projection signature & fetchEpoch.
  protected cachedTokenProvenance: CachedSnapshotTokenProvenance | null = null;
  protected lastCommittedResyncCacheRef: OpsCanvasSnapshotResponse | null =
    null;
  protected pendingAuthoritativeProvenanceCommit: {
    readonly fetchEpoch: number;
    readonly provenance: CachedSnapshotTokenProvenance | null;
    readonly rawSignature: string;
    readonly snapshot: OpsCanvasSnapshotResponse;
  } | null = null;
  // R17 [P2-02]: Single-point write-drain streak state strictly bound to writeEpoch.
  protected writeDrainTrackingActive = false;
  protected writeDrainStreakWriteEpoch: number | null = null;
  protected writeDrainStreakLastSig: string | null = null;
  protected writeDrainUnchangedCount = 0;
  protected writeDrainStreakLastFetchEpoch = 0;
  protected activeAuthoritativeFetchEpochs = new Set<number>();
  protected failureRecoveryFollowUpWriteEpoch = -1;
  protected lastWriteEpochSupersededFetchEpoch = 0;
  protected fetchStartMeta = new Map<
    number,
    {
      readonly forceRebaseSeq: number;
      readonly genuineResyncSeq: number;
      readonly nonLayoutRefreshSeq: number;
      readonly postWriteRefreshSeq: number;
      readonly transportResyncSeq: number;
      readonly writeEpoch: number;
    }
  >();
  protected activeFetchSettledResolvers: Array<() => void> = [];
  protected requiredResyncFetchEpoch = 0;
  protected resyncFailureRequiredFetchEpoch = 0;
  protected minRemountFetchEpoch = 0;
  protected evictionFetchEpoch = 0;
  protected cacheEvictedAwaitingAuthoritativeGet = false;
  protected pendingResumeAfterAuthoritativeCommit = false;
  protected lastConfirmedLayout: OpsCanvasSnapshotResponse["layout"] | null =
    null;

  // Authoritative confirmed server baselines (strictly separated from auto-layout fallback)
  protected confirmedServerNodes = new Map<string, OpsCanvasNodeGeometry>();
  protected confirmedServerGroups = new Map<string, OpsCanvasGroupGeometry>();
  protected confirmedViewport: OpsCanvasViewport | null = null;
  protected confirmedLens: OpsCanvasLens | null = null;
  protected hasHydratedConfirmed = false;

  // F14: Exact serialized echo precision retention ONLY for local PUTs
  protected lastLocalPutViewportRaw: OpsCanvasViewport | null = null;

  // Field-level unconfirmed local deltas (R18 [P2-04]: independent x/y & width/height)
  protected nodePos = new Map<string, AxisPairDelta>();
  // Nodes explicitly placed by the user in this session (exempt from auto de-overlap)
  protected manuallyMovedNodeIds = new Set<string>();
  protected groupPos = new Map<string, AxisPairDelta>();
  protected groupSize = new Map<string, SizePairDelta>();
  protected groupLabel = new Map<string, FieldDelta<string>>();
  protected groupMembers = new Map<string, Map<string, GroupMemberOpDelta>>();
  protected groupCreated = new Map<
    string,
    {
      dispatchedOnce: boolean;
      echoSeen: boolean;
      group: OpsCanvasGroupGeometry;
      lastDispatchedGroup?: OpsCanvasGroupGeometry;
      opId: number;
    }
  >();
  protected groupDeleted = new Map<
    string,
    { opId: number; baseGroup: OpsCanvasGroupGeometry | null }
  >();
  protected viewportDelta: FieldDelta<OpsCanvasViewport> | null = null;
  protected lensDelta: FieldDelta<OpsCanvasLens> | null = null;

  // F11 & R6-06/R6-07: Optimistically hidden zones (in-flight local delete/archive)
  // tracked separately from authoritative server deletions, with held frames kept
  // in sync across intervening geometry PUTs.
  protected optimisticLifecycleHiddenZones = new Map<
    string,
    OptimisticLifecycleHiddenZone
  >();

  // Per-node monotonic generation counter (pruned on snapshot reconcile when idle)
  protected nodeGen = new Map<string, number>();

  // Serialized layout PUT queue (max 1 in-flight + 1 coalesced pending per tenant)
  protected putInFlight = false;
  protected settlingPut = false;
  protected resyncInFlight = false;
  protected resyncBlockedByFailure = false;
  protected resyncFailedAtMs = 0;
  protected pendingPutResumeOnFreshSnapshot = false;
  protected nonLayoutRefreshRequestedSeq = 0;
  protected nonLayoutRefreshServicedSeq = 0;
  protected inFlightOpId = 0;
  protected pendingPut = false;
  // Pillar 3 & R11-03/R11-07/R17: Genuine layout-critical resync demand plus
  // non-bypassable transport resync (`stream.resync`/`room.resync`), post-write
  // refresh (`P2-03`), and `409 Conflict` rebase (`P2-01`) channels.
  protected genuineResyncRequestedSeq = 0;
  protected genuineResyncServicedSeq = 0;
  protected transportResyncRequiredSeq = 0;
  protected transportResyncServicedSeq = 0;
  protected transportResyncRequiredFetchEpoch = 0;
  protected activePutRequiresPostWriteRefresh = false;
  protected postWriteRefreshRequiredSeq = 0;
  protected postWriteRefreshServicedSeq = 0;
  protected postWriteRefreshRequiredFetchEpoch = 0;
  protected forceRebaseRequiredSeq = 0;
  protected forceRebaseServicedSeq = 0;
  protected forceRebaseRequiredFetchEpoch = 0;
  // R18/R19 [P3-2 & P2-6]: Per-edit-generation conflict attempt counter (strictly 5 max)
  // and full-lifecycle conflict flags (covering pre-409 visibility overrides,
  // partial conflicts, and delete-vs-edit conflicts).
  protected editGeneration = 0;
  protected conflictAttemptsForEditGen = 0;
  protected pendingPutFromConflictRebase = false;
  protected conflictDetectedInEditGen = false;
  protected deleteConflictDetectedInEditGen = false;
  protected conflictObservedDuringDrain = false;
  // R21 [P2-5]: Dedicated unreported conflict error that survives delayed 200
  // ACKs and subsequent unrelated local edits until delivered ONCE via onError.
  protected unreportedConflictError: OpsCanvasActionError | null = null;
  protected lastPutContext: PendingLayoutPutContext | null = null;
  // R21 [P2-3]: Atomic detached snapshot + provenance tuple (NEVER decouple
  // detached lastConfirmedSnapshot from the provenance of THAT exact snapshot).
  protected lastConfirmedSnapshotEntry: {
    readonly provenance: CachedSnapshotTokenProvenance | null;
    readonly snapshot: OpsCanvasSnapshotResponse;
  } | null = null;
  // R22 [P2-3]: Latches whenever an external non-authoritative cache write
  // invalidates provenance; cleared ONLY by an accepted authoritative full-GET
  // so a delayed PUT ACK can NEVER restore a token onto externally replaced topology!
  protected detachedProvenanceInvalidatedByExternalWrite = false;

  // F01, F02, R6-02 & R18 [P2-04]: Per-field/per-axis in-flight trackers for the active layout PUT
  protected inFlightNodeTrackers = new Map<string, InFlightPosTracker>();
  protected inFlightGroupPosTrackers = new Map<string, InFlightPosTracker>();
  protected inFlightGroupSizeTrackers = new Map<string, InFlightSizeTracker>();
  protected inFlightGroupLabelTrackers = new Map<
    string,
    InFlightFieldTracker<string>
  >();
  protected inFlightGroupCreateTrackers = new Map<
    string,
    InFlightGroupCreateTracker
  >();
  protected inFlightGroupMemberTrackers = new Map<
    string,
    Map<string, InFlightMemberTracker>
  >();
  protected inFlightViewportTracker: InFlightFieldTracker<OpsCanvasViewport> | null =
    null;
  protected inFlightLensTracker: InFlightFieldTracker<OpsCanvasLens> | null =
    null;
  // R34 [F3, F4, F5]: Per-PUT expected post-merge group geometries (preserving
  // hidden server members outside `knownNodeIds`) and keys authoritatively
  // observed transitioning `present -> absent` during this in-flight PUT.
  protected inFlightExpectedGroupById = new Map<
    string,
    OpsCanvasGroupGeometry
  >();
  protected inFlightAuthoritativeClearedKeys = new Set<string>();
  // R33/R34 [P2-4, P2-5, F6-F8]: Bounded single-shot confirmation context
  // retained strictly across an uncertain 504/network failure until the next
  // eligible current-epoch authoritative GET (or cleared on dispatch, terminal
  // rejection, writeEpoch advance, external invalidation, or eviction).
  protected pendingUncertainPutContext: PendingUncertainPutContext | null =
    null;

  // F03, F07-F10, R4-12 & R7-05: Unified per-member desired-state serializer +
  // live-cache-gated fallback placement queue
  protected memberTransitions = new Map<string, MemberTransitionState>();
  protected suspendedFallbackPromotions: SuspendedFallbackPromotion[] = [];
  protected activeZoneSteps = new Map<string, ActiveZoneStepObserver>();
  protected nodeIdToMemberKey = new Map<string, string>();
  protected memberOwnerSeq = 0;

  constructor(
    queryClient: QueryClient,
    tenantId: string,
    onIdleEvict?: () => void,
  ) {
    this.queryClient = queryClient;
    this.tenantId = tenantId;
    this.onIdleEvict = onIdleEvict;
  }

  protected initializeStore(): void {
    this.restoreCachedTokenProvenanceFromQuery();
    this.attachQueryCacheObserver();
    // R8-07: Structural safeguard — any store created without subscribers
    // arms deferred idle eviction immediately so it can NEVER leak a QueryCache listener.
    this.scheduleIdleEvictionIfIdle();
  }

  protected abstract scheduleIdleEvictionIfIdle(): void;
  protected abstract releaseAbandonedResyncAndScheduleEvictionIfIdle(): void;
  protected abstract clearStatusRefreshRetryTimer(): void;
  protected abstract hydrateIfUnseeded(
    snapshot: OpsCanvasSnapshotResponse,
  ): void;
  protected abstract hasAnyActiveMembershipTransition(): boolean;
  protected abstract resetWriteDrainProgress(): void;
  protected abstract invalidateTokenProvenance(): void;
  protected abstract reconcileWithRemoteSnapshot(
    snapshot: OpsCanvasSnapshotResponse,
    options?: {
      readonly allowClearResyncFailure?: boolean;
      readonly authoritativeFullSnapshot?: boolean;
      readonly observeZones?: boolean;
      readonly skipTopologyAbsencePruning?: boolean;
      readonly snapshotProvenance?: CachedSnapshotTokenProvenance | null;
    },
  ): void;
  protected abstract resumeSuspendedMemberTransitions(): void;
  protected abstract resumeSuspendedFallbackPromotions(): void;
  protected abstract resumePendingPutAfterFreshSnapshot(): void;

  protected restoreCachedTokenProvenanceFromQuery(): void {
    const restored = readQuerySnapshotTokenProvenance(
      this.queryClient,
      this.tenantId,
    );
    if (restored.provenance) {
      this.cachedTokenProvenance = restored.provenance;
      this.lastAcceptedConcurrencyToken =
        restored.provenance.kind === "tokenized"
          ? restored.provenance.token
          : null;
    }
  }

  protected attachQueryCacheObserver(): void {
    if (this.unsubscribeQueryCache) return;
    this.unsubscribeQueryCache = this.queryClient
      .getQueryCache()
      .subscribe((event) => {
        if (!isMatchingSnapshotKey(event.query.queryKey, this.tenantId)) {
          return;
        }
        // R8-04: Track query cache eviction explicitly so rollback-created
        // cache entries can NEVER resume suspended writes or promotions without
        // a genuine authoritative full-snapshot GET completing after eviction.
        if (event.type === "removed") {
          this.pendingAuthoritativeProvenanceCommit = null;
          if (
            this.putInFlight ||
            this.pendingPut ||
            this.hasAnyActiveMembershipTransition() ||
            this.suspendedFallbackPromotions.length > 0
          ) {
            this.markCacheEvicted();
          }
          return;
        }
        if (this.isInternalCacheWrite) return;
        const isAddedWithData =
          event.type === "added" && event.query.state.data !== undefined;
        const isUpdatedSuccess =
          event.type === "updated" && event.action.type === "success";
        if (!isAddedWithData && !isUpdatedSuccess) {
          return;
        }
        const data = event.query.state.data as
          | OpsCanvasSnapshotResponse
          | undefined;
        if (!data || typeof data !== "object") return;
        // R18/R20 [P2-03]: Bind authoritative GET token provenance ONLY when
        // the committed snapshot matches the exact pending authoritative commit
        // (same object OR TanStack structuralSharing equivalent of that exact
        // revision/generatedAt/layout). Unrelated setQueryData writes ALWAYS
        // clear any stale pending commit and invalidate token provenance!
        const pendingCommit = this.pendingAuthoritativeProvenanceCommit;
        this.pendingAuthoritativeProvenanceCommit = null;
        // R18/R20/R21 [P2-3]: Bind authoritative GET token provenance STRICTLY
        // when fetchEpoch matches the latest accepted authoritative GET AND
        // the committed snapshot matches BOTH identity/revision/generatedAt AND
        // full projection-relevant persistence signature (nodes, zones, edges,
        // handoffWires, layout). Any unrelated setQueryData invalidates both
        // Query provenance AND store/detached provenance immediately!
        const matchesPendingCommit =
          Boolean(pendingCommit) &&
          pendingCommit!.fetchEpoch ===
            this.lastAcceptedAuthoritativeFetchEpoch &&
          (data === pendingCommit!.snapshot ||
            (data.revision === pendingCommit!.snapshot.revision &&
              data.generatedAt === pendingCommit!.snapshot.generatedAt &&
              computeRawCanvasPersistenceSignature(data) ===
                pendingCommit!.rawSignature));
        if (matchesPendingCommit && pendingCommit) {
          bindQuerySnapshotTokenProvenance(
            event.query,
            data,
            pendingCommit.provenance,
          );
        } else {
          invalidateQuerySnapshotTokenOnExternalWrite(event.query, data);
          const afterExternal = readQuerySnapshotTokenProvenance(
            this.queryClient,
            this.tenantId,
          );
          const isSameRefBoundSnapshot =
            Boolean(afterExternal.provenance) &&
            querySnapshotTokenRecords.get(event.query)?.data === data;
          if (!isSameRefBoundSnapshot) {
            // R27/R28 [P2-1 & F1]: Genuine external cache replacement clears
            // earlier accepted authoritative GET entry so a subsequent PUT
            // failure catch cannot replay stale state, while same-reference
            // cache updates preserve both token binding and accepted entry.
            this.lastAcceptedAuthoritativeEntry = null;
          }
          if (!afterExternal.provenance) {
            this.cachedTokenProvenance = null;
            this.lastAcceptedConcurrencyToken = null;
            this.detachedProvenanceInvalidatedByExternalWrite = true;
          } else {
            this.cachedTokenProvenance = afterExternal.provenance;
            this.lastAcceptedConcurrencyToken =
              afterExternal.provenance.kind === "tokenized"
                ? afterExternal.provenance.token
                : null;
          }
          if (this.lastConfirmedSnapshotEntry) {
            this.lastConfirmedSnapshotEntry = {
              provenance: afterExternal.provenance,
              snapshot: this.lastConfirmedSnapshotEntry.snapshot,
            };
          }
        }
        // Pillar 1 (R8-01, R8-02, R8-03, R8-04): Generic QueryCache `updated`
        // events (e.g. manual `setQueryData`, partial PATCH/pause/wire updates,
        // or TanStack structuralSharing commits) NEVER clear resyncBlockedByFailure,
        // NEVER clear cacheEvictedAwaitingAuthoritativeGet, and NEVER infer
        // authoritative server deletion of optimistically hidden zones.
        this.reconcileWithRemoteSnapshot(data, {
          allowClearResyncFailure: false,
          authoritativeFullSnapshot: false,
        });
        if (!this.cacheEvictedAwaitingAuthoritativeGet) {
          this.resumeSuspendedMemberTransitions();
          this.resumeSuspendedFallbackPromotions();
        }
        if (this.pendingResumeAfterAuthoritativeCommit) {
          this.pendingResumeAfterAuthoritativeCommit = false;
          this.resumeSuspendedMemberTransitions();
          this.resumeSuspendedFallbackPromotions();
        }
        // R10-01: Wake any resync waiters AFTER TanStack Query has committed
        // the authoritative snapshot into QueryCache so `drainLayoutPutQueue`
        // ALWAYS reads the newly committed snapshot (e.g. 580, never stale 440)!
        if (this.activeFetchSettledResolvers.length > 0) {
          const waiters = this.activeFetchSettledResolvers.splice(
            0,
            this.activeFetchSettledResolvers.length,
          );
          for (const resolve of waiters) resolve();
        }
        this.resumePendingPutAfterFreshSnapshot();
      });
  }

  protected markCacheEvicted(): void {
    // R9-02: Strictly idempotent for the same eviction episode so late
    // membership settlements while post-eviction rehydration GET is in flight
    // NEVER bump evictionFetchEpoch past the active rehydration GET!
    if (this.cacheEvictedAwaitingAuthoritativeGet) {
      return;
    }
    this.cacheEvictedAwaitingAuthoritativeGet = true;
    this.evictionFetchEpoch = Math.max(
      this.evictionFetchEpoch,
      this.fetchSeq + 1,
    );
  }

  protected setCacheInternally(
    queryClient: QueryClient,
    updater: (
      current: OpsCanvasSnapshotResponse | undefined,
    ) => OpsCanvasSnapshotResponse | undefined,
  ): OpsCanvasSnapshotResponse | undefined {
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);
    this.isInternalCacheWrite = true;
    try {
      const cachedQuery = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey });
      const prevCacheData = cachedQuery?.state.data;
      const prevRec = cachedQuery
        ? querySnapshotTokenRecords.get(cachedQuery)
        : undefined;
      const next = queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        queryKey,
        updater,
      );
      if (next && typeof next === "object") {
        this.lastObservedRawSnapshot = next;
        // Keep internal optimistic non-layout cache patches (e.g. zone hide)
        // from invalidating our own already-bound Query provenance ONLY when
        // `prevRec.data` matches the exact pre-write cache object (R25 [F1]:
        // never rebind stale provenance onto an externally replaced snapshot!).
        if (
          cachedQuery &&
          prevRec &&
          prevRec.provenance &&
          prevCacheData !== undefined &&
          prevRec.data === prevCacheData
        ) {
          bindQuerySnapshotTokenProvenance(
            cachedQuery,
            next,
            prevRec.provenance,
          );
        }
      }
      return next;
    } finally {
      this.isInternalCacheWrite = false;
    }
  }

  /**
   * Applies a local optimistic cache mutation or optimistic error rollback
   * without triggering authoritative remote snapshot reconciliation (R7-04,
   * R7-06, R7-07, R8-07).
   */
  applyLocalCachePatch(
    queryClient: QueryClient,
    updater: (
      current: OpsCanvasSnapshotResponse | undefined,
    ) => OpsCanvasSnapshotResponse | undefined,
  ): void {
    this.setCacheInternally(queryClient, updater);
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  cancelPendingEviction(): void {
    if (this.evictTimer !== null) {
      clearTimeout(this.evictTimer);
      this.evictTimer = null;
    }
    const wasDetached = this.unsubscribeQueryCache === null;
    this.attachQueryCacheObserver();
    if (wasDetached && !this.hasHydratedConfirmed) {
      const liveCache =
        this.queryClient.getQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(this.tenantId),
        );
      if (liveCache) {
        this.hydrateIfUnseeded(liveCache);
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.cancelPendingEviction();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.clearStatusRefreshRetryTimer();
      }
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
    };
  }

  getVersion(): number {
    return this.version;
  }

  protected notify(): void {
    this.version += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }

  protected nextOpId(): number {
    this.opSeq += 1;
    return this.opSeq;
  }

  protected nextMemberOwnerGen(): number {
    this.memberOwnerSeq += 1;
    return this.memberOwnerSeq;
  }

  getWriteEpoch(): number {
    return this.writeEpoch;
  }

  isPutInFlight(): boolean {
    return this.putInFlight;
  }

  isQueueBusy(): boolean {
    return this.putInFlight || this.resyncInFlight;
  }

  /**
   * Single unified write-queue dispatch gate (Invariant B: R7-02, R7-03, R7-04).
   * Prevents any PUT from firing while a PUT is in flight, a resync GET drain
   * loop is in flight, or a failed resync is awaiting an authoritative remote
   * snapshot completion.
   */
  protected isWriteDispatchBlocked(): boolean {
    return (
      this.putInFlight || this.resyncInFlight || this.resyncBlockedByFailure
    );
  }

  hasPendingPut(): boolean {
    return this.pendingPut;
  }

  hasPendingTransportResync(): boolean {
    return this.transportResyncRequiredSeq > this.transportResyncServicedSeq;
  }

  hasPendingPostWriteRefresh(): boolean {
    return this.postWriteRefreshRequiredSeq > this.postWriteRefreshServicedSeq;
  }

  hasPendingForceRebase(): boolean {
    return this.forceRebaseRequiredSeq > this.forceRebaseServicedSeq;
  }

  hasPendingGenuineResync(): boolean {
    return (
      this.genuineResyncRequestedSeq > this.genuineResyncServicedSeq ||
      this.hasPendingTransportResync() ||
      this.hasPendingPostWriteRefresh() ||
      this.hasPendingForceRebase()
    );
  }

  getLastAcceptedConcurrencyToken(): string | null {
    return this.lastAcceptedConcurrencyToken;
  }

  hasPendingResync(): boolean {
    return this.hasPendingGenuineResync();
  }

  isBlockedByResyncFailure(): boolean {
    return this.resyncBlockedByFailure;
  }

  protected hasActiveAuthoritativeFetchCovering(minEpoch: number): boolean {
    for (const ep of this.activeAuthoritativeFetchEpochs) {
      if (ep >= minEpoch) return true;
    }
    return false;
  }

  protected hasActiveAuthoritativeFetchCoveringStatusDemand(
    excludeFetchEpoch?: number,
  ): boolean {
    const targetSeq = this.nonLayoutRefreshRequestedSeq;
    for (const ep of this.activeAuthoritativeFetchEpochs) {
      if (ep < this.latestActiveFetchEpoch) {
        continue;
      }
      if (excludeFetchEpoch !== undefined && ep === excludeFetchEpoch) {
        continue;
      }
      const meta = this.fetchStartMeta.get(ep);
      if (meta && meta.nonLayoutRefreshSeq >= targetSeq) {
        return true;
      }
    }
    return false;
  }

  protected hasActiveAuthoritativeFetchAtCurrentWriteEpoch(): boolean {
    for (const ep of this.activeAuthoritativeFetchEpochs) {
      if (ep < this.latestActiveFetchEpoch) {
        continue;
      }
      const meta = this.fetchStartMeta.get(ep);
      if (
        meta &&
        meta.writeEpoch === this.writeEpoch &&
        ep >= this.resyncFailureRequiredFetchEpoch
      ) {
        return true;
      }
    }
    return false;
  }

  protected maxActiveAuthoritativeFetchEpoch(): number {
    let maxEp = 0;
    for (const ep of this.activeAuthoritativeFetchEpochs) {
      if (ep > maxEp) maxEp = ep;
    }
    return maxEp;
  }

  /**
   * Pillar 1 (R8-01..04), R10-01 & R11-01/02: Explicit full-snapshot GET
   * lifecycle hook returning a monotonic integer `fetchEpoch` and current
   * `writeEpoch`. If this GET is a warm-remount replacement fetch for a query
   * marked in `abandonedRefreshQueries`, arms write-queue resync protection
   * bound directly to this `fetchEpoch` WITHOUT prematurely clearing the
   * query-lifetime marker (cleared ONLY on non-aborted full-GET completion!).
   */
}
