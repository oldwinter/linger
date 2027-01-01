import { normalizeLens, safeStringArray } from "../ops-canvas-model";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasLens,
  OpsCanvasNodeGeometry,
  OpsCanvasSnapshotResponse,
  OpsCanvasViewport,
} from "../ops-canvas-types";
import {
  clampViewportLive,
  isExactSerializedViewportEcho,
} from "../ops-canvas-viewport";

import { samePersistedGroupGeometry, sameViewport } from "./layout-math";
import type {
  AxisPairDelta,
  FieldDelta,
  GroupMemberOpDelta,
  InFlightFieldTracker,
  InFlightMemberTracker,
  InFlightPosTracker,
  InFlightSizeTracker,
  PendingUncertainPutContext,
  SizePairDelta,
  UncertainDispatchedMemberOp,
  UncertainDispatchedScalars,
} from "./types";

/**
 * R34 [F5]: Computes the expected post-merge persisted group geometry matching
 * Go `SaveLayoutConditional`'s `knownNodeIds` preservation rule:
 * `(dispatched payload G.nodeIds) ∪ (pre-existing base G.nodeIds \ knownNodeIds)`.
 */
export function buildExpectedCommittedGroupById(
  payloadGroupById: ReadonlyMap<string, OpsCanvasGroupGeometry>,
  baseGroups: readonly OpsCanvasGroupGeometry[] | undefined,
  knownNodeIds: ReadonlySet<string>,
): Map<string, OpsCanvasGroupGeometry> {
  const baseById = new Map<string, OpsCanvasGroupGeometry>();
  for (const g of baseGroups ?? []) {
    baseById.set(g.id, g);
  }
  const expectedById = new Map<string, OpsCanvasGroupGeometry>();
  for (const [groupId, sentG] of payloadGroupById.entries()) {
    const baseG = baseById.get(groupId);
    if (!baseG) {
      expectedById.set(groupId, {
        ...sentG,
        nodeIds: [...safeStringArray(sentG.nodeIds)],
      });
      continue;
    }
    const mergedMembers = new Set<string>(safeStringArray(sentG.nodeIds));
    for (const nodeId of safeStringArray(baseG.nodeIds)) {
      if (!knownNodeIds.has(nodeId)) {
        mergedMembers.add(nodeId);
      }
    }
    expectedById.set(groupId, {
      ...sentG,
      nodeIds: [...mergedMembers],
    });
  }
  return expectedById;
}

/**
 * R34 [F4, F8]: Snapshots all non-overridden dispatched member and scalar
 * tracker values right before `clearInFlightTrackers()` on uncertain failure.
 */
export function collectUncertainDispatchedEvidence(trackers: {
  readonly nodeTrackers: ReadonlyMap<string, InFlightPosTracker>;
  readonly groupPosTrackers: ReadonlyMap<string, InFlightPosTracker>;
  readonly groupSizeTrackers: ReadonlyMap<string, InFlightSizeTracker>;
  readonly groupLabelTrackers: ReadonlyMap<
    string,
    InFlightFieldTracker<string>
  >;
  readonly groupMemberTrackers: ReadonlyMap<
    string,
    ReadonlyMap<string, InFlightMemberTracker>
  >;
  readonly viewportTracker: InFlightFieldTracker<OpsCanvasViewport> | null;
  readonly lensTracker: InFlightFieldTracker<OpsCanvasLens> | null;
}): {
  readonly dispatchedMembers: UncertainDispatchedMemberOp[];
  readonly dispatchedScalars: UncertainDispatchedScalars;
} {
  const dispatchedMembers: UncertainDispatchedMemberOp[] = [];
  for (const [groupId, trackerMap] of trackers.groupMemberTrackers.entries()) {
    for (const [nodeId, tracker] of trackerMap.entries()) {
      if (!tracker.remoteOverridden) {
        dispatchedMembers.push({
          action: tracker.action,
          groupId,
          nodeId,
        });
      }
    }
  }
  const nodeX = new Map<string, number>();
  const nodeY = new Map<string, number>();
  for (const [id, t] of trackers.nodeTrackers.entries()) {
    if (t.x && !t.x.remoteOverridden && !t.x.remoteClearedToAbsent) {
      nodeX.set(id, t.x.sent);
    }
    if (t.y && !t.y.remoteOverridden && !t.y.remoteClearedToAbsent) {
      nodeY.set(id, t.y.sent);
    }
  }
  const groupX = new Map<string, number>();
  const groupY = new Map<string, number>();
  for (const [id, t] of trackers.groupPosTrackers.entries()) {
    if (t.x && !t.x.remoteOverridden && !t.x.remoteClearedToAbsent) {
      groupX.set(id, t.x.sent);
    }
    if (t.y && !t.y.remoteOverridden && !t.y.remoteClearedToAbsent) {
      groupY.set(id, t.y.sent);
    }
  }
  const groupW = new Map<string, number>();
  const groupH = new Map<string, number>();
  for (const [id, t] of trackers.groupSizeTrackers.entries()) {
    if (
      t.width &&
      !t.width.remoteOverridden &&
      !t.width.remoteClearedToAbsent
    ) {
      groupW.set(id, t.width.sent);
    }
    if (
      t.height &&
      !t.height.remoteOverridden &&
      !t.height.remoteClearedToAbsent
    ) {
      groupH.set(id, t.height.sent);
    }
  }
  const groupLabel = new Map<string, string>();
  for (const [id, t] of trackers.groupLabelTrackers.entries()) {
    if (!t.remoteOverridden && !t.remoteClearedToAbsent) {
      groupLabel.set(id, t.sent);
    }
  }
  const viewport =
    trackers.viewportTracker &&
    !trackers.viewportTracker.remoteOverridden &&
    !trackers.viewportTracker.remoteClearedToAbsent
      ? trackers.viewportTracker.sent
      : null;
  const lens =
    trackers.lensTracker &&
    !trackers.lensTracker.remoteOverridden &&
    !trackers.lensTracker.remoteClearedToAbsent
      ? trackers.lensTracker.sent
      : null;

  return {
    dispatchedMembers,
    dispatchedScalars: {
      groupH,
      groupLabel,
      groupW,
      groupX,
      groupY,
      lens,
      nodeX,
      nodeY,
      viewport,
    },
  };
}

export interface UncertainConfirmTargetState {
  readonly confirmedServerGroups: Map<string, OpsCanvasGroupGeometry>;
  readonly confirmedServerNodes: Map<string, OpsCanvasNodeGeometry>;
  confirmedLens: OpsCanvasLens | null;
  confirmedViewport: OpsCanvasViewport | null;
  readonly groupCreated: Map<
    string,
    {
      dispatchedOnce: boolean;
      echoSeen: boolean;
      group: OpsCanvasGroupGeometry;
      lastDispatchedGroup?: OpsCanvasGroupGeometry;
      opId: number;
    }
  >;
  readonly groupLabel: Map<string, FieldDelta<string>>;
  readonly groupMembers: Map<string, Map<string, GroupMemberOpDelta>>;
  readonly groupPos: Map<string, AxisPairDelta>;
  readonly groupSize: Map<string, SizePairDelta>;
  lensDelta: FieldDelta<OpsCanvasLens> | null;
  readonly nodePos: Map<string, AxisPairDelta>;
  viewportDelta: FieldDelta<OpsCanvasViewport> | null;
}

/**
 * R34 [F4, F5, F8, F10, N2]: Unified uncertain-504 confirmation pass invoked
 * strictly before idle reconciliation on the confirming authoritative GET.
 * - Retires already-confirmed `opId <= flushedOpId` dispatched deltas (`F10`).
 * - Advances surviving queued successor (`opId > flushedOpId`) baselines AND
 *   synchronously updates `confirmedServerNodes` / `confirmedServerGroups` /
 *   `confirmedViewport` / `confirmedLens` (`F8`).
 * - Validates reverse member confirmations against expected post-merge group
 *   geometry (`F4`, `F5`) with per-group memoization (`N2`).
 */
export function applyUncertainPutConfirmation(
  state: UncertainConfirmTargetState,
  replayLayout: OpsCanvasSnapshotResponse["layout"] | undefined,
  ctx: PendingUncertainPutContext,
): void {
  if (!replayLayout) return;
  const {
    dispatchedMembers,
    dispatchedScalars,
    expectedGroupById,
    flushedOpId,
    materialization: mat,
  } = ctx;

  const replayVp = replayLayout.viewport
    ? clampViewportLive(replayLayout.viewport)
    : null;
  if (state.viewportDelta && replayVp) {
    const isTrackedConfirmed =
      dispatchedScalars.viewport !== null &&
      (sameViewport(dispatchedScalars.viewport, replayVp) ||
        isExactSerializedViewportEcho(dispatchedScalars.viewport, replayVp));
    const isAbsentMatch =
      state.viewportDelta.base.kind === "absent" &&
      mat.untrackedViewportSerialized !== null &&
      sameViewport(mat.untrackedViewportSerialized, replayVp);
    const isPresentRoundedEcho =
      state.viewportDelta.base.kind === "present" &&
      mat.untrackedViewportUnrounded !== null &&
      sameViewport(
        state.viewportDelta.base.value,
        mat.untrackedViewportUnrounded,
      ) &&
      (sameViewport(mat.untrackedViewportUnrounded, replayVp) ||
        isExactSerializedViewportEcho(
          mat.untrackedViewportUnrounded,
          replayVp,
        ));
    if (isTrackedConfirmed || isAbsentMatch || isPresentRoundedEcho) {
      if (state.viewportDelta.opId <= flushedOpId && isTrackedConfirmed) {
        state.viewportDelta = null;
      } else {
        state.viewportDelta.base = { kind: "present", value: replayVp };
      }
      state.confirmedViewport = replayVp;
    }
  }

  const replayLens = replayLayout.viewMode
    ? normalizeLens(replayLayout.viewMode)
    : null;
  if (state.lensDelta && replayLens) {
    const isTrackedConfirmed =
      dispatchedScalars.lens !== null && dispatchedScalars.lens === replayLens;
    const isAbsentMatch =
      mat.untrackedLensSent !== null &&
      state.lensDelta.base.kind === "absent" &&
      replayLens === mat.untrackedLensSent;
    if (isTrackedConfirmed || isAbsentMatch) {
      if (state.lensDelta.opId <= flushedOpId && isTrackedConfirmed) {
        state.lensDelta = null;
      } else {
        state.lensDelta.base = { kind: "present", value: replayLens };
      }
      state.confirmedLens = replayLens;
    }
  }

  const syncConfirmedNodeAxis = (
    id: string,
    payloadN: OpsCanvasNodeGeometry | undefined,
    axis: "x" | "y",
    confirmedVal: number,
  ) => {
    const prev = state.confirmedServerNodes.get(id);
    if (prev) {
      state.confirmedServerNodes.set(id, { ...prev, [axis]: confirmedVal });
    } else if (payloadN) {
      state.confirmedServerNodes.set(id, { ...payloadN, [axis]: confirmedVal });
    }
  };

  const replayNodes = replayLayout.nodes ?? {};
  for (const [id, delta] of state.nodePos.entries()) {
    const replayN = replayNodes[id];
    const payloadN = mat.payloadNodes[id];
    if (!replayN) continue;
    const dispatchedX = dispatchedScalars.nodeX.get(id);
    if (delta.x) {
      const trackedMatch =
        dispatchedX !== undefined && replayN.x === dispatchedX;
      const absentMatch =
        delta.x.base.kind === "absent" &&
        !mat.trackedNodeXIds.has(id) &&
        payloadN !== undefined &&
        replayN.x === payloadN.x;
      if (trackedMatch || absentMatch) {
        syncConfirmedNodeAxis(id, payloadN, "x", replayN.x);
        if (delta.x.opId <= flushedOpId && trackedMatch) {
          delta.x = undefined;
        } else {
          delta.x.base = { kind: "present", value: replayN.x };
        }
      }
    }
    const dispatchedY = dispatchedScalars.nodeY.get(id);
    if (delta.y) {
      const trackedMatch =
        dispatchedY !== undefined && replayN.y === dispatchedY;
      const absentMatch =
        delta.y.base.kind === "absent" &&
        !mat.trackedNodeYIds.has(id) &&
        payloadN !== undefined &&
        replayN.y === payloadN.y;
      if (trackedMatch || absentMatch) {
        syncConfirmedNodeAxis(id, payloadN, "y", replayN.y);
        if (delta.y.opId <= flushedOpId && trackedMatch) {
          delta.y = undefined;
        } else {
          delta.y.base = { kind: "present", value: replayN.y };
        }
      }
    }
    if (!delta.x && !delta.y) {
      state.nodePos.delete(id);
    }
  }

  const replayGroupsById = new Map<string, OpsCanvasGroupGeometry>();
  for (const g of replayLayout.groups ?? []) {
    replayGroupsById.set(g.id, g);
  }

  const syncConfirmedGroupField = <
    K extends "x" | "y" | "width" | "height" | "label",
  >(
    id: string,
    payloadG: OpsCanvasGroupGeometry | undefined,
    field: K,
    confirmedVal: OpsCanvasGroupGeometry[K],
  ) => {
    const prev = state.confirmedServerGroups.get(id);
    if (prev) {
      state.confirmedServerGroups.set(id, { ...prev, [field]: confirmedVal });
    } else if (payloadG) {
      state.confirmedServerGroups.set(id, {
        ...payloadG,
        [field]: confirmedVal,
      });
    }
  };

  // Per-group memoized expected geometry match (`N2`) + member Sets
  const groupMatchCache = new Map<string, boolean>();
  const replayMemberSets = new Map<string, ReadonlySet<string>>();
  const doesGroupMatchExpected = (groupId: string): boolean => {
    const cached = groupMatchCache.get(groupId);
    if (cached !== undefined) return cached;
    const replayG = replayGroupsById.get(groupId);
    const expectedG = expectedGroupById.get(groupId);
    const matched = Boolean(
      replayG && expectedG && samePersistedGroupGeometry(replayG, expectedG),
    );
    groupMatchCache.set(groupId, matched);
    return matched;
  };
  const getReplayMemberSet = (
    groupId: string,
    replayG: OpsCanvasGroupGeometry,
  ): ReadonlySet<string> => {
    let set = replayMemberSets.get(groupId);
    if (!set) {
      set = new Set(safeStringArray(replayG.nodeIds));
      replayMemberSets.set(groupId, set);
    }
    return set;
  };

  // R35/R36 [R34-P2-1, R35-P2-1]: Retire any dispatched `groupCreated`
  // (`opId <= flushedOpId`) once the confirming authoritative GET shows the
  // group present on the server — syncing `confirmedServerGroups` when geometry
  // matches expected, retiring diverged remote edits so the store never stays
  // non-idle, and preserving same-ID recreates (`G_new`) when the server still
  // holds unchanged pre-dispatch `G_old` (proving pre-commit 504).
  for (const [id, created] of state.groupCreated.entries()) {
    if (created.opId > flushedOpId) continue;
    const replayG = replayGroupsById.get(id);
    if (!replayG) continue;
    if (doesGroupMatchExpected(id)) {
      state.confirmedServerGroups.set(id, {
        ...replayG,
        nodeIds: [...safeStringArray(replayG.nodeIds)],
      });
      state.groupCreated.delete(id);
      continue;
    }
    const preDispatchG =
      ctx.preDispatchGroupById?.get(id) ?? state.confirmedServerGroups.get(id);
    if (preDispatchG && samePersistedGroupGeometry(preDispatchG, replayG)) {
      continue;
    }
    state.groupCreated.delete(id);
  }

  for (const [id, delta] of state.groupPos.entries()) {
    const replayG = replayGroupsById.get(id);
    const payloadG = mat.payloadGroupById.get(id);
    if (!replayG) continue;
    const dispatchedX = dispatchedScalars.groupX.get(id);
    if (delta.x) {
      const trackedMatch =
        dispatchedX !== undefined && replayG.x === dispatchedX;
      const absentMatch =
        delta.x.base.kind === "absent" &&
        !mat.trackedGroupXIds.has(id) &&
        payloadG !== undefined &&
        replayG.x === payloadG.x;
      if (trackedMatch || absentMatch) {
        syncConfirmedGroupField(id, payloadG, "x", replayG.x);
        if (delta.x.opId <= flushedOpId && trackedMatch) {
          delta.x = undefined;
        } else {
          delta.x.base = { kind: "present", value: replayG.x };
        }
      }
    }
    const dispatchedY = dispatchedScalars.groupY.get(id);
    if (delta.y) {
      const trackedMatch =
        dispatchedY !== undefined && replayG.y === dispatchedY;
      const absentMatch =
        delta.y.base.kind === "absent" &&
        !mat.trackedGroupYIds.has(id) &&
        payloadG !== undefined &&
        replayG.y === payloadG.y;
      if (trackedMatch || absentMatch) {
        syncConfirmedGroupField(id, payloadG, "y", replayG.y);
        if (delta.y.opId <= flushedOpId && trackedMatch) {
          delta.y = undefined;
        } else {
          delta.y.base = { kind: "present", value: replayG.y };
        }
      }
    }
    if (!delta.x && !delta.y) {
      state.groupPos.delete(id);
    }
  }

  for (const [id, delta] of state.groupSize.entries()) {
    const replayG = replayGroupsById.get(id);
    const payloadG = mat.payloadGroupById.get(id);
    if (!replayG) continue;
    const dispatchedW = dispatchedScalars.groupW.get(id);
    if (delta.width) {
      const trackedMatch =
        dispatchedW !== undefined && replayG.width === dispatchedW;
      const absentMatch =
        delta.width.base.kind === "absent" &&
        !mat.trackedGroupWIds.has(id) &&
        payloadG !== undefined &&
        replayG.width === payloadG.width;
      if (trackedMatch || absentMatch) {
        syncConfirmedGroupField(id, payloadG, "width", replayG.width);
        if (delta.width.opId <= flushedOpId && trackedMatch) {
          delta.width = undefined;
        } else {
          delta.width.base = { kind: "present", value: replayG.width };
        }
      }
    }
    const dispatchedH = dispatchedScalars.groupH.get(id);
    if (delta.height) {
      const trackedMatch =
        dispatchedH !== undefined && replayG.height === dispatchedH;
      const absentMatch =
        delta.height.base.kind === "absent" &&
        !mat.trackedGroupHIds.has(id) &&
        payloadG !== undefined &&
        replayG.height === payloadG.height;
      if (trackedMatch || absentMatch) {
        syncConfirmedGroupField(id, payloadG, "height", replayG.height);
        if (delta.height.opId <= flushedOpId && trackedMatch) {
          delta.height = undefined;
        } else {
          delta.height.base = { kind: "present", value: replayG.height };
        }
      }
    }
    if (!delta.width && !delta.height) {
      state.groupSize.delete(id);
    }
  }

  for (const [id, delta] of state.groupLabel.entries()) {
    const replayG = replayGroupsById.get(id);
    const payloadG = mat.payloadGroupById.get(id);
    if (!replayG) continue;
    const dispatchedLbl = dispatchedScalars.groupLabel.get(id);
    const trackedMatch =
      dispatchedLbl !== undefined && replayG.label === dispatchedLbl;
    const absentMatch =
      delta.base.kind === "absent" &&
      !mat.trackedGroupLabelIds.has(id) &&
      payloadG !== undefined &&
      replayG.label === payloadG.label;
    if (trackedMatch || absentMatch) {
      syncConfirmedGroupField(id, payloadG, "label", replayG.label);
      if (delta.opId <= flushedOpId && trackedMatch) {
        state.groupLabel.delete(id);
      } else {
        delta.base = { kind: "present", value: replayG.label };
      }
    }
  }

  if (dispatchedMembers.length > 0) {
    for (const op of dispatchedMembers) {
      const replayG = replayGroupsById.get(op.groupId);
      if (!replayG || !doesGroupMatchExpected(op.groupId)) continue;
      const memberMap = state.groupMembers.get(op.groupId);
      const pending = memberMap?.get(op.nodeId);
      if (!pending) continue;
      const replayHas = getReplayMemberSet(op.groupId, replayG).has(op.nodeId);
      if (replayHas === (op.action === "add")) {
        if (pending.opId <= flushedOpId) {
          memberMap?.delete(op.nodeId);
          if (memberMap && memberMap.size === 0) {
            state.groupMembers.delete(op.groupId);
          }
        } else {
          pending.basePresent = replayHas;
        }
      }
    }
  }
}
