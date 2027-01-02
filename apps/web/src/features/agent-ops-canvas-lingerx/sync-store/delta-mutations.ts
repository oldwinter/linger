import {
  mergeNodeGeometries,
  normalizeLens,
  safeStringArray,
} from "../ops-canvas-model";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasLens,
  OpsCanvasProjectZone,
  OpsCanvasSnapshotResponse,
  OpsCanvasStageSize,
  OpsCanvasViewport,
} from "../ops-canvas-types";
import { clampViewportLive, computeFitViewport } from "../ops-canvas-viewport";
import {
  computeZoneMountedSlotCountClient,
  reconcileZoneCanvasFrames,
  resolveZoneMemberNodeIds,
  safeActiveZones,
  safeStringList,
} from "../ops-canvas-zone-model";

import { normalizeOpsCanvasSnapshot, sameViewport } from "./layout-math";
import { SyncStoreReconcileFields } from "./reconcile-fields";
import type {
  Baseline,
  FieldDelta,
  ProjectedCanvasLayout,
  StagedOrdinaryGroupOp,
} from "./types";

export abstract class SyncStoreDeltaMutations extends SyncStoreReconcileFields {
  protected abstract resolveEchoedViewportPrecision(
    incoming: OpsCanvasViewport | null | undefined,
  ): OpsCanvasViewport | null;

  protected bumpEditGeneration(): void {
    this.editGeneration += 1;
    // R18/R19 [P3-2 & P2-6]: Every new user edit starts a fresh 5-attempt
    // conflict budget and fresh edit-generation conflict state.
    this.conflictAttemptsForEditGen = 0;
    this.conflictDetectedInEditGen = false;
    this.deleteConflictDetectedInEditGen = false;
  }

  protected buildAxisDelta(
    prev: FieldDelta<number> | undefined,
    confirmedVal: number | undefined,
    nextVal: number,
    opId: number,
  ): FieldDelta<number> | undefined {
    if (prev) {
      return { base: prev.base, opId, value: nextVal };
    }
    if (confirmedVal === undefined) {
      return { base: { kind: "absent" }, opId, value: nextVal };
    }
    if (nextVal !== confirmedVal) {
      return {
        base: { kind: "present", value: confirmedVal },
        opId,
        value: nextVal,
      };
    }
    return undefined;
  }

  recordNodePos(nodeId: string, x: number, y: number): number {
    this.cancelPendingEviction();
    this.bumpEditGeneration();
    const opId = this.nextOpId();
    const prev = this.nodePos.get(nodeId);
    const confirmed = this.confirmedServerNodes.get(nodeId);
    let xDelta = this.buildAxisDelta(prev?.x, confirmed?.x, x, opId);
    let yDelta = this.buildAxisDelta(prev?.y, confirmed?.y, y, opId);
    if (!xDelta && !yDelta) {
      xDelta = {
        base:
          confirmed !== undefined
            ? { kind: "present", value: confirmed.x }
            : { kind: "absent" },
        opId,
        value: x,
      };
      yDelta = {
        base:
          confirmed !== undefined
            ? { kind: "present", value: confirmed.y }
            : { kind: "absent" },
        opId,
        value: y,
      };
    }
    this.nodePos.set(nodeId, { opId, x: xDelta, y: yDelta });
    this.manuallyMovedNodeIds.add(nodeId);
    this.notify();
    return opId;
  }

  /**
   * R23 [F4]: Reject scalar or member edits targeting a group that already has
   * a pending deletion tombstone instead of staging unrepresentable deltas that
   * a deletion PUT could silently swallow.
   */
  protected rejectEditTargetingPendingGroupDelete(groupId: string): boolean {
    if (!this.groupDeleted.has(groupId)) {
      return false;
    }
    this.conflictDetectedInEditGen = true;
    this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
    if (
      !this.putInFlight &&
      !this.pendingPut &&
      !this.resyncInFlight &&
      !this.settlingPut &&
      this.errorConsumers.length > 0
    ) {
      this.deliverUnreportedConflictIfPossible();
    }
    this.notify();
    return true;
  }

  recordGroupPos(groupId: string, x: number, y: number): number {
    this.cancelPendingEviction();
    if (this.rejectEditTargetingPendingGroupDelete(groupId)) {
      return this.opSeq;
    }
    this.bumpEditGeneration();
    const opId = this.nextOpId();
    const prev = this.groupPos.get(groupId);
    const confirmed = this.confirmedServerGroups.get(groupId);
    let xDelta = this.buildAxisDelta(prev?.x, confirmed?.x, x, opId);
    let yDelta = this.buildAxisDelta(prev?.y, confirmed?.y, y, opId);
    if (!xDelta && !yDelta) {
      xDelta = {
        base:
          confirmed !== undefined
            ? { kind: "present", value: confirmed.x }
            : { kind: "absent" },
        opId,
        value: x,
      };
      yDelta = {
        base:
          confirmed !== undefined
            ? { kind: "present", value: confirmed.y }
            : { kind: "absent" },
        opId,
        value: y,
      };
    }
    this.groupPos.set(groupId, { opId, x: xDelta, y: yDelta });
    this.notify();
    return opId;
  }

  recordGroupSize(groupId: string, width: number, height: number): number {
    this.cancelPendingEviction();
    if (this.rejectEditTargetingPendingGroupDelete(groupId)) {
      return this.opSeq;
    }
    this.bumpEditGeneration();
    const opId = this.nextOpId();
    const prev = this.groupSize.get(groupId);
    const confirmed = this.confirmedServerGroups.get(groupId);
    let widthDelta = this.buildAxisDelta(
      prev?.width,
      confirmed?.width,
      width,
      opId,
    );
    let heightDelta = this.buildAxisDelta(
      prev?.height,
      confirmed?.height,
      height,
      opId,
    );
    if (!widthDelta && !heightDelta) {
      widthDelta = {
        base:
          confirmed !== undefined
            ? { kind: "present", value: confirmed.width }
            : { kind: "absent" },
        opId,
        value: width,
      };
      heightDelta = {
        base:
          confirmed !== undefined
            ? { kind: "present", value: confirmed.height }
            : { kind: "absent" },
        opId,
        value: height,
      };
    }
    this.groupSize.set(groupId, {
      height: heightDelta,
      opId,
      width: widthDelta,
    });
    this.notify();
    return opId;
  }

  recordGroupLabel(groupId: string, label: string): number {
    this.cancelPendingEviction();
    if (this.rejectEditTargetingPendingGroupDelete(groupId)) {
      return this.opSeq;
    }
    this.bumpEditGeneration();
    const opId = this.nextOpId();
    const prev = this.groupLabel.get(groupId);
    const confirmed = this.confirmedServerGroups.get(groupId);
    const base: Baseline<string> = prev
      ? prev.base
      : confirmed
        ? { kind: "present", value: confirmed.label }
        : { kind: "absent" };
    this.groupLabel.set(groupId, { base, opId, value: label });
    this.notify();
    return opId;
  }

  recordOrdinaryGroupMemberChange(
    groupId: string,
    nodeId: string,
    action: "add" | "remove",
  ): number {
    this.cancelPendingEviction();
    if (this.rejectEditTargetingPendingGroupDelete(groupId)) {
      return this.opSeq;
    }
    this.bumpEditGeneration();
    const opId = this.nextOpId();
    let memberMap = this.groupMembers.get(groupId);
    if (!memberMap) {
      memberMap = new Map();
      this.groupMembers.set(groupId, memberMap);
    }
    const existing = memberMap.get(nodeId);
    const confirmedGroup = this.confirmedServerGroups.get(groupId);
    const basePresent = existing
      ? existing.basePresent
      : Boolean(
          confirmedGroup &&
          safeStringArray(confirmedGroup.nodeIds).includes(nodeId),
        );
    memberMap.set(nodeId, { action, basePresent, opId });
    this.notify();
    return opId;
  }

  recordGroupCreate(group: OpsCanvasGroupGeometry): number {
    this.cancelPendingEviction();
    this.bumpEditGeneration();
    const opId = this.nextOpId();
    this.groupDeleted.delete(group.id);
    this.groupCreated.set(group.id, {
      dispatchedOnce: false,
      echoSeen: false,
      group,
      opId,
    });
    this.notify();
    return opId;
  }

  recordGroupDelete(groupId: string): number {
    this.cancelPendingEviction();
    this.bumpEditGeneration();
    const opId = this.nextOpId();
    const pendingCreate = this.groupCreated.get(groupId);
    const inFlightCreate = this.inFlightGroupCreateTrackers.get(groupId);
    const confirmedGroup = this.confirmedServerGroups.get(groupId);
    const isProvablyUnsentLocalCreate =
      Boolean(pendingCreate) &&
      !pendingCreate!.dispatchedOnce &&
      !pendingCreate!.echoSeen &&
      !confirmedGroup &&
      !inFlightCreate;
    this.groupCreated.delete(groupId);
    this.groupPos.delete(groupId);
    this.groupSize.delete(groupId);
    this.groupLabel.delete(groupId);
    this.groupMembers.delete(groupId);
    if (isProvablyUnsentLocalCreate) {
      // R23 [F3] & R24 [P3-4]: Cancel a provably unsent local creation
      // together with all its unsent local deltas cleanly — NO dangling
      // `groupDeleted` tombstone, and clear redundant `pendingPut` if zero
      // unconfirmed deltas remain!
      this.groupDeleted.delete(groupId);
      if (
        !this.hasQueuedLayoutDeltasAfterInFlight() &&
        !this.pendingPutFromConflictRebase
      ) {
        this.pendingPut = false;
      }
      this.notify();
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
      return opId;
    }
    // R24 [P2-1]: Freeze the dispatched creation payload as `baseGroup` when
    // deleting a previously dispatched creation so uncertain/lost (504)
    // settlement NEVER leaves `baseGroup === null` to erase a remote edit!
    const sourceBase =
      confirmedGroup ??
      inFlightCreate?.sentGroup ??
      pendingCreate?.lastDispatchedGroup ??
      null;
    const baseGroup = sourceBase
      ? {
          ...sourceBase,
          nodeIds: [...safeStringArray(sourceBase.nodeIds)],
        }
      : null;
    this.groupDeleted.set(groupId, { baseGroup, opId });
    this.notify();
    return opId;
  }

  recordViewport(
    next: OpsCanvasViewport,
    currentLive: OpsCanvasViewport,
  ): boolean {
    const clampedNext = clampViewportLive(next);
    if (sameViewport(clampedNext, currentLive)) {
      return false;
    }
    this.cancelPendingEviction();
    this.bumpEditGeneration();
    const opId = this.nextOpId();
    this.viewportDelta = {
      base: this.viewportDelta
        ? this.viewportDelta.base
        : this.confirmedViewport
          ? { kind: "present", value: this.confirmedViewport }
          : { kind: "absent" },
      opId,
      value: clampedNext,
    };
    return true;
  }

  recordLens(next: OpsCanvasLens, currentLive: OpsCanvasLens): boolean {
    if (next === currentLive) return false;
    this.cancelPendingEviction();
    this.bumpEditGeneration();
    const opId = this.nextOpId();
    this.lensDelta = {
      base: this.lensDelta
        ? this.lensDelta.base
        : this.confirmedLens
          ? { kind: "present", value: this.confirmedLens }
          : { kind: "absent" },
      opId,
      value: next,
    };
    return true;
  }

  /**
   * Optimistic display overlay for zones (F08): overlays in-flight desired
   * membership intents on top of confirmed `snapshot.zones` strictly for UI
   * rendering and drop-diffing. Layout PUTs NEVER read this overlay.
   */
  getEffectiveZones(
    snapshot: OpsCanvasSnapshotResponse,
  ): OpsCanvasProjectZone[] {
    let zones = safeActiveZones(snapshot.zones);
    if (this.memberTransitions.size === 0) return zones;
    for (const state of this.memberTransitions.values()) {
      if (
        (!state.running && !state.suspendedWaitingForSnapshot) ||
        state.desiredByZone.size === 0
      ) {
        continue;
      }
      const { id: memberId, kind: memberKind } = state.member;
      for (const [zoneId, desired] of state.desiredByZone.entries()) {
        zones = zones.map((zone) => {
          if (zone.zoneId !== zoneId) return zone;
          const rooms = safeStringList(zone.memberRoomIds);
          const agents = safeStringList(zone.memberAgentIds);
          const nextRooms =
            memberKind === "room"
              ? desired === "present"
                ? rooms.includes(memberId)
                  ? rooms
                  : [...rooms, memberId]
                : rooms.filter((id) => id !== memberId)
              : rooms;
          const nextAgents =
            memberKind === "agent"
              ? desired === "present"
                ? agents.includes(memberId)
                  ? agents
                  : [...agents, memberId]
                : agents.filter((id) => id !== memberId)
              : agents;
          const updated: OpsCanvasProjectZone = {
            ...zone,
            memberAgentIds: nextAgents,
            memberRoomIds: nextRooms,
          };
          return {
            ...updated,
            mountedSlotCount: computeZoneMountedSlotCountClient(updated),
          };
        });
      }
    }
    return zones;
  }

  /**
   * Projects a normalized snapshot with surviving unconfirmed local deltas.
   * - `includeSpeculative: false` (layout PUTs & confirmed diffs): strictly uses
   *   confirmed `snapshot.zones`, excludes speculative drop placements & staged
   *   ordinary-group ops, and retains `preservedZoneFrames` while delete/archive
   *   mutations are in flight (F08, F10, F11).
   * - `includeSpeculative: true` (UI display): layers speculative placements and
   *   staged ordinary-group ops for responsive visual feedback.
   */
  projectLayout(
    rawSnapshot: OpsCanvasSnapshotResponse,
    options: {
      readonly includeSpeculative: boolean;
      readonly fallbackLens: OpsCanvasLens;
      readonly fallbackViewport: OpsCanvasViewport;
      readonly stageSize: OpsCanvasStageSize;
      readonly forceInit: boolean;
    },
  ): ProjectedCanvasLayout {
    const snapshot = normalizeOpsCanvasSnapshot(rawSnapshot);
    const targetNodes = snapshot.nodes;
    const liveNodeIds = new Set(targetNodes.map((n) => n.id));
    // F08: Persistable layout projections strictly use confirmed snapshot.zones
    const targetZones = options.includeSpeculative
      ? this.getEffectiveZones(snapshot)
      : safeActiveZones(snapshot.zones);

    const remoteLens = snapshot.layout?.viewMode
      ? normalizeLens(snapshot.layout.viewMode)
      : null;
    const effectiveLens = this.lensDelta
      ? this.lensDelta.value
      : (remoteLens ?? options.fallbackLens);

    const rawMerged = mergeNodeGeometries(
      targetNodes,
      snapshot.edges,
      snapshot.conflicts,
      snapshot.layout?.nodes,
      effectiveLens,
      {
        pinnedNodeIds: this.manuallyMovedNodeIds,
        preservePersisted: !options.includeSpeculative,
      },
    );
    const merged = new Map(rawMerged);

    for (const [nodeId, delta] of this.nodePos.entries()) {
      if (!liveNodeIds.has(nodeId)) continue;
      const base = merged.get(nodeId);
      if (base) {
        merged.set(nodeId, {
          ...base,
          x: delta.x ? delta.x.value : base.x,
          y: delta.y ? delta.y.value : base.y,
        });
      }
    }

    const stagedOrdinaryOpsByGroup = new Map<string, StagedOrdinaryGroupOp[]>();
    if (options.includeSpeculative && this.memberTransitions.size > 0) {
      for (const state of this.memberTransitions.values()) {
        const staged = state.stagedPlacement;
        if (!staged || !liveNodeIds.has(staged.nodeId)) continue;
        const base = merged.get(staged.nodeId);
        if (base) {
          merged.set(staged.nodeId, { ...base, x: staged.x, y: staged.y });
        }
        for (const op of staged.ordinaryGroupOps) {
          let list = stagedOrdinaryOpsByGroup.get(op.groupId);
          if (!list) {
            list = [];
            stagedOrdinaryOpsByGroup.set(op.groupId, list);
          }
          list.push(op);
        }
      }
    }

    const remoteVp = this.resolveEchoedViewportPrecision(
      snapshot.layout?.viewport,
    );
    const effectiveViewport = this.viewportDelta
      ? this.viewportDelta.value
      : options.forceInit
        ? (remoteVp ??
          (merged.size > 0
            ? computeFitViewport([...merged.values()], options.stageSize, 128)
            : options.fallbackViewport))
        : (remoteVp ?? options.fallbackViewport);

    const safeGroups = Array.isArray(snapshot.layout?.groups)
      ? snapshot.layout.groups
      : [];
    const rawReconciledGroups = reconcileZoneCanvasFrames(
      targetZones,
      targetNodes,
      safeGroups,
      rawMerged,
      effectiveViewport,
      options.stageSize,
    );

    const reconciledGroups: OpsCanvasGroupGeometry[] = [];
    const seenGroupIds = new Set<string>();

    for (const remoteGroup of rawReconciledGroups) {
      if (this.groupDeleted.has(remoteGroup.id)) continue;
      seenGroupIds.add(remoteGroup.id);
      // R36 [R35-P2-1]: Never shadow an unsent or un-echoed same-ID local
      // recreate (`G_new`) with a stale remote group (`G_old`) of the same ID.
      const pendingCreate = this.groupCreated.get(remoteGroup.id);
      const baseGroup =
        pendingCreate &&
        (!pendingCreate.dispatchedOnce || !pendingCreate.echoSeen)
          ? pendingCreate.group
          : remoteGroup;
      reconciledGroups.push(
        this.applyGroupDeltas(
          baseGroup,
          liveNodeIds,
          targetZones,
          stagedOrdinaryOpsByGroup.get(remoteGroup.id),
        ),
      );
    }

    for (const [groupId, created] of this.groupCreated.entries()) {
      if (this.groupDeleted.has(groupId) || seenGroupIds.has(groupId)) continue;
      seenGroupIds.add(groupId);
      reconciledGroups.push(
        this.applyGroupDeltas(
          created.group,
          liveNodeIds,
          targetZones,
          stagedOrdinaryOpsByGroup.get(groupId),
        ),
      );
    }

    // F11, R6-06 & R7-06: While an optimistic zone delete/archive is in flight
    // (and NOT authoritatively deleted or cleared to ABSENT), preserve its
    // latest confirmed frame (plus surviving local deltas) in layout PUT payloads.
    if (
      !options.includeSpeculative &&
      this.optimisticLifecycleHiddenZones.size > 0
    ) {
      for (const [
        zoneId,
        held,
      ] of this.optimisticLifecycleHiddenZones.entries()) {
        if (
          seenGroupIds.has(zoneId) ||
          held.authoritativelyDeleted ||
          held.frame.kind !== "present"
        ) {
          continue;
        }
        seenGroupIds.add(zoneId);
        reconciledGroups.push(
          this.applyGroupDeltas(held.frame.value, liveNodeIds, targetZones),
        );
      }
    }

    return {
      effectiveLens,
      effectiveViewport,
      liveNodeIds,
      merged,
      rawMerged,
      rawReconciledGroups,
      reconciledGroups,
      targetNodes,
      targetZones,
    };
  }

  protected applyGroupDeltas(
    group: OpsCanvasGroupGeometry,
    liveNodeIds: ReadonlySet<string>,
    targetZones: readonly OpsCanvasProjectZone[],
    stagedOrdinaryOps?: readonly StagedOrdinaryGroupOp[],
  ): OpsCanvasGroupGeometry {
    let next = group;
    const pos = this.groupPos.get(group.id);
    if (pos) {
      next = {
        ...next,
        x: pos.x ? pos.x.value : next.x,
        y: pos.y ? pos.y.value : next.y,
      };
    }
    const size = this.groupSize.get(group.id);
    if (size) {
      next = {
        ...next,
        height: size.height ? size.height.value : next.height,
        width: size.width ? size.width.value : next.width,
      };
    }
    const label = this.groupLabel.get(group.id);
    if (label) {
      next = { ...next, label: label.value };
    }
    const isZone = targetZones.some((z) => z.zoneId === group.id);
    if (!isZone) {
      const baseMembers = safeStringArray(next.nodeIds).filter((id) =>
        liveNodeIds.has(id),
      );
      const memberMap = this.groupMembers.get(group.id);
      const hasStaged = Boolean(
        stagedOrdinaryOps && stagedOrdinaryOps.length > 0,
      );
      if (memberMap || hasStaged) {
        const mergedMembers = new Set<string>(baseMembers);
        if (memberMap) {
          for (const [nodeId, entry] of memberMap.entries()) {
            if (entry.action === "remove") {
              mergedMembers.delete(nodeId);
            } else if (liveNodeIds.has(nodeId)) {
              mergedMembers.add(nodeId);
            }
          }
        }
        if (stagedOrdinaryOps) {
          for (const op of stagedOrdinaryOps) {
            if (op.action === "remove") {
              mergedMembers.delete(op.nodeId);
            } else if (liveNodeIds.has(op.nodeId)) {
              mergedMembers.add(op.nodeId);
            }
          }
        }
        next = { ...next, nodeIds: [...mergedMembers] };
      } else if (baseMembers.length !== (next.nodeIds?.length ?? 0)) {
        next = { ...next, nodeIds: baseMembers };
      }
    }
    return next;
  }

  resolveLiveGroupMemberIds(
    snapshot: OpsCanvasSnapshotResponse,
    groupId: string,
    stageSize: OpsCanvasStageSize,
    fallbackViewport: OpsCanvasViewport,
    fallbackLens: OpsCanvasLens,
  ): ReadonlySet<string> | null {
    const projected = this.projectLayout(snapshot, {
      fallbackLens,
      fallbackViewport,
      forceInit: false,
      includeSpeculative: false,
      stageSize,
    });
    const liveGroup = projected.reconciledGroups.find((g) => g.id === groupId);
    if (!liveGroup) return null;
    const liveZone = projected.targetZones.find((z) => z.zoneId === groupId);
    if (liveZone) {
      return new Set(resolveZoneMemberNodeIds(liveZone, projected.targetNodes));
    }
    return new Set(
      safeStringArray(liveGroup.nodeIds).filter((id) =>
        projected.liveNodeIds.has(id),
      ),
    );
  }
}
