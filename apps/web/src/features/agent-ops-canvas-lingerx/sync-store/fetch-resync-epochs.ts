import type { QueryClient } from "@tanstack/react-query";

import type {
  OpsCanvasActionError,
  OpsCanvasGroupGeometry,
  OpsCanvasProjectZone,
  OpsCanvasSnapshotResponse,
} from "../ops-canvas-types";

import {
  hasQueryAbandonedRefresh,
  markQueryAbandonedRefresh,
} from "./provenance-registry";
import { SyncStoreCore } from "./store-core";
import { type Baseline, opsCanvasSnapshotQueryKey } from "./types";

export abstract class SyncStoreFetchEpochs extends SyncStoreCore {
  protected abstract hasUnconfirmedLayoutDeltas(): boolean;
  protected abstract deliverUnreportedConflictIfPossible(
    explicitHandler?: (err: OpsCanvasActionError) => unknown,
  ): void;

  beginAuthoritativeSnapshotFetch(): {
    readonly fetchEpoch: number;
    readonly writeEpoch: number;
  } {
    this.cancelPendingEviction();
    this.fetchSeq += 1;
    const fetchEpoch = this.fetchSeq;
    this.latestActiveFetchEpoch = Math.max(
      this.latestActiveFetchEpoch,
      fetchEpoch,
    );
    this.activeAuthoritativeFetchEpochs.add(fetchEpoch);
    if (
      fetchEpoch >= this.minRemountFetchEpoch &&
      hasQueryAbandonedRefresh(this.queryClient, this.tenantId)
    ) {
      this.genuineResyncRequestedSeq = Math.max(
        this.genuineResyncRequestedSeq,
        this.genuineResyncServicedSeq + 1,
      );
      this.requiredResyncFetchEpoch = Math.max(
        this.requiredResyncFetchEpoch,
        fetchEpoch,
      );
    }
    // R19 [P2-7]: Capture the exact resync sequences armed at GET start so
    // completion can NEVER consume a newer invalidation that arrived while this
    // GET was in flight!
    this.fetchStartMeta.set(fetchEpoch, {
      forceRebaseSeq: this.forceRebaseRequiredSeq,
      genuineResyncSeq: this.genuineResyncRequestedSeq,
      nonLayoutRefreshSeq: this.nonLayoutRefreshRequestedSeq,
      postWriteRefreshSeq: this.postWriteRefreshRequiredSeq,
      transportResyncSeq: this.transportResyncRequiredSeq,
      writeEpoch: this.writeEpoch,
    });
    return { fetchEpoch, writeEpoch: this.writeEpoch };
  }

  /**
   * R10-01 & R11-01/02: Arms write-queue resync protection synchronously on
   * warm remount when an abandoned idle-SSE teardown left a cached query
   * requiring an authoritative full-GET (independent of `isInvalidated`).
   * Binds ONLY to a post-remount active fetch (`>= minRemountFetchEpoch`) or
   * the next fetch epoch (`fetchSeq + 1`), NEVER to a cancelled pre-unmount GET.
   */
  armStaleCacheRefetchLock(): number {
    this.cancelPendingEviction();
    this.genuineResyncRequestedSeq = Math.max(
      this.genuineResyncRequestedSeq,
      this.genuineResyncServicedSeq + 1,
    );
    const activeMax = this.maxActiveAuthoritativeFetchEpoch();
    const targetEpoch =
      activeMax >=
        Math.max(this.requiredResyncFetchEpoch, this.minRemountFetchEpoch) &&
      activeMax > 0
        ? activeMax
        : Math.max(this.minRemountFetchEpoch, this.fetchSeq + 1);
    this.requiredResyncFetchEpoch = Math.max(
      this.requiredResyncFetchEpoch,
      targetEpoch,
    );
    return this.genuineResyncRequestedSeq;
  }

  failAuthoritativeSnapshotFetch(
    fetchEpoch: number,
    options?: { readonly aborted?: boolean },
  ): void {
    // R9-01 & R11-01: An aborted fetch OR a superseded older fetch (older than
    // either an already-accepted GET or a newer started GET) must NEVER release
    // pending resync demand and must NEVER arm resyncBlockedByFailure.
    if (
      options?.aborted ||
      fetchEpoch < this.lastAcceptedAuthoritativeFetchEpoch ||
      fetchEpoch < this.latestActiveFetchEpoch
    ) {
      return;
    }
    // R30 [F5]: Any non-aborted current/newer HTTP failure clears any earlier
    // clean writeEpoch-supersession marker so a later failed fetch can never
    // be misclassified as clean supersession.
    this.lastWriteEpochSupersededFetchEpoch = 0;
    if (
      this.hasPendingResync() &&
      fetchEpoch >= this.requiredResyncFetchEpoch &&
      !this.resyncInFlight
    ) {
      // R12-03: If the last subscriber already unmounted with ZERO unconfirmed
      // local edits before this idle GET failed, release the abandoned idle
      // resync cleanly (marking any warm Query in `abandonedRefreshQueries`)
      // instead of permanently stranding the store & QueryCache listener.
      if (this.listeners.size === 0 && !this.hasPendingLocalWork()) {
        this.lastPutContext = null;
        this.lastConfirmedSnapshotEntry = null;
        this.releaseAbandonedIdleResyncOnLastUnmount();
        return;
      }
      this.resetWriteDrainProgress();
      this.resyncBlockedByFailure = true;
      this.resyncFailedAtMs = Date.now();
      const nextFailureEpoch = this.fetchSeq + 1;
      this.resyncFailureRequiredFetchEpoch = Math.max(
        this.resyncFailureRequiredFetchEpoch,
        nextFailureEpoch,
      );
      this.requiredResyncFetchEpoch = Math.max(
        this.requiredResyncFetchEpoch,
        nextFailureEpoch,
      );
    } else if (this.writeDrainTrackingActive) {
      this.resetWriteDrainProgress();
    }
    // R30 [F4]: Evaluate mounted uncovered status demand whenever
    // `resyncBlockedByFailure` is already active — even when a newer layout
    // invalidation bumped `requiredResyncFetchEpoch` past this failing retry.
    if (
      this.resyncBlockedByFailure &&
      this.listeners.size > 0 &&
      !this.putInFlight &&
      !this.resyncInFlight &&
      this.hasPendingNonLayoutRefresh() &&
      !this.hasActiveAuthoritativeFetchCoveringStatusDemand(fetchEpoch)
    ) {
      this.scheduleBoundedFailedResyncStatusRefresh(this.queryClient);
    }
  }

  endAuthoritativeSnapshotFetch(fetchEpoch?: number): void {
    if (fetchEpoch !== undefined) {
      this.activeAuthoritativeFetchEpochs.delete(fetchEpoch);
      this.fetchStartMeta.delete(fetchEpoch);
    } else if (this.activeAuthoritativeFetchEpochs.size > 0) {
      const oldest = this.activeAuthoritativeFetchEpochs.values().next().value;
      if (oldest !== undefined) {
        this.activeAuthoritativeFetchEpochs.delete(oldest);
        this.fetchStartMeta.delete(oldest);
      }
    }
    // R11-01: Do NOT wake resync waiters prematurely when an older/aborted GET
    // settles while a newer replacement GET covering requiredResyncFetchEpoch
    // is still actively in flight!
    const stillCovered = this.hasActiveAuthoritativeFetchCovering(
      this.requiredResyncFetchEpoch,
    );
    if (
      this.activeFetchSettledResolvers.length > 0 &&
      (!stillCovered ||
        (fetchEpoch !== undefined &&
          fetchEpoch >= this.requiredResyncFetchEpoch))
    ) {
      // Defer wakeup by one macrotask fallback so TanStack Query's own
      // `query.setData(...)` commit (which wakes waiters immediately via
      // QueryCache.subscribe above) ALWAYS lands BEFORE `drainLayoutPutQueue`
      // reads `queryClient.getQueryData(queryKey)`, while errors/aborts still
      // wake waiters promptly!
      setTimeout(() => {
        if (
          this.activeFetchSettledResolvers.length > 0 &&
          !this.hasActiveAuthoritativeFetchCovering(
            this.requiredResyncFetchEpoch,
          )
        ) {
          const waiters = this.activeFetchSettledResolvers.splice(
            0,
            this.activeFetchSettledResolvers.length,
          );
          for (const resolve of waiters) resolve();
        }
      }, 0);
    }
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  beginSnapshotRead(): number {
    return this.beginAuthoritativeSnapshotFetch().writeEpoch;
  }

  endSnapshotRead(): void {
    this.endAuthoritativeSnapshotFetch();
  }

  markPendingResync(): number {
    this.cancelPendingEviction();
    this.genuineResyncRequestedSeq += 1;
    this.requiredResyncFetchEpoch = Math.max(
      this.requiredResyncFetchEpoch,
      this.fetchSeq + 1,
    );
    return this.genuineResyncRequestedSeq;
  }

  /**
   * R17 [P2-01]: Arms a non-bypassable transport resync (`stream.resync` /
   * `room.resync`) requiring an authoritative full-GET started after this
   * signal before any bounded forward-progress escape can fire.
   */
  markTransportResync(): number {
    this.markPendingResync();
    this.transportResyncRequiredSeq += 1;
    this.transportResyncRequiredFetchEpoch = Math.max(
      this.transportResyncRequiredFetchEpoch,
      this.fetchSeq + 1,
    );
    this.requiredResyncFetchEpoch = Math.max(
      this.requiredResyncFetchEpoch,
      this.transportResyncRequiredFetchEpoch,
    );
    this.resetWriteDrainProgress();
    return this.transportResyncRequiredSeq;
  }

  protected markForceRebaseResync(): void {
    this.markPendingResync();
    this.forceRebaseRequiredSeq += 1;
    this.forceRebaseRequiredFetchEpoch = Math.max(
      this.forceRebaseRequiredFetchEpoch,
      this.fetchSeq + 1,
    );
    this.requiredResyncFetchEpoch = Math.max(
      this.requiredResyncFetchEpoch,
      this.forceRebaseRequiredFetchEpoch,
    );
    this.resetWriteDrainProgress();
  }

  protected armPostWriteRefreshAfterPutSettlement(): void {
    this.postWriteRefreshRequiredSeq += 1;
    this.postWriteRefreshRequiredFetchEpoch = Math.max(
      this.postWriteRefreshRequiredFetchEpoch,
      this.fetchSeq + 1,
    );
    this.genuineResyncRequestedSeq = Math.max(
      this.genuineResyncRequestedSeq,
      this.genuineResyncServicedSeq + 1,
    );
    this.requiredResyncFetchEpoch = Math.max(
      this.requiredResyncFetchEpoch,
      this.postWriteRefreshRequiredFetchEpoch,
    );
    this.resetWriteDrainProgress();
  }

  /**
   * R9-03 & R10-01: Arms resync demand for a debounced idle layout-critical
   * SSE signal and returns its sequence token so immediate unmount of the LAST
   * subscriber before the 250ms debounce fires can release abandoned idle demand
   * cleanly (0/32 listeners).
   */
  markIdleSsePendingResync(): number {
    return this.markPendingResync();
  }

  /**
   * R9-03, R10-01, R11-04 & R11-05: Releases ALL idle-only pending/failed
   * resync demand when the LAST visible subscriber unmounts AND zero local user
   * work exists, so the store evicts cleanly (0/32 listeners & stores) while
   * marking any warm cached `Query` object in `abandonedRefreshQueries`
   * (Query-lifetime WeakMap, 0 leaked tenant IDs on gcTime:0 eviction!).
   * Preserves `resyncBlockedByFailure` whenever local user work exists (R8-05).
   */
  protected hasPendingLocalWork(): boolean {
    return (
      this.putInFlight ||
      this.pendingPut ||
      this.hasUnconfirmedLayoutDeltas() ||
      this.hasAnyActiveMembershipTransition() ||
      this.suspendedFallbackPromotions.length > 0 ||
      this.optimisticLifecycleHiddenZones.size > 0
    );
  }

  releaseAbandonedIdleResyncOnLastUnmount(): boolean {
    if (this.resyncInFlight || this.hasPendingLocalWork()) {
      return false;
    }
    const hadPendingOrFailed =
      this.hasPendingResync() ||
      this.resyncBlockedByFailure ||
      this.hasPendingNonLayoutRefresh() ||
      hasQueryAbandonedRefresh(this.queryClient, this.tenantId);

    this.genuineResyncServicedSeq = Math.max(
      this.genuineResyncServicedSeq,
      this.genuineResyncRequestedSeq,
    );
    this.transportResyncServicedSeq = Math.max(
      this.transportResyncServicedSeq,
      this.transportResyncRequiredSeq,
    );
    this.postWriteRefreshServicedSeq = Math.max(
      this.postWriteRefreshServicedSeq,
      this.postWriteRefreshRequiredSeq,
    );
    this.forceRebaseServicedSeq = Math.max(
      this.forceRebaseServicedSeq,
      this.forceRebaseRequiredSeq,
    );
    this.activePutRequiresPostWriteRefresh = false;
    this.conflictAttemptsForEditGen = 0;
    this.pendingPutFromConflictRebase = false;
    this.conflictDetectedInEditGen = false;
    this.deleteConflictDetectedInEditGen = false;
    this.resetWriteDrainProgress();
    this.resyncBlockedByFailure = false;
    this.resyncFailureRequiredFetchEpoch = 0;
    this.resyncFailedAtMs = 0;
    this.failureRecoveryFollowUpWriteEpoch = -1;
    this.lastWriteEpochSupersededFetchEpoch = 0;
    this.nonLayoutRefreshServicedSeq = this.nonLayoutRefreshRequestedSeq;
    this.clearStatusRefreshRetryTimer();
    if (hadPendingOrFailed) {
      // R11-01: Any GET started BEFORE this unmount can NEVER satisfy the
      // replacement GET required on a subsequent warm remount!
      this.minRemountFetchEpoch = Math.max(
        this.minRemountFetchEpoch,
        this.fetchSeq + 1,
      );
      markQueryAbandonedRefresh(this.queryClient, this.tenantId);
    }
    this.scheduleIdleEvictionIfIdle();
    return hadPendingOrFailed;
  }

  /**
   * Backward-compatible single-token helper used by unit tests.
   */
  releaseAbandonedIdleSseResync(armedSeq: number): boolean {
    if (this.genuineResyncServicedSeq >= armedSeq) {
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
      return false;
    }
    if (this.genuineResyncRequestedSeq !== armedSeq) {
      return false;
    }
    return this.releaseAbandonedIdleResyncOnLastUnmount();
  }

  hasPendingNonLayoutRefresh(): boolean {
    return this.nonLayoutRefreshRequestedSeq > this.nonLayoutRefreshServicedSeq;
  }

  protected clearStatusRefreshRetryTimer(): void {
    if (this.statusRefreshRetryTimer !== null) {
      clearTimeout(this.statusRefreshRetryTimer);
      this.statusRefreshRetryTimer = null;
    }
  }

  /**
   * R27/R28 [P2-6 & F4]: Schedules one bounded active-query refresh when a
   * mounted resync fails with uncovered status demand while keeping write
   * failure gating active until an authoritative GET succeeds.
   */
  protected scheduleBoundedFailedResyncStatusRefresh(
    queryClient: QueryClient,
  ): void {
    if (this.statusRefreshRetryTimer !== null) return;
    const targetStatusSeq = this.nonLayoutRefreshRequestedSeq;
    this.statusRefreshRetryTimer = setTimeout(() => {
      this.statusRefreshRetryTimer = null;
      if (
        this.listeners.size === 0 ||
        this.putInFlight ||
        this.resyncInFlight ||
        !this.hasPendingNonLayoutRefresh() ||
        this.hasActiveAuthoritativeFetchCoveringStatusDemand()
      ) {
        return;
      }
      this.nonLayoutRefreshServicedSeq = Math.max(
        this.nonLayoutRefreshServicedSeq,
        targetStatusSeq,
      );
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(this.tenantId),
      });
    }, 250);
  }

  /**
   * R28 [F5]: Schedules one current-epoch authoritative follow-up refresh when
   * a successful recovery GET is superseded by a newer writeEpoch while
   * resyncBlockedByFailure still holds queued local work. Bounded strictly to
   * once per writeEpoch; HTTP failures never enter this path.
   */
  protected scheduleSupersededFailureRecoveryRefresh(): boolean {
    if (this.failureRecoveryFollowUpWriteEpoch >= this.writeEpoch) return false;
    if (this.hasActiveAuthoritativeFetchAtCurrentWriteEpoch()) return false;
    this.failureRecoveryFollowUpWriteEpoch = this.writeEpoch;
    this.clearStatusRefreshRetryTimer();
    this.statusRefreshRetryTimer = setTimeout(() => {
      this.statusRefreshRetryTimer = null;
      if (
        this.listeners.size === 0 ||
        !this.resyncBlockedByFailure ||
        this.putInFlight ||
        this.resyncInFlight ||
        (!this.hasUnconfirmedLayoutDeltas() &&
          !this.pendingPut &&
          !this.hasPendingResync()) ||
        this.hasActiveAuthoritativeFetchAtCurrentWriteEpoch()
      ) {
        return;
      }
      this.nonLayoutRefreshServicedSeq = Math.max(
        this.nonLayoutRefreshServicedSeq,
        this.nonLayoutRefreshRequestedSeq,
      );
      void this.queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(this.tenantId),
      });
    }, 0);
    return true;
  }

  /**
   * R26/R27 [P2-5]: Centralized post-lock abandoned-resync release + idle eviction.
   * When zero subscribers, zero error consumers, zero active fetches, zero
   * active locks, and zero local user operations remain, releases any stranded
   * `resyncBlockedByFailure` or pending resync/refresh demand while preserving
   * Query-scoped `abandonedRefreshQueries` and `pendingUndeliveredConflictByQuery`
   * markers, then schedules deferred idle eviction (0 stores, 0 QueryCache listeners).
   */
  protected releaseAbandonedResyncAndScheduleEvictionIfIdle(): void {
    if (
      this.listeners.size === 0 &&
      this.errorConsumers.length === 0 &&
      this.activeAuthoritativeFetchEpochs.size === 0 &&
      !this.putInFlight &&
      !this.settlingPut &&
      !this.resyncInFlight &&
      !this.hasPendingLocalWork()
    ) {
      const hasAbandonedResync =
        this.resyncBlockedByFailure ||
        this.hasPendingResync() ||
        this.hasPendingNonLayoutRefresh() ||
        this.statusRefreshRetryTimer !== null;
      if (hasAbandonedResync) {
        this.lastPutContext = null;
        this.lastConfirmedSnapshotEntry = null;
        this.releaseAbandonedIdleResyncOnLastUnmount();
        return;
      }
    }
    this.scheduleIdleEvictionIfIdle();
  }

  markPendingNonLayoutRefresh(): void {
    this.cancelPendingEviction();
    this.nonLayoutRefreshRequestedSeq += 1;
  }

  clearPendingResync(): void {
    this.genuineResyncServicedSeq = this.genuineResyncRequestedSeq;
  }

  /**
   * F11 & R6-06/R6-07/R7-06/R7-07: Registers a local optimistic delete/archive
   * hide and updates the query cache internally so the cache observer NEVER
   * mistakes our own optimistic hide for an authoritative server deletion.
   */
  beginOptimisticZoneLifecycleHide(
    queryClient: QueryClient,
    zoneId: string,
    removedZone: OpsCanvasProjectZone,
    removedFrame: OpsCanvasGroupGeometry | undefined,
    applyHide: (
      current: OpsCanvasSnapshotResponse,
    ) => OpsCanvasSnapshotResponse,
  ): void {
    this.cancelPendingEviction();
    const existing = this.optimisticLifecycleHiddenZones.get(zoneId);
    if (existing) {
      existing.count += 1;
      existing.zone = removedZone;
      existing.authoritativelyDeleted = false;
      existing.frame = removedFrame
        ? { kind: "present", value: removedFrame }
        : { kind: "absent" };
    } else {
      this.optimisticLifecycleHiddenZones.set(zoneId, {
        authoritativelyDeleted: false,
        count: 1,
        frame: removedFrame
          ? { kind: "present", value: removedFrame }
          : { kind: "absent" },
        zone: removedZone,
      });
    }
    this.setCacheInternally(queryClient, (current) =>
      current ? applyHide(current) : current,
    );
  }

  /**
   * F11 & R6-06/R6-07/R7-06/R7-07: Ends an optimistic zone lifecycle hide.
   * - `"confirmed"`: marks active membership steps for this zone as deleted.
   * - `"reverted"`: returns the latest confirmed `{ zone, frame, authoritativelyDeleted }`
   *   so rollback reflects intervening geometry PUTs, authoritative frame
   *   removals (`kind: "absent"`), member confirmations, or server deletions.
   */
  endOptimisticZoneLifecycleHide(
    zoneId: string,
    outcome: "confirmed" | "reverted",
  ):
    | {
        readonly authoritativelyDeleted: boolean;
        readonly frame: Baseline<OpsCanvasGroupGeometry>;
        readonly zone: OpsCanvasProjectZone;
      }
    | undefined {
    const existing = this.optimisticLifecycleHiddenZones.get(zoneId);
    if (!existing) {
      if (outcome === "confirmed") {
        for (const step of this.activeZoneSteps.values()) {
          if (step.zoneId === zoneId) {
            step.zoneDeleted = true;
          }
        }
      }
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
      return undefined;
    }
    const snapshot = {
      authoritativelyDeleted: existing.authoritativelyDeleted,
      frame: existing.frame,
      zone: existing.zone,
    };
    existing.count -= 1;
    if (existing.count <= 0) {
      this.optimisticLifecycleHiddenZones.delete(zoneId);
    }
    if (outcome === "confirmed") {
      for (const step of this.activeZoneSteps.values()) {
        if (step.zoneId === zoneId) {
          step.zoneDeleted = true;
        }
      }
    }
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
    return snapshot;
  }
}
