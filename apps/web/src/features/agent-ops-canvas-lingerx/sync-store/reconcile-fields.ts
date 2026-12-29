import { safeStringArray } from "../ops-canvas-model";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasLens,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectZone,
  OpsCanvasViewport,
} from "../ops-canvas-types";
import { isExactSerializedViewportEcho } from "../ops-canvas-viewport";

import {
  advanceFieldTracker,
  samePersistedGroupGeometry,
  sameViewport,
} from "./layout-math";
import { SyncStoreLifecycle } from "./store-lifecycle";
import type { FieldDelta, InFlightFieldTracker } from "./types";

export abstract class SyncStoreReconcileFields extends SyncStoreLifecycle {
  protected reconcileScalarAxisInFlight(
    tracker: InFlightFieldTracker<number> | undefined,
    remoteVal: number | undefined,
    deltaAxis: FieldDelta<number> | undefined,
    liveEntityExists: boolean,
  ): FieldDelta<number> | undefined {
    if (!tracker) return deltaAxis;
    if (remoteVal === undefined) {
      if (
        liveEntityExists &&
        (tracker.echoSeen || tracker.base.kind === "present")
      ) {
        tracker.remoteOverridden = true;
        tracker.remoteClearedToAbsent = true;
        // R33 [P2-2]: Immediately retire both in-flight and pre-clear present-
        // baseline successors when authoritative absence conclusively overrides
        // the field so any fresh post-clear drag recorded before PUT settlement
        // cleanly initializes from current confirmed `absent`.
        if (
          deltaAxis &&
          (deltaAxis.opId <= this.inFlightOpId ||
            deltaAxis.base.kind === "present")
        ) {
          this.conflictDetectedInEditGen = true;
          return undefined;
        }
      }
      return deltaAxis;
    }
    const status = advanceFieldTracker(tracker, remoteVal, (a, b) => a === b);
    if (!deltaAxis) return undefined;
    // R30/R32 [F2, F5]: Advance delta baseline on authoritative matching echo
    // for BOTH original in-flight deltas and queued successors, and also
    // advance a queued successor whenever the authoritative remote value
    // already equals `deltaAxis.value` independently of tracker override.
    if (status === "echo") {
      deltaAxis.base = { kind: "present", value: remoteVal };
    } else if (status === "overridden" && deltaAxis.opId <= this.inFlightOpId) {
      this.conflictDetectedInEditGen = true;
      return undefined;
    } else if (
      deltaAxis.opId > this.inFlightOpId &&
      remoteVal === deltaAxis.value
    ) {
      deltaAxis.base = { kind: "present", value: remoteVal };
    }
    return deltaAxis;
  }

  protected reconcileScalarAxisIdle(
    deltaAxis: FieldDelta<number> | undefined,
    remoteVal: number | undefined,
    prevConfirmedVal: number | undefined,
  ): FieldDelta<number> | undefined {
    if (!deltaAxis) return undefined;
    if (remoteVal === undefined) {
      // R34 [F2]: Authoritative absence retires any pre-clear `present`-baseline
      // untracked axis immediately (including queued successors `opId > inFlightOpId`)
      // while preserving genuine `absent`-baseline first edits.
      if (deltaAxis.base.kind === "present") {
        this.conflictDetectedInEditGen = true;
        return undefined;
      }
      return deltaAxis;
    }
    if (remoteVal === deltaAxis.value) {
      deltaAxis.base = { kind: "present", value: remoteVal };
      return deltaAxis;
    }
    const serverChanged =
      prevConfirmedVal === undefined ||
      remoteVal !== prevConfirmedVal ||
      deltaAxis.base.kind === "absent" ||
      remoteVal !== deltaAxis.base.value;
    if (
      serverChanged &&
      (!this.putInFlight || deltaAxis.opId <= this.inFlightOpId)
    ) {
      this.conflictDetectedInEditGen = true;
      return undefined;
    }
    return deltaAxis;
  }

  protected reconcileNodeDeltas(
    liveNodeIds: ReadonlySet<string>,
    remoteNodes: Record<string, OpsCanvasNodeGeometry>,
    isAuthoritativeFullSnapshot: boolean,
    skipTopologyAbsencePruning = false,
  ): void {
    // Advance per-axis in-flight trackers strictly on authoritative full
    // snapshots (R18 [P2-04] & R24 [P2-4]: non-authoritative projections never
    // fabricate echoSeen or remoteOverridden!).
    if (this.putInFlight && isAuthoritativeFullSnapshot) {
      for (const [nodeId, tracker] of this.inFlightNodeTrackers.entries()) {
        const remote = remoteNodes[nodeId];
        const delta = this.nodePos.get(nodeId);
        const live = skipTopologyAbsencePruning || liveNodeIds.has(nodeId);
        const nextX = this.reconcileScalarAxisInFlight(
          tracker.x,
          remote?.x,
          delta?.x,
          live,
        );
        const nextY = this.reconcileScalarAxisInFlight(
          tracker.y,
          remote?.y,
          delta?.y,
          live,
        );
        if (delta) {
          delta.x = nextX;
          delta.y = nextY;
          if (!delta.x && !delta.y) {
            this.nodePos.delete(nodeId);
          }
        }
      }
    }

    for (const [nodeId, delta] of this.nodePos.entries()) {
      if (!skipTopologyAbsencePruning && !liveNodeIds.has(nodeId)) {
        this.conflictDetectedInEditGen = true;
        this.nodePos.delete(nodeId);
        continue;
      }
      const inFlight = this.putInFlight
        ? this.inFlightNodeTrackers.get(nodeId)
        : undefined;
      const remote = remoteNodes[nodeId];
      const prevConfirmed = this.confirmedServerNodes.get(nodeId);
      if (!inFlight?.x) {
        delta.x = this.reconcileScalarAxisIdle(
          delta.x,
          remote?.x,
          prevConfirmed?.x,
        );
      }
      if (!inFlight?.y) {
        delta.y = this.reconcileScalarAxisIdle(
          delta.y,
          remote?.y,
          prevConfirmed?.y,
        );
      }
      if (!delta.x && !delta.y) {
        this.nodePos.delete(nodeId);
      }
    }
  }

  /**
   * R21/R22 [P2-6]: True when `groupId` is a brand-new local group creation
   * that has NEVER existed in confirmed remote state and has NOT yet been
   * echoed by any authoritative snapshot (persisted on `groupCreated[groupId]`
   * across failed attempts!). A pre-creation visibility GET omitting this group
   * MUST NOT treat its absence as remote group deletion!
   */
  protected isUnEchoedGroupCreation(groupId: string): boolean {
    const created = this.groupCreated.get(groupId);
    if (created) {
      if (!created.dispatchedOnce) {
        return true;
      }
      if (created.echoSeen) {
        return false;
      }
      const createTracker = this.inFlightGroupCreateTrackers.get(groupId);
      if (createTracker) {
        return !createTracker.echoSeen && !createTracker.remoteDeleted;
      }
      return true;
    }
    const createTracker = this.inFlightGroupCreateTrackers.get(groupId);
    if (createTracker) {
      return !createTracker.echoSeen && !createTracker.remoteDeleted;
    }
    return false;
  }

  protected reconcileGroupDeltas(
    liveNodeIds: ReadonlySet<string>,
    liveZoneById: ReadonlyMap<string, OpsCanvasProjectZone>,
    remoteGroupById: ReadonlyMap<string, OpsCanvasGroupGeometry>,
    isAuthoritativeFullSnapshot: boolean,
    skipTopologyAbsencePruning = false,
  ): void {
    // R34 [F3]: Track authoritative `present -> absent` live-zone / group
    // clears during an in-flight PUT independently of tracker ownership so
    // delayed 200 ACK never resurrects an untracked cleared frame.
    if (this.putInFlight && isAuthoritativeFullSnapshot) {
      for (const groupId of this.confirmedServerGroups.keys()) {
        if (
          !remoteGroupById.has(groupId) &&
          !this.isUnEchoedGroupCreation(groupId)
        ) {
          this.inFlightAuthoritativeClearedKeys.add(groupId);
        }
      }
      for (const groupId of remoteGroupById.keys()) {
        this.inFlightAuthoritativeClearedKeys.delete(groupId);
      }
    }

    const shouldPruneAbsentGroup = (groupId: string): boolean => {
      if (
        this.groupCreated.has(groupId) ||
        liveZoneById.has(groupId) ||
        this.optimisticLifecycleHiddenZones.has(groupId)
      ) {
        return false;
      }
      if (!skipTopologyAbsencePruning) {
        return true;
      }
      // R28 [F2]: On a layout-only public ACK, omitting a previously confirmed
      // ordinary group (absent from live zones and lifecycle holds) proves
      // explicit group deletion, while edits for newly synthesized zones stay
      // preserved until full authoritative topology arrives.
      return this.confirmedServerGroups.has(groupId);
    };
    // 0. R6-02, R22 [P2-6] & R23 [F9]: Track creation echo followed by remote
    // deletion STRICTLY on trusted authoritative server snapshots (NEVER on
    // non-authoritative external setQueryData projections!) so neither
    // persistent `created.echoSeen` nor in-flight trackers can be fabricated.
    if (isAuthoritativeFullSnapshot) {
      const createCandidateIds = new Set<string>([
        ...this.groupCreated.keys(),
        ...(this.putInFlight ? this.inFlightGroupCreateTrackers.keys() : []),
      ]);
      for (const groupId of createCandidateIds) {
        const created = this.groupCreated.get(groupId);
        const tracker = this.putInFlight
          ? this.inFlightGroupCreateTrackers.get(groupId)
          : undefined;
        if (remoteGroupById.has(groupId)) {
          const remoteG = remoteGroupById.get(groupId)!;
          const preExistingGroup =
            tracker?.preDispatchGroup ??
            this.confirmedServerGroups.get(groupId);
          // R36 [R35-P2-1]: Never mark an unsent creation (`!dispatchedOnce`)
          // echoed from an older same-ID server group (`G_old`), and ignore
          // unchanged pre-existing `G_old` on pre-commit visibility GETs while
          // a same-ID recreate (`G_new`) is dispatched but un-echoed.
          if (created && created.dispatchedOnce) {
            const expectedCreated =
              this.inFlightExpectedGroupById.get(groupId) ??
              created.lastDispatchedGroup ??
              created.group;
            const isStalePreExisting =
              !created.echoSeen &&
              preExistingGroup !== undefined &&
              samePersistedGroupGeometry(preExistingGroup, remoteG) &&
              !samePersistedGroupGeometry(expectedCreated, remoteG);
            if (!isStalePreExisting) {
              created.echoSeen = true;
            }
          }
          if (tracker) {
            const expectedTracked =
              this.inFlightExpectedGroupById.get(groupId) ?? tracker.sentGroup;
            const isStalePreExisting =
              !tracker.echoSeen &&
              preExistingGroup !== undefined &&
              samePersistedGroupGeometry(preExistingGroup, remoteG) &&
              !samePersistedGroupGeometry(expectedTracked, remoteG);
            if (!isStalePreExisting) {
              tracker.echoSeen = true;
              if (!samePersistedGroupGeometry(remoteG, expectedTracked)) {
                tracker.remoteDiverged = true;
              }
            }
          }
        } else if (
          (created?.dispatchedOnce && created.echoSeen) ||
          tracker?.echoSeen
        ) {
          if (tracker) tracker.remoteDeleted = true;
          const maxOp = this.putInFlight
            ? this.inFlightOpId
            : Number.MAX_SAFE_INTEGER;
          if (
            created &&
            created.dispatchedOnce &&
            created.echoSeen &&
            created.opId <= maxOp
          ) {
            this.conflictDetectedInEditGen = true;
            this.groupCreated.delete(groupId);
          }
          const pos = this.groupPos.get(groupId);
          if (pos && pos.opId <= maxOp) {
            this.conflictDetectedInEditGen = true;
            this.groupPos.delete(groupId);
          }
          const size = this.groupSize.get(groupId);
          if (size && size.opId <= maxOp) {
            this.conflictDetectedInEditGen = true;
            this.groupSize.delete(groupId);
          }
          const label = this.groupLabel.get(groupId);
          if (label && label.opId <= maxOp) {
            this.conflictDetectedInEditGen = true;
            this.groupLabel.delete(groupId);
          }
          const memberMap = this.groupMembers.get(groupId);
          if (memberMap) {
            for (const [nodeId, entry] of memberMap.entries()) {
              if (entry.opId <= maxOp) {
                this.conflictDetectedInEditGen = true;
                memberMap.delete(nodeId);
              }
            }
            if (memberMap.size === 0) {
              this.groupMembers.delete(groupId);
            }
          }
        }
      }
    }

    // 1. Group position (R18 [P2-04] & R24 [P2-4]: independent x vs y,
    // authoritative full snapshots only for in-flight echo/override!)
    if (this.putInFlight && isAuthoritativeFullSnapshot) {
      for (const [
        groupId,
        tracker,
      ] of this.inFlightGroupPosTrackers.entries()) {
        const remote = remoteGroupById.get(groupId);
        const delta = this.groupPos.get(groupId);
        const nextX = this.reconcileScalarAxisInFlight(
          tracker.x,
          remote?.x,
          delta?.x,
          true,
        );
        const nextY = this.reconcileScalarAxisInFlight(
          tracker.y,
          remote?.y,
          delta?.y,
          true,
        );
        if (delta) {
          delta.x = nextX;
          delta.y = nextY;
          if (!delta.x && !delta.y) {
            this.groupPos.delete(groupId);
          }
        }
      }
    }
    for (const [groupId, delta] of this.groupPos.entries()) {
      const remote = remoteGroupById.get(groupId);
      if (!remote) {
        if (shouldPruneAbsentGroup(groupId)) {
          this.conflictDetectedInEditGen = true;
          this.groupPos.delete(groupId);
          continue;
        }
        // R33 [P2-3]: When a live zone has no persisted group entry on
        // authoritative idle reconciliation, evaluate each axis against
        // `undefined` so pre-clear `present` baselines retire with conflict
        // while genuinely `absent`-baseline first edits stay preserved.
        if (isAuthoritativeFullSnapshot && !this.groupCreated.has(groupId)) {
          const inFlight = this.putInFlight
            ? this.inFlightGroupPosTrackers.get(groupId)
            : undefined;
          if (!inFlight?.x) {
            delta.x = this.reconcileScalarAxisIdle(
              delta.x,
              undefined,
              undefined,
            );
          }
          if (!inFlight?.y) {
            delta.y = this.reconcileScalarAxisIdle(
              delta.y,
              undefined,
              undefined,
            );
          }
          if (!delta.x && !delta.y) {
            this.groupPos.delete(groupId);
          }
        }
        continue;
      }
      if (this.isUnEchoedGroupCreation(groupId)) {
        continue;
      }
      const inFlight = this.putInFlight
        ? this.inFlightGroupPosTrackers.get(groupId)
        : undefined;
      const prev = this.confirmedServerGroups.get(groupId);
      if (!inFlight?.x) {
        delta.x = this.reconcileScalarAxisIdle(delta.x, remote.x, prev?.x);
      }
      if (!inFlight?.y) {
        delta.y = this.reconcileScalarAxisIdle(delta.y, remote.y, prev?.y);
      }
      if (!delta.x && !delta.y) {
        this.groupPos.delete(groupId);
      }
    }

    // 2. Group size (R18 [P2-04] & R24 [P2-4]: independent width vs height,
    // authoritative full snapshots only for in-flight echo/override!)
    if (this.putInFlight && isAuthoritativeFullSnapshot) {
      for (const [
        groupId,
        tracker,
      ] of this.inFlightGroupSizeTrackers.entries()) {
        const remote = remoteGroupById.get(groupId);
        const delta = this.groupSize.get(groupId);
        const nextW = this.reconcileScalarAxisInFlight(
          tracker.width,
          remote?.width,
          delta?.width,
          true,
        );
        const nextH = this.reconcileScalarAxisInFlight(
          tracker.height,
          remote?.height,
          delta?.height,
          true,
        );
        if (delta) {
          delta.width = nextW;
          delta.height = nextH;
          if (!delta.width && !delta.height) {
            this.groupSize.delete(groupId);
          }
        }
      }
    }
    for (const [groupId, delta] of this.groupSize.entries()) {
      const remote = remoteGroupById.get(groupId);
      if (!remote) {
        if (shouldPruneAbsentGroup(groupId)) {
          this.conflictDetectedInEditGen = true;
          this.groupSize.delete(groupId);
          continue;
        }
        // R33 [P2-3]: Evaluate cleared live-zone persisted frames against
        // `undefined` so pre-clear `present` baselines retire with conflict
        // while genuinely `absent`-baseline first edits stay preserved.
        if (isAuthoritativeFullSnapshot && !this.groupCreated.has(groupId)) {
          const inFlight = this.putInFlight
            ? this.inFlightGroupSizeTrackers.get(groupId)
            : undefined;
          if (!inFlight?.width) {
            delta.width = this.reconcileScalarAxisIdle(
              delta.width,
              undefined,
              undefined,
            );
          }
          if (!inFlight?.height) {
            delta.height = this.reconcileScalarAxisIdle(
              delta.height,
              undefined,
              undefined,
            );
          }
          if (!delta.width && !delta.height) {
            this.groupSize.delete(groupId);
          }
        }
        continue;
      }
      if (this.isUnEchoedGroupCreation(groupId)) {
        continue;
      }
      const inFlight = this.putInFlight
        ? this.inFlightGroupSizeTrackers.get(groupId)
        : undefined;
      const prev = this.confirmedServerGroups.get(groupId);
      if (!inFlight?.width) {
        delta.width = this.reconcileScalarAxisIdle(
          delta.width,
          remote.width,
          prev?.width,
        );
      }
      if (!inFlight?.height) {
        delta.height = this.reconcileScalarAxisIdle(
          delta.height,
          remote.height,
          prev?.height,
        );
      }
      if (!delta.width && !delta.height) {
        this.groupSize.delete(groupId);
      }
    }

    // 3. Group label (R24 [P2-4]: authoritative full snapshots only for in-flight)
    if (this.putInFlight && isAuthoritativeFullSnapshot) {
      for (const [
        groupId,
        tracker,
      ] of this.inFlightGroupLabelTrackers.entries()) {
        const remote = remoteGroupById.get(groupId);
        if (!remote) {
          if (this.isUnEchoedGroupCreation(groupId)) {
            continue;
          }
          if (tracker.echoSeen || tracker.base.kind === "present") {
            tracker.remoteOverridden = true;
            tracker.remoteClearedToAbsent = true;
            const delta = this.groupLabel.get(groupId);
            if (
              delta &&
              (delta.opId <= this.inFlightOpId || delta.base.kind === "present")
            ) {
              // R20/R33 [P2-07, P2-2]: Record conflict when an authoritative GET
              // shows remote group deletion overriding an in-flight or pre-clear rename!
              this.conflictDetectedInEditGen = true;
              this.groupLabel.delete(groupId);
            }
          }
          continue;
        }
        const status = advanceFieldTracker(
          tracker,
          remote.label,
          (a, b) => a === b,
        );
        const delta = this.groupLabel.get(groupId);
        if (!delta) continue;
        if (status === "echo") {
          delta.base = { kind: "present", value: remote.label };
        } else if (status === "overridden" && delta.opId <= this.inFlightOpId) {
          this.conflictDetectedInEditGen = true;
          this.groupLabel.delete(groupId);
        } else if (
          delta.opId > this.inFlightOpId &&
          remote.label === delta.value
        ) {
          delta.base = { kind: "present", value: remote.label };
        }
      }
    }
    for (const [groupId, delta] of this.groupLabel.entries()) {
      const remote = remoteGroupById.get(groupId);
      if (!remote) {
        if (shouldPruneAbsentGroup(groupId)) {
          this.conflictDetectedInEditGen = true;
          this.groupLabel.delete(groupId);
          continue;
        }
        // R33/R34 [P2-3, F2]: Evaluate cleared live-zone persisted frames
        // against `undefined` so pre-clear `present` label baselines retire
        // immediately (including queued successors) while keeping absent first edits.
        if (
          isAuthoritativeFullSnapshot &&
          !this.groupCreated.has(groupId) &&
          !(this.putInFlight && this.inFlightGroupLabelTrackers.has(groupId)) &&
          delta.base.kind === "present"
        ) {
          this.conflictDetectedInEditGen = true;
          this.groupLabel.delete(groupId);
        }
        continue;
      }
      if (this.isUnEchoedGroupCreation(groupId)) {
        continue;
      }
      if (this.putInFlight && this.inFlightGroupLabelTrackers.has(groupId)) {
        continue;
      }
      if (remote.label === delta.value) {
        delta.base = { kind: "present", value: remote.label };
        continue;
      }
      const prev = this.confirmedServerGroups.get(groupId);
      const serverChanged =
        !prev ||
        remote.label !== prev.label ||
        delta.base.kind === "absent" ||
        remote.label !== delta.base.value;
      if (
        serverChanged &&
        (!this.putInFlight || delta.opId <= this.inFlightOpId)
      ) {
        this.conflictDetectedInEditGen = true;
        this.groupLabel.delete(groupId);
      }
    }

    // 4. Ordinary-group per-member echo & override tracking (F02 & R24 [P2-4]:
    // authoritative full snapshots only so non-authoritative projections never
    // fabricate echoSeen and erase uncommitted member additions!)
    if (this.putInFlight && isAuthoritativeFullSnapshot) {
      for (const [
        groupId,
        trackerMap,
      ] of this.inFlightGroupMemberTrackers.entries()) {
        const remote = remoteGroupById.get(groupId);
        const pendingMap = this.groupMembers.get(groupId);
        if (!remote) {
          // R21 [P2-6]: Do NOT discard member additions on a pre-creation
          // visibility GET before the server has ever echoed the new group!
          if (this.isUnEchoedGroupCreation(groupId)) {
            continue;
          }
          for (const [nodeId, tracker] of trackerMap.entries()) {
            tracker.remoteOverridden = true;
            const pending = pendingMap?.get(nodeId);
            if (pending && pending.opId <= this.inFlightOpId) {
              this.conflictDetectedInEditGen = true;
              pendingMap?.delete(nodeId);
            }
          }
          if (pendingMap && pendingMap.size === 0) {
            this.groupMembers.delete(groupId);
          }
          continue;
        }
        const remoteSet = new Set(safeStringArray(remote.nodeIds));
        const createTracker = this.inFlightGroupCreateTrackers.get(groupId);
        const createdSentMembers = createTracker
          ? new Set(safeStringArray(createTracker.sentGroup.nodeIds))
          : null;
        // R34 [F4, F5, N2]: Compute expected post-merge whole-group match ONCE
        // per group so a competing writer's divergent group edit (e.g., color
        // changed blue -> red alongside adding `t1`) cannot provisionally
        // advance a queued reverse member removal's `basePresent` before `504`.
        const expectedGroup = this.inFlightExpectedGroupById.get(groupId);
        const groupMatchesExpected =
          expectedGroup !== undefined &&
          samePersistedGroupGeometry(remote, expectedGroup);
        for (const [nodeId, tracker] of trackerMap.entries()) {
          const remoteHas = remoteSet.has(nodeId);
          const sentHas = tracker.action === "add";
          // R33 [P2-1]: Once a newly created group is observed present on the
          // server with a dispatched member already missing, mark that member
          // tracker overridden even if the initial echo GET was skipped.
          const divergedFromCreatedGroup =
            createdSentMembers !== null &&
            createTracker!.echoSeen &&
            sentHas &&
            createdSentMembers.has(nodeId) &&
            !remoteHas;
          if (!tracker.remoteOverridden && remoteHas === sentHas) {
            tracker.echoSeen = true;
            const pending = pendingMap?.get(nodeId);
            if (
              pending &&
              (pending.opId <= this.inFlightOpId || groupMatchesExpected)
            ) {
              pending.basePresent = remoteHas;
            }
          } else if (
            tracker.remoteOverridden ||
            tracker.echoSeen ||
            divergedFromCreatedGroup ||
            remoteHas !== tracker.basePresent
          ) {
            tracker.remoteOverridden = true;
            const pending = pendingMap?.get(nodeId);
            if (pending && pending.opId <= this.inFlightOpId) {
              this.conflictDetectedInEditGen = true;
              pendingMap?.delete(nodeId);
            } else if (pending && remoteHas === (pending.action === "add")) {
              pending.basePresent = remoteHas;
            }
          }
        }
        if (pendingMap && pendingMap.size === 0) {
          this.groupMembers.delete(groupId);
        }
      }
    }

    for (const [groupId, memberMap] of this.groupMembers.entries()) {
      const remoteG = remoteGroupById.get(groupId);
      if (!remoteG && !this.groupCreated.has(groupId)) {
        this.conflictDetectedInEditGen = true;
        this.groupMembers.delete(groupId);
        continue;
      }
      if (isAuthoritativeFullSnapshot && remoteG) {
        const remoteSet = new Set(safeStringArray(remoteG.nodeIds));
        const inFlightTrackers = this.putInFlight
          ? this.inFlightGroupMemberTrackers.get(groupId)
          : undefined;
        for (const [nodeId, entry] of memberMap.entries()) {
          if (inFlightTrackers?.has(nodeId)) continue;
          const remoteHas = remoteSet.has(nodeId);
          const desiredHas = entry.action === "add";
          if (remoteHas === desiredHas) {
            entry.basePresent = remoteHas;
          } else if (
            remoteHas !== entry.basePresent &&
            !this.isUnEchoedGroupCreation(groupId) &&
            (!this.putInFlight || entry.opId <= this.inFlightOpId)
          ) {
            this.conflictDetectedInEditGen = true;
            memberMap.delete(nodeId);
          }
        }
      }
      if (!skipTopologyAbsencePruning) {
        for (const nodeId of memberMap.keys()) {
          if (!liveNodeIds.has(nodeId)) {
            this.conflictDetectedInEditGen = true;
            memberMap.delete(nodeId);
          }
        }
      }
      if (memberMap.size === 0) {
        this.groupMembers.delete(groupId);
      }
    }

    // 5. R19 [P2-6], R23 [F3] & R24 [P2-2]: Detect local group deletion vs
    // concurrent remote group edit, retire ANY deletion tombstone unconditionally
    // on authoritative absence when no pending/in-flight creation can still
    // materialize the group, and conservatively conflict unknown tombstones if
    // present on server!
    for (const [groupId, tomb] of this.groupDeleted.entries()) {
      const remote = remoteGroupById.get(groupId);
      const hasPendingOrInFlightCreation =
        this.groupCreated.has(groupId) ||
        (this.putInFlight && this.inFlightGroupCreateTrackers.has(groupId));
      if (!remote) {
        // R27 [P2-4]: Never retire a surviving tombstone on authoritative
        // absence while a post-settlement `forceRebase` GET is still pending
        // (e.g. a delayed precommit retry GET `e` settling AFTER `504` armed
        // forced rebase `e+1`). Genuine absence after the forced GET satisfies
        // `forceRebase` still retires the tombstone cleanly.
        if (
          isAuthoritativeFullSnapshot &&
          !hasPendingOrInFlightCreation &&
          !this.hasPendingForceRebase()
        ) {
          this.groupDeleted.delete(groupId);
        }
        continue;
      }
      if (
        isAuthoritativeFullSnapshot &&
        tomb.baseGroup === null &&
        !hasPendingOrInFlightCreation
      ) {
        this.groupDeleted.delete(groupId);
        this.conflictDetectedInEditGen = true;
        this.deleteConflictDetectedInEditGen = true;
        continue;
      }
      if (
        tomb.baseGroup &&
        !samePersistedGroupGeometry(remote, tomb.baseGroup) &&
        (!this.putInFlight || tomb.opId <= this.inFlightOpId)
      ) {
        this.groupDeleted.delete(groupId);
        this.conflictDetectedInEditGen = true;
        this.deleteConflictDetectedInEditGen = true;
      }
    }
  }

  protected reconcileViewportAndLensDeltas(
    remoteVp: OpsCanvasViewport | null,
    remoteLens: OpsCanvasLens | null,
    isAuthoritativeFullSnapshot: boolean,
  ): void {
    if (remoteVp) {
      if (this.putInFlight && isAuthoritativeFullSnapshot) {
        this.inFlightAuthoritativeClearedKeys.delete("__viewport__");
      }
      if (this.putInFlight && this.inFlightViewportTracker) {
        if (isAuthoritativeFullSnapshot) {
          // R6-08 / R32 [F3, F5]: Use exact serialized-echo matching ONLY
          // (never round both sides) so a genuine remote precision edit (e.g.
          // 0.253955 after echo 0.254 from local 0.254032) is recognized as a
          // remote override before ACK, keep `remoteOverridden` permanently
          // sticky once set, and advance a queued successor baseline whenever
          // the authoritative remote value already matches it.
          const tracker = this.inFlightViewportTracker;
          const isEcho =
            sameViewport(remoteVp, tracker.sent) ||
            isExactSerializedViewportEcho(tracker.sent, remoteVp);
          let status: "echo" | "overridden" | "unchanged" = "unchanged";
          if (tracker.remoteOverridden) {
            status = "overridden";
          } else if (isEcho) {
            tracker.echoSeen = true;
            status = "echo";
          } else {
            const differsFromBase =
              tracker.base.kind === "absent" ||
              !sameViewport(remoteVp, tracker.base.value);
            if (tracker.echoSeen || differsFromBase) {
              tracker.remoteOverridden = true;
              status = "overridden";
            }
          }
          if (status === "echo" && this.viewportDelta) {
            this.viewportDelta.base = { kind: "present", value: remoteVp };
          } else if (
            status === "overridden" &&
            this.viewportDelta &&
            this.viewportDelta.opId <= this.inFlightOpId
          ) {
            this.conflictDetectedInEditGen = true;
            this.viewportDelta = null;
          } else if (
            this.viewportDelta &&
            this.viewportDelta.opId > this.inFlightOpId &&
            (sameViewport(remoteVp, this.viewportDelta.value) ||
              isExactSerializedViewportEcho(this.viewportDelta.value, remoteVp))
          ) {
            this.viewportDelta.base = { kind: "present", value: remoteVp };
          }
        }
      } else if (this.viewportDelta) {
        const matchesDelta =
          sameViewport(remoteVp, this.viewportDelta.value) ||
          isExactSerializedViewportEcho(this.viewportDelta.value, remoteVp);
        if (matchesDelta) {
          this.viewportDelta.base = { kind: "present", value: remoteVp };
        } else {
          const serverChanged =
            (this.confirmedViewport !== null &&
              !sameViewport(this.confirmedViewport, remoteVp)) ||
            this.viewportDelta.base.kind === "absent" ||
            !sameViewport(this.viewportDelta.base.value, remoteVp);
          if (
            serverChanged &&
            (!this.putInFlight || this.viewportDelta.opId <= this.inFlightOpId)
          ) {
            this.conflictDetectedInEditGen = true;
            this.viewportDelta = null;
          }
        }
      }
    } else if (isAuthoritativeFullSnapshot) {
      // R34 [F3]: Detect authoritative `present -> absent` viewport clears
      // independently of whether the in-flight PUT owned a viewport tracker.
      if (this.putInFlight && this.confirmedViewport !== null) {
        this.inFlightAuthoritativeClearedKeys.add("__viewport__");
      }
      if (
        this.putInFlight &&
        this.inFlightViewportTracker &&
        (this.inFlightViewportTracker.echoSeen ||
          this.inFlightViewportTracker.base.kind === "present")
      ) {
        this.inFlightViewportTracker.remoteOverridden = true;
        this.inFlightViewportTracker.remoteClearedToAbsent = true;
        if (
          this.viewportDelta &&
          (this.viewportDelta.opId <= this.inFlightOpId ||
            this.viewportDelta.base.kind === "present")
        ) {
          this.conflictDetectedInEditGen = true;
          this.viewportDelta = null;
        }
      } else if (
        this.viewportDelta &&
        this.viewportDelta.base.kind === "present"
      ) {
        this.conflictDetectedInEditGen = true;
        this.viewportDelta = null;
      }
    }

    if (remoteLens) {
      if (this.putInFlight && this.inFlightLensTracker) {
        if (isAuthoritativeFullSnapshot) {
          const status = advanceFieldTracker(
            this.inFlightLensTracker,
            remoteLens,
            (a, b) => a === b,
          );
          if (status === "echo" && this.lensDelta) {
            this.lensDelta.base = { kind: "present", value: remoteLens };
          } else if (
            status === "overridden" &&
            this.lensDelta &&
            this.lensDelta.opId <= this.inFlightOpId
          ) {
            this.conflictDetectedInEditGen = true;
            this.lensDelta = null;
          } else if (
            this.lensDelta &&
            this.lensDelta.opId > this.inFlightOpId &&
            remoteLens === this.lensDelta.value
          ) {
            this.lensDelta.base = { kind: "present", value: remoteLens };
          }
        }
      } else if (this.lensDelta) {
        if (remoteLens === this.lensDelta.value) {
          this.lensDelta.base = { kind: "present", value: remoteLens };
        } else {
          const serverChanged =
            (this.confirmedLens !== null &&
              this.confirmedLens !== remoteLens) ||
            this.lensDelta.base.kind === "absent" ||
            this.lensDelta.base.value !== remoteLens;
          if (
            serverChanged &&
            (!this.putInFlight || this.lensDelta.opId <= this.inFlightOpId)
          ) {
            this.conflictDetectedInEditGen = true;
            this.lensDelta = null;
          }
        }
      }
    }
  }
}
