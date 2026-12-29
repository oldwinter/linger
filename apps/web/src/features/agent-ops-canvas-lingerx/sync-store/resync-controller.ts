import { normalizeLens, safeStringArray } from "../ops-canvas-model";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasSnapshotResponse,
} from "../ops-canvas-types";
import {
  clampViewportLive,
  isExactSerializedViewportEcho,
} from "../ops-canvas-viewport";

import {
  normalizeOpsCanvasSnapshot,
  samePersistedGroupGeometry,
  sameViewport,
} from "./layout-math";
import {
  readQuerySnapshotTokenProvenance,
  recordQuerySnapshotTokenProvenance,
} from "./provenance-registry";
import { SyncStoreSnapshotIngest } from "./snapshot-ingest";
import {
  type PendingLayoutPutContext,
  type PutPayloadMaterialization,
  UNCHANGED_WRITE_DRAIN_FORWARD_PROGRESS_STREAK,
  type UncertainDispatchedMemberOp,
  opsCanvasSnapshotQueryKey,
  parseOpsCanvasETag,
} from "./types";

export abstract class SyncStoreResyncController extends SyncStoreSnapshotIngest {
  scheduleLayoutPut(context: PendingLayoutPutContext): void {
    if (
      !this.hasQueuedLayoutDeltasAfterInFlight() &&
      !this.pendingPutFromConflictRebase
    ) {
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
      return;
    }
    this.cancelPendingEviction();
    this.lastPutContext = context;
    const cached = context.queryClient.getQueryData<OpsCanvasSnapshotResponse>(
      opsCanvasSnapshotQueryKey(this.tenantId),
    );
    if (cached) {
      const liveProv = readQuerySnapshotTokenProvenance(
        context.queryClient,
        this.tenantId,
      ).provenance;
      this.lastConfirmedSnapshotEntry = {
        provenance: liveProv,
        snapshot: normalizeOpsCanvasSnapshot(cached),
      };
    }
    // Invariant B & R8-05: NEVER send a premature PUT while blocked by an active
    // PUT, active resync GET, or failed-resync guard. After the bounded recovery
    // cooldown (2s), a fresh user edit triggers an authoritative recovery GET
    // (holding the lock so 0 premature PUTs can ever fire before GET succeeds).
    if (this.isWriteDispatchBlocked()) {
      this.pendingPut = true;
      if (this.resyncInFlight && !this.writeDrainTrackingActive) {
        this.resetWriteDrainProgress();
        this.writeDrainTrackingActive = true;
      }
      if (
        this.resyncBlockedByFailure &&
        !this.putInFlight &&
        !this.resyncInFlight &&
        Date.now() - this.resyncFailedAtMs >= 2_000
      ) {
        this.resyncFailedAtMs = Date.now();
        this.genuineResyncRequestedSeq = Math.max(
          this.genuineResyncRequestedSeq,
          this.genuineResyncServicedSeq + 1,
        );
        void this.drainStandaloneResync(context);
      }
      return;
    }
    void this.drainLayoutPutQueue();
  }

  /**
   * R8-05: Warm remount recovery — if a mounted view attaches onto a store
   * guarded by an earlier resync failure, kick one authoritative resync GET
   * immediately so queued edits never stay stranded across navigation.
   */
  recoverBlockedResyncOnMount(context: PendingLayoutPutContext): void {
    if (
      !this.resyncBlockedByFailure ||
      this.putInFlight ||
      this.resyncInFlight
    ) {
      return;
    }
    this.cancelPendingEviction();
    this.lastPutContext = context;
    this.resyncFailedAtMs = Date.now();
    this.genuineResyncRequestedSeq = Math.max(
      this.genuineResyncRequestedSeq,
      this.genuineResyncServicedSeq + 1,
    );
    void this.drainStandaloneResync(context);
  }

  resumePendingPutIfNeeded(context: PendingLayoutPutContext): void {
    if (!this.pendingPut || this.isWriteDispatchBlocked()) {
      return;
    }
    this.scheduleLayoutPut(context);
  }

  /**
   * R22/R23 [P2-7 & F1]: Unified settlement guard run BEFORE
   * `clearInFlightTrackers()` on ALL PUT exit paths (HTTP 200 ACK AND
   * 409/4xx/5xx/lost-response catch). Aborts any queued destructive group
   * deletion whose group experienced a remote override while this PUT was in
   * flight (including same-field `Old -> New -> Old` reversals), preserving
   * independent queued edits and latching ONE `OPS_CANVAS_LAYOUT_CONFLICT`.
   */
  protected abortOverriddenQueuedDeletes(flushedOpId: number): boolean {
    let abortedQueuedDelete = false;
    for (const [id, tomb] of this.groupDeleted.entries()) {
      if (tomb.opId <= flushedOpId) continue;
      const posTracker = this.inFlightGroupPosTrackers.get(id);
      const sizeTracker = this.inFlightGroupSizeTrackers.get(id);
      const labelTracker = this.inFlightGroupLabelTrackers.get(id);
      const memberTrackers = this.inFlightGroupMemberTrackers.get(id);
      const createTracker = this.inFlightGroupCreateTrackers.get(id);
      let anyMemberOverridden = false;
      if (memberTrackers) {
        for (const t of memberTrackers.values()) {
          if (t.remoteOverridden) {
            anyMemberOverridden = true;
            break;
          }
        }
      }
      const anyInFlightGroupOpOverridden = Boolean(
        createTracker?.remoteDeleted ||
        createTracker?.remoteDiverged ||
        posTracker?.x?.remoteOverridden ||
        posTracker?.y?.remoteOverridden ||
        sizeTracker?.width?.remoteOverridden ||
        sizeTracker?.height?.remoteOverridden ||
        labelTracker?.remoteOverridden ||
        anyMemberOverridden,
      );
      if (anyInFlightGroupOpOverridden) {
        abortedQueuedDelete = true;
        this.groupDeleted.delete(id);
        this.conflictDetectedInEditGen = true;
        this.deleteConflictDetectedInEditGen = true;
        this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
      }
    }
    return abortedQueuedDelete;
  }

  protected clearInFlightTrackers(): void {
    this.inFlightNodeTrackers.clear();
    this.inFlightGroupPosTrackers.clear();
    this.inFlightGroupSizeTrackers.clear();
    this.inFlightGroupLabelTrackers.clear();
    this.inFlightGroupCreateTrackers.clear();
    this.inFlightGroupMemberTrackers.clear();
    this.inFlightViewportTracker = null;
    this.inFlightLensTracker = null;
  }

  protected resetWriteDrainProgress(): void {
    this.writeDrainStreakWriteEpoch = null;
    this.writeDrainStreakLastSig = null;
    this.writeDrainUnchangedCount = 0;
    this.writeDrainStreakLastFetchEpoch = 0;
  }

  protected canTriggerBoundedForwardProgress(): boolean {
    if (
      !this.writeDrainTrackingActive ||
      this.hasPendingTransportResync() ||
      this.hasPendingPostWriteRefresh() ||
      this.hasPendingForceRebase()
    ) {
      return false;
    }
    return (
      this.writeDrainStreakWriteEpoch === this.writeEpoch &&
      this.writeDrainUnchangedCount >=
        UNCHANGED_WRITE_DRAIN_FORWARD_PROGRESS_STREAK
    );
  }

  protected async performEpochGuardedResync(
    ctx: PendingLayoutPutContext,
  ): Promise<{
    readonly ok: boolean;
    readonly snapshot?: OpsCanvasSnapshotResponse;
    readonly superseded: boolean;
  }> {
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);
    const fetchTokens = this.beginAuthoritativeSnapshotFetch();
    try {
      const res = await ctx.client.api.GET(
        "/v0/tenants/{tenantId}/ops-canvas/snapshot",
        {
          params: { path: { tenantId: this.tenantId } },
        },
      );
      const raw = res.data as OpsCanvasSnapshotResponse;
      const etagState = parseOpsCanvasETag(res.response);
      const result = this.ingestAuthoritativeSnapshotWithStatus(
        raw,
        fetchTokens,
        { etagState },
      );
      // R20 [P2-03]: performEpochGuardedResync writes via setCacheInternally
      // (not TanStack queryFn commit). ALWAYS clear pendingAuthoritativeProvenanceCommit
      // even when QueryCache has no entry (`undefined`) so a later unrelated
      // `setQueryData` can NEVER inherit this detached GET's token!
      this.pendingAuthoritativeProvenanceCommit = null;
      const writeEpochSuperseded = fetchTokens.writeEpoch < this.writeEpoch;
      const isSuperseded = result.superseded || writeEpochSuperseded;
      if (!isSuperseded) {
        this.lastConfirmedSnapshotEntry = {
          provenance: this.cachedTokenProvenance,
          snapshot: result.snapshot,
        };
        if (ctx.queryClient.getQueryData(queryKey) !== undefined) {
          const nextCached = this.setCacheInternally(
            ctx.queryClient,
            () => result.snapshot,
          );
          if (nextCached) {
            this.lastCommittedResyncCacheRef = nextCached;
            recordQuerySnapshotTokenProvenance(
              ctx.queryClient,
              this.tenantId,
              nextCached,
              this.cachedTokenProvenance,
            );
          }
        }
        this.notify();
      }
      return {
        ok: true,
        snapshot: result.snapshot,
        superseded: isSuperseded,
      };
    } catch {
      // R6-03, R7-04 & R9-01: Refresh failed — preserve pending edits without
      // sending a stale PUT over unknown remote state, unless a newer GET
      // already superseded this fetchEpoch.
      const superseded =
        fetchTokens.fetchEpoch < this.lastAcceptedAuthoritativeFetchEpoch ||
        fetchTokens.fetchEpoch < this.latestActiveFetchEpoch;
      this.failAuthoritativeSnapshotFetch(fetchTokens.fetchEpoch);
      return { ok: false, superseded };
    } finally {
      this.endAuthoritativeSnapshotFetch(fetchTokens.fetchEpoch);
    }
  }

  /**
   * Invariant B, Pillar 3 & R9-01/R11-01/R11-03/R15-01/R17: Single exclusive resync drain loop.
   * - Holds `resyncInFlight = true` continuously across chained genuine
   *   layout-critical resync signals (`genuineResyncRequestedSeq > genuineResyncServicedSeq`).
   * - Awaits an already-in-flight authoritative GET covering `requiredResyncFetchEpoch`
   *   instead of firing a duplicate GET (Idle-SSE & warm-remount lock).
   * - Ignores superseded GET completions/failures (`fetchEpoch < lastAcceptedAuthoritativeFetchEpoch`
   *   or `< latestActiveFetchEpoch`) so an older GET #1 can NEVER overwrite a newer GET #2.
   * - Streak samples are recorded EXCLUSIVELY inside `ingestAuthoritativeSnapshotWithStatus`,
   *   strictly bound to `this.writeEpoch`, and invalidated on any signature change,
   *   writeEpoch advance, failed GET, or transport resync (`P2-02`).
   * - Bounded forward-progress NEVER bypasses `stream.resync`/`room.resync`,
   *   post-write refresh (`P2-03`), or `409` rebase GETs (`P2-01`).
   */
  protected async drainPendingResyncs(
    ctx: PendingLayoutPutContext,
    options?: { readonly forQueuedWrite?: boolean },
  ): Promise<
    | "complete"
    | "bounded-forward-progress"
    | "failed"
    | "superseded-by-write-epoch"
  > {
    if (!this.hasPendingResync()) return "complete";
    const MAX_CONSECUTIVE_RESYNC_FAILURES = 2;
    let consecutiveFailures = 0;
    this.resetWriteDrainProgress();
    this.writeDrainTrackingActive =
      Boolean(options?.forQueuedWrite) || this.pendingPut;
    this.resyncInFlight = true;
    try {
      while (this.hasPendingResync()) {
        if (
          !this.writeDrainTrackingActive &&
          (Boolean(options?.forQueuedWrite) || this.pendingPut)
        ) {
          this.resetWriteDrainProgress();
          this.writeDrainTrackingActive = true;
        }
        const targetGenuineSeq = this.genuineResyncRequestedSeq;
        if (
          this.hasActiveAuthoritativeFetchCovering(
            this.requiredResyncFetchEpoch,
          )
        ) {
          let minAwaitedEpoch = Number.POSITIVE_INFINITY;
          for (const ep of this.activeAuthoritativeFetchEpochs) {
            if (ep >= this.requiredResyncFetchEpoch && ep < minAwaitedEpoch) {
              minAwaitedEpoch = ep;
            }
          }
          await new Promise<void>((resolve) => {
            this.activeFetchSettledResolvers.push(resolve);
          });
          if (!this.hasPendingResync()) {
            this.resyncBlockedByFailure = false;
            this.resyncFailedAtMs = 0;
            return "complete";
          }
          if (this.canTriggerBoundedForwardProgress()) {
            this.resyncBlockedByFailure = false;
            this.resyncFailedAtMs = 0;
            return "bounded-forward-progress";
          }
          if (
            this.hasActiveAuthoritativeFetchCovering(
              this.requiredResyncFetchEpoch,
            )
          ) {
            continue;
          }
          if (this.resyncBlockedByFailure) {
            if (
              minAwaitedEpoch < Number.POSITIVE_INFINITY &&
              this.lastWriteEpochSupersededFetchEpoch >= minAwaitedEpoch
            ) {
              return "superseded-by-write-epoch";
            }
            consecutiveFailures += 1;
            if (
              this.genuineResyncRequestedSeq > targetGenuineSeq &&
              consecutiveFailures < MAX_CONSECUTIVE_RESYNC_FAILURES
            ) {
              continue;
            }
            return "failed";
          }
        }

        const resyncResult = await this.performEpochGuardedResync(ctx);
        if (resyncResult.ok) {
          consecutiveFailures = 0;
          if (!resyncResult.superseded) {
            this.genuineResyncServicedSeq = Math.max(
              this.genuineResyncServicedSeq,
              targetGenuineSeq,
            );
          }
          if (!this.hasPendingResync()) {
            break;
          }
          if (this.canTriggerBoundedForwardProgress()) {
            this.resyncBlockedByFailure = false;
            this.resyncFailedAtMs = 0;
            return "bounded-forward-progress";
          }
          continue;
        }

        // R9-01: If a newer authoritative GET already satisfied resync (or
        // superseded this failing older GET), do NOT treat it as a failure!
        if (!this.hasPendingResync()) {
          break;
        }
        if (resyncResult.superseded) {
          continue;
        }

        this.resetWriteDrainProgress();
        consecutiveFailures += 1;
        if (
          this.genuineResyncRequestedSeq > targetGenuineSeq &&
          consecutiveFailures < MAX_CONSECUTIVE_RESYNC_FAILURES
        ) {
          continue;
        }
        this.resyncBlockedByFailure = true;
        this.resyncFailedAtMs = Date.now();
        this.requiredResyncFetchEpoch = Math.max(
          this.requiredResyncFetchEpoch,
          this.fetchSeq + 1,
        );
        return "failed";
      }
      this.resyncBlockedByFailure = false;
      this.resyncFailedAtMs = 0;
      return "complete";
    } finally {
      this.resyncInFlight = false;
      this.writeDrainTrackingActive = false;
      this.resetWriteDrainProgress();
    }
  }

  /**
   * R20/R21/R22 [P2-01 & P2-1]: Surgically prunes ONLY local layout deltas at
   * or before `maxOpId` (the rejected PUT's `flushedOpId`), keeping independent
   * newer queued edits (`opId > maxOpId`) intact — while ALSO explicitly
   * pruning and reporting ANY surviving dependent deltas (including a queued
   * `groupDeleted` tombstone!) targeting a newly created group whose parent
   * creation was dispatched in the rejected PUT!
   */
  protected pruneLocalLayoutDeltasUpTo(
    maxOpId: number,
    dispatchedCreatedGroupIds?: ReadonlySet<string>,
  ): {
    readonly rejectedDependentGroupIds: ReadonlySet<string>;
  } {
    for (const [id, delta] of this.nodePos.entries()) {
      if (delta.x && delta.x.opId <= maxOpId) {
        delta.x = undefined;
      }
      if (delta.y && delta.y.opId <= maxOpId) {
        delta.y = undefined;
      }
      if (!delta.x && !delta.y) {
        this.nodePos.delete(id);
      }
    }
    for (const [id, delta] of this.groupPos.entries()) {
      if (delta.x && delta.x.opId <= maxOpId) {
        delta.x = undefined;
      }
      if (delta.y && delta.y.opId <= maxOpId) {
        delta.y = undefined;
      }
      if (!delta.x && !delta.y) {
        this.groupPos.delete(id);
      }
    }
    for (const [id, delta] of this.groupSize.entries()) {
      if (delta.width && delta.width.opId <= maxOpId) {
        delta.width = undefined;
      }
      if (delta.height && delta.height.opId <= maxOpId) {
        delta.height = undefined;
      }
      if (!delta.width && !delta.height) {
        this.groupSize.delete(id);
      }
    }
    for (const [id, delta] of this.groupLabel.entries()) {
      if (delta.opId <= maxOpId) {
        this.groupLabel.delete(id);
      }
    }
    for (const [groupId, memberMap] of this.groupMembers.entries()) {
      for (const [nodeId, entry] of memberMap.entries()) {
        if (entry.opId <= maxOpId) {
          memberMap.delete(nodeId);
        }
      }
      if (memberMap.size === 0) {
        this.groupMembers.delete(groupId);
      }
    }
    const rejectedCreatedGroupIds = new Set<string>();
    for (const [id, delta] of this.groupCreated.entries()) {
      if (delta.opId <= maxOpId) {
        this.groupCreated.delete(id);
        if (!this.confirmedServerGroups.has(id)) {
          rejectedCreatedGroupIds.add(id);
        }
      }
    }
    if (dispatchedCreatedGroupIds) {
      for (const id of dispatchedCreatedGroupIds) {
        if (!this.confirmedServerGroups.has(id)) {
          rejectedCreatedGroupIds.add(id);
        }
      }
    }
    for (const [id, tomb] of this.groupDeleted.entries()) {
      if (tomb.opId <= maxOpId) {
        this.groupDeleted.delete(id);
      }
    }
    // R21/R22 [P2-1]: Explicitly prune any surviving dependent deltas (including
    // queued groupDeleted tombstones!) targeting a group whose parent creation
    // was rejected so they are NEVER stranded or silently swallowed!
    const rejectedDependentGroupIds = new Set<string>();
    for (const groupId of rejectedCreatedGroupIds) {
      let prunedDependent = false;
      if (this.groupPos.delete(groupId)) prunedDependent = true;
      if (this.groupSize.delete(groupId)) prunedDependent = true;
      if (this.groupLabel.delete(groupId)) prunedDependent = true;
      if (this.groupMembers.delete(groupId)) prunedDependent = true;
      if (this.groupDeleted.delete(groupId)) prunedDependent = true;
      if (prunedDependent) {
        rejectedDependentGroupIds.add(groupId);
      }
    }
    if (this.viewportDelta && this.viewportDelta.opId <= maxOpId) {
      this.viewportDelta = null;
    }
    if (this.lensDelta && this.lensDelta.opId <= maxOpId) {
      this.lensDelta = null;
    }
    return { rejectedDependentGroupIds };
  }

  protected clearLocalLayoutDeltas(): void {
    this.nodePos.clear();
    this.groupPos.clear();
    this.groupSize.clear();
    this.groupLabel.clear();
    this.groupMembers.clear();
    this.groupCreated.clear();
    this.groupDeleted.clear();
    this.viewportDelta = null;
    this.pendingUncertainPutContext = null;
    this.lensDelta = null;
    this.pendingPut = false;
    this.pendingPutFromConflictRebase = false;
    this.conflictAttemptsForEditGen = 0;
    this.conflictDetectedInEditGen = false;
    this.deleteConflictDetectedInEditGen = false;
    // R22 [P2-5]: NEVER erase `unreportedConflictError` here — it is consumed
    // strictly by `deliverUnreportedConflictIfPossible` when delivered!
  }

  /**
   * R18 [P3-02]: Unified terminal cleanup for payload validation failure,
   * irreconcilable 409 conflict rebase, and exhausted 409 retry budget.
   * Ensures rejected local deltas never strand idle eviction and both genuine
   * trailing resyncs and pending non-layout (`work-items`) refreshes flush cleanly.
   */
  protected finishTerminalWriteExit(
    savedCtx: PendingLayoutPutContext | null,
  ): void {
    // R23 [F7]: Never discard a latched conflict on terminal exit while any
    // active consumer or saved context handler can still receive it.
    this.deliverUnreportedConflictIfPossible(savedCtx?.onError);
    if (this.hasPendingResync() && savedCtx && !this.isWriteDispatchBlocked()) {
      void this.drainStandaloneResync(savedCtx);
      return;
    }
    const shouldFlushNonLayout = this.hasPendingNonLayoutRefresh();
    this.nonLayoutRefreshServicedSeq = this.nonLayoutRefreshRequestedSeq;
    this.clearStatusRefreshRetryTimer();
    const savedQueryClient =
      savedCtx?.queryClient ?? this.lastPutContext?.queryClient;
    if (!this.pendingPut && !this.resyncBlockedByFailure) {
      this.failureRecoveryFollowUpWriteEpoch = -1;
      this.lastPutContext = null;
      if (
        !this.hasUnconfirmedLayoutDeltas() &&
        !this.hasAnyActiveMembershipTransition() &&
        this.suspendedFallbackPromotions.length === 0
      ) {
        this.lastConfirmedSnapshotEntry = null;
      }
    }
    if (shouldFlushNonLayout && savedQueryClient) {
      void savedQueryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(this.tenantId),
      });
    }
    this.notify();
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  protected async drainStandaloneResync(
    ctx: PendingLayoutPutContext,
  ): Promise<void> {
    if (this.putInFlight || this.resyncInFlight) return;
    const outcome = await this.drainPendingResyncs(ctx, {
      forQueuedWrite: this.pendingPut,
    });
    if (
      outcome !== "failed" &&
      outcome !== "superseded-by-write-epoch" &&
      this.pendingPut &&
      this.lastPutContext &&
      !this.putInFlight
    ) {
      void this.drainLayoutPutQueue({
        skipInitialResync: outcome === "bounded-forward-progress",
      });
      return;
    }
    // R12-03 & R25/R26/R29 [F6, P2-5 & P2-6]: Unified failed/superseded resync exit.
    if (outcome === "failed" || outcome === "superseded-by-write-epoch") {
      this.handleFailedResyncExit(
        ctx,
        this.pendingPutFromConflictRebase,
        outcome === "superseded-by-write-epoch",
      );
      return;
    }
    if (!this.pendingPut && !this.resyncBlockedByFailure) {
      this.finishTerminalWriteExit(ctx);
      return;
    }
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  /**
   * R25/R26/R29 [F6, P2-5 & P2-6]: Unified failed/superseded resync exit for
   * both `drainLayoutPutQueue` and `drainStandaloneResync`.
   */
  protected handleFailedResyncExit(
    ctx: PendingLayoutPutContext,
    fromConflictRebase: boolean,
    supersededByWriteEpoch = false,
  ): void {
    this.deliverUnreportedConflictIfPossible(ctx.onError);
    const hasRemainingDeltas = this.hasUnconfirmedLayoutDeltas();
    this.pendingPut = hasRemainingDeltas;
    this.pendingPutFromConflictRebase =
      hasRemainingDeltas && fromConflictRebase;
    this.conflictObservedDuringDrain = false;
    let scheduledSupersededRecovery = false;
    if (
      supersededByWriteEpoch &&
      this.resyncBlockedByFailure &&
      this.listeners.size > 0 &&
      (hasRemainingDeltas || this.pendingPut || this.hasPendingResync()) &&
      !this.putInFlight &&
      !this.resyncInFlight
    ) {
      scheduledSupersededRecovery =
        this.scheduleSupersededFailureRecoveryRefresh();
    }
    if (
      !scheduledSupersededRecovery &&
      this.listeners.size > 0 &&
      this.hasPendingNonLayoutRefresh() &&
      !this.putInFlight &&
      !this.resyncInFlight &&
      !this.hasActiveAuthoritativeFetchCoveringStatusDemand()
    ) {
      this.scheduleBoundedFailedResyncStatusRefresh(ctx.queryClient);
    }
    this.notify();
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  protected advanceMaterializedBaselinesFromAuthoritativeReplay(
    replayLayout: OpsCanvasSnapshotResponse["layout"] | undefined,
    mat: PutPayloadMaterialization,
    dispatchedMembers?: readonly UncertainDispatchedMemberOp[],
    payloadGroupById?: ReadonlyMap<string, OpsCanvasGroupGeometry>,
  ): void {
    if (!replayLayout) return;
    const replayVp = replayLayout.viewport
      ? clampViewportLive(replayLayout.viewport)
      : null;
    // R33 [P2-6]: For `absent`-baseline untracked viewport materialization,
    // require exact match against the serialized wire viewport so a remote
    // precision edit matching only the unrounded fallback never advances an
    // absent baseline; reserve directional rounding echo for established
    // `present`-baseline untracked PUTs (`[R32 F8]`).
    if (this.viewportDelta && replayVp) {
      const isAbsentMatch =
        this.viewportDelta.base.kind === "absent" &&
        mat.untrackedViewportSerialized !== null &&
        sameViewport(mat.untrackedViewportSerialized, replayVp);
      const isPresentRoundedEcho =
        this.viewportDelta.base.kind === "present" &&
        mat.untrackedViewportUnrounded !== null &&
        sameViewport(
          this.viewportDelta.base.value,
          mat.untrackedViewportUnrounded,
        ) &&
        (sameViewport(mat.untrackedViewportUnrounded, replayVp) ||
          isExactSerializedViewportEcho(
            mat.untrackedViewportUnrounded,
            replayVp,
          ));
      if (isAbsentMatch || isPresentRoundedEcho) {
        this.viewportDelta.base = { kind: "present", value: replayVp };
        this.confirmedViewport = replayVp;
      }
    }

    const replayLens = replayLayout.viewMode
      ? normalizeLens(replayLayout.viewMode)
      : null;
    if (
      this.lensDelta &&
      replayLens &&
      mat.untrackedLensSent &&
      this.lensDelta.base.kind === "absent" &&
      replayLens === mat.untrackedLensSent
    ) {
      this.lensDelta.base = { kind: "present", value: replayLens };
      this.confirmedLens = replayLens;
    }

    const replayNodes = replayLayout.nodes ?? {};
    for (const [id, delta] of this.nodePos.entries()) {
      const replayN = replayNodes[id];
      const payloadN = mat.payloadNodes[id];
      if (!replayN || !payloadN) continue;
      if (
        delta.x &&
        delta.x.base.kind === "absent" &&
        !mat.trackedNodeXIds.has(id) &&
        replayN.x === payloadN.x
      ) {
        delta.x.base = { kind: "present", value: replayN.x };
      }
      if (
        delta.y &&
        delta.y.base.kind === "absent" &&
        !mat.trackedNodeYIds.has(id) &&
        replayN.y === payloadN.y
      ) {
        delta.y.base = { kind: "present", value: replayN.y };
      }
    }

    const replayGroupsById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of replayLayout.groups ?? []) {
      replayGroupsById.set(g.id, g);
    }
    for (const [id, delta] of this.groupPos.entries()) {
      const replayG = replayGroupsById.get(id);
      const payloadG = mat.payloadGroupById.get(id);
      if (!replayG || !payloadG) continue;
      if (
        delta.x &&
        delta.x.base.kind === "absent" &&
        !mat.trackedGroupXIds.has(id) &&
        replayG.x === payloadG.x
      ) {
        delta.x.base = { kind: "present", value: replayG.x };
      }
      if (
        delta.y &&
        delta.y.base.kind === "absent" &&
        !mat.trackedGroupYIds.has(id) &&
        replayG.y === payloadG.y
      ) {
        delta.y.base = { kind: "present", value: replayG.y };
      }
    }
    for (const [id, delta] of this.groupSize.entries()) {
      const replayG = replayGroupsById.get(id);
      const payloadG = mat.payloadGroupById.get(id);
      if (!replayG || !payloadG) continue;
      if (
        delta.width &&
        delta.width.base.kind === "absent" &&
        !mat.trackedGroupWIds.has(id) &&
        replayG.width === payloadG.width
      ) {
        delta.width.base = { kind: "present", value: replayG.width };
      }
      if (
        delta.height &&
        delta.height.base.kind === "absent" &&
        !mat.trackedGroupHIds.has(id) &&
        replayG.height === payloadG.height
      ) {
        delta.height.base = { kind: "present", value: replayG.height };
      }
    }
    for (const [id, delta] of this.groupLabel.entries()) {
      const replayG = replayGroupsById.get(id);
      const payloadG = mat.payloadGroupById.get(id);
      if (!replayG || !payloadG) continue;
      if (
        delta.base.kind === "absent" &&
        !mat.trackedGroupLabelIds.has(id) &&
        replayG.label === payloadG.label
      ) {
        delta.base = { kind: "present", value: replayG.label };
      }
    }
    // R33 [P2-4]: When an uncertain PUT had a non-overridden dispatched member
    // edit whose group matches the dispatched group geometry in the confirming
    // authoritative GET (no competing group mutation), advance a queued reverse
    // member delta's baseline so it survives cleanly instead of false-conflicting.
    if (dispatchedMembers && dispatchedMembers.length > 0 && payloadGroupById) {
      const replayMemberSets = new Map<string, ReadonlySet<string>>();
      for (const op of dispatchedMembers) {
        const replayG = replayGroupsById.get(op.groupId);
        const payloadG = payloadGroupById.get(op.groupId);
        if (!replayG || !payloadG) continue;
        if (!samePersistedGroupGeometry(replayG, payloadG)) continue;
        const pending = this.groupMembers.get(op.groupId)?.get(op.nodeId);
        if (!pending) continue;
        let memberSet = replayMemberSets.get(op.groupId);
        if (!memberSet) {
          memberSet = new Set(safeStringArray(replayG.nodeIds));
          replayMemberSets.set(op.groupId, memberSet);
        }
        const replayHas = memberSet.has(op.nodeId);
        if (replayHas === (op.action === "add")) {
          pending.basePresent = replayHas;
        }
      }
    }
  }

  protected reconcileSurvivingQueuedDeltasAfterPutClear(
    acceptedAuthEpochAtPutStart: number,
    writeEpochAtPutStart: number,
    putMaterialization?: PutPayloadMaterialization,
    dispatchedMembers?: readonly UncertainDispatchedMemberOp[],
    payloadGroupById?: ReadonlyMap<string, OpsCanvasGroupGeometry>,
  ): boolean {
    if (
      !this.hasUnconfirmedLayoutDeltas() ||
      this.detachedProvenanceInvalidatedByExternalWrite ||
      this.hasPendingForceRebase()
    ) {
      return false;
    }
    const authEntry = this.lastAcceptedAuthoritativeEntry;
    if (
      authEntry &&
      authEntry.fetchEpoch > acceptedAuthEpochAtPutStart &&
      authEntry.writeEpoch === this.writeEpoch
    ) {
      if (putMaterialization) {
        this.advanceMaterializedBaselinesFromAuthoritativeReplay(
          authEntry.snapshot.layout,
          putMaterialization,
          dispatchedMembers,
          payloadGroupById,
        );
      }
      this.lastObservedRawSnapshot = null;
      this.reconcileWithRemoteSnapshot(authEntry.snapshot, {
        allowClearResyncFailure: false,
        authoritativeFullSnapshot: true,
        observeZones: false,
        snapshotProvenance: authEntry.provenance,
      });
      return true;
    }
    // R29/R32 [P2-1, F7, F8]: Reconcile surviving queued fields against a newer
    // committed layout from an intervening public ACK using layout-only
    // authority so stale queued coordinates retire with conflict while
    // confirmed own materializations / rounded viewport echoes advance cleanly.
    if (this.writeEpoch > writeEpochAtPutStart && this.lastConfirmedLayout) {
      const baseSnap =
        this.queryClient.getQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(this.tenantId),
        ) ?? this.lastConfirmedSnapshotEntry?.snapshot;
      if (baseSnap) {
        if (putMaterialization) {
          this.advanceMaterializedBaselinesFromAuthoritativeReplay(
            this.lastConfirmedLayout,
            putMaterialization,
            dispatchedMembers,
            payloadGroupById,
          );
        }
        const committedLayoutSnap: OpsCanvasSnapshotResponse = {
          ...normalizeOpsCanvasSnapshot(baseSnap),
          layout: this.lastConfirmedLayout,
        };
        this.lastObservedRawSnapshot = null;
        this.reconcileWithRemoteSnapshot(committedLayoutSnap, {
          allowClearResyncFailure: false,
          authoritativeFullSnapshot: true,
          observeZones: false,
          skipTopologyAbsencePruning: true,
          snapshotProvenance: this.cachedTokenProvenance,
        });
        return true;
      }
    }
    return false;
  }
}
