import type { QueryClient } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { safeIdString } from "../ops-canvas-model";
import type {
  OpsCanvasProjectZone,
  OpsCanvasSnapshotResponse,
} from "../ops-canvas-types";
import {
  type OpsCanvasZoneMemberRef,
  safeActiveZones,
} from "../ops-canvas-zone-model";

import {
  isMemberInZone,
  makeMemberKey,
  normalizeOpsCanvasSnapshot,
  patchZoneMemberConfirmedInSnapshot,
} from "./layout-math";
import { readQuerySnapshotTokenProvenance } from "./provenance-registry";
import { SyncStorePutQueue } from "./put-queue";
import {
  type ActiveZoneStepObserver,
  type InspectorZoneMemberParams,
  type MemberTransitionState,
  type PendingPlacementTarget,
  type ZoneMembershipDropParams,
  extractSyncError,
  opsCanvasSnapshotQueryKey,
} from "./types";

export abstract class SyncStoreMemberTransitions extends SyncStorePutQueue {
  enqueueInspectorZoneMemberMutation(
    params: InspectorZoneMemberParams,
  ): Promise<{ mounted: number; revoked: number }> {
    this.cancelPendingEviction();
    const memberKey = makeMemberKey(params.member);
    const ownerGen = this.nextMemberOwnerGen();

    const cached = params.queryClient.getQueryData<OpsCanvasSnapshotResponse>(
      opsCanvasSnapshotQueryKey(this.tenantId),
    );
    if (cached) {
      this.lastConfirmedSnapshotEntry = {
        provenance: readQuerySnapshotTokenProvenance(
          params.queryClient,
          this.tenantId,
        ).provenance,
        snapshot: normalizeOpsCanvasSnapshot(cached),
      };
    }

    let state = this.memberTransitions.get(memberKey);
    if (!state) {
      state = {
        abortedDueToMissingDestination: false,
        accumulatedTotals: { mounted: 0, revoked: 0 },
        confirmedAddedZoneIds: new Set(),
        desiredByZone: new Map(),
        lastEnteredPlacementsByZone: new Map(),
        latestClient: params.client,
        latestOnInvalidate: params.onInvalidate,
        latestOwnerGen: ownerGen,
        latestQueryClient: params.queryClient,
        member: params.member,
        memberKey,
        requiredDestinationZoneIds: new Set(),
        running: false,
        stagedPlacement: null,
        supersededByRemoteOverride: false,
        suspendedWaitingForSnapshot: false,
        waiters: [],
      };
      this.memberTransitions.set(memberKey, state);
    } else {
      state.latestClient = params.client;
      state.latestQueryClient = params.queryClient;
      state.latestOwnerGen = ownerGen;
      if (params.onInvalidate) {
        state.latestOnInvalidate = params.onInvalidate;
      }
    }

    state.desiredByZone.set(params.zoneId, params.desired);
    if (params.desired === "absent") {
      state.requiredDestinationZoneIds.delete(params.zoneId);
    }
    state.suspendedWaitingForSnapshot = false;
    this.notify();

    return new Promise<{ mounted: number; revoked: number }>(
      (resolve, reject) => {
        state.waiters.push({ ownerGen, reject, resolve });
        if (!state.running) {
          void this.runMemberTransitionWorker(state);
        }
      },
    );
  }

  /**
   * Executes a node drag-in / drag-out / cross-zone membership transition via
   * the unified per-member desired-state serializer (F03, F07-F10, R4-12, R4-16).
   * Does NOT optimistically pollute confirmed `queryClient` zone membership so
   * unrelated layout PUTs never leak unconfirmed zone members (F08).
   */
  runZoneMembershipDrop(params: ZoneMembershipDropParams): void {
    this.cancelPendingEviction();
    const {
      client,
      droppedPos,
      enteredZoneIds,
      fallbackLens,
      fallbackViewport,
      leftZoneIds,
      member,
      nodeGen,
      nodeId,
      onError,
      onInvalidate,
      onNotice,
      ordinaryGroupOps = [],
      queryClient,
      stageSize,
    } = params;

    const cached = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
      opsCanvasSnapshotQueryKey(this.tenantId),
    );
    if (cached) {
      this.lastConfirmedSnapshotEntry = {
        provenance: readQuerySnapshotTokenProvenance(queryClient, this.tenantId)
          .provenance,
        snapshot: normalizeOpsCanvasSnapshot(cached),
      };
    }

    const memberKey = makeMemberKey(member);
    this.nodeIdToMemberKey.set(nodeId, memberKey);
    const ownerGen = this.nextMemberOwnerGen();

    let state = this.memberTransitions.get(memberKey);
    if (!state) {
      state = {
        abortedDueToMissingDestination: false,
        accumulatedTotals: { mounted: 0, revoked: 0 },
        confirmedAddedZoneIds: new Set(),
        desiredByZone: new Map(),
        lastEnteredPlacementsByZone: new Map(),
        latestClient: client,
        latestOnError: onError,
        latestOnInvalidate: onInvalidate,
        latestOwnerGen: ownerGen,
        latestQueryClient: queryClient,
        member,
        memberKey,
        requiredDestinationZoneIds: new Set(),
        running: false,
        stagedPlacement: null,
        supersededByRemoteOverride: false,
        suspendedWaitingForSnapshot: false,
        waiters: [],
      };
      this.memberTransitions.set(memberKey, state);
    } else {
      state.latestClient = client;
      state.latestQueryClient = queryClient;
      state.latestOwnerGen = ownerGen;
      if (onInvalidate) state.latestOnInvalidate = onInvalidate;
      if (onError) state.latestOnError = onError;
    }

    // Track required destinations for cross-zone moves (F07): if the destination
    // disappears via SSE before we revoke the source zone, abort safely!
    state.requiredDestinationZoneIds.clear();
    for (const zoneId of enteredZoneIds) {
      state.desiredByZone.set(zoneId, "present");
      if (leftZoneIds.length > 0) {
        state.requiredDestinationZoneIds.add(zoneId);
      }
    }
    for (const zoneId of leftZoneIds) {
      state.desiredByZone.set(zoneId, "absent");
    }

    const placement: PendingPlacementTarget = {
      fallbackLens,
      fallbackViewport,
      nodeGen,
      nodeId,
      onError,
      onNotice,
      ordinaryGroupOps,
      stageSize,
      x: droppedPos.x,
      y: droppedPos.y,
    };
    state.stagedPlacement = placement;
    for (const zoneId of enteredZoneIds) {
      state.lastEnteredPlacementsByZone.set(zoneId, placement);
    }
    state.suspendedWaitingForSnapshot = false;

    this.notify();

    if (!state.running) {
      void this.runMemberTransitionWorker(state);
    }
  }

  protected resumeSuspendedMemberTransitions(): void {
    for (const state of this.memberTransitions.values()) {
      if (state.suspendedWaitingForSnapshot && !state.running) {
        state.suspendedWaitingForSnapshot = false;
        void this.runMemberTransitionWorker(state);
      }
    }
  }

  protected executePromotionOnLiveCache(
    liveCached: OpsCanvasSnapshotResponse,
    params: {
      readonly client: TeamHubClient;
      readonly queryClient: QueryClient;
      readonly member: OpsCanvasZoneMemberRef;
      readonly placement: PendingPlacementTarget;
      readonly totals: { readonly mounted: number; readonly revoked: number };
      readonly requireGenMatch: boolean;
      readonly requiredConfirmedZoneId?: string;
    },
  ): void {
    const {
      client,
      member,
      placement,
      queryClient,
      requireGenMatch,
      requiredConfirmedZoneId,
      totals,
    } = params;
    if (
      requireGenMatch &&
      this.getNodeGen(placement.nodeId) !== placement.nodeGen
    ) {
      return;
    }
    const stillLive = liveCached.nodes.some(
      (item) => item && safeIdString(item.id) === placement.nodeId,
    );
    if (!stillLive) return;

    if (requiredConfirmedZoneId) {
      const liveZones = safeActiveZones(liveCached.zones);
      const zone =
        liveZones.find((z) => z.zoneId === requiredConfirmedZoneId) ??
        (() => {
          const held = this.optimisticLifecycleHiddenZones.get(
            requiredConfirmedZoneId,
          );
          return held && !held.authoritativelyDeleted ? held.zone : undefined;
        })();
      if (!zone || !isMemberInZone(zone, member)) {
        return;
      }
    }

    if (totals.mounted > 0 || totals.revoked > 0) {
      placement.onNotice?.({
        mounted: totals.mounted,
        revoked: totals.revoked,
      });
    }
    for (const op of placement.ordinaryGroupOps) {
      this.recordOrdinaryGroupMemberChange(op.groupId, op.nodeId, op.action);
    }
    this.recordNodePos(placement.nodeId, placement.x, placement.y);
    this.scheduleLayoutPut({
      client,
      fallbackLens: placement.fallbackLens,
      fallbackViewport: placement.fallbackViewport,
      onError: placement.onError,
      queryClient,
      stageSize: placement.stageSize,
    });
  }

  protected promotePlacement(
    state: MemberTransitionState,
    placement: PendingPlacementTarget,
    totals: { mounted: number; revoked: number },
    requireGenMatch: boolean,
    requiredConfirmedZoneId?: string,
  ): void {
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);
    // Invariant C & R8-04: Require live query-cache presence AND no pending
    // un-rehydrated eviction on ALL placement promotion paths (including
    // DELETE-failure fallback).
    const liveCached =
      state.latestQueryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
    if (!liveCached || this.cacheEvictedAwaitingAuthoritativeGet) {
      if (!liveCached) {
        this.markCacheEvicted();
      }
      this.suspendedFallbackPromotions.push({
        client: state.latestClient,
        member: state.member,
        placement,
        queryClient: state.latestQueryClient,
        requireGenMatch,
        requiredConfirmedZoneId,
        totals: { ...totals },
      });
      return;
    }
    this.executePromotionOnLiveCache(liveCached, {
      client: state.latestClient,
      member: state.member,
      placement,
      queryClient: state.latestQueryClient,
      requireGenMatch,
      requiredConfirmedZoneId,
      totals,
    });
  }

  protected resumeSuspendedFallbackPromotions(): void {
    if (
      this.suspendedFallbackPromotions.length === 0 ||
      this.cacheEvictedAwaitingAuthoritativeGet
    ) {
      return;
    }
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);
    const liveCached =
      this.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
    if (!liveCached) return;
    const queued = this.suspendedFallbackPromotions.splice(
      0,
      this.suspendedFallbackPromotions.length,
    );
    for (const item of queued) {
      // Skip if a newer user interaction already took ownership of this node
      if (
        this.nodePos.has(item.placement.nodeId) ||
        this.hasActiveMembershipTransitionForNode(
          item.placement.nodeId,
          item.member,
        )
      ) {
        continue;
      }
      this.executePromotionOnLiveCache(liveCached, item);
    }
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  protected async runMemberTransitionWorker(
    state: MemberTransitionState,
  ): Promise<void> {
    if (state.running) return;
    state.running = true;
    state.suspendedWaitingForSnapshot = false;
    this.notify();

    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);

    const executeNextStep = async (): Promise<"done" | "suspended"> => {
      const client = state.latestClient;
      const queryClient = state.latestQueryClient;
      // R6-04 & R8-04: Require a live query-cache snapshot AND no un-rehydrated
      // eviction before issuing any next membership step or placement PUT!
      const liveSnapshot =
        queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
      if (!liveSnapshot || this.cacheEvictedAwaitingAuthoritativeGet) {
        if (!liveSnapshot) {
          this.markCacheEvicted();
        }
        return "suspended";
      }

      const liveZones = safeActiveZones(liveSnapshot.zones);
      const liveZoneById = new Map<string, OpsCanvasProjectZone>();
      for (const z of liveZones) liveZoneById.set(z.zoneId, z);
      // R6-07 & R7-07: Zones hidden ONLY by an in-flight local optimistic
      // archive/delete (and NOT authoritatively deleted by any server snapshot)
      // remain server-alive until the server confirms deletion.
      for (const [
        heldZoneId,
        held,
      ] of this.optimisticLifecycleHiddenZones.entries()) {
        if (!held.authoritativelyDeleted && !liveZoneById.has(heldZoneId)) {
          liveZoneById.set(heldZoneId, held.zone);
        }
      }

      // F07: If a cross-zone move's destination zone was deleted by SSE while
      // transitioning, abort BEFORE revoking the source zone!
      for (const reqDestId of state.requiredDestinationZoneIds) {
        if (!liveZoneById.has(reqDestId)) {
          state.abortedDueToMissingDestination = true;
          return "done";
        }
      }

      let nextAction: {
        readonly zoneId: string;
        readonly mode: "add" | "remove";
      } | null = null;

      for (const [zoneId, desired] of state.desiredByZone.entries()) {
        const liveZone = liveZoneById.get(zoneId);
        if (!liveZone) {
          state.desiredByZone.delete(zoneId);
          continue;
        }
        const actualMember = isMemberInZone(liveZone, state.member);
        if (desired === "present" && !actualMember) {
          if (state.confirmedAddedZoneIds.has(zoneId)) {
            state.supersededByRemoteOverride = true;
            state.desiredByZone.delete(zoneId);
            continue;
          }
          nextAction = { mode: "add", zoneId };
          break;
        }
      }

      if (!nextAction) {
        // R6-05: Before revoking ANY source zone in a cross-zone transfer,
        // verify that the member is ACTUALLY confirmed in every required
        // destination zone in the live snapshot (not remotely removed!).
        for (const reqDestId of state.requiredDestinationZoneIds) {
          const destZone = liveZoneById.get(reqDestId);
          if (!destZone || !isMemberInZone(destZone, state.member)) {
            state.abortedDueToMissingDestination = true;
            return "done";
          }
        }
        for (const [zoneId, desired] of state.desiredByZone.entries()) {
          const liveZone = liveZoneById.get(zoneId);
          if (!liveZone) {
            state.desiredByZone.delete(zoneId);
            continue;
          }
          const actualMember = isMemberInZone(liveZone, state.member);
          if (desired === "absent" && actualMember) {
            nextAction = { mode: "remove", zoneId };
            break;
          }
        }
      }

      if (!nextAction) {
        return "done";
      }

      const { mode, zoneId } = nextAction;
      const stepKey = `${zoneId}:${state.memberKey}`;
      const stepObserver: ActiveZoneStepObserver = {
        echoSeen: false,
        member: state.member,
        mode,
        remoteOverridden: false,
        zoneDeleted: false,
        zoneId,
      };
      this.activeZoneSteps.set(stepKey, stepObserver);

      try {
        if (mode === "add") {
          const res = await teamHubData(
            client.api.POST(
              "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
              {
                body: state.member,
                params: { path: { tenantId: this.tenantId, zoneId } },
              },
            ),
          );
          state.accumulatedTotals.mounted += res?.mountedRefCount ?? 0;
          state.accumulatedTotals.revoked += res?.revokedRefCount ?? 0;

          // F03: If external SSE already echoed this addition and subsequently
          // removed the member (or deleted the zone) before HTTP resolved, do NOT
          // resurrect the member!
          if (stepObserver.remoteOverridden || stepObserver.zoneDeleted) {
            state.supersededByRemoteOverride = true;
            state.desiredByZone.delete(zoneId);
          } else {
            state.confirmedAddedZoneIds.add(zoneId);
            const heldHidden = this.optimisticLifecycleHiddenZones.get(zoneId);
            if (heldHidden) {
              const patchedHeld = patchZoneMemberConfirmedInSnapshot(
                {
                  conflicts: [],
                  edges: [],
                  layout: { groups: [], nodes: {}, viewMode: "topology" },
                  nodes: [],
                  queueRules: [],
                  zones: [heldHidden.zone],
                } as unknown as OpsCanvasSnapshotResponse,
                zoneId,
                state.member,
                "add",
                res?.zone,
              );
              const updatedHeldZone = safeActiveZones(patchedHeld.zones)[0];
              if (updatedHeldZone) {
                heldHidden.zone = updatedHeldZone;
              }
            }
            if (queryClient.getQueryData(queryKey) !== undefined) {
              this.setCacheInternally(queryClient, (curr) =>
                curr
                  ? patchZoneMemberConfirmedInSnapshot(
                      curr,
                      zoneId,
                      state.member,
                      "add",
                      res?.zone,
                    )
                  : curr,
              );
            }
            if (this.lastConfirmedSnapshotEntry) {
              this.lastConfirmedSnapshotEntry = {
                provenance: this.lastConfirmedSnapshotEntry.provenance,
                snapshot: patchZoneMemberConfirmedInSnapshot(
                  this.lastConfirmedSnapshotEntry.snapshot,
                  zoneId,
                  state.member,
                  "add",
                  res?.zone,
                ),
              };
            }
          }
        } else {
          const res = await teamHubData(
            client.api.DELETE(
              "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
              {
                params: {
                  path: {
                    memberId: state.member.id,
                    memberKind: state.member.kind,
                    tenantId: this.tenantId,
                    zoneId,
                  },
                },
              },
            ),
          );
          state.accumulatedTotals.mounted += res?.mountedRefCount ?? 0;
          state.accumulatedTotals.revoked += res?.revokedRefCount ?? 0;

          if (stepObserver.remoteOverridden || stepObserver.zoneDeleted) {
            state.supersededByRemoteOverride = true;
            state.desiredByZone.delete(zoneId);
          } else {
            state.confirmedAddedZoneIds.delete(zoneId);
            const heldHidden = this.optimisticLifecycleHiddenZones.get(zoneId);
            if (heldHidden) {
              const patchedHeld = patchZoneMemberConfirmedInSnapshot(
                {
                  conflicts: [],
                  edges: [],
                  layout: { groups: [], nodes: {}, viewMode: "topology" },
                  nodes: [],
                  queueRules: [],
                  zones: [heldHidden.zone],
                } as unknown as OpsCanvasSnapshotResponse,
                zoneId,
                state.member,
                "remove",
                res?.zone,
              );
              const updatedHeldZone = safeActiveZones(patchedHeld.zones)[0];
              if (updatedHeldZone) {
                heldHidden.zone = updatedHeldZone;
              }
            }
            if (queryClient.getQueryData(queryKey) !== undefined) {
              this.setCacheInternally(queryClient, (curr) =>
                curr
                  ? patchZoneMemberConfirmedInSnapshot(
                      curr,
                      zoneId,
                      state.member,
                      "remove",
                      res?.zone,
                    )
                  : curr,
              );
            }
            if (this.lastConfirmedSnapshotEntry) {
              this.lastConfirmedSnapshotEntry = {
                provenance: this.lastConfirmedSnapshotEntry.provenance,
                snapshot: patchZoneMemberConfirmedInSnapshot(
                  this.lastConfirmedSnapshotEntry.snapshot,
                  zoneId,
                  state.member,
                  "remove",
                  res?.zone,
                ),
              };
            }
          }
        }
      } catch (err: unknown) {
        const latestDesiredForZone = state.desiredByZone.get(zoneId);
        const actualOnServer = mode === "add" ? "absent" : "present";
        if (latestDesiredForZone !== actualOnServer) {
          throw err;
        }
      } finally {
        if (this.activeZoneSteps.get(stepKey) === stepObserver) {
          this.activeZoneSteps.delete(stepKey);
        }
      }

      return await executeNextStep();
    };

    try {
      const outcome = await executeNextStep();
      if (outcome === "suspended") {
        state.running = false;
        state.suspendedWaitingForSnapshot = true;
        this.notify();
        return;
      }

      const staged = state.stagedPlacement;
      const onInvalidate = state.latestOnInvalidate;
      const totals = { ...state.accumulatedTotals };
      const aborted = state.abortedDueToMissingDestination;
      const superseded = state.supersededByRemoteOverride;
      state.desiredByZone.clear();
      state.requiredDestinationZoneIds.clear();
      state.confirmedAddedZoneIds.clear();
      state.lastEnteredPlacementsByZone.clear();
      state.stagedPlacement = null;
      state.running = false;
      this.memberTransitions.delete(state.memberKey);

      const waiters = state.waiters.splice(0, state.waiters.length);
      for (const w of waiters) {
        w.resolve({ mounted: totals.mounted, revoked: totals.revoked });
      }

      if (staged && !aborted && !superseded) {
        this.promotePlacement(state, staged, totals, true);
      }

      onInvalidate?.();
      this.notify();
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
    } catch (err: unknown) {
      const latestStaged = state.stagedPlacement;
      const onInvalidate = state.latestOnInvalidate;
      const latestErrHandler = latestStaged?.onError ?? state.latestOnError;

      // F09 & R7-05: If an earlier add-member step SUCCEEDED on the server in
      // this session and a subsequent inverse/source DELETE failed, promote the
      // last confirmed consistent inside-zone placement — gated on live cache
      // presence (parking cleanly if evicted via gcTime: 0).
      let consistentFallback: PendingPlacementTarget | null = null;
      let consistentFallbackZoneId: string | undefined;
      for (const confirmedZoneId of state.confirmedAddedZoneIds) {
        const matched = state.lastEnteredPlacementsByZone.get(confirmedZoneId);
        if (matched) {
          consistentFallback = matched;
          consistentFallbackZoneId = confirmedZoneId;
        }
      }

      state.desiredByZone.clear();
      state.requiredDestinationZoneIds.clear();
      state.confirmedAddedZoneIds.clear();
      state.lastEnteredPlacementsByZone.clear();
      state.stagedPlacement = null;
      state.running = false;
      this.memberTransitions.delete(state.memberKey);

      const waiters = state.waiters.splice(0, state.waiters.length);
      for (const w of waiters) {
        w.reject(err);
      }

      if (waiters.length === 0 || latestStaged) {
        latestErrHandler?.(extractSyncError(err));
      }

      if (consistentFallback) {
        this.promotePlacement(
          state,
          consistentFallback,
          { mounted: 0, revoked: 0 },
          false,
          consistentFallbackZoneId,
        );
      }

      onInvalidate?.();
      this.notify();
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
    }
  }
}
