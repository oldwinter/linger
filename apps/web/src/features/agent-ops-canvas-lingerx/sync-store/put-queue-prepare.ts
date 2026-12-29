import {
  OPS_CANVAS_MAX_LAYOUT_PAYLOAD_BYTES,
  normalizeLens,
  prepareLayoutUpdatePayload,
  safeStringArray,
} from "../ops-canvas-model";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasLayoutUpdateRequest,
  OpsCanvasSnapshotResponse,
} from "../ops-canvas-types";
import { clampViewportLive } from "../ops-canvas-viewport";
import { safeActiveZones } from "../ops-canvas-zone-model";

import {
  normalizeOpsCanvasSnapshot,
  samePersistedGroupGeometry,
} from "./layout-math";
import { readQuerySnapshotTokenProvenance } from "./provenance-registry";
import { SyncStorePutAck } from "./put-ack-reconcile";
import {
  type InFlightMemberTracker,
  type InFlightPosTracker,
  type InFlightSizeTracker,
  type PendingLayoutPutContext,
  type PreparedPutDispatch,
  opsCanvasSnapshotQueryKey,
} from "./types";
import { buildExpectedCommittedGroupById } from "./uncertain-put-confirm";

export interface PrePutResyncPhaseResult {
  readonly didInitialResync: boolean;
  readonly dispatchedViaBoundedEscape: boolean;
  readonly fromConflictRebase: boolean;
  readonly hadDeltasAtDrainStart: boolean;
  readonly needsResync: boolean;
}

export type SealedPutDispatchResult =
  | { readonly kind: "ready"; readonly dispatch: PreparedPutDispatch }
  | { readonly kind: "needs_resync" }
  | { readonly kind: "abort" };

export abstract class SyncStorePutPrepare extends SyncStorePutAck {
  /**
   * R34 [F1]: 100% synchronous pre-PUT check. Returns `needsResync: true` ONLY
   * when an async guarded resync is genuinely required; otherwise callers
   * proceed synchronously into `buildAndSealPutDispatchSync` +
   * `ctx.client.api.PUT` with ZERO microtask yield (`isQueueBusy() === true`
   * synchronously and zero window for concurrent `everTokenized` races!).
   */
  protected preparePrePutResyncSync(
    ctx: PendingLayoutPutContext,
    options?: {
      readonly skipInitialResync?: boolean;
    },
  ): PrePutResyncPhaseResult | null {
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);
    const fromConflictRebase = this.pendingPutFromConflictRebase;
    const hadDeltasAtDrainStart = this.hasUnconfirmedLayoutDeltas();
    // R25 [F5]: Unify pending-work gating on `hasUnconfirmedLayoutDeltas()` so
    // an already-retired queued delta never triggers an empty full-layout PUT!
    if (!hadDeltasAtDrainStart) {
      this.pendingPut = false;
      this.pendingPutFromConflictRebase = false;
      this.finishTerminalWriteExit(ctx);
      return null;
    }
    this.conflictObservedDuringDrain = false;
    const dispatchedViaBoundedEscape = Boolean(options?.skipInitialResync);

    // R18/R19 [P2-03 & P2-4]: Strictly distinguish unknown provenance (forcing
    // a guarded authoritative GET regardless of `everTokenized`, e.g. cold
    // hydrated cache, external `setQueryData`, weak ETag, or missing ETag after
    // observing a tokenized server) from confirmed tokenized and confirmed
    // legacy tokenless provenance!
    if (!fromConflictRebase) {
      const liveCacheForProv =
        ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
      if (liveCacheForProv !== undefined) {
        const queryTokenState = readQuerySnapshotTokenProvenance(
          ctx.queryClient,
          this.tenantId,
        );
        const safeLiveProv = this.sanitizeProvenanceForDispatch(
          queryTokenState.provenance,
        );
        if (safeLiveProv) {
          this.cachedTokenProvenance = safeLiveProv;
          this.lastAcceptedConcurrencyToken =
            safeLiveProv.kind === "tokenized" ? safeLiveProv.token : null;
        } else {
          this.cachedTokenProvenance = null;
          this.lastAcceptedConcurrencyToken = null;
          this.markForceRebaseResync();
        }
      } else {
        // R21/R22 [P2-3 & P2-4]: When live QueryCache is absent/evicted,
        // validate against the atomic `lastConfirmedSnapshotEntry` provenance
        // AND re-enforce `everTokenized` (NEVER emit unconditional PUT!).
        const detachedProv = this.sanitizeProvenanceForDispatch(
          this.lastConfirmedSnapshotEntry?.provenance ?? null,
        );
        if (detachedProv) {
          this.cachedTokenProvenance = detachedProv;
          this.lastAcceptedConcurrencyToken =
            detachedProv.kind === "tokenized" ? detachedProv.token : null;
        } else {
          this.cachedTokenProvenance = null;
          this.lastAcceptedConcurrencyToken = null;
          this.markForceRebaseResync();
        }
      }

      // R25/R26 [F4 & P2-6]: Any surviving queued deletion targeting a group
      // absent from normalized `knownGroupIds` (e.g. after uncertain creation
      // 504) MUST run an authoritative GET BEFORE issuing another PUT so
      // confirmed absence retires the tombstone instead of stranding it across
      // a 200 ACK! Normalize raw cache entries first so null elements never throw.
      if (this.groupDeleted.size > 0) {
        const currentForDeleteRaw =
          liveCacheForProv ?? this.lastConfirmedSnapshotEntry?.snapshot;
        const currentForDelete = currentForDeleteRaw
          ? normalizeOpsCanvasSnapshot(currentForDeleteRaw)
          : undefined;
        const currentKnownGroupIds = new Set<string>([
          ...(currentForDelete?.layout?.groups ?? []).map((g) => g.id),
          ...safeActiveZones(currentForDelete?.zones).map((z) => z.zoneId),
        ]);
        for (const groupId of this.groupDeleted.keys()) {
          if (!currentKnownGroupIds.has(groupId)) {
            this.markForceRebaseResync();
            break;
          }
        }
      }
    }

    this.lastCommittedResyncCacheRef = null;
    const needsResync =
      (!options?.skipInitialResync || this.hasPendingForceRebase()) &&
      this.hasPendingResync();
    if (!needsResync) {
      this.pendingPutFromConflictRebase = false;
    }
    return {
      didInitialResync: false,
      dispatchedViaBoundedEscape,
      fromConflictRebase,
      hadDeltasAtDrainStart,
      needsResync,
    };
  }

  /**
   * R34 [F1]: 100% synchronous final provenance seal, payload construction,
   * and `putInFlight = true` transition executed directly before calling
   * `ctx.client.api.PUT` with ZERO intervening `await`.
   */
  protected buildAndSealPutDispatchSync(
    ctx: PendingLayoutPutContext,
    options:
      | {
          readonly skipInitialResync?: boolean;
        }
      | undefined,
    phase: PrePutResyncPhaseResult,
  ): SealedPutDispatchResult {
    if (this.isWriteDispatchBlocked() || !this.lastPutContext) {
      return { kind: "abort" };
    }
    const {
      didInitialResync,
      dispatchedViaBoundedEscape,
      fromConflictRebase,
      hadDeltasAtDrainStart,
    } = phase;
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);

    // R20/R21/R22/R34 [P2-03, P2-3, P2-4 & F1]: Revalidate live Query (or
    // detached atomic entry) provenance SYNCHRONOUSLY right before sealing
    // the PUT, enforcing `everTokenized` with zero microtask gap!
    const liveCacheRaw =
      ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
    if (liveCacheRaw !== undefined) {
      const liveProv = this.sanitizeProvenanceForDispatch(
        readQuerySnapshotTokenProvenance(ctx.queryClient, this.tenantId)
          .provenance,
      );
      if (liveProv) {
        this.cachedTokenProvenance = liveProv;
        this.lastAcceptedConcurrencyToken =
          liveProv.kind === "tokenized" ? liveProv.token : null;
      } else {
        this.cachedTokenProvenance = null;
        this.lastAcceptedConcurrencyToken = null;
        const alreadyCommittedByOwnResync =
          didInitialResync && liveCacheRaw === this.lastCommittedResyncCacheRef;
        if (!options?.skipInitialResync && !alreadyCommittedByOwnResync) {
          return { kind: "needs_resync" };
        }
      }
    } else {
      const detachedProv = this.sanitizeProvenanceForDispatch(
        this.lastConfirmedSnapshotEntry?.provenance ?? null,
      );
      this.cachedTokenProvenance = detachedProv;
      this.lastAcceptedConcurrencyToken =
        detachedProv?.kind === "tokenized" ? detachedProv.token : null;
      if (
        detachedProv === null &&
        !options?.skipInitialResync &&
        !didInitialResync
      ) {
        return { kind: "needs_resync" };
      }
    }

    const rawCached = liveCacheRaw ?? this.lastConfirmedSnapshotEntry?.snapshot;
    if (!rawCached) {
      this.pendingPut = this.hasUnconfirmedLayoutDeltas();
      return { kind: "abort" };
    }
    const baseSnapshot = normalizeOpsCanvasSnapshot(rawCached);
    this.cachedTokenProvenance = this.sanitizeProvenanceForDispatch(
      this.cachedTokenProvenance,
    );
    this.lastAcceptedConcurrencyToken =
      this.cachedTokenProvenance?.kind === "tokenized"
        ? this.cachedTokenProvenance.token
        : null;
    this.lastConfirmedSnapshotEntry = {
      provenance: this.cachedTokenProvenance,
      snapshot: baseSnapshot,
    };
    if (liveCacheRaw) {
      this.reconcileWithRemoteSnapshot(liveCacheRaw, {
        allowClearResyncFailure: false,
      });
    }

    // R19/R20/R21/R22 [P2-1, P2-03, P2-4 & P2-5]: If even AFTER guarded
    // authoritative refresh we STILL lack confirmed live provenance, deliver
    // any latched conflict BEFORE exiting (NEVER erasing it via
    // clearLocalLayoutDeltas!) and surface OPS_CANVAS_PRECONDITION_UNRESOLVED!
    if (this.cachedTokenProvenance === null) {
      const savedCtx = this.lastPutContext;
      this.deliverUnreportedConflictIfPossible(ctx.onError);
      this.clearLocalLayoutDeltas();
      this.dispatchErrorToRecipient(
        { code: "OPS_CANVAS_PRECONDITION_UNRESOLVED" },
        ctx.onError,
      );
      this.finishTerminalWriteExit(savedCtx);
      return { kind: "abort" };
    }

    // R21/R24 [P2-7 & P2-1]: Before projecting/dispatching any queued group
    // deletion B, compare live authoritative remote group state against B's
    // strictly local-delta-advanced `baseGroup` (or reject conservatively if a
    // genuinely unknown tombstone `baseGroup === null` encounters a present
    // group!). If a remote writer edited ANY field, abort the destructive
    // delete BEFORE sending PUT B and surface OPS_CANVAS_LAYOUT_CONFLICT!
    if (this.groupDeleted.size > 0) {
      const liveGroupsById = new Map<string, OpsCanvasGroupGeometry>();
      for (const g of baseSnapshot.layout?.groups ?? []) {
        liveGroupsById.set(g.id, g);
      }
      for (const [groupId, tomb] of this.groupDeleted.entries()) {
        const remoteG = liveGroupsById.get(groupId);
        if (
          remoteG &&
          (!tomb.baseGroup ||
            !samePersistedGroupGeometry(remoteG, tomb.baseGroup))
        ) {
          this.groupDeleted.delete(groupId);
          this.conflictDetectedInEditGen = true;
          this.deleteConflictDetectedInEditGen = true;
          this.conflictObservedDuringDrain = true;
          this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
        }
      }
    }

    // R19/R20/R21/R22/R24 [P2-6, P2-07, P2-5 & P2-2]: Surface explicit
    // OPS_CANVAS_LAYOUT_CONFLICT ONCE via centralized delivery, and decouple
    // no-surviving-deltas abort gating from consumer notification consumption!
    const shouldReportConflict =
      this.unreportedConflictError !== null ||
      this.conflictDetectedInEditGen ||
      this.deleteConflictDetectedInEditGen ||
      this.conflictObservedDuringDrain;
    if (shouldReportConflict) {
      if (this.unreportedConflictError === null) {
        this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
      }
      this.deliverUnreportedConflictIfPossible(ctx.onError);
      this.conflictDetectedInEditGen = false;
      this.deleteConflictDetectedInEditGen = false;
      this.conflictObservedDuringDrain = false;
    }
    if (
      (fromConflictRebase || shouldReportConflict || hadDeltasAtDrainStart) &&
      !this.hasUnconfirmedLayoutDeltas()
    ) {
      const savedCtx = this.lastPutContext;
      this.clearLocalLayoutDeltas();
      this.finishTerminalWriteExit(savedCtx);
      return { kind: "abort" };
    }

    const projected = this.projectLayout(baseSnapshot, {
      fallbackLens: ctx.fallbackLens,
      fallbackViewport: ctx.fallbackViewport,
      forceInit: false,
      includeSpeculative: false,
      stageSize: ctx.stageSize,
    });

    const prepared = prepareLayoutUpdatePayload(
      projected.merged,
      projected.reconciledGroups,
      projected.effectiveViewport,
      projected.effectiveLens,
    );
    if (!prepared.ok) {
      const savedCtx = this.lastPutContext;
      this.deliverUnreportedConflictIfPossible(ctx.onError);
      this.clearLocalLayoutDeltas();
      this.dispatchErrorToRecipient(
        {
          code:
            prepared.reason === "payload_too_large"
              ? "OPS_CANVAS_PAYLOAD_TOO_LARGE"
              : "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED",
        },
        ctx.onError,
      );
      // R18 [P3-02]: Unified terminal cleanup clears rejected deltas so idle
      // eviction succeeds AND flushes trailing genuine + non-layout refreshes.
      this.finishTerminalWriteExit(savedCtx);
      return { kind: "abort" };
    }

    // R34 [F10]: When the user did NOT edit the viewport (`viewportDelta === null`)
    // and the server already holds a persisted viewport (e.g. `0.254032`),
    // preserve that untouched remote viewport precision instead of rounding it
    // down to 3 decimals on an unrelated node/group PUT.
    const untouchedRemoteViewport =
      !this.viewportDelta && baseSnapshot.layout?.viewport
        ? clampViewportLive(baseSnapshot.layout.viewport)
        : null;
    const payloadToSend: OpsCanvasLayoutUpdateRequest = untouchedRemoteViewport
      ? { ...prepared.payload, viewport: untouchedRemoteViewport }
      : prepared.payload;
    if (
      untouchedRemoteViewport &&
      new TextEncoder().encode(JSON.stringify(payloadToSend)).byteLength >=
        OPS_CANVAS_MAX_LAYOUT_PAYLOAD_BYTES
    ) {
      const savedCtx = this.lastPutContext;
      this.deliverUnreportedConflictIfPossible(ctx.onError);
      this.clearLocalLayoutDeltas();
      this.dispatchErrorToRecipient(
        { code: "OPS_CANVAS_PAYLOAD_TOO_LARGE" },
        ctx.onError,
      );
      this.finishTerminalWriteExit(savedCtx);
      return { kind: "abort" };
    }

    const flushedOpId = this.opSeq;
    const sentEditGen = this.editGeneration;
    const sentUnroundedViewport = clampViewportLive(
      projected.effectiveViewport,
    );

    // Snapshot per-field / per-axis trackers STRICTLY for fields that actually
    // have local deltas at or before `flushedOpId` (F01, F02, F14, R18 [P2-04]).
    this.clearInFlightTrackers();
    for (const [id, delta] of this.nodePos.entries()) {
      const sent = prepared.payload.nodes[id];
      if (!sent) continue;
      const tracker: InFlightPosTracker = {};
      if (delta.x && delta.x.opId <= flushedOpId) {
        tracker.x = {
          base: delta.x.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.x,
        };
      }
      if (delta.y && delta.y.opId <= flushedOpId) {
        tracker.y = {
          base: delta.y.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.y,
        };
      }
      if (tracker.x || tracker.y) {
        this.inFlightNodeTrackers.set(id, tracker);
      }
    }
    const payloadGroupById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of prepared.payload.groups ?? []) {
      payloadGroupById.set(g.id, g);
    }
    for (const [id, delta] of this.groupPos.entries()) {
      const sent = payloadGroupById.get(id);
      if (!sent) continue;
      const tracker: InFlightPosTracker = {};
      if (delta.x && delta.x.opId <= flushedOpId) {
        tracker.x = {
          base: delta.x.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.x,
        };
      }
      if (delta.y && delta.y.opId <= flushedOpId) {
        tracker.y = {
          base: delta.y.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.y,
        };
      }
      if (tracker.x || tracker.y) {
        this.inFlightGroupPosTrackers.set(id, tracker);
      }
    }
    for (const [id, delta] of this.groupSize.entries()) {
      const sent = payloadGroupById.get(id);
      if (!sent) continue;
      const tracker: InFlightSizeTracker = {};
      if (delta.width && delta.width.opId <= flushedOpId) {
        tracker.width = {
          base: delta.width.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.width,
        };
      }
      if (delta.height && delta.height.opId <= flushedOpId) {
        tracker.height = {
          base: delta.height.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.height,
        };
      }
      if (tracker.width || tracker.height) {
        this.inFlightGroupSizeTrackers.set(id, tracker);
      }
    }
    for (const [id, delta] of this.groupLabel.entries()) {
      const sent = payloadGroupById.get(id);
      if (delta.opId <= flushedOpId && sent) {
        this.inFlightGroupLabelTrackers.set(id, {
          base: delta.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.label,
        });
      }
    }
    // R19/R23 [P2-2 & F2]: Attach caller-known node/group IDs FIRST so
    // represented member removals match Go service.go:876-888 verbatim
    // (`!sentMemberSet.has(nodeId) && sentKnownNodeIds.has(nodeId)`).
    const knownNodeIds = [...projected.liveNodeIds];
    const knownGroupIds = [
      ...new Set([
        ...(baseSnapshot.layout?.groups ?? []).map((g) => g.id),
        ...projected.targetZones.map((z) => z.zoneId),
      ]),
    ];
    const knownGroupIdSet = new Set<string>(knownGroupIds);

    // R22/R23 [P2-2 & F2]: Freeze exact represented member additions & removals
    // strictly from outgoing `prepared.payload.groups` AND `knownNodeIds`!
    const sentGroupMemberAdditions = new Map<string, Set<string>>();
    const sentGroupMemberRemovals = new Map<string, Set<string>>();
    for (const [groupId, memberMap] of this.groupMembers.entries()) {
      const sentG = payloadGroupById.get(groupId);
      if (!sentG) continue;
      const sentMemberSet = new Set<string>(safeStringArray(sentG.nodeIds));
      const trackerMap = new Map<string, InFlightMemberTracker>();
      for (const [nodeId, entry] of memberMap.entries()) {
        if (entry.opId > flushedOpId) continue;
        const represented =
          (entry.action === "add" &&
            sentMemberSet.has(nodeId) &&
            projected.liveNodeIds.has(nodeId)) ||
          (entry.action === "remove" &&
            !sentMemberSet.has(nodeId) &&
            projected.liveNodeIds.has(nodeId));
        if (!represented) continue;
        if (entry.action === "add") {
          let addSet = sentGroupMemberAdditions.get(groupId);
          if (!addSet) {
            addSet = new Set<string>();
            sentGroupMemberAdditions.set(groupId, addSet);
          }
          addSet.add(nodeId);
        } else {
          let removeSet = sentGroupMemberRemovals.get(groupId);
          if (!removeSet) {
            removeSet = new Set<string>();
            sentGroupMemberRemovals.set(groupId, removeSet);
          }
          removeSet.add(nodeId);
        }
        trackerMap.set(nodeId, {
          action: entry.action,
          basePresent: entry.basePresent,
          echoSeen: false,
          remoteOverridden: false,
        });
      }
      if (trackerMap.size > 0) {
        this.inFlightGroupMemberTrackers.set(groupId, trackerMap);
      }
    }
    if (this.viewportDelta && this.viewportDelta.opId <= flushedOpId) {
      this.inFlightViewportTracker = {
        base: this.viewportDelta.base,
        echoSeen: false,
        remoteOverridden: false,
        sent: sentUnroundedViewport,
      };
      this.lastLocalPutViewportRaw = sentUnroundedViewport;
    }
    if (this.lensDelta && this.lensDelta.opId <= flushedOpId) {
      this.inFlightLensTracker = {
        base: this.lensDelta.base,
        echoSeen: false,
        remoteOverridden: false,
        sent: this.lensDelta.value,
      };
    }

    const baseGroupById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of baseSnapshot.layout?.groups ?? []) {
      baseGroupById.set(g.id, {
        ...g,
        nodeIds: [...safeStringArray(g.nodeIds)],
      });
    }
    const preDispatchGroupById = new Map<string, OpsCanvasGroupGeometry>();
    const sentCreatedGroupIds = new Set<string>();
    for (const [groupId, created] of this.groupCreated.entries()) {
      const sentG = payloadGroupById.get(groupId);
      if (created.opId <= flushedOpId && sentG) {
        const frozenSent: OpsCanvasGroupGeometry = {
          ...sentG,
          nodeIds: [...safeStringArray(sentG.nodeIds)],
        };
        const preDispatchGroup = baseGroupById.get(groupId);
        if (preDispatchGroup) {
          preDispatchGroupById.set(groupId, preDispatchGroup);
        }
        created.dispatchedOnce = true;
        created.lastDispatchedGroup = frozenSent;
        sentCreatedGroupIds.add(groupId);
        // R22/R24/R36 [P2-6, P2-1, R35-P2-1]: Seed in-flight tracker with
        // persisted `created.echoSeen`, frozen dispatched payload `sentGroup`,
        // and any pre-existing server group `preDispatchGroup` so stale
        // pre-commit echoes of `G_old` never spoof `G_new` echo/divergence!
        this.inFlightGroupCreateTrackers.set(groupId, {
          echoSeen: created.echoSeen,
          preDispatchGroup,
          remoteDeleted: false,
          remoteDiverged: false,
          sentGroup: frozenSent,
        });
        const createdNodeIds = safeStringArray(frozenSent.nodeIds);
        if (createdNodeIds.length > 0) {
          let trackerMap = this.inFlightGroupMemberTrackers.get(groupId);
          if (!trackerMap) {
            trackerMap = new Map();
            this.inFlightGroupMemberTrackers.set(groupId, trackerMap);
          }
          for (const nodeId of createdNodeIds) {
            if (!trackerMap.has(nodeId)) {
              trackerMap.set(nodeId, {
                action: "add",
                basePresent: false,
                echoSeen: false,
                remoteOverridden: false,
              });
            }
          }
        }
      }
    }
    const trackedNodeXIds = new Set<string>();
    const trackedNodeYIds = new Set<string>();
    for (const [id, t] of this.inFlightNodeTrackers.entries()) {
      if (t.x) trackedNodeXIds.add(id);
      if (t.y) trackedNodeYIds.add(id);
    }
    const trackedGroupXIds = new Set<string>();
    const trackedGroupYIds = new Set<string>();
    for (const [id, t] of this.inFlightGroupPosTrackers.entries()) {
      if (t.x) trackedGroupXIds.add(id);
      if (t.y) trackedGroupYIds.add(id);
    }
    const trackedGroupWIds = new Set<string>();
    const trackedGroupHIds = new Set<string>();
    for (const [id, t] of this.inFlightGroupSizeTrackers.entries()) {
      if (t.width) trackedGroupWIds.add(id);
      if (t.height) trackedGroupHIds.add(id);
    }
    const sentSerializedViewport = payloadToSend.viewport
      ? clampViewportLive(payloadToSend.viewport)
      : sentUnroundedViewport;
    const expectedGroupById = buildExpectedCommittedGroupById(
      payloadGroupById,
      baseSnapshot.layout?.groups,
      projected.liveNodeIds,
    );
    this.inFlightExpectedGroupById = new Map(expectedGroupById);
    const putMaterialization = {
      payloadGroupById,
      payloadNodes: payloadToSend.nodes ?? {},
      trackedGroupHIds,
      trackedGroupLabelIds: new Set<string>(
        this.inFlightGroupLabelTrackers.keys(),
      ),
      trackedGroupWIds,
      trackedGroupXIds,
      trackedGroupYIds,
      trackedNodeXIds,
      trackedNodeYIds,
      untrackedLensSent: this.inFlightLensTracker
        ? null
        : normalizeLens(payloadToSend.viewMode),
      untrackedViewportSerialized: this.inFlightViewportTracker
        ? null
        : sentSerializedViewport,
      untrackedViewportUnrounded: this.inFlightViewportTracker
        ? null
        : sentUnroundedViewport,
    };
    // R22 [P2-2]: Freeze effective deleted group IDs strictly as groups absent
    // from `payloadToSend.groups` AND explicitly present in `knownGroupIds`!
    const sentDeletedGroupIds = new Set<string>();
    for (const [groupId, tomb] of this.groupDeleted.entries()) {
      if (
        tomb.opId <= flushedOpId &&
        !payloadGroupById.has(groupId) &&
        knownGroupIdSet.has(groupId)
      ) {
        sentDeletedGroupIds.add(groupId);
      }
    }

    this.resetWriteDrainProgress();
    // R17 [P2-03]: Retain a post-write refresh gate whenever this PUT escaped
    // via bounded forward-progress (or while trailing resync demand is armed)
    // so ONLY a GET started strictly AFTER PUT settlement can satisfy it!
    this.activePutRequiresPostWriteRefresh =
      dispatchedViaBoundedEscape || this.hasPendingResync();
    const expectedConcurrencyToken =
      this.cachedTokenProvenance?.kind === "tokenized"
        ? this.cachedTokenProvenance.token
        : null;
    const putRequestBody = {
      ...payloadToSend,
      ...(expectedConcurrencyToken ? { expectedConcurrencyToken } : {}),
      knownGroupIds,
      knownNodeIds,
    } as OpsCanvasLayoutUpdateRequest;
    const acceptedAuthEpochAtPutStart =
      this.lastAcceptedAuthoritativeFetchEpoch;
    const writeEpochAtPutStart = this.writeEpoch;
    this.pendingUncertainPutContext = null;
    this.putInFlight = true;
    this.inFlightOpId = flushedOpId;
    this.pendingPut = false;

    if (ctx.queryClient.isFetching({ exact: true, queryKey }) > 0) {
      // R8-06: Cancelled non-layout status GETs schedule a non-blocking
      // post-write refresh instead of arming a blocking layout resync.
      this.markPendingNonLayoutRefresh();
    }
    void ctx.queryClient.cancelQueries({ exact: true, queryKey });

    return {
      dispatch: {
        acceptedAuthEpochAtPutStart,
        baseSnapshot,
        expectedGroupById,
        flushedOpId,
        payloadGroupById,
        payloadNodes: payloadToSend.nodes ?? {},
        payloadViewMode: normalizeLens(payloadToSend.viewMode),
        preDispatchGroupById,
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
      },
      kind: "ready",
    };
  }
}
