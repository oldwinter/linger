import type { QueryClient } from "@tanstack/react-query";

import {
  normalizeLens,
  safeIdString,
  safeStringArray,
} from "../ops-canvas-model";
import type {
  OpsCanvasActionError,
  OpsCanvasGroupGeometry,
  OpsCanvasLayout,
  OpsCanvasLens,
  OpsCanvasSnapshotResponse,
  OpsCanvasStageSize,
  OpsCanvasViewport,
} from "../ops-canvas-types";
import { clampViewportLive } from "../ops-canvas-viewport";
import type { OpsCanvasZoneMemberRef } from "../ops-canvas-zone-model";

import { SyncStoreFetchEpochs } from "./fetch-resync-epochs";
import { makeMemberKey, normalizeOpsCanvasSnapshot } from "./layout-math";
import {
  isTenantEverTokenized,
  markQueryEverTokenized,
  markTenantEverTokenized,
  pendingUndeliveredConflictByQuery,
} from "./provenance-registry";
import {
  type CachedSnapshotTokenProvenance,
  type OpsCanvasErrorHandler,
  type PendingLayoutPutContext,
  type PendingPlacementTarget,
  type StagedOrdinaryGroupOp,
  opsCanvasSnapshotQueryKey,
} from "./types";

export abstract class SyncStoreLifecycle extends SyncStoreFetchEpochs {
  protected abstract drainLayoutPutQueue(options?: {
    readonly skipInitialResync?: boolean;
  }): Promise<void>;
  protected abstract drainStandaloneResync(
    ctx: PendingLayoutPutContext,
  ): Promise<void>;

  protected hasUnconfirmedLayoutDeltas(): boolean {
    return (
      this.nodePos.size > 0 ||
      this.groupPos.size > 0 ||
      this.groupSize.size > 0 ||
      this.groupLabel.size > 0 ||
      this.groupMembers.size > 0 ||
      this.groupCreated.size > 0 ||
      this.groupDeleted.size > 0 ||
      this.viewportDelta !== null ||
      this.lensDelta !== null
    );
  }

  /**
   * R24 [P3-4]: True when any unconfirmed local layout delta was recorded
   * strictly AFTER the currently in-flight PUT's `inFlightOpId` (or any delta
   * exists when idle). Distinguishes in-flight PUT `X`'s own deltas from truly
   * queued follow-up work when cancelling an unsent create+delete pair.
   */
  protected hasQueuedLayoutDeltasAfterOpId(minOpId: number): boolean {
    for (const d of this.nodePos.values()) {
      if (d.opId > minOpId) return true;
    }
    for (const d of this.groupPos.values()) {
      if (d.opId > minOpId) return true;
    }
    for (const d of this.groupSize.values()) {
      if (d.opId > minOpId) return true;
    }
    for (const d of this.groupLabel.values()) {
      if (d.opId > minOpId) return true;
    }
    for (const memberMap of this.groupMembers.values()) {
      for (const entry of memberMap.values()) {
        if (entry.opId > minOpId) return true;
      }
    }
    for (const d of this.groupCreated.values()) {
      if (d.opId > minOpId) return true;
    }
    for (const t of this.groupDeleted.values()) {
      if (t.opId > minOpId) return true;
    }
    if (this.viewportDelta && this.viewportDelta.opId > minOpId) return true;
    if (this.lensDelta && this.lensDelta.opId > minOpId) return true;
    return false;
  }

  protected hasQueuedLayoutDeltasAfterInFlight(): boolean {
    if (!this.putInFlight) {
      return this.hasUnconfirmedLayoutDeltas();
    }
    return this.hasQueuedLayoutDeltasAfterOpId(this.inFlightOpId);
  }

  protected hasAnyActiveMembershipTransition(): boolean {
    for (const state of this.memberTransitions.values()) {
      if (
        state.running ||
        state.suspendedWaitingForSnapshot ||
        state.stagedPlacement !== null ||
        state.desiredByZone.size > 0
      ) {
        return true;
      }
    }
    return false;
  }

  protected isCompletelyIdle(): boolean {
    return (
      this.listeners.size === 0 &&
      this.errorConsumers.length === 0 &&
      this.activeAuthoritativeFetchEpochs.size === 0 &&
      !this.putInFlight &&
      !this.settlingPut &&
      !this.resyncInFlight &&
      !this.resyncBlockedByFailure &&
      !this.pendingPut &&
      !this.hasPendingResync() &&
      !this.hasPendingNonLayoutRefresh() &&
      this.statusRefreshRetryTimer === null &&
      !this.hasUnconfirmedLayoutDeltas() &&
      !this.hasAnyActiveMembershipTransition() &&
      this.suspendedFallbackPromotions.length === 0 &&
      this.optimisticLifecycleHiddenZones.size === 0
    );
  }

  /**
   * F04: Deferred idle eviction prevents React 19 `<StrictMode>` synchronous
   * mount -> cleanup -> remount from deleting the active store and splitting
   * view/query/inspector state across two store instances.
   */
  protected scheduleIdleEvictionIfIdle(): void {
    if (!this.isCompletelyIdle()) return;
    if (this.evictTimer !== null) return;
    this.evictTimer = setTimeout(() => {
      this.evictTimer = null;
      if (!this.isCompletelyIdle()) return;
      this.clearStatusRefreshRetryTimer();
      this.failureRecoveryFollowUpWriteEpoch = -1;
      this.lastWriteEpochSupersededFetchEpoch = 0;
      this.unsubscribeQueryCache?.();
      this.unsubscribeQueryCache = null;
      this.lastPutContext = null;
      this.lastConfirmedSnapshotEntry = null;
      this.detachedProvenanceInvalidatedByExternalWrite = false;
      this.lastAcceptedAuthoritativeEntry = null;
      this.lastAcceptedConcurrencyToken = null;
      this.cachedTokenProvenance = null;
      this.lastCommittedResyncCacheRef = null;
      this.pendingAuthoritativeProvenanceCommit = null;
      this.conflictAttemptsForEditGen = 0;
      this.pendingPutFromConflictRebase = false;
      this.conflictDetectedInEditGen = false;
      this.deleteConflictDetectedInEditGen = false;
      this.conflictObservedDuringDrain = false;
      // R24 [P2-6]: Stash any undelivered conflict on the live TanStack Query
      // object before tearing down the idle store so a replacement view
      // mounting after the unmount->remount gap still receives it ONCE while
      // keeping 0 active stores and 0 QueryCache listeners while idle!
      if (this.unreportedConflictError !== null) {
        const cachedQuery = this.queryClient.getQueryCache().find({
          exact: true,
          queryKey: opsCanvasSnapshotQueryKey(this.tenantId),
        });
        if (cachedQuery) {
          pendingUndeliveredConflictByQuery.set(
            cachedQuery,
            this.unreportedConflictError,
          );
        }
      }
      this.unreportedConflictError = null;
      this.pendingUncertainPutContext = null;
      this.activePutRequiresPostWriteRefresh = false;
      this.resetWriteDrainProgress();
      this.lastObservedRawSnapshot = null;
      this.hasHydratedConfirmed = false;
      this.confirmedServerNodes.clear();
      this.confirmedServerGroups.clear();
      this.confirmedViewport = null;
      this.confirmedLens = null;
      this.nodeGen.clear();
      this.manuallyMovedNodeIds.clear();
      this.nodeIdToMemberKey.clear();
      this.onIdleEvict?.();
    }, 0);
  }

  advanceWriteEpoch(
    confirmedLayout?: OpsCanvasSnapshotResponse["layout"],
    nextConcurrencyToken?: string | null,
  ): number {
    this.writeEpoch += 1;
    this.pendingUncertainPutContext = null;
    // R17 [P2-02]: Any write-epoch advance immediately invalidates any prior
    // write-drain unchanged-GET streak.
    this.resetWriteDrainProgress();
    if (confirmedLayout) {
      this.lastConfirmedLayout = confirmedLayout;
    }
    if (nextConcurrencyToken !== undefined) {
      this.lastAcceptedConcurrencyToken = nextConcurrencyToken;
      if (nextConcurrencyToken) {
        this.cachedTokenProvenance = {
          kind: "tokenized",
          token: nextConcurrencyToken,
        };
      } else if (this.cachedTokenProvenance?.kind === "tokenized") {
        // Tokenized server omitted post-save ETag -> mark provenance missing
        // so the next PUT runs a guarded refresh instead of unconditional save!
        this.cachedTokenProvenance = null;
      }
    }
    return this.writeEpoch;
  }

  /**
   * R20/R22 [P2-04 & P2-4]: Records that this tenant/Query has observed a
   * strong server ETag capability, immediately invalidating ANY stale
   * `"tokenless"` provenance on the store, live Query, detached
   * `lastConfirmedSnapshotEntry`, and pending authoritative commit!
   */
  recordObservedStrongTokenCapability(options?: {
    readonly fromStrongGet?: boolean;
  }): void {
    const wasTokenized = isTenantEverTokenized(this.queryClient, this.tenantId);
    // R35 [R34-P2-3]: Remain resilient regardless of caller ordering between
    // `markTenantEverTokenized` and `recordObservedStrongTokenCapability`
    // (0 new boolean flags): if the store itself still holds tokenless state
    // or a tokenless resync cache ref, clear it and arm force-rebase ONCE.
    const hadTokenlessOrUntokenizedState =
      !wasTokenized ||
      this.cachedTokenProvenance?.kind === "tokenless" ||
      this.lastConfirmedSnapshotEntry?.provenance?.kind === "tokenless" ||
      this.lastAcceptedAuthoritativeEntry?.provenance?.kind === "tokenless" ||
      this.lastCommittedResyncCacheRef !== null;
    markTenantEverTokenized(this.queryClient, this.tenantId);
    markQueryEverTokenized(this.queryClient, this.tenantId);
    if (!options?.fromStrongGet && hadTokenlessOrUntokenizedState) {
      this.lastCommittedResyncCacheRef = null;
      if (
        (this.resyncInFlight || this.activeAuthoritativeFetchEpochs.size > 0) &&
        !this.hasPendingForceRebase()
      ) {
        this.markForceRebaseResync();
      }
    }
    if (this.cachedTokenProvenance?.kind === "tokenless") {
      this.cachedTokenProvenance = null;
      this.lastAcceptedConcurrencyToken = null;
    }
    if (this.lastConfirmedSnapshotEntry?.provenance?.kind === "tokenless") {
      this.lastConfirmedSnapshotEntry = {
        provenance: null,
        snapshot: this.lastConfirmedSnapshotEntry.snapshot,
      };
    }
    if (
      this.pendingAuthoritativeProvenanceCommit?.provenance?.kind ===
      "tokenless"
    ) {
      this.pendingAuthoritativeProvenanceCommit = null;
    }
  }

  /**
   * R22 [P2-4]: Defense-in-depth at dispatch — never allow `"tokenless"`
   * provenance once `(queryClient, tenantId)` has observed strong ETag capability.
   */
  protected sanitizeProvenanceForDispatch(
    prov: CachedSnapshotTokenProvenance | null,
  ): CachedSnapshotTokenProvenance | null {
    if (
      prov?.kind === "tokenless" &&
      isTenantEverTokenized(this.queryClient, this.tenantId)
    ) {
      return null;
    }
    return prov;
  }

  /**
   * R23 [F5]: Read-only inspection of whether an external non-authoritative
   * cache write has invalidated provenance since the last authoritative GET.
   */
  isProvenanceInvalidatedByExternalWrite(): boolean {
    return this.detachedProvenanceInvalidatedByExternalWrite;
  }

  /**
   * R23 [F5]: Explicitly clears cached token provenance when an external
   * mutation hook observes external/topological replacement so subsequent
   * writes MUST run a guarded authoritative GET before saving.
   */
  invalidateTokenProvenance(): void {
    this.cachedTokenProvenance = null;
    this.lastAcceptedConcurrencyToken = null;
    this.pendingUncertainPutContext = null;
    this.detachedProvenanceInvalidatedByExternalWrite = true;
    this.lastAcceptedAuthoritativeEntry = null;
    if (this.lastConfirmedSnapshotEntry) {
      this.lastConfirmedSnapshotEntry = {
        provenance: null,
        snapshot: this.lastConfirmedSnapshotEntry.snapshot,
      };
    }
  }

  /**
   * R24 [P2-3]: Executes a public `useSaveOpsCanvasLayout` cache update inside
   * the store's internal write guard so consecutive valid hook saves do NOT
   * self-trigger external-write invalidation on a subscribed store.
   */
  commitPublicHookCacheUpdate(
    queryClient: QueryClient,
    updater: (
      current: OpsCanvasSnapshotResponse | undefined,
    ) => OpsCanvasSnapshotResponse | undefined,
  ): OpsCanvasSnapshotResponse | undefined {
    return this.setCacheInternally(queryClient, updater);
  }

  /**
   * R24/R25 [P2-3, F1 & F2]: Atomically applies a public `useSaveOpsCanvasLayout`
   * ACK's confirmed layout, writeEpoch, and provenance onto the subscribed store.
   * Reconciles surviving local deltas against the committed hook snapshot BEFORE
   * replacing confirmed baselines (rejecting superseded store fields while
   * preserving unrelated edits), expects final Query provenance to already be
   * bound, and notifies subscribers LAST.
   */
  applyPublicHookAckState(
    layout: OpsCanvasLayout,
    ackProvenance: CachedSnapshotTokenProvenance | null,
    canBindAckProvenance: boolean,
    nextCached: OpsCanvasSnapshotResponse | undefined,
  ): void {
    const prevAuthoritativeEntry = this.lastAcceptedAuthoritativeEntry;
    this.advanceWriteEpoch(layout);
    if (canBindAckProvenance) {
      this.cachedTokenProvenance = ackProvenance;
      this.lastAcceptedConcurrencyToken =
        ackProvenance?.kind === "tokenized" ? ackProvenance.token : null;
      this.detachedProvenanceInvalidatedByExternalWrite = false;
    } else {
      this.invalidateTokenProvenance();
    }
    // R27 [P2-2]: Reconcile held frames for optimistically hidden zones
    // directly from the complete server-committed `layout.groups` WITHOUT
    // touching zone lifecycle (`held.zone` / `held.authoritativelyDeleted`),
    // so an explicitly removed frame transitions to ABSENT and cannot be
    // resurrected by an intervening store PUT while rollback still restores Z!
    if (this.optimisticLifecycleHiddenZones.size > 0) {
      const committedGroupsById = new Map<string, OpsCanvasGroupGeometry>();
      for (const g of Array.isArray(layout?.groups) ? layout.groups : []) {
        if (g && typeof g === "object" && safeIdString(g.id)) {
          committedGroupsById.set(safeIdString(g.id), {
            ...g,
            id: safeIdString(g.id),
            label: typeof g.label === "string" ? g.label : "",
            nodeIds: safeStringArray(g.nodeIds),
          });
        }
      }
      for (const [
        zoneId,
        held,
      ] of this.optimisticLifecycleHiddenZones.entries()) {
        if (held.authoritativelyDeleted) continue;
        const committedGroup = committedGroupsById.get(zoneId);
        if (committedGroup) {
          held.frame = { kind: "present", value: committedGroup };
        } else {
          held.frame = { kind: "absent" };
        }
      }
    }
    if (nextCached) {
      const reconcileSnapshot: OpsCanvasSnapshotResponse =
        canBindAckProvenance || !prevAuthoritativeEntry
          ? nextCached
          : { ...prevAuthoritativeEntry.snapshot, layout };
      this.lastObservedRawSnapshot = null;
      // R26 [P2-2]: Public layout ACK is authoritative strictly for persisted
      // layout fields — NEVER for snapshot topology (`observeZones: false`,
      // `skipTopologyAbsencePruning: true`) so an optimistically archived zone
      // hidden in the cache is never falsely marked `authoritativelyDeleted`!
      this.reconcileWithRemoteSnapshot(reconcileSnapshot, {
        allowClearResyncFailure: false,
        authoritativeFullSnapshot: true,
        observeZones: false,
        skipTopologyAbsencePruning: true,
        snapshotProvenance: canBindAckProvenance ? ackProvenance : null,
      });
      this.lastObservedRawSnapshot = nextCached;
      if (canBindAckProvenance && this.lastConfirmedSnapshotEntry) {
        this.lastConfirmedSnapshotEntry = {
          provenance: ackProvenance,
          snapshot: normalizeOpsCanvasSnapshot(nextCached),
        };
      }
    } else {
      const normalizedNodes =
        layout?.nodes && typeof layout.nodes === "object" ? layout.nodes : {};
      const normalizedGroups = Array.isArray(layout?.groups)
        ? layout.groups
        : [];
      const groupMap = new Map<string, OpsCanvasGroupGeometry>();
      for (const g of normalizedGroups) {
        if (g && typeof g === "object" && safeIdString(g.id)) {
          groupMap.set(safeIdString(g.id), {
            ...g,
            id: safeIdString(g.id),
            label: typeof g.label === "string" ? g.label : "",
            nodeIds: safeStringArray(g.nodeIds),
          });
        }
      }
      this.confirmedServerNodes = new Map(Object.entries(normalizedNodes));
      this.confirmedServerGroups = groupMap;
      if (layout?.viewport) {
        this.confirmedViewport = clampViewportLive(layout.viewport);
      }
      if (layout?.viewMode) {
        this.confirmedLens = normalizeLens(layout.viewMode);
      }
      this.hasHydratedConfirmed = true;
    }
    if (!this.hasUnconfirmedLayoutDeltas()) {
      this.pendingPut = false;
      this.pendingPutFromConflictRebase = false;
      if (
        !this.putInFlight &&
        !this.resyncInFlight &&
        !this.settlingPut &&
        this.unreportedConflictError !== null &&
        this.errorConsumers.length > 0
      ) {
        this.deliverUnreportedConflictIfPossible();
      }
    }
    this.notify();
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  /**
   * R23/R24 [F8 & P2-5 & P2-6]: Registers an active tenant-scoped error
   * consumer. Delivers any latched or Query-stashed undelivered conflict
   * immediately when no PUT/resync/settlement is active, and checks idle
   * eviction when unregistered.
   */
  registerErrorConsumer(consumer: OpsCanvasErrorHandler): () => void {
    this.cancelPendingEviction();
    this.errorConsumers.push(consumer);
    if (!this.putInFlight && !this.resyncInFlight && !this.settlingPut) {
      this.deliverUnreportedConflictIfPossible();
    }
    return () => {
      const idx = this.errorConsumers.lastIndexOf(consumer);
      if (idx >= 0) {
        this.errorConsumers.splice(idx, 1);
      }
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
    };
  }

  /**
   * R23 [F8]: Routes an error to the first active recipient that accepts it
   * (returning `true` or `void`, NOT `false`):
   * 1. Actively registered tenant-scoped error consumers (newest-first).
   * 2. Most recent `lastPutContext?.onError` (when distinct from `preferredHandler`).
   * 3. Originating `preferredHandler`.
   */
  protected dispatchErrorToRecipient(
    err: OpsCanvasActionError,
    preferredHandler?: OpsCanvasErrorHandler,
  ): boolean {
    for (let i = this.errorConsumers.length - 1; i >= 0; i -= 1) {
      const consumer = this.errorConsumers[i];
      if (consumer && consumer(err) !== false) {
        return true;
      }
    }
    const latestHandler = this.lastPutContext?.onError;
    if (latestHandler && latestHandler !== preferredHandler) {
      if (latestHandler(err) !== false) {
        return true;
      }
    }
    if (preferredHandler) {
      if (preferredHandler(err) !== false) {
        return true;
      }
    }
    return false;
  }

  /**
   * R22/R23/R24 [P2-5, F8 & P2-6]: Centralized conflict delivery — consumes
   * `unreportedConflictError` (or a Query-stashed conflict from a prior gap
   * eviction) ONLY when an active recipient accepts delivery (never when an
   * unmounted callback returns `false` or no handler exists!).
   */
  protected deliverUnreportedConflictIfPossible(
    handler?: OpsCanvasErrorHandler,
  ): boolean {
    const cachedQuery = this.queryClient.getQueryCache().find({
      exact: true,
      queryKey: opsCanvasSnapshotQueryKey(this.tenantId),
    });
    const stashed =
      this.unreportedConflictError === null && cachedQuery
        ? pendingUndeliveredConflictByQuery.get(cachedQuery)
        : undefined;
    const err = this.unreportedConflictError ?? stashed ?? null;
    if (err === null) return false;
    if (!this.dispatchErrorToRecipient(err, handler)) {
      return false;
    }
    this.unreportedConflictError = null;
    if (cachedQuery) {
      pendingUndeliveredConflictByQuery.delete(cachedQuery);
    }
    this.conflictDetectedInEditGen = false;
    this.deleteConflictDetectedInEditGen = false;
    return true;
  }

  bumpNodeGen(nodeId: string): number {
    const next = (this.nodeGen.get(nodeId) ?? 0) + 1;
    this.nodeGen.set(nodeId, next);
    return next;
  }

  getNodeGen(nodeId: string): number {
    return this.nodeGen.get(nodeId) ?? 0;
  }

  hasActiveMembershipTransitionForNode(
    nodeId: string,
    member?: OpsCanvasZoneMemberRef | null,
  ): boolean {
    const memberKey =
      (member ? makeMemberKey(member) : undefined) ??
      this.nodeIdToMemberKey.get(nodeId) ??
      nodeId;
    const state = this.memberTransitions.get(memberKey);
    return Boolean(
      state && (state.running || state.suspendedWaitingForSnapshot),
    );
  }

  /**
   * R4-08 & F08: Updates ONLY the speculative placement (and staged ordinary-group
   * ops) for a node whose zone membership transition is still in flight.
   */
  updateSpeculativePlacement(
    nodeId: string,
    update: {
      readonly nodeGen: number;
      readonly x: number;
      readonly y: number;
      readonly member?: OpsCanvasZoneMemberRef | null;
      readonly ordinaryGroupOps?: readonly StagedOrdinaryGroupOp[];
      readonly fallbackLens?: OpsCanvasLens;
      readonly fallbackViewport?: OpsCanvasViewport;
      readonly stageSize?: OpsCanvasStageSize;
      readonly onNotice?: (counts: {
        readonly mounted: number;
        readonly revoked: number;
      }) => void;
      readonly onError?: OpsCanvasErrorHandler;
    },
  ): boolean {
    const memberKey =
      (update.member ? makeMemberKey(update.member) : undefined) ??
      this.nodeIdToMemberKey.get(nodeId) ??
      nodeId;
    const state = this.memberTransitions.get(memberKey);
    if (!state || (!state.running && !state.suspendedWaitingForSnapshot)) {
      return false;
    }
    this.nodeIdToMemberKey.set(nodeId, memberKey);

    const prev = state.stagedPlacement;
    const nextPlacement: PendingPlacementTarget = {
      fallbackLens: update.fallbackLens ?? prev?.fallbackLens ?? "topology",
      fallbackViewport: update.fallbackViewport ??
        prev?.fallbackViewport ?? { x: 0, y: 0, zoom: 1 },
      nodeGen: update.nodeGen,
      nodeId,
      onError: update.onError ?? prev?.onError,
      onNotice: update.onNotice ?? prev?.onNotice,
      ordinaryGroupOps: update.ordinaryGroupOps ?? prev?.ordinaryGroupOps ?? [],
      stageSize: update.stageSize ??
        prev?.stageSize ?? { height: 760, width: 1200 },
      x: update.x,
      y: update.y,
    };
    state.stagedPlacement = nextPlacement;
    for (const [zoneId, desired] of state.desiredByZone.entries()) {
      if (desired === "present") {
        state.lastEnteredPlacementsByZone.set(zoneId, nextPlacement);
      }
    }
    if (update.onError) {
      state.latestOnError = update.onError;
    }
    this.notify();
    return true;
  }

  isGroupLocallyCreated(groupId: string): boolean {
    return this.groupCreated.has(groupId) && !this.groupDeleted.has(groupId);
  }
}
