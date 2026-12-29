import { normalizeLens } from "../ops-canvas-model";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasProjectZone,
  OpsCanvasSnapshotResponse,
  OpsCanvasViewport,
} from "../ops-canvas-types";
import {
  clampViewportLive,
  isExactSerializedViewportEcho,
} from "../ops-canvas-viewport";
import { safeActiveZones } from "../ops-canvas-zone-model";

import { SyncStoreDeltaMutations } from "./delta-mutations";
import {
  computeRawCanvasPersistenceSignature,
  isMemberInZone,
  normalizeOpsCanvasSnapshot,
  samePos,
  sameSize,
  sameViewport,
} from "./layout-math";
import {
  bindQuerySnapshotTokenProvenance,
  clearQueryAbandonedRefresh,
  isTenantEverTokenized,
  markTenantEverTokenized,
  querySnapshotTokenRecords,
  readQuerySnapshotTokenProvenance,
} from "./provenance-registry";
import {
  type CachedSnapshotTokenProvenance,
  type ParsedOpsCanvasETag,
  type PutPayloadMaterialization,
  type UncertainDispatchedMemberOp,
  isValidStrongOpsCanvasToken,
  opsCanvasSnapshotQueryKey,
} from "./types";

export abstract class SyncStoreSnapshotIngest extends SyncStoreDeltaMutations {
  protected abstract advanceMaterializedBaselinesFromAuthoritativeReplay(
    replayLayout: OpsCanvasSnapshotResponse["layout"] | undefined,
    mat: PutPayloadMaterialization,
    dispatchedMembers?: readonly UncertainDispatchedMemberOp[],
    payloadGroupById?: ReadonlyMap<string, OpsCanvasGroupGeometry>,
  ): void;
  protected resolveEchoedViewportPrecision(
    incoming: OpsCanvasViewport | null | undefined,
  ): OpsCanvasViewport | null {
    if (!incoming) return null;
    const clamped = clampViewportLive(incoming);
    if (
      this.lastLocalPutViewportRaw &&
      isExactSerializedViewportEcho(this.lastLocalPutViewportRaw, clamped)
    ) {
      return this.lastLocalPutViewportRaw;
    }
    // F14: Distinct remote viewport (even within 0.0001 like 0.253955 vs 0.254)
    // is NOT an exact serialized echo -> adopt remote verbatim!
    if (
      this.lastLocalPutViewportRaw &&
      !sameViewport(this.lastLocalPutViewportRaw, clamped)
    ) {
      this.lastLocalPutViewportRaw = null;
    }
    return clamped;
  }

  /**
   * Seeds initial confirmed server baselines once if the view mounted against a
   * pre-populated cache snapshot before the store existed. Never triggers
   * remote-event reconciliation or clears failed-resync guards (R7-04).
   */
  hydrateIfUnseeded(snapshot: OpsCanvasSnapshotResponse): void {
    if (this.hasHydratedConfirmed) return;
    const normalized = normalizeOpsCanvasSnapshot(snapshot);
    const remoteNodes = normalized.layout?.nodes ?? {};
    const remoteGroups = Array.isArray(normalized.layout?.groups)
      ? normalized.layout.groups
      : [];
    const remoteGroupById = new Map<string, OpsCanvasGroupGeometry>();
    for (const group of remoteGroups) {
      remoteGroupById.set(group.id, group);
    }
    const remoteVp = this.resolveEchoedViewportPrecision(
      normalized.layout?.viewport,
    );
    const remoteLens = normalized.layout?.viewMode
      ? normalizeLens(normalized.layout.viewMode)
      : null;
    this.confirmedServerNodes = new Map(Object.entries(remoteNodes));
    this.confirmedServerGroups = remoteGroupById;
    if (remoteVp) this.confirmedViewport = remoteVp;
    if (remoteLens) this.confirmedLens = remoteLens;
    if (normalized.layout) {
      this.lastConfirmedLayout =
        remoteVp && remoteVp !== normalized.layout.viewport
          ? { ...normalized.layout, viewport: remoteVp }
          : normalized.layout;
    }
    this.lastObservedRawSnapshot = snapshot;
    this.hasHydratedConfirmed = true;
  }

  /**
   * Pillar 1 (R8-01, R8-02, R8-03, R8-04) & R9-01: Explicit full-snapshot GET
   * ingestion keyed by monotonic integer `fetchEpoch` (100% immune to TanStack
   * Query `structuralSharing` object reallocation, partial `setQueryData`
   * mutations, and out-of-order overlapping GET completions).
   */
  protected ingestAuthoritativeSnapshotWithStatus(
    raw: OpsCanvasSnapshotResponse,
    tokens: { readonly fetchEpoch: number; readonly writeEpoch: number },
    options?: {
      readonly concurrencyToken?: string | null;
      readonly etagState?: ParsedOpsCanvasETag;
      readonly bindExistingRawCacheRef?: boolean;
    },
  ): {
    readonly snapshot: OpsCanvasSnapshotResponse;
    readonly superseded: boolean;
  } {
    const normalized = normalizeOpsCanvasSnapshot(raw);
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);

    // R19/R23 [P2-1, P2-4 & F6]: Parse ETag state FIRST and permanently record
    // strong-token capability on EVERY successful, non-aborted GET response
    // BEFORE stale fetchEpoch suppression returns "superseded" (while still
    // rejecting stale body / token binding)!
    const parsedETag: ParsedOpsCanvasETag =
      options?.etagState ??
      (options?.concurrencyToken !== undefined
        ? options.concurrencyToken &&
          isValidStrongOpsCanvasToken(options.concurrencyToken)
          ? { kind: "strong", token: options.concurrencyToken }
          : options.concurrencyToken
            ? { kind: "invalid", raw: options.concurrencyToken }
            : { kind: "absent" }
        : { kind: "absent" });
    if (parsedETag.kind === "strong") {
      this.recordObservedStrongTokenCapability();
    }

    // R9-01 & R11-01: Enforce monotonic fetchEpoch acceptance so an older
    // overlapping or cancelled pre-remount GET (e.g. GET #1 returning 440) can
    // NEVER overwrite newer authoritative state or settle a newer replacement
    // GET's write lock!
    if (
      tokens.fetchEpoch < this.lastAcceptedAuthoritativeFetchEpoch ||
      tokens.fetchEpoch < this.latestActiveFetchEpoch ||
      tokens.fetchEpoch < this.minRemountFetchEpoch
    ) {
      const liveCached =
        this.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
      return {
        snapshot:
          liveCached ??
          this.lastAcceptedAuthoritativeEntry?.snapshot ??
          this.lastConfirmedSnapshotEntry?.snapshot ??
          normalized,
        superseded: true,
      };
    }

    this.lastAcceptedAuthoritativeFetchEpoch = tokens.fetchEpoch;
    const isFreshForResync = tokens.fetchEpoch >= this.requiredResyncFetchEpoch;
    const isFreshAfterEviction = tokens.fetchEpoch >= this.evictionFetchEpoch;

    // R8-04 & R9-02: ONLY a genuine authoritative full-snapshot GET started
    // after eviction may clear cacheEvictedAwaitingAuthoritativeGet.
    if (this.cacheEvictedAwaitingAuthoritativeGet && isFreshAfterEviction) {
      this.cacheEvictedAwaitingAuthoritativeGet = false;
      this.pendingResumeAfterAuthoritativeCommit = true;
    }

    if (tokens.writeEpoch < this.writeEpoch && this.lastConfirmedLayout) {
      this.lastWriteEpochSupersededFetchEpoch = Math.max(
        this.lastWriteEpochSupersededFetchEpoch,
        tokens.fetchEpoch,
      );
      const preservedLayoutSnapshot: OpsCanvasSnapshotResponse = {
        ...normalized,
        layout: this.lastConfirmedLayout,
      };
      this.lastAcceptedAuthoritativeEntry = {
        fetchEpoch: tokens.fetchEpoch,
        provenance: null,
        snapshot: preservedLayoutSnapshot,
        writeEpoch: tokens.writeEpoch,
      };
      // R7-07, R8-03 & R17 [P2-02]: Even when an older GET's layout is
      // superseded by a newer writeEpoch, a complete server snapshot omitting
      // a zone still proves authoritative server deletion — while NEVER
      // updating the current writeEpoch's streak, concurrency token, or
      // post-write/transport resync gates!
      this.observeAuthoritativeZoneState(
        safeActiveZones(normalized.zones),
        new Map(),
        { authoritativeFullSnapshot: true, observeFrameRemovals: false },
      );
      if (
        this.resyncBlockedByFailure &&
        this.listeners.size > 0 &&
        (this.hasUnconfirmedLayoutDeltas() ||
          this.pendingPut ||
          this.hasPendingResync()) &&
        !this.putInFlight &&
        !this.resyncInFlight
      ) {
        this.scheduleSupersededFailureRecoveryRefresh();
      }
      return { snapshot: preservedLayoutSnapshot, superseded: false };
    }

    const preciseVp = this.resolveEchoedViewportPrecision(
      normalized.layout?.viewport,
    );
    const withPreciseVp: OpsCanvasSnapshotResponse =
      preciseVp && preciseVp !== normalized.layout?.viewport
        ? {
            ...normalized,
            layout: {
              ...normalized.layout,
              viewport: preciseVp,
            },
          }
        : normalized;

    this.detachedProvenanceInvalidatedByExternalWrite = false;
    // R19 [P2-1 & P2-4]: Strictly distinguish strong ETag vs weak/invalid ETag
    // vs absent ETag, and NEVER downgrade a previously tokenized tenant/Query
    // to `"tokenless"` when a subsequent GET omits ETag!
    const existingQuery = this.queryClient
      .getQueryCache()
      .find({ exact: true, queryKey });
    const alreadyTokenized =
      isTenantEverTokenized(this.queryClient, this.tenantId) ||
      this.cachedTokenProvenance?.kind === "tokenized" ||
      Boolean(
        existingQuery &&
        querySnapshotTokenRecords.get(existingQuery)?.everTokenized,
      );
    let nextProvenance: CachedSnapshotTokenProvenance | null;
    if (parsedETag.kind === "strong") {
      markTenantEverTokenized(this.queryClient, this.tenantId);
      nextProvenance = { kind: "tokenized", token: parsedETag.token };
    } else if (parsedETag.kind === "absent" && !alreadyTokenized) {
      nextProvenance = { kind: "tokenless" };
    } else {
      // Weak/invalid validator OR unexpectedly missing ETag on a tokenized
      // server -> provenance is UNKNOWN (null), never promoted and never
      // downgraded to unconditional `"tokenless"`.
      nextProvenance = null;
    }
    // R26 [P2-1]: Pair every accepted authoritative GET snapshot with its exact
    // fetchEpoch, writeEpoch, and own provenance so catch replay can NEVER
    // re-attach a newer writeEpoch's token onto an older pre-write snapshot!
    this.lastAcceptedAuthoritativeEntry = {
      fetchEpoch: tokens.fetchEpoch,
      provenance: nextProvenance,
      snapshot: withPreciseVp,
      writeEpoch: this.writeEpoch,
    };
    this.cachedTokenProvenance = nextProvenance;
    this.lastAcceptedConcurrencyToken =
      nextProvenance?.kind === "tokenized" ? nextProvenance.token : null;
    this.pendingAuthoritativeProvenanceCommit = {
      fetchEpoch: tokens.fetchEpoch,
      provenance: nextProvenance,
      rawSignature: computeRawCanvasPersistenceSignature(withPreciseVp),
      snapshot: withPreciseVp,
    };
    // Also eagerly bind onto the Query entry ONLY if it already holds this
    // snapshot reference (e.g. reconcileIncomingSnapshot); TanStack queryFn
    // commits bind via QueryCache.subscribe right after queryFn returns.
    if (
      existingQuery &&
      existingQuery.state.data !== undefined &&
      (existingQuery.state.data === withPreciseVp ||
        (options?.bindExistingRawCacheRef && existingQuery.state.data === raw))
    ) {
      const bindRef =
        options?.bindExistingRawCacheRef && existingQuery.state.data === raw
          ? raw
          : withPreciseVp;
      bindQuerySnapshotTokenProvenance(existingQuery, bindRef, nextProvenance);
    }

    // R17 [P2-02]: Single-point streak recording strictly bound to writeEpoch.
    // Every accepted non-superseded current-write-epoch full-GET is recorded
    // ONCE here, so an overlapping authoritative GET accepting a changed
    // signature `T` immediately breaks `S, S, S, T, S`!
    const rawSig = computeRawCanvasPersistenceSignature(raw);
    if (
      this.writeDrainTrackingActive &&
      tokens.writeEpoch === this.writeEpoch &&
      tokens.fetchEpoch > this.writeDrainStreakLastFetchEpoch
    ) {
      this.writeDrainStreakLastFetchEpoch = tokens.fetchEpoch;
      if (
        this.writeDrainStreakWriteEpoch !== this.writeEpoch ||
        this.writeDrainStreakLastSig === null ||
        this.writeDrainStreakLastSig !== rawSig
      ) {
        this.writeDrainStreakWriteEpoch = this.writeEpoch;
        this.writeDrainStreakLastSig = rawSig;
        this.writeDrainUnchangedCount = 0;
      } else {
        this.writeDrainUnchangedCount += 1;
      }
    }

    // R19 [P2-7]: Cap ALL resync-serviced sequence advancements strictly to the
    // sequence values observed when this GET STARTED (`fetchStartMeta`), so an
    // invalidation arriving while this GET was in flight is NEVER consumed!
    const startMeta = this.fetchStartMeta.get(tokens.fetchEpoch);
    if (startMeta) {
      this.transportResyncServicedSeq = Math.max(
        this.transportResyncServicedSeq,
        startMeta.transportResyncSeq,
      );
      this.postWriteRefreshServicedSeq = Math.max(
        this.postWriteRefreshServicedSeq,
        startMeta.postWriteRefreshSeq,
      );
      this.forceRebaseServicedSeq = Math.max(
        this.forceRebaseServicedSeq,
        startMeta.forceRebaseSeq,
      );
      this.genuineResyncServicedSeq = Math.max(
        this.genuineResyncServicedSeq,
        startMeta.genuineResyncSeq,
      );
      this.nonLayoutRefreshServicedSeq = Math.max(
        this.nonLayoutRefreshServicedSeq,
        startMeta.nonLayoutRefreshSeq,
      );
      if (!this.hasPendingNonLayoutRefresh()) {
        this.clearStatusRefreshRetryTimer();
      }
      if (isFreshForResync) {
        clearQueryAbandonedRefresh(this.queryClient, this.tenantId);
      }
    } else {
      if (tokens.fetchEpoch >= this.transportResyncRequiredFetchEpoch) {
        this.transportResyncServicedSeq = Math.max(
          this.transportResyncServicedSeq,
          this.transportResyncRequiredSeq,
        );
      }
      if (tokens.fetchEpoch >= this.postWriteRefreshRequiredFetchEpoch) {
        this.postWriteRefreshServicedSeq = Math.max(
          this.postWriteRefreshServicedSeq,
          this.postWriteRefreshRequiredSeq,
        );
      }
      if (tokens.fetchEpoch >= this.forceRebaseRequiredFetchEpoch) {
        this.forceRebaseServicedSeq = Math.max(
          this.forceRebaseServicedSeq,
          this.forceRebaseRequiredSeq,
        );
      }
      this.nonLayoutRefreshServicedSeq = Math.max(
        this.nonLayoutRefreshServicedSeq,
        this.nonLayoutRefreshRequestedSeq,
      );
      this.clearStatusRefreshRetryTimer();
      if (isFreshForResync) {
        this.genuineResyncServicedSeq = Math.max(
          this.genuineResyncServicedSeq,
          this.genuineResyncRequestedSeq,
        );
        clearQueryAbandonedRefresh(this.queryClient, this.tenantId);
      }
    }

    // R18/R19 [P2-05 & P2-7]: A fresh authoritative GET started after a resync
    // failure clears `resyncBlockedByFailure` independently of whether a newer
    // layout SSE arrived after this GET started (which remains armed via
    // `genuineResyncRequestedSeq > genuineResyncServicedSeq`).
    const canClearResyncFailure =
      isFreshForResync ||
      (this.resyncBlockedByFailure &&
        tokens.fetchEpoch >= this.resyncFailureRequiredFetchEpoch);

    // R33 [P2-4, P2-5]: Consume bounded single-shot uncertain-PUT confirmation
    // context on the very next eligible current-epoch authoritative GET (never
    // persisting across multiple GETs or advancing without real confirmation).
    if (!this.putInFlight && this.pendingUncertainPutContext !== null) {
      const pendingCtx = this.pendingUncertainPutContext;
      this.pendingUncertainPutContext = null;
      if (
        tokens.writeEpoch === pendingCtx.writeEpoch &&
        tokens.fetchEpoch >= pendingCtx.minConfirmationFetchEpoch
      ) {
        this.advanceMaterializedBaselinesFromAuthoritativeReplay(
          withPreciseVp.layout,
          pendingCtx.materialization,
          pendingCtx.dispatchedMembers,
          pendingCtx.payloadGroupById,
        );
      }
    }

    this.reconcileWithRemoteSnapshot(withPreciseVp, {
      allowClearResyncFailure: canClearResyncFailure,
      authoritativeFullSnapshot: true,
      snapshotProvenance: nextProvenance,
    });
    return { snapshot: withPreciseVp, superseded: false };
  }

  ingestAuthoritativeSnapshot(
    raw: OpsCanvasSnapshotResponse,
    tokens: { readonly fetchEpoch: number; readonly writeEpoch: number },
    options?: {
      readonly concurrencyToken?: string | null;
      readonly etagState?: ParsedOpsCanvasETag;
      readonly bindExistingRawCacheRef?: boolean;
    },
  ): OpsCanvasSnapshotResponse {
    return this.ingestAuthoritativeSnapshotWithStatus(raw, tokens, options)
      .snapshot;
  }

  /**
   * Convenience wrapper used by store tests & direct callers: reconciles an
   * incoming full snapshot using a fresh synthetic fetchEpoch when none is provided.
   */
  reconcileIncomingSnapshot(
    raw: OpsCanvasSnapshotResponse,
    readStartEpoch?: number,
  ): OpsCanvasSnapshotResponse {
    const syntheticFetchEpoch =
      readStartEpoch !== undefined && readStartEpoch < this.writeEpoch
        ? this.fetchSeq + 1
        : Math.max(
            this.fetchSeq + 1,
            this.requiredResyncFetchEpoch,
            this.evictionFetchEpoch,
          );
    if (syntheticFetchEpoch > this.fetchSeq) {
      this.fetchSeq = syntheticFetchEpoch;
    }
    return this.ingestAuthoritativeSnapshot(
      raw,
      {
        fetchEpoch: syntheticFetchEpoch,
        writeEpoch: readStartEpoch ?? this.writeEpoch,
      },
      { bindExistingRawCacheRef: true },
    );
  }

  /**
   * Invariant A (R7-06, R7-07, R8-03): Updates active zone membership observers
   * and held optimistic lifecycle entries.
   * - `authoritativeFullSnapshot === true` (complete snapshot GET ONLY):
   *   omitting a zone unconditionally proves server deletion (`step.zoneDeleted`
   *   and `held.authoritativelyDeleted`) regardless of concurrent optimistic hiding.
   * - `authoritativeFullSnapshot === false` (partial cache mutations / direct
   *   `setQueryData`): NEVER marks optimistically hidden zones as server-deleted,
   *   preventing unrelated Beta PATCH / zone pause from killing optimistic Alpha!
   */
  protected observeAuthoritativeZoneState(
    liveZones: readonly OpsCanvasProjectZone[],
    remoteGroupById: ReadonlyMap<string, OpsCanvasGroupGeometry>,
    options: {
      readonly authoritativeFullSnapshot: boolean;
      readonly observeFrameRemovals: boolean;
    },
  ): void {
    const liveZoneById = new Map<string, OpsCanvasProjectZone>();
    for (const z of liveZones) liveZoneById.set(z.zoneId, z);

    for (const step of this.activeZoneSteps.values()) {
      const liveZone = liveZoneById.get(step.zoneId);
      if (!liveZone) {
        if (
          options.authoritativeFullSnapshot ||
          !this.optimisticLifecycleHiddenZones.has(step.zoneId)
        ) {
          step.zoneDeleted = true;
        }
        continue;
      }
      const actualPresent = isMemberInZone(liveZone, step.member);
      const targetPresent = step.mode === "add";
      if (actualPresent === targetPresent) {
        step.echoSeen = true;
      } else if (step.echoSeen) {
        step.remoteOverridden = true;
      }
    }

    if (this.optimisticLifecycleHiddenZones.size > 0) {
      for (const [
        zoneId,
        held,
      ] of this.optimisticLifecycleHiddenZones.entries()) {
        const liveZone = liveZoneById.get(zoneId);
        if (!liveZone) {
          // R8-03: Only a complete authoritative GET omitting an optimistically
          // hidden zone proves server deletion; partial PATCH/pause writes leave
          // the optimistic hide untouched!
          if (options.authoritativeFullSnapshot) {
            held.authoritativelyDeleted = true;
            held.frame = { kind: "absent" };
          }
          continue;
        }
        held.authoritativelyDeleted = false;
        held.zone = liveZone;
        if (!options.observeFrameRemovals) continue;
        const remoteGroup = remoteGroupById.get(zoneId);
        if (remoteGroup) {
          const prevConfirmed = this.confirmedServerGroups.get(zoneId);
          if (
            !prevConfirmed ||
            !samePos(remoteGroup, prevConfirmed) ||
            !sameSize(remoteGroup, prevConfirmed) ||
            remoteGroup.label !== prevConfirmed.label ||
            held.frame.kind === "absent"
          ) {
            held.frame = { kind: "present", value: remoteGroup };
          }
        } else {
          // R7-06: Snapshot keeps the zone active while explicitly omitting
          // saved frame geometry -> transition held frame to ABSENT!
          held.frame = { kind: "absent" };
        }
      }
    }
  }

  reconcileWithRemoteSnapshot(
    snapshot: OpsCanvasSnapshotResponse,
    options?: {
      readonly allowClearResyncFailure?: boolean;
      readonly authoritativeFullSnapshot?: boolean;
      readonly observeZones?: boolean;
      readonly skipTopologyAbsencePruning?: boolean;
      readonly snapshotProvenance?: CachedSnapshotTokenProvenance | null;
    },
  ): void {
    if (snapshot === this.lastObservedRawSnapshot) {
      return;
    }
    this.lastObservedRawSnapshot = snapshot;

    const normalized = normalizeOpsCanvasSnapshot(snapshot);
    const liveNodeIds = new Set(normalized.nodes.map((n) => n.id));
    const liveZones = safeActiveZones(normalized.zones);
    const liveZoneById = new Map<string, OpsCanvasProjectZone>();
    for (const z of liveZones) liveZoneById.set(z.zoneId, z);

    const remoteNodes = normalized.layout?.nodes ?? {};
    const remoteGroups = Array.isArray(normalized.layout?.groups)
      ? normalized.layout.groups
      : [];
    const remoteGroupById = new Map<string, OpsCanvasGroupGeometry>();
    for (const group of remoteGroups) {
      remoteGroupById.set(group.id, group);
    }

    const remoteVp = this.resolveEchoedViewportPrecision(
      normalized.layout?.viewport,
    );
    const remoteLens = normalized.layout?.viewMode
      ? normalizeLens(normalized.layout.viewMode)
      : null;

    if (options?.observeZones !== false) {
      this.observeAuthoritativeZoneState(liveZones, remoteGroupById, {
        authoritativeFullSnapshot: options?.authoritativeFullSnapshot === true,
        observeFrameRemovals: true,
      });
    }

    // F05 & F07 + R21 [P2-3]: Keep atomic lastConfirmedSnapshotEntry updated
    // whenever ANY write, delta, or membership transition is active, ALWAYS
    // paired strictly with the live Query provenance of THIS snapshot (never
    // inheriting an earlier authoritative token across external setQueryData!).
    if (
      this.putInFlight ||
      this.resyncInFlight ||
      this.pendingPut ||
      this.hasUnconfirmedLayoutDeltas() ||
      this.hasAnyActiveMembershipTransition()
    ) {
      const nextSnap =
        remoteVp && remoteVp !== normalized.layout?.viewport
          ? {
              ...normalized,
              layout: { ...normalized.layout, viewport: remoteVp },
            }
          : normalized;
      const liveProv =
        options?.authoritativeFullSnapshot === true
          ? options?.snapshotProvenance !== undefined
            ? options.snapshotProvenance
            : this.cachedTokenProvenance
          : readQuerySnapshotTokenProvenance(this.queryClient, this.tenantId)
              .provenance;
      this.lastConfirmedSnapshotEntry = {
        provenance: liveProv,
        snapshot: nextSnap,
      };
    }

    // Pillar 1 & R19 [P2-7]: ONLY an explicit full-snapshot GET with
    // allowClearResyncFailure === true clears the failed-resync protection guard.
    // NEVER bump `genuineResyncServicedSeq` past the sequence captured at GET
    // start (already applied in `ingestAuthoritativeSnapshotWithStatus`), so a
    // newer layout SSE arriving while the recovery GET was in flight remains
    // armed and blocks premature PUT!
    const shouldResumeAfterResyncFailure =
      options?.allowClearResyncFailure === true &&
      this.resyncBlockedByFailure &&
      !this.resyncInFlight;
    if (shouldResumeAfterResyncFailure) {
      this.resyncBlockedByFailure = false;
      this.resyncFailedAtMs = 0;
      this.resyncFailureRequiredFetchEpoch = 0;
      this.failureRecoveryFollowUpWriteEpoch = -1;
      this.pendingPutResumeOnFreshSnapshot = true;
    }

    const isAuthoritativeFullSnapshot =
      options?.authoritativeFullSnapshot === true;
    const skipTopologyAbsencePruning =
      options?.skipTopologyAbsencePruning === true;
    // R25/R26 [F3 & P2-2]: Gate ALL destructive absence cleanups, delta
    // reconciliations, and confirmed-baseline replacements strictly on
    // authoritative server snapshots; layout-only hook ACKs pass
    // `skipTopologyAbsencePruning: true` so layout fields reconcile cleanly
    // without pruning nodes/zones based on non-authoritative cache topology.
    if (isAuthoritativeFullSnapshot) {
      if (this.hasHydratedConfirmed) {
        this.reconcileNodeDeltas(
          liveNodeIds,
          remoteNodes,
          true,
          skipTopologyAbsencePruning,
        );
        this.reconcileGroupDeltas(
          liveNodeIds,
          liveZoneById,
          remoteGroupById,
          true,
          skipTopologyAbsencePruning,
        );
        this.reconcileViewportAndLensDeltas(remoteVp, remoteLens, true);
        // R21/R24 [P2-5]: Latch unreported conflict evidence independently of
        // editGeneration / delayed 200 ACK AND record `conflictObservedDuringDrain`
        // so drain control-flow gating is completely decoupled from notification
        // consumption!
        if (
          this.conflictDetectedInEditGen ||
          this.deleteConflictDetectedInEditGen
        ) {
          this.conflictObservedDuringDrain = true;
          this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
        }

        // Drop speculative placements for deleted nodes (topology-authoritative only)
        if (!skipTopologyAbsencePruning) {
          for (const state of this.memberTransitions.values()) {
            if (
              state.stagedPlacement &&
              !liveNodeIds.has(state.stagedPlacement.nodeId)
            ) {
              state.stagedPlacement = null;
            }
          }
        }
      }

      // R4-13: Prune obsolete nodeGen entries for removed nodes (topology-authoritative only)
      if (!skipTopologyAbsencePruning) {
        for (const nodeId of this.nodeGen.keys()) {
          if (
            !liveNodeIds.has(nodeId) &&
            !this.hasActiveMembershipTransitionForNode(nodeId)
          ) {
            this.nodeGen.delete(nodeId);
            this.nodeIdToMemberKey.delete(nodeId);
          }
        }
      }

      // Refresh confirmed server baselines strictly from authoritative snapshot.layout
      this.confirmedServerNodes = new Map(Object.entries(remoteNodes));
      this.confirmedServerGroups = remoteGroupById;
      this.confirmedViewport = remoteVp;
      if (remoteLens) this.confirmedLens = remoteLens;
      if (normalized.layout) {
        this.lastConfirmedLayout =
          remoteVp && remoteVp !== normalized.layout.viewport
            ? { ...normalized.layout, viewport: remoteVp }
            : normalized.layout;
      }
      this.hasHydratedConfirmed = true;
    } else if (
      !this.hasHydratedConfirmed &&
      !this.hasUnconfirmedLayoutDeltas()
    ) {
      this.confirmedServerNodes = new Map(Object.entries(remoteNodes));
      this.confirmedServerGroups = remoteGroupById;
      if (remoteVp) this.confirmedViewport = remoteVp;
      if (remoteLens) this.confirmedLens = remoteLens;
      if (normalized.layout) {
        this.lastConfirmedLayout =
          remoteVp && remoteVp !== normalized.layout.viewport
            ? { ...normalized.layout, viewport: remoteVp }
            : normalized.layout;
      }
      this.hasHydratedConfirmed = true;
    }
    // R24 [P2-5]: Suppress immediate consumer delivery while ANY PUT, resync,
    // pending drain, or active PUT settlement is running so mid-resync /
    // mid-settlement reconciliation can never clear drain gates or reverse
    // transport-then-conflict error ordering!
    if (
      !this.putInFlight &&
      !this.pendingPut &&
      !this.resyncInFlight &&
      !this.settlingPut &&
      this.unreportedConflictError !== null &&
      this.errorConsumers.length > 0
    ) {
      this.deliverUnreportedConflictIfPossible();
    }
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  protected resumePendingPutAfterFreshSnapshot(): void {
    if (!this.pendingPutResumeOnFreshSnapshot) return;
    this.pendingPutResumeOnFreshSnapshot = false;
    if (
      this.pendingPut &&
      this.lastPutContext &&
      !this.isWriteDispatchBlocked()
    ) {
      void this.drainLayoutPutQueue();
    } else if (
      this.hasPendingResync() &&
      this.lastPutContext &&
      !this.isWriteDispatchBlocked()
    ) {
      void this.drainStandaloneResync(this.lastPutContext);
    }
  }
}
