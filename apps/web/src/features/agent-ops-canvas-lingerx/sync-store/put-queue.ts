import {
  normalizeLens,
  safeIdString,
  safeStringArray,
} from "../ops-canvas-model";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasSnapshotResponse,
} from "../ops-canvas-types";
import { clampViewportLive } from "../ops-canvas-viewport";

import {
  layoutsMatchCommittedServerLayout,
  normalizeOpsCanvasSnapshot,
} from "./layout-math";
import {
  isTenantEverTokenized,
  readQuerySnapshotTokenProvenance,
  recordQuerySnapshotTokenProvenance,
  resolveSnapshotBoundProvenance,
} from "./provenance-registry";
import { SyncStorePutPrepare } from "./put-queue-prepare";
import {
  type CachedSnapshotTokenProvenance,
  MAX_TOTAL_LAYOUT_CONFLICT_ATTEMPTS,
  type UncertainDispatchedMemberOp,
  extractSyncError,
  isOpsCanvasLayoutConflictError,
  isTerminalLayoutRejectionError,
  opsCanvasSnapshotQueryKey,
  parseOpsCanvasETag,
} from "./types";

export abstract class SyncStorePutQueue extends SyncStorePutPrepare {
  protected async drainLayoutPutQueue(options?: {
    readonly skipInitialResync?: boolean;
  }): Promise<void> {
    if (this.isWriteDispatchBlocked() || !this.lastPutContext) return;
    const ctx = this.lastPutContext;
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);
    const dispatch = await this.preparePutDispatch(ctx, options);
    if (!dispatch) return;
    const {
      acceptedAuthEpochAtPutStart,
      baseSnapshot,
      flushedOpId,
      payloadGroupById,
      prepared,
      putMaterialization,
      putRequestBody,
      sentCreatedGroupIds,
      sentDeletedGroupIds,
      sentEditGen,
      sentGroupMemberAdditions,
      sentGroupMemberRemovals,
      sentSerializedViewport,
      sentUnroundedViewport,
      writeEpochAtPutStart,
    } = dispatch;
    try {
      const putRes = await ctx.client.api.PUT(
        "/v0/tenants/{tenantId}/ops-canvas/layout",
        {
          body: putRequestBody,
          params: { path: { tenantId: this.tenantId } },
        },
      );
      this.settlingPut = true;
      const serverLayoutRaw =
        putRes.data as OpsCanvasSnapshotResponse["layout"];
      const parsedPutETag = parseOpsCanvasETag(putRes.response);
      // R20 [P2-04]: IMMEDIATELY record strong token capability whenever a PUT
      // returns a strong ETag, independently of whether ACK later binds that
      // ETag to the retained cache layout (and invalidate stale "tokenless"!).
      if (parsedPutETag.kind === "strong") {
        this.recordObservedStrongTokenCapability();
      }
      if (this.editGeneration === sentEditGen) {
        this.conflictAttemptsForEditGen = 0;
        this.conflictDetectedInEditGen = false;
        this.deleteConflictDetectedInEditGen = false;
      }

      const serverLayout: OpsCanvasSnapshotResponse["layout"] = {
        ...serverLayoutRaw,
        groups: Array.isArray(serverLayoutRaw?.groups)
          ? serverLayoutRaw.groups
              .filter((g): g is OpsCanvasGroupGeometry =>
                Boolean(g && typeof g === "object" && safeIdString(g.id)),
              )
              .map((g) => ({
                ...g,
                id: safeIdString(g.id),
                label: typeof g.label === "string" ? g.label : "",
                nodeIds: safeStringArray(g.nodeIds),
              }))
          : [],
        nodes:
          serverLayoutRaw?.nodes && typeof serverLayoutRaw.nodes === "object"
            ? serverLayoutRaw.nodes
            : {},
        viewMode: normalizeLens(serverLayoutRaw?.viewMode),
        viewport: serverLayoutRaw?.viewport
          ? clampViewportLive(serverLayoutRaw.viewport)
          : serverLayoutRaw?.viewport,
      };

      // F05 & R26 [P2-3]: Derive confirmed ACK baselines strictly from
      // authoritative sources (live QueryCache ONLY when provenance-verified
      // and not externally invalidated, else a newer accepted authoritative GET
      // in the current writeEpoch, else `lastConfirmedLayout` / `baseSnapshot`),
      // NEVER promoting speculative non-authoritative display-cache coordinates!
      const liveCacheRaw =
        ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
      const latestEffective = liveCacheRaw
        ? normalizeOpsCanvasSnapshot(liveCacheRaw)
        : (this.lastConfirmedSnapshotEntry?.snapshot ?? null);
      if (liveCacheRaw) {
        this.reconcileWithRemoteSnapshot(liveCacheRaw);
      }

      const liveCacheIsAuthoritative = Boolean(
        liveCacheRaw &&
        !this.detachedProvenanceInvalidatedByExternalWrite &&
        resolveSnapshotBoundProvenance(
          ctx.queryClient,
          this.tenantId,
          liveCacheRaw,
        ) !== null,
      );
      const authoritativeRemoteLayout = liveCacheIsAuthoritative
        ? (latestEffective?.layout ?? null)
        : this.lastAcceptedAuthoritativeEntry &&
            this.lastAcceptedAuthoritativeEntry.fetchEpoch >
              acceptedAuthEpochAtPutStart &&
            this.lastAcceptedAuthoritativeEntry.writeEpoch === this.writeEpoch
          ? (this.lastAcceptedAuthoritativeEntry.snapshot.layout ?? null)
          : (this.lastConfirmedLayout ?? baseSnapshot.layout ?? null);

      const reconciledLayout = this.mergeConfirmedPutLayout(
        baseSnapshot.layout,
        authoritativeRemoteLayout,
        serverLayout,
        sentUnroundedViewport,
        sentCreatedGroupIds,
        sentDeletedGroupIds,
      );

      // R19/R20 [P2-1, P2-04, P2-5 & P2-06]:
      // 1. Bind PUT 200 ETag STRICTLY when reconciledLayout matches serverLayout
      //    AND parsedPutETag is a valid strong 64-hex validator.
      // 2. If reconciledLayout retained newer remote state (e.g. newer group
      //    color from a concurrent GET) and matches latestEffective.layout
      //    whose Query already holds a valid strong ETag_2, RETAIN ETag_2!
      // 3. Otherwise (hybrid merge, weak ETag, or tokenized server omitting
      //    ETag), set provenance to unknown (`null`) so the next write runs a
      //    guarded authoritative refresh!
      const prevCacheTokenState = liveCacheRaw
        ? readQuerySnapshotTokenProvenance(ctx.queryClient, this.tenantId)
        : null;
      const cacheMatchesServerLayout = layoutsMatchCommittedServerLayout(
        reconciledLayout,
        serverLayout,
      );
      const latestLayout = authoritativeRemoteLayout;
      const reconciledMatchesNewerCacheLayout =
        latestLayout !== null &&
        layoutsMatchCommittedServerLayout(reconciledLayout, latestLayout);
      const wasTokenized = isTenantEverTokenized(
        ctx.queryClient,
        this.tenantId,
      );
      // R22 [P2-3]: Preserve provenance invalidation across delayed ACK
      // settlement whenever an external non-authoritative cache write
      // invalidated live or detached provenance while this PUT was in flight
      // (while preserving legitimate internal optimistic cache patches like
      // R6-06 zone hide!).
      const prevDetachedInvalidated =
        this.detachedProvenanceInvalidatedByExternalWrite ||
        (liveCacheRaw !== undefined
          ? prevCacheTokenState?.provenance === null
          : this.lastConfirmedSnapshotEntry !== null &&
            this.lastConfirmedSnapshotEntry.provenance === null);
      const canBindAckProvenanceToRetainedSnapshot = !prevDetachedInvalidated;

      let ackProvenance: CachedSnapshotTokenProvenance | null = null;
      if (
        canBindAckProvenanceToRetainedSnapshot &&
        cacheMatchesServerLayout &&
        parsedPutETag.kind === "strong"
      ) {
        ackProvenance = { kind: "tokenized", token: parsedPutETag.token };
      } else if (
        canBindAckProvenanceToRetainedSnapshot &&
        reconciledMatchesNewerCacheLayout &&
        prevCacheTokenState?.provenance?.kind === "tokenized"
      ) {
        ackProvenance = prevCacheTokenState.provenance;
      } else if (
        canBindAckProvenanceToRetainedSnapshot &&
        parsedPutETag.kind === "absent" &&
        !wasTokenized &&
        this.cachedTokenProvenance?.kind === "tokenless"
      ) {
        ackProvenance = { kind: "tokenless" };
      }

      this.advanceWriteEpoch(reconciledLayout);
      this.cachedTokenProvenance = ackProvenance;
      this.lastAcceptedConcurrencyToken =
        ackProvenance?.kind === "tokenized" ? ackProvenance.token : null;

      // R6-06 & R7-06: Advance held optimistic lifecycle frames whenever an
      // intervening geometry PUT confirms a newer frame for a still-live zone!
      if (this.optimisticLifecycleHiddenZones.size > 0) {
        for (const group of reconciledLayout.groups ?? []) {
          const held = this.optimisticLifecycleHiddenZones.get(group.id);
          if (held && !held.authoritativelyDeleted) {
            held.frame = { kind: "present", value: group };
          }
        }
      }

      if (liveCacheRaw) {
        const nextCached = this.setCacheInternally(
          ctx.queryClient,
          (current) => {
            if (!current) return current;
            const norm = normalizeOpsCanvasSnapshot(current);
            return { ...norm, layout: reconciledLayout };
          },
        );
        if (nextCached) {
          recordQuerySnapshotTokenProvenance(
            ctx.queryClient,
            this.tenantId,
            nextCached,
            ackProvenance,
          );
        }
      }

      const representedNodeIds = new Set<string>(
        Object.keys(prepared.payload.nodes ?? {}),
      );
      this.ackDeltasAndAdvanceBaselines(flushedOpId, reconciledLayout, {
        payloadGroupById,
        payloadLens: normalizeLens(prepared.payload.viewMode),
        payloadNodes: prepared.payload.nodes ?? {},
        payloadViewportSerialized: sentSerializedViewport,
        payloadViewportUnrounded: sentUnroundedViewport,
        representedNodeIds,
        sentCreatedGroupIds,
        sentDeletedGroupIds,
        sentGroupMemberAdditions,
        sentGroupMemberRemovals,
      });
      this.pendingUncertainPutContext = null;
      // R22/R25 [P2-7 & F5]: Unconditionally clear redundant `pendingPut`
      // whenever zero unconfirmed local deltas survive after ACK settlement
      // (whether aborted on override OR retired by authoritative GET while in
      // flight!), preventing empty follow-up full-layout PUTs!
      if (
        !this.hasUnconfirmedLayoutDeltas() &&
        !this.pendingPutFromConflictRebase
      ) {
        this.pendingPut = false;
      }

      if (
        this.pendingPut ||
        this.hasPendingResync() ||
        this.hasUnconfirmedLayoutDeltas() ||
        this.hasAnyActiveMembershipTransition()
      ) {
        this.lastConfirmedSnapshotEntry = {
          provenance: ackProvenance,
          snapshot: {
            ...(latestEffective ?? baseSnapshot),
            layout: reconciledLayout,
          },
        };
      }

      // R21/R22 [P2-5]: Deliver any unreported conflict (from visibility GET
      // deletion, obsolete unrepresented ops, or same-field reversal on queued
      // delete) ONLY when a non-null handler exists; otherwise keep latched!
      this.deliverUnreportedConflictIfPossible(ctx.onError);

      this.notify();
    } catch (err: unknown) {
      this.settlingPut = true;
      this.putInFlight = false;
      this.inFlightOpId = 0;
      this.pendingUncertainPutContext = null;
      // R23 [F1]: Evaluate overridden queued deletions BEFORE clearing
      // in-flight trackers on ALL failure paths (409, 4xx, 5xx, lost response)!
      this.abortOverriddenQueuedDeletes(flushedOpId);
      const uncertainDispatchedMembers: UncertainDispatchedMemberOp[] = [];
      for (const [
        groupId,
        trackerMap,
      ] of this.inFlightGroupMemberTrackers.entries()) {
        for (const [nodeId, tracker] of trackerMap.entries()) {
          if (!tracker.remoteOverridden) {
            uncertainDispatchedMembers.push({
              action: tracker.action,
              groupId,
              nodeId,
            });
          }
        }
      }
      this.clearInFlightTrackers();
      // R19 [P3-2]: Bind each in-flight PUT strictly to its originating
      // `sentEditGen`. A 409 on an OLD edit generation NEVER charges an attempt
      // against a newer edit generation; the SAME edit generation is strictly
      // capped at 5 total PUT attempts (1 initial + 4 retries).
      if (isOpsCanvasLayoutConflictError(err)) {
        if (this.editGeneration !== sentEditGen) {
          this.conflictAttemptsForEditGen = 0;
          this.activePutRequiresPostWriteRefresh = false;
          this.lastAcceptedConcurrencyToken = null;
          this.cachedTokenProvenance = null;
          this.markForceRebaseResync();
          const hasSurvivingDeltas = this.hasUnconfirmedLayoutDeltas();
          this.pendingPut = hasSurvivingDeltas;
          this.pendingPutFromConflictRebase = hasSurvivingDeltas;
          return;
        }
        this.conflictAttemptsForEditGen += 1;
        if (
          this.conflictAttemptsForEditGen < MAX_TOTAL_LAYOUT_CONFLICT_ATTEMPTS
        ) {
          this.activePutRequiresPostWriteRefresh = false;
          this.lastAcceptedConcurrencyToken = null;
          this.cachedTokenProvenance = null;
          this.markForceRebaseResync();
          const hasSurvivingDeltas = this.hasUnconfirmedLayoutDeltas();
          this.pendingPut = hasSurvivingDeltas;
          this.pendingPutFromConflictRebase = hasSurvivingDeltas;
          return;
        }
        // Exhausted 5 total PUT attempts for this edit generation -> clear
        // rejected deltas, report exact OPS_CANVAS_LAYOUT_CONFLICT, and exit
        // through unified `finally` cleanup (R25 [F7])!
        this.activePutRequiresPostWriteRefresh = false;
        this.clearLocalLayoutDeltas();
        this.unreportedConflictError = extractSyncError(err);
        this.deliverUnreportedConflictIfPossible(ctx.onError);
        return;
      }
      // R19/R20/R21/R22/R23/R29: Terminal non-retryable server rejections
      // (400/412/413/422) prune deltas `<= flushedOpId` and dependent deltas,
      // reconcile surviving queued deltas against latest authoritative/committed
      // layout, and deliver both the rejection and any latched conflict!
      if (isTerminalLayoutRejectionError(err)) {
        const pruneResult = this.pruneLocalLayoutDeltasUpTo(
          flushedOpId,
          sentCreatedGroupIds,
        );
        this.reconcileSurvivingQueuedDeltasAfterPutClear(
          acceptedAuthEpochAtPutStart,
          writeEpochAtPutStart,
        );
        this.dispatchErrorToRecipient(extractSyncError(err), ctx.onError);
        if (pruneResult.rejectedDependentGroupIds.size > 0) {
          this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
        }
        this.deliverUnreportedConflictIfPossible(ctx.onError);
        if (this.hasUnconfirmedLayoutDeltas()) {
          this.pendingPut = true;
          this.pendingPutFromConflictRebase = false;
          this.conflictAttemptsForEditGen = 0;
          this.notify();
          return;
        }
        this.activePutRequiresPostWriteRefresh = false;
        this.clearLocalLayoutDeltas();
        return;
      }
      this.conflictAttemptsForEditGen = 0;
      // R25 [F4]: When an uncertain creation fails (e.g. 504) while a queued
      // deletion for that group survives, require an authoritative GET resync
      // before any follow-up PUT so confirmed absence retires the tombstone.
      for (const createdGroupId of sentCreatedGroupIds) {
        if (this.groupDeleted.has(createdGroupId)) {
          this.markForceRebaseResync();
          break;
        }
      }
      const replayedAfterFailure =
        this.reconcileSurvivingQueuedDeltasAfterPutClear(
          acceptedAuthEpochAtPutStart,
          writeEpochAtPutStart,
          putMaterialization,
          uncertainDispatchedMembers,
          payloadGroupById,
        );
      // R33 [P2-4, P2-5]: When an uncertain 504/network failure had no
      // post-dispatch authoritative snapshot ready to replay immediately (e.g.
      // busy SSE deferred GET or pending force-rebase GET), persist bounded
      // single-shot confirmation evidence strictly until the next eligible
      // current-epoch authoritative GET!
      if (
        !replayedAfterFailure &&
        this.hasUnconfirmedLayoutDeltas() &&
        !this.detachedProvenanceInvalidatedByExternalWrite
      ) {
        this.pendingUncertainPutContext = {
          dispatchedMembers: uncertainDispatchedMembers,
          materialization: putMaterialization,
          minConfirmationFetchEpoch: acceptedAuthEpochAtPutStart + 1,
          payloadGroupById,
          writeEpoch: this.writeEpoch,
        };
      } else {
        this.pendingUncertainPutContext = null;
      }
      if (
        !this.hasUnconfirmedLayoutDeltas() &&
        !this.pendingPutFromConflictRebase
      ) {
        this.pendingPut = false;
      }
      this.notify();
      this.dispatchErrorToRecipient(extractSyncError(err), ctx.onError);
      this.deliverUnreportedConflictIfPossible(ctx.onError);
    } finally {
      this.settlingPut = false;
      this.putInFlight = false;
      this.inFlightOpId = 0;
      this.clearInFlightTrackers();

      // R17 [P2-03]: Arm post-write refresh gate strictly AFTER PUT settlement
      // (requiring fetchEpoch >= fetchSeq + 1) so no visibility/unrelated GET
      // that completed BEFORE PUT ACK can ever satisfy it!
      const needsPostWriteRefresh = this.activePutRequiresPostWriteRefresh;
      this.activePutRequiresPostWriteRefresh = false;
      if (needsPostWriteRefresh) {
        this.armPostWriteRefreshAfterPutSettlement();
      }

      // R18/R25/R26 [P2-05, F7 & P2-5]: Single unified post-PUT exit path AFTER
      // clearing `settlingPut = false` and `putInFlight = false`, releasing any
      // abandoned failed-resync guard and scheduling idle eviction (while
      // preserving warm-Query abandoned-refresh & stashed conflict markers).
      if (this.pendingPut && this.lastPutContext) {
        if (!this.isWriteDispatchBlocked()) {
          void this.drainLayoutPutQueue();
        }
      } else if (this.hasPendingResync() && this.lastPutContext) {
        if (!this.isWriteDispatchBlocked()) {
          void this.drainStandaloneResync(this.lastPutContext);
        }
      } else if (!this.resyncBlockedByFailure) {
        this.finishTerminalWriteExit(this.lastPutContext ?? ctx);
      } else {
        this.notify();
      }
      if (
        this.resyncBlockedByFailure &&
        !this.putInFlight &&
        !this.resyncInFlight &&
        !this.settlingPut &&
        !this.pendingPut &&
        !this.hasUnconfirmedLayoutDeltas() &&
        this.unreportedConflictError !== null &&
        this.errorConsumers.length > 0
      ) {
        this.deliverUnreportedConflictIfPossible(
          (this.lastPutContext ?? ctx).onError,
        );
      }
      if (
        this.resyncBlockedByFailure &&
        this.listeners.size > 0 &&
        this.hasPendingNonLayoutRefresh() &&
        !this.putInFlight &&
        !this.resyncInFlight &&
        !this.hasActiveAuthoritativeFetchCoveringStatusDemand()
      ) {
        this.scheduleBoundedFailedResyncStatusRefresh(
          (this.lastPutContext ?? ctx).queryClient,
        );
      }
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
    }
  }

  /**
   * F01, F02, F05, F14: Strict tracker-driven per-field merge on PUT ACK.
   * Only fields that THIS PUT explicitly edited AND that were NOT remotely
   * overridden while in flight adopt `serverLayout`; all untouched or remotely
   * overridden fields (including node `width`/`height`, first remote viewport,
   * remote `900 -> 800` reversions, and restored group members) preserve `cachedLayout`.
   */
}
