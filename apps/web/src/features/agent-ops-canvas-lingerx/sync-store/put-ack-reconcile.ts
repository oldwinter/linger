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
import { SyncStoreResyncController } from "./resync-controller";
import type { FieldDelta, InFlightFieldTracker } from "./types";

export abstract class SyncStorePutAck extends SyncStoreResyncController {
  protected mergeConfirmedPutLayout(
    baseLayout: OpsCanvasSnapshotResponse["layout"] | undefined,
    cachedLayout: OpsCanvasSnapshotResponse["layout"] | null,
    serverLayout: OpsCanvasSnapshotResponse["layout"],
    sentUnroundedViewport: OpsCanvasViewport,
    sentCreatedGroupIds: ReadonlySet<string>,
    sentDeletedGroupIds: ReadonlySet<string>,
  ): {
    readonly confirmedWireViewport: OpsCanvasViewport | null;
    readonly reconciledLayout: OpsCanvasSnapshotResponse["layout"];
  } {
    // 1. Viewport (F01, F14, R34 [F3, F9, F10])
    const serverVpRaw = serverLayout.viewport
      ? clampViewportLive(serverLayout.viewport)
      : undefined;
    const preciseServerVp =
      serverVpRaw &&
      isExactSerializedViewportEcho(sentUnroundedViewport, serverVpRaw)
        ? sentUnroundedViewport
        : serverVpRaw;
    const cachedVp = cachedLayout?.viewport
      ? clampViewportLive(cachedLayout.viewport)
      : undefined;

    // R34 [F3]: Detect authoritative `present -> absent` viewport clears
    // independently of tracker ownership so delayed 200 ACK never resurrects
    // a remotely cleared viewport (whether originally present or materialized).
    const viewportClearedToAbsent =
      !cachedVp &&
      (Boolean(this.inFlightViewportTracker?.remoteClearedToAbsent) ||
        this.inFlightAuthoritativeClearedKeys.has("__viewport__") ||
        (cachedLayout !== null && Boolean(baseLayout?.viewport)));
    let nextViewport: OpsCanvasViewport | undefined;
    let confirmedWireViewport: OpsCanvasViewport | null;
    if (viewportClearedToAbsent) {
      nextViewport = undefined;
      confirmedWireViewport = null;
    } else if (
      this.inFlightViewportTracker &&
      !this.inFlightViewportTracker.remoteOverridden
    ) {
      nextViewport = preciseServerVp ?? cachedVp;
      confirmedWireViewport = serverVpRaw ?? cachedVp ?? null;
    } else {
      nextViewport = cachedVp ?? preciseServerVp;
      confirmedWireViewport = cachedVp ?? serverVpRaw ?? null;
    }

    // 2. Lens
    const cachedLens = cachedLayout?.viewMode
      ? normalizeLens(cachedLayout.viewMode)
      : undefined;
    const serverLens = normalizeLens(serverLayout.viewMode);
    const nextLens =
      this.inFlightLensTracker && !this.inFlightLensTracker.remoteOverridden
        ? serverLens
        : (cachedLens ?? serverLens);

    // 3. Nodes: merge (x, y) independently from untouched (width, height) (F01)
    const cachedNodes = cachedLayout?.nodes ?? {};
    const serverNodes = serverLayout.nodes ?? {};
    const allNodeIds = new Set<string>([
      ...Object.keys(cachedNodes),
      ...Object.keys(serverNodes),
    ]);
    const nextNodes: Record<string, OpsCanvasNodeGeometry> = {};
    for (const id of allNodeIds) {
      const cachedN = cachedNodes[id];
      const serverN = serverNodes[id];
      if (!serverN) {
        if (cachedN) nextNodes[id] = cachedN;
        continue;
      }
      const tracker = this.inFlightNodeTrackers.get(id);
      const useServerX = Boolean(tracker?.x && !tracker.x.remoteOverridden);
      const useServerY = Boolean(tracker?.y && !tracker.y.remoteOverridden);
      if (useServerX || useServerY) {
        nextNodes[id] = {
          height: cachedN?.height ?? serverN.height,
          width: cachedN?.width ?? serverN.width,
          x: useServerX ? serverN.x : (cachedN?.x ?? serverN.x),
          y: useServerY ? serverN.y : (cachedN?.y ?? serverN.y),
        };
      } else if (cachedN) {
        // R7-01: Any newer authoritative present geometry in cachedN ALWAYS
        // wins over an earlier ABSENT transition or overridden PUT value!
        nextNodes[id] = cachedN;
      } else if (
        tracker?.x?.remoteClearedToAbsent ||
        tracker?.y?.remoteClearedToAbsent
      ) {
        // R6-01: Server echoed our write and subsequently cleared saved
        // geometry to ABSENT while keeping the live node — preserve ABSENT!
        continue;
      } else if (
        cachedLayout !== null &&
        (Boolean(baseLayout?.nodes?.[id]) ||
          Boolean(tracker?.x?.remoteOverridden) ||
          Boolean(tracker?.y?.remoteOverridden))
      ) {
        // Remote snapshot cleared previously saved geometry to ABSENT.
        continue;
      } else {
        nextNodes[id] = serverN;
      }
    }

    // 4. Groups: per-field tracker merge (pos, size, label, per-member nodeIds — F01, F02)
    const baseGroupById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of baseLayout?.groups ?? []) baseGroupById.set(g.id, g);
    const cachedGroupById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of cachedLayout?.groups ?? []) cachedGroupById.set(g.id, g);
    const serverGroupById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of serverLayout.groups ?? []) serverGroupById.set(g.id, g);

    const orderedGroupIds: string[] = [];
    const seenGroupIds = new Set<string>();
    const pushGroupId = (id: string) => {
      if (!seenGroupIds.has(id)) {
        seenGroupIds.add(id);
        orderedGroupIds.push(id);
      }
    };
    for (const g of serverLayout.groups ?? []) pushGroupId(g.id);
    for (const g of cachedLayout?.groups ?? []) pushGroupId(g.id);

    const nextGroups: OpsCanvasGroupGeometry[] = [];
    for (const id of orderedGroupIds) {
      const baseG = baseGroupById.get(id);
      const cachedG = cachedGroupById.get(id);
      const serverG = serverGroupById.get(id);

      if (!serverG) {
        if (cachedG && !sentDeletedGroupIds.has(id) && !baseG) {
          nextGroups.push(cachedG);
        }
        continue;
      }
      const createTracker = this.inFlightGroupCreateTrackers.get(id);
      if (!cachedG) {
        if (createTracker?.remoteDeleted) {
          // R6-02: Server echoed our group creation and then remotely deleted
          // it before HTTP ACK — retire cleanly without resurrecting it!
          continue;
        }
        const clearedPosTracker = this.inFlightGroupPosTrackers.get(id);
        const clearedSizeTracker = this.inFlightGroupSizeTrackers.get(id);
        const clearedLabelTracker = this.inFlightGroupLabelTrackers.get(id);
        if (
          (!sentCreatedGroupIds.has(id) &&
            this.inFlightAuthoritativeClearedKeys.has(id)) ||
          clearedPosTracker?.x?.remoteClearedToAbsent ||
          clearedPosTracker?.y?.remoteClearedToAbsent ||
          clearedSizeTracker?.width?.remoteClearedToAbsent ||
          clearedSizeTracker?.height?.remoteClearedToAbsent ||
          clearedLabelTracker?.remoteClearedToAbsent
        ) {
          continue;
        }
        if (baseG && !sentCreatedGroupIds.has(id) && cachedLayout !== null) {
          continue;
        }
        nextGroups.push(serverG);
        continue;
      }

      // R36 [R35-P2-1]: When a non-diverged creation/recreate PUT (`G_new`)
      // settles with HTTP 200 while cache still holds stale pre-dispatch
      // `G_old` (or exact echo of `G_new`), commit `serverG` directly so stale
      // `G_old` geometry/label/members never overwrite `G_new` on ACK!
      if (
        sentCreatedGroupIds.has(id) &&
        createTracker &&
        !createTracker.remoteDiverged &&
        !createTracker.remoteDeleted &&
        ((baseG !== undefined && samePersistedGroupGeometry(cachedG, baseG)) ||
          samePersistedGroupGeometry(cachedG, serverG))
      ) {
        nextGroups.push(serverG);
        continue;
      }

      const posTracker = this.inFlightGroupPosTrackers.get(id);
      const sizeTracker = this.inFlightGroupSizeTrackers.get(id);
      const labelTracker = this.inFlightGroupLabelTrackers.get(id);
      const memberTrackerMap = this.inFlightGroupMemberTrackers.get(id);

      const useServerX = Boolean(
        posTracker?.x && !posTracker.x.remoteOverridden,
      );
      const useServerY = Boolean(
        posTracker?.y && !posTracker.y.remoteOverridden,
      );
      const useServerWidth = Boolean(
        sizeTracker?.width && !sizeTracker.width.remoteOverridden,
      );
      const useServerHeight = Boolean(
        sizeTracker?.height && !sizeTracker.height.remoteOverridden,
      );
      const useServerLabel = Boolean(
        labelTracker && !labelTracker.remoteOverridden,
      );

      let nextNodeIds: string[];
      if (memberTrackerMap && memberTrackerMap.size > 0) {
        const mergedMembers = new Set(safeStringArray(cachedG.nodeIds));
        const serverMembers = new Set(safeStringArray(serverG.nodeIds));
        for (const [nodeId, tracker] of memberTrackerMap.entries()) {
          if (tracker.remoteOverridden) continue;
          if (tracker.action === "add" && serverMembers.has(nodeId)) {
            mergedMembers.add(nodeId);
          } else if (
            tracker.action === "remove" &&
            !serverMembers.has(nodeId)
          ) {
            mergedMembers.delete(nodeId);
          }
        }
        nextNodeIds = [...mergedMembers];
      } else {
        nextNodeIds = safeStringArray(cachedG.nodeIds);
      }

      // R20 [P2-06]: Spread `cachedG` (NOT `serverG`) so any non-locally-mutated
      // newer remote metadata (such as group `color`) survives delayed PUT ACK
      // and prevents ACK equality from binding an older PUT's stale ETag!
      nextGroups.push({
        ...cachedG,
        height: useServerHeight ? serverG.height : cachedG.height,
        label: useServerLabel ? serverG.label : cachedG.label,
        nodeIds: nextNodeIds,
        width: useServerWidth ? serverG.width : cachedG.width,
        x: useServerX ? serverG.x : cachedG.x,
        y: useServerY ? serverG.y : cachedG.y,
      });
    }

    return {
      confirmedWireViewport,
      reconciledLayout: {
        ...serverLayout,
        groups: nextGroups,
        nodes: nextNodes,
        viewMode: nextLens,
        viewport: viewportClearedToAbsent
          ? undefined
          : (nextViewport ?? serverLayout.viewport),
      },
    };
  }

  protected ackDeltasAndAdvanceBaselines(
    flushedOpId: number,
    reconciledLayout: OpsCanvasSnapshotResponse["layout"],
    ackMeta: {
      readonly confirmedWireViewport: OpsCanvasViewport | null;
      readonly payloadGroupById: ReadonlyMap<string, OpsCanvasGroupGeometry>;
      readonly payloadLens: OpsCanvasLens;
      readonly payloadNodes: Readonly<Record<string, OpsCanvasNodeGeometry>>;
      readonly payloadViewportSerialized: OpsCanvasViewport;
      readonly payloadViewportUnrounded: OpsCanvasViewport;
      readonly representedNodeIds: ReadonlySet<string>;
      readonly sentCreatedGroupIds: ReadonlySet<string>;
      readonly sentDeletedGroupIds: ReadonlySet<string>;
      readonly sentGroupMemberAdditions: ReadonlyMap<
        string,
        ReadonlySet<string>
      >;
      readonly sentGroupMemberRemovals: ReadonlyMap<
        string,
        ReadonlySet<string>
      >;
    },
  ): { readonly abortedQueuedDelete: boolean } {
    let abortedQueuedDelete = false;
    const confirmedNodes = reconciledLayout.nodes ?? {};
    const confirmedGroupsById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of reconciledLayout.groups ?? []) {
      confirmedGroupsById.set(g.id, g);
    }

    const confirmedVp = reconciledLayout.viewport
      ? clampViewportLive(reconciledLayout.viewport)
      : null;
    const confirmedLens = reconciledLayout.viewMode
      ? normalizeLens(reconciledLayout.viewMode)
      : null;

    // R30/R31 [F1, P2-1..P2-4, P3-2]: Before advancing surviving queued
    // baselines on PUT 200 settlement, reconcile queued fields against
    // intervening authoritative remote changes — advance baselines ONLY on
    // non-overridden local PUT confirmation, own first-time payload
    // materialization, or unchanged baselines (using exact equality for base
    // checks and directional precision echo matching for sent values).
    const reconcileSurvivingScalarOnAck = <T>(
      delta: FieldDelta<T>,
      confirmedVal: T | undefined,
      tracker: InFlightFieldTracker<T> | undefined,
      sentMaterializedVal: T | undefined,
      preserveIfAbsent = false,
      equals: (a: T, b: T) => boolean = (a, b) => a === b,
      matchesSentEcho: (sent: T, remote: T) => boolean = equals,
    ): FieldDelta<T> | undefined => {
      const trackerConfirmedA = Boolean(
        tracker && !tracker.remoteOverridden && !tracker.remoteClearedToAbsent,
      );
      if (confirmedVal === undefined) {
        if (preserveIfAbsent) {
          return delta;
        }
        if (trackerConfirmedA) {
          delta.base = { kind: "absent" };
          return delta;
        }
        if (delta.base.kind === "present") {
          this.conflictDetectedInEditGen = true;
          this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
          return undefined;
        }
        return delta;
      }
      if (matchesSentEcho(delta.value, confirmedVal)) {
        delta.base = { kind: "present", value: confirmedVal };
        return delta;
      }
      if (trackerConfirmedA && matchesSentEcho(tracker!.sent, confirmedVal)) {
        delta.base = { kind: "present", value: confirmedVal };
        return delta;
      }
      if (
        !tracker &&
        sentMaterializedVal !== undefined &&
        matchesSentEcho(sentMaterializedVal, confirmedVal)
      ) {
        delta.base = { kind: "present", value: confirmedVal };
        return delta;
      }
      if (
        delta.base.kind === "present" &&
        equals(confirmedVal, delta.base.value)
      ) {
        return delta;
      }
      this.conflictDetectedInEditGen = true;
      this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
      return undefined;
    };

    this.confirmedServerNodes = new Map(Object.entries(confirmedNodes));
    this.confirmedServerGroups = confirmedGroupsById;
    this.confirmedViewport = confirmedVp;
    if (confirmedLens) this.confirmedLens = confirmedLens;

    for (const [id, delta] of this.nodePos.entries()) {
      const confirmed = confirmedNodes[id];
      const wasRepresented = ackMeta.representedNodeIds.has(id);
      const tracker = this.inFlightNodeTrackers.get(id);
      const payloadNode = ackMeta.payloadNodes[id];
      if (delta.x) {
        if (delta.x.opId <= flushedOpId && wasRepresented) {
          delta.x = undefined;
        } else {
          delta.x = reconcileSurvivingScalarOnAck(
            delta.x,
            confirmed?.x,
            tracker?.x,
            delta.x.base.kind === "absent" ? payloadNode?.x : undefined,
          );
        }
      }
      if (delta.y) {
        if (delta.y.opId <= flushedOpId && wasRepresented) {
          delta.y = undefined;
        } else {
          delta.y = reconcileSurvivingScalarOnAck(
            delta.y,
            confirmed?.y,
            tracker?.y,
            delta.y.base.kind === "absent" ? payloadNode?.y : undefined,
          );
        }
      }
      if (!delta.x && !delta.y) {
        this.nodePos.delete(id);
      }
    }

    for (const [id, delta] of this.groupPos.entries()) {
      const confirmed = confirmedGroupsById.get(id);
      const wasRepresented = ackMeta.payloadGroupById.has(id);
      const supersededBySentDelete = ackMeta.sentDeletedGroupIds.has(id);
      const tracker = this.inFlightGroupPosTrackers.get(id);
      const payloadGroup = ackMeta.payloadGroupById.get(id);
      const preserveIfAbsent = this.groupCreated.has(id);
      if (delta.x) {
        if (delta.x.opId <= flushedOpId && wasRepresented) {
          delta.x = undefined;
        } else if (delta.x.opId <= flushedOpId && supersededBySentDelete) {
          delta.x = undefined;
          this.conflictDetectedInEditGen = true;
          this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
        } else {
          delta.x = reconcileSurvivingScalarOnAck(
            delta.x,
            confirmed?.x,
            tracker?.x,
            delta.x.base.kind === "absent" ? payloadGroup?.x : undefined,
            preserveIfAbsent,
          );
        }
      }
      if (delta.y) {
        if (delta.y.opId <= flushedOpId && wasRepresented) {
          delta.y = undefined;
        } else if (delta.y.opId <= flushedOpId && supersededBySentDelete) {
          delta.y = undefined;
          this.conflictDetectedInEditGen = true;
          this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
        } else {
          delta.y = reconcileSurvivingScalarOnAck(
            delta.y,
            confirmed?.y,
            tracker?.y,
            delta.y.base.kind === "absent" ? payloadGroup?.y : undefined,
            preserveIfAbsent,
          );
        }
      }
      if (!delta.x && !delta.y) {
        this.groupPos.delete(id);
      }
    }

    for (const [id, delta] of this.groupSize.entries()) {
      const confirmed = confirmedGroupsById.get(id);
      const wasRepresented = ackMeta.payloadGroupById.has(id);
      const supersededBySentDelete = ackMeta.sentDeletedGroupIds.has(id);
      const tracker = this.inFlightGroupSizeTrackers.get(id);
      const payloadGroup = ackMeta.payloadGroupById.get(id);
      const preserveIfAbsent = this.groupCreated.has(id);
      if (delta.width) {
        if (delta.width.opId <= flushedOpId && wasRepresented) {
          delta.width = undefined;
        } else if (delta.width.opId <= flushedOpId && supersededBySentDelete) {
          delta.width = undefined;
          this.conflictDetectedInEditGen = true;
          this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
        } else {
          delta.width = reconcileSurvivingScalarOnAck(
            delta.width,
            confirmed?.width,
            tracker?.width,
            delta.width.base.kind === "absent"
              ? payloadGroup?.width
              : undefined,
            preserveIfAbsent,
          );
        }
      }
      if (delta.height) {
        if (delta.height.opId <= flushedOpId && wasRepresented) {
          delta.height = undefined;
        } else if (delta.height.opId <= flushedOpId && supersededBySentDelete) {
          delta.height = undefined;
          this.conflictDetectedInEditGen = true;
          this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
        } else {
          delta.height = reconcileSurvivingScalarOnAck(
            delta.height,
            confirmed?.height,
            tracker?.height,
            delta.height.base.kind === "absent"
              ? payloadGroup?.height
              : undefined,
            preserveIfAbsent,
          );
        }
      }
      if (!delta.width && !delta.height) {
        this.groupSize.delete(id);
      }
    }

    for (const [id, delta] of this.groupLabel.entries()) {
      const wasRepresented = ackMeta.payloadGroupById.has(id);
      if (delta.opId <= flushedOpId && wasRepresented) {
        this.groupLabel.delete(id);
      } else if (
        delta.opId <= flushedOpId &&
        ackMeta.sentDeletedGroupIds.has(id)
      ) {
        this.groupLabel.delete(id);
        this.conflictDetectedInEditGen = true;
        this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
      } else {
        const confirmed = confirmedGroupsById.get(id);
        const tracker = this.inFlightGroupLabelTrackers.get(id);
        const payloadGroup = ackMeta.payloadGroupById.get(id);
        const preserveIfAbsent = this.groupCreated.has(id);
        const reconciled = reconcileSurvivingScalarOnAck(
          delta,
          confirmed?.label,
          tracker,
          delta.base.kind === "absent" ? payloadGroup?.label : undefined,
          preserveIfAbsent,
        );
        if (!reconciled) {
          this.groupLabel.delete(id);
        }
      }
    }

    for (const [groupId, memberMap] of this.groupMembers.entries()) {
      const confirmedG = confirmedGroupsById.get(groupId);
      const confirmedMemberSet = confirmedG
        ? new Set(safeStringArray(confirmedG.nodeIds))
        : null;
      const sentAdds = ackMeta.sentGroupMemberAdditions.get(groupId);
      const sentRemoves = ackMeta.sentGroupMemberRemovals.get(groupId);
      const memberTrackers = this.inFlightGroupMemberTrackers.get(groupId);
      for (const [nodeId, entry] of memberMap.entries()) {
        if (entry.opId <= flushedOpId) {
          // R22 [P2-2]: Acknowledge ONLY if the exact (groupId, nodeId, action)
          // direction was ACTUALLY represented in the outgoing PUT payload!
          // Obsolete/filtered-out ops (e.g. targeting a tombstoned/absent group
          // or non-live node) are explicitly rejected with a conflict!
          const wasExactOpRepresented =
            entry.action === "add"
              ? Boolean(sentAdds?.has(nodeId))
              : Boolean(sentRemoves?.has(nodeId));
          if (wasExactOpRepresented) {
            memberMap.delete(nodeId);
          } else {
            memberMap.delete(nodeId);
            this.conflictDetectedInEditGen = true;
            this.unreportedConflictError = {
              code: "OPS_CANVAS_LAYOUT_CONFLICT",
            };
          }
        } else if (!confirmedMemberSet) {
          if (!this.groupCreated.has(groupId)) {
            memberMap.delete(nodeId);
            this.conflictDetectedInEditGen = true;
            this.unreportedConflictError = {
              code: "OPS_CANVAS_LAYOUT_CONFLICT",
            };
          }
        } else {
          const confirmedHas = confirmedMemberSet.has(nodeId);
          const desiredHas = entry.action === "add";
          const tracker = memberTrackers?.get(nodeId);
          const trackerConfirmedA = Boolean(
            tracker &&
            !tracker.remoteOverridden &&
            confirmedHas === (tracker.action === "add"),
          );
          if (confirmedHas === desiredHas || trackerConfirmedA) {
            entry.basePresent = confirmedHas;
          } else if (confirmedHas !== entry.basePresent) {
            memberMap.delete(nodeId);
            this.conflictDetectedInEditGen = true;
            this.unreportedConflictError = {
              code: "OPS_CANVAS_LAYOUT_CONFLICT",
            };
          }
        }
      }
      if (memberMap.size === 0) {
        this.groupMembers.delete(groupId);
      }
    }

    for (const [id, delta] of this.groupCreated.entries()) {
      const wasRepresented = ackMeta.payloadGroupById.has(id);
      if (delta.opId <= flushedOpId && wasRepresented) {
        this.groupCreated.delete(id);
      }
    }

    // R22/R23 [P2-7 & F1]: Run unified overridden-queued-delete abort guard
    // BEFORE advancing remaining surviving tombstones.
    if (this.abortOverriddenQueuedDeletes(flushedOpId)) {
      abortedQueuedDelete = true;
    }

    for (const [id, tomb] of this.groupDeleted.entries()) {
      if (tomb.opId <= flushedOpId) {
        // R22 [P2-2]: Clear deletion tombstone ONLY when the outgoing PUT
        // actually represented the deletion of a known group (`!inPayload &&
        // inKnownGroupIds`) — never clear a tombstone for an unknown/unseen group!
        if (ackMeta.sentDeletedGroupIds.has(id)) {
          this.groupDeleted.delete(id);
        }
      } else {
        const posTracker = this.inFlightGroupPosTrackers.get(id);
        const sizeTracker = this.inFlightGroupSizeTrackers.get(id);
        const labelTracker = this.inFlightGroupLabelTrackers.get(id);
        const memberTrackers = this.inFlightGroupMemberTrackers.get(id);
        if (ackMeta.sentCreatedGroupIds.has(id)) {
          // R21 [P2-7]: Advance surviving tombstone after local create STRICTLY
          // from A's own created payload (NEVER copying remote-merged fields!).
          const sentCreated = ackMeta.payloadGroupById.get(id);
          if (sentCreated) {
            tomb.baseGroup = {
              ...sentCreated,
              nodeIds: [...safeStringArray(sentCreated.nodeIds)],
            };
          }
        } else if (tomb.baseGroup) {
          // R21/R22 [P2-7]: Advance surviving queued tombstone `baseGroup`
          // STRICTLY by A's own acknowledged local deltas (never absorbing
          // untouched remote edits!).
          const nextBase: OpsCanvasGroupGeometry = {
            ...tomb.baseGroup,
            nodeIds: [...safeStringArray(tomb.baseGroup.nodeIds)],
          };
          if (posTracker?.x) {
            nextBase.x = posTracker.x.sent;
          }
          if (posTracker?.y) {
            nextBase.y = posTracker.y.sent;
          }
          if (sizeTracker?.width) {
            nextBase.width = sizeTracker.width.sent;
          }
          if (sizeTracker?.height) {
            nextBase.height = sizeTracker.height.sent;
          }
          if (labelTracker) {
            nextBase.label = labelTracker.sent;
          }
          if (memberTrackers && memberTrackers.size > 0) {
            const nextMembers = new Set(nextBase.nodeIds);
            for (const [nodeId, tracker] of memberTrackers.entries()) {
              if (tracker.action === "add") {
                nextMembers.add(nodeId);
              } else {
                nextMembers.delete(nodeId);
              }
            }
            nextBase.nodeIds = [...nextMembers];
          }
          tomb.baseGroup = nextBase;
        }
      }
    }

    if (this.viewportDelta) {
      if (this.viewportDelta.opId <= flushedOpId) {
        this.viewportDelta = null;
      } else {
        // R33/R34 [P2-6, F9]: Compare `absent`-baseline untracked viewport
        // materialization strictly against the actual server wire viewport
        // (`confirmedWireViewport`), keeping display-precision restoration
        // separate from wire confirmation evidence!
        const isAbsentMaterialization =
          this.viewportDelta.base.kind === "absent";
        const canMatchPresentRoundedEcho =
          !this.inFlightViewportTracker &&
          this.viewportDelta.base.kind === "present" &&
          sameViewport(
            this.viewportDelta.base.value,
            ackMeta.payloadViewportUnrounded,
          );
        const sentViewportCandidate = this.inFlightViewportTracker
          ? undefined
          : isAbsentMaterialization
            ? ackMeta.payloadViewportSerialized
            : canMatchPresentRoundedEcho
              ? ackMeta.payloadViewportUnrounded
              : undefined;
        const vpConfirmedForCheck =
          isAbsentMaterialization && !this.inFlightViewportTracker
            ? (ackMeta.confirmedWireViewport ?? undefined)
            : (confirmedVp ?? undefined);
        this.viewportDelta =
          reconcileSurvivingScalarOnAck(
            this.viewportDelta,
            vpConfirmedForCheck,
            this.inFlightViewportTracker ?? undefined,
            sentViewportCandidate,
            false,
            sameViewport,
            isAbsentMaterialization && !this.inFlightViewportTracker
              ? sameViewport
              : (sent, remote) =>
                  sameViewport(sent, remote) ||
                  isExactSerializedViewportEcho(sent, remote),
          ) ?? null;
      }
    }

    if (this.lensDelta) {
      if (this.lensDelta.opId <= flushedOpId) {
        this.lensDelta = null;
      } else {
        this.lensDelta =
          reconcileSurvivingScalarOnAck(
            this.lensDelta,
            confirmedLens ?? undefined,
            this.inFlightLensTracker ?? undefined,
            this.lensDelta.base.kind === "absent"
              ? ackMeta.payloadLens
              : undefined,
          ) ?? null;
      }
    }
    return { abortedQueuedDelete };
  }

  /**
   * R4-12: Enqueues an Inspector add/remove membership mutation through the
   * exact same per-member desired-state serializer used by canvas drags.
   */
}
