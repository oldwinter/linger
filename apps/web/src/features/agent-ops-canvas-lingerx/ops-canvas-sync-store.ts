import type { QueryClient } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  type TeamHubClient,
  TeamHubError,
} from "@/features/teamhub/teamhub-client";

import {
  areCanvasLayoutsEqual,
  mergeNodeGeometries,
  normalizeLens,
  prepareLayoutUpdatePayload,
  safeIdString,
  safeStringArray,
  sanitizeDetailReason,
} from "./ops-canvas-model";
import type {
  OpsCanvasActionError,
  OpsCanvasGroupGeometry,
  OpsCanvasLens,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectZone,
  OpsCanvasSnapshotResponse,
  OpsCanvasStageSize,
  OpsCanvasViewport,
} from "./ops-canvas-types";
import { clampViewportLive, computeFitViewport } from "./ops-canvas-viewport";
import {
  type OpsCanvasZoneMemberRef,
  computeZoneMountedSlotCountClient,
  normalizeProjectZone,
  reconcileZoneCanvasFrames,
  resolveZoneMemberNodeIds,
  safeActiveZones,
  safeStringList,
} from "./ops-canvas-zone-model";

export function opsCanvasSnapshotQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "ops-canvas-snapshot"] as const;
}

function extractSyncError(error: unknown): OpsCanvasActionError {
  if (error instanceof TeamHubError) {
    const firstDetail =
      Array.isArray(error.details) && error.details.length > 0
        ? (error.details[0] as { reason?: unknown } | undefined)
        : undefined;
    return {
      code: error.code,
      detailReason: sanitizeDetailReason(firstDetail?.reason),
    };
  }
  return { code: "UNKNOWN" };
}

export function sameViewport(
  a: OpsCanvasViewport | null | undefined,
  b: OpsCanvasViewport | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) < 1e-6 &&
    Math.abs(a.y - b.y) < 1e-6 &&
    Math.abs(a.zoom - b.zoom) < 1e-9
  );
}

/**
 * Single-point snapshot normalization at ingestion (P2-09, P2-10):
 * - Strips null/malformed nodes, edges, conflicts, queue rules, groups, and zones.
 * - Normalizes numeric/string node identity fields (`roomId`, `agentId`, `taskId`,
 *   `parentRoomId`, `automationId`, `approvalId`) once so downstream handoff endpoint
 *   lookup, zone membership, mobile outline, and equality checks never see raw numbers
 *   or throw on malformed entries.
 */
export function normalizeOpsCanvasSnapshot(
  raw: OpsCanvasSnapshotResponse,
): OpsCanvasSnapshotResponse {
  if (!raw || typeof raw !== "object") return raw;

  const nodes: OpsCanvasNode[] = [];
  if (Array.isArray(raw.nodes)) {
    for (const item of raw.nodes) {
      if (!item || typeof item !== "object") continue;
      const id = safeIdString(item.id);
      if (!id) continue;
      const roomId = safeIdString(item.roomId) || undefined;
      const agentId = safeIdString(item.agentId) || undefined;
      const taskId = safeIdString(item.taskId) || undefined;
      const parentRoomId = safeIdString(item.parentRoomId) || undefined;
      const automationId = safeIdString(item.automationId) || undefined;
      const approvalId = safeIdString(item.approvalId) || undefined;
      nodes.push({
        ...item,
        agentId,
        approvalId,
        automationId,
        blockedBy: safeStringArray(item.blockedBy),
        id,
        parentRoomId,
        roomId,
        taskId,
      });
    }
  }

  const edges = Array.isArray(raw.edges)
    ? raw.edges.filter((edge) =>
        Boolean(edge && typeof edge === "object" && safeIdString(edge.id)),
      )
    : [];

  const conflicts = Array.isArray(raw.conflicts)
    ? raw.conflicts.filter((conflict) =>
        Boolean(
          conflict &&
          typeof conflict === "object" &&
          safeIdString(conflict.conflictId),
        ),
      )
    : [];

  const queueRules = Array.isArray(raw.queueRules)
    ? raw.queueRules.filter((rule) =>
        Boolean(rule && typeof rule === "object" && safeIdString(rule.ruleId)),
      )
    : [];

  const rawLayout = raw.layout;
  const safeGroups: OpsCanvasGroupGeometry[] = [];
  if (Array.isArray(rawLayout?.groups)) {
    for (const group of rawLayout.groups) {
      if (!group || typeof group !== "object") continue;
      const id = safeIdString(group.id);
      if (!id) continue;
      safeGroups.push({
        ...group,
        id,
        label: typeof group.label === "string" ? group.label : "",
        nodeIds: safeStringArray(group.nodeIds),
      });
    }
  }

  const safeNodesLayout: Record<string, OpsCanvasNodeGeometry> = {};
  if (rawLayout?.nodes && typeof rawLayout.nodes === "object") {
    for (const [key, geom] of Object.entries(rawLayout.nodes)) {
      if (!geom || typeof geom !== "object") continue;
      const id = safeIdString(key);
      if (!id) continue;
      safeNodesLayout[id] = geom;
    }
  }

  const safeZones = Array.isArray(raw.zones)
    ? safeActiveZones(raw.zones)
    : raw.zones;

  return {
    ...raw,
    conflicts,
    edges,
    layout: rawLayout
      ? {
          ...rawLayout,
          groups: safeGroups,
          nodes: safeNodesLayout,
          viewMode: normalizeLens(rawLayout.viewMode),
          viewport: rawLayout.viewport
            ? clampViewportLive(rawLayout.viewport)
            : rawLayout.viewport,
        }
      : rawLayout,
    nodes,
    queueRules,
    zones: safeZones,
  };
}

interface NodePosDelta {
  opId: number;
  baseX: number | undefined;
  baseY: number | undefined;
  x: number;
  y: number;
}

interface GroupPosDelta {
  opId: number;
  baseX: number | undefined;
  baseY: number | undefined;
  x: number;
  y: number;
}

interface GroupSizeDelta {
  opId: number;
  baseWidth: number | undefined;
  baseHeight: number | undefined;
  width: number;
  height: number;
}

interface GroupLabelDelta {
  opId: number;
  baseLabel: string | undefined;
  label: string;
}

interface GroupMemberDelta {
  opId: number;
  add: Set<string>;
  remove: Set<string>;
}

interface GroupCreateDelta {
  opId: number;
  group: OpsCanvasGroupGeometry;
}

interface GroupDeleteTombstone {
  opId: number;
}

interface ViewportDelta {
  opId: number;
  base: OpsCanvasViewport | null;
  value: OpsCanvasViewport;
}

interface LensDelta {
  opId: number;
  base: OpsCanvasLens | null;
  value: OpsCanvasLens;
}

interface SpeculativeNodePos {
  readonly gen: number;
  readonly x: number;
  readonly y: number;
}

interface MembershipIntentEntry {
  readonly zoneId: string;
  readonly member: OpsCanvasZoneMemberRef;
  desired: "present" | "absent";
  running: boolean;
  latestOpId: number;
}

interface PendingLayoutPutContext {
  client: TeamHubClient;
  queryClient: QueryClient;
  stageSize: OpsCanvasStageSize;
  fallbackViewport: OpsCanvasViewport;
  fallbackLens: OpsCanvasLens;
  onError?: (err: OpsCanvasActionError) => void;
}

export interface ProjectedCanvasLayout {
  readonly liveNodeIds: ReadonlySet<string>;
  readonly merged: Map<string, OpsCanvasNodeGeometry>;
  readonly rawMerged: Map<string, OpsCanvasNodeGeometry>;
  readonly reconciledGroups: OpsCanvasGroupGeometry[];
  readonly rawReconciledGroups: OpsCanvasGroupGeometry[];
  readonly targetNodes: OpsCanvasNode[];
  readonly targetZones: OpsCanvasProjectZone[];
  readonly effectiveViewport: OpsCanvasViewport;
  readonly effectiveLens: OpsCanvasLens;
}

export interface ZoneMembershipDropParams {
  readonly client: TeamHubClient;
  readonly queryClient: QueryClient;
  readonly nodeId: string;
  readonly nodeGen: number;
  readonly member: OpsCanvasZoneMemberRef;
  readonly enteredZoneIds: readonly string[];
  readonly leftZoneIds: readonly string[];
  readonly droppedPos: { readonly x: number; readonly y: number };
  readonly stageSize: OpsCanvasStageSize;
  readonly fallbackViewport: OpsCanvasViewport;
  readonly fallbackLens: OpsCanvasLens;
  readonly onNotice?: (counts: {
    readonly mounted: number;
    readonly revoked: number;
  }) => void;
  readonly onError?: (err: OpsCanvasActionError) => void;
  readonly onInvalidate?: () => void;
}

function mutateZoneMemberInSnapshot(
  snapshot: OpsCanvasSnapshotResponse,
  zoneId: string,
  member: OpsCanvasZoneMemberRef,
  mode: "add" | "remove",
): OpsCanvasSnapshotResponse {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  const existing = safeActiveZones(snapshot.zones);
  const nextZones = existing.map((zone) => {
    if (zone.zoneId !== zoneId) return zone;
    const rooms = safeStringList(zone.memberRoomIds);
    const agents = safeStringList(zone.memberAgentIds);
    const nextRooms =
      member.kind === "room"
        ? mode === "add"
          ? rooms.includes(member.id)
            ? rooms
            : [...rooms, member.id]
          : rooms.filter((id) => id !== member.id)
        : rooms;
    const nextAgents =
      member.kind === "agent"
        ? mode === "add"
          ? agents.includes(member.id)
            ? agents
            : [...agents, member.id]
          : agents.filter((id) => id !== member.id)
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
  return {
    ...snapshot,
    zones: nextZones,
  };
}

function upsertExistingZoneInSnapshot(
  snapshot: OpsCanvasSnapshotResponse,
  rawZone: OpsCanvasProjectZone | null | undefined,
): OpsCanvasSnapshotResponse {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  const zone = normalizeProjectZone(rawZone);
  if (!zone) return snapshot;
  const existing = safeActiveZones(snapshot.zones);
  const idx = existing.findIndex((item) => item.zoneId === zone.zoneId);
  // P1-08: Never resurrect a zone that was deleted by SSE while an add-member
  // POST was in flight.
  if (idx < 0) return snapshot;
  if (zone.archivedAt) {
    return {
      ...snapshot,
      zones: existing.filter((item) => item.zoneId !== zone.zoneId),
    };
  }
  return {
    ...snapshot,
    zones: existing.map((item, i) => (i === idx ? zone : item)),
  };
}

/**
 * QueryClient-scoped per-tenant synchronization store (P1-01..P1-09, P2-02, P2-03).
 * Owns the field-level unconfirmed delta ledger, advancing server baselines,
 * serialized coalesced layout PUT queue, read-epoch guard, speculative zone-drop
 * overlay, and serialized per-(zone, member) membership intent queue so all state
 * survives component unmounts/remounts cleanly.
 */
export class OpsCanvasTenantSyncStore {
  readonly tenantId: string;

  private version = 0;
  private listeners = new Set<() => void>();

  private opSeq = 0;
  private writeEpoch = 0;
  private lastConfirmedLayout: OpsCanvasSnapshotResponse["layout"] | null =
    null;

  // Authoritative confirmed server layout fields (strictly separated from auto-layout fallback)
  private confirmedServerNodes = new Map<string, OpsCanvasNodeGeometry>();
  private confirmedServerGroups = new Map<string, OpsCanvasGroupGeometry>();
  private confirmedViewport: OpsCanvasViewport | null = null;
  private confirmedLens: OpsCanvasLens | null = null;
  private hasHydratedConfirmed = false;

  // Field-level unconfirmed local deltas
  private nodePos = new Map<string, NodePosDelta>();
  private groupPos = new Map<string, GroupPosDelta>();
  private groupSize = new Map<string, GroupSizeDelta>();
  private groupLabel = new Map<string, GroupLabelDelta>();
  private groupMembers = new Map<string, GroupMemberDelta>();
  private groupCreated = new Map<string, GroupCreateDelta>();
  private groupDeleted = new Map<string, GroupDeleteTombstone>();
  private viewportDelta: ViewportDelta | null = null;
  private lensDelta: LensDelta | null = null;

  // Speculative zone-drop positions (rendered in UI while zone membership API is in flight,
  // strictly excluded from unrelated layout PUTs until confirmed — P1-09)
  private nodeGen = new Map<string, number>();
  private speculativeNodePos = new Map<string, SpeculativeNodePos>();

  // Serialized layout PUT queue (max 1 in-flight + 1 coalesced pending per tenant)
  private putInFlight = false;
  private inFlightOpId = 0;
  private pendingPut = false;
  private lastPutContext: PendingLayoutPutContext | null = null;

  // Serialized per-(zone, member) membership intent queue (P1-07)
  private membershipIntents = new Map<string, MembershipIntentEntry>();

  constructor(tenantId: string) {
    this.tenantId = tenantId;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getVersion(): number {
    return this.version;
  }

  private notify(): void {
    this.version += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private nextOpId(): number {
    this.opSeq += 1;
    return this.opSeq;
  }

  getWriteEpoch(): number {
    return this.writeEpoch;
  }

  advanceWriteEpoch(
    confirmedLayout?: OpsCanvasSnapshotResponse["layout"],
  ): number {
    this.writeEpoch += 1;
    if (confirmedLayout) {
      this.lastConfirmedLayout = confirmedLayout;
    }
    return this.writeEpoch;
  }

  bumpNodeGen(nodeId: string): number {
    const next = (this.nodeGen.get(nodeId) ?? 0) + 1;
    this.nodeGen.set(nodeId, next);
    // Clear any stale speculative position from a superseded zone drop immediately
    this.speculativeNodePos.delete(nodeId);
    return next;
  }

  getNodeGen(nodeId: string): number {
    return this.nodeGen.get(nodeId) ?? 0;
  }

  setSpeculativeNodePos(
    nodeId: string,
    gen: number,
    x: number,
    y: number,
  ): void {
    this.speculativeNodePos.set(nodeId, { gen, x, y });
    this.notify();
  }

  clearSpeculativeNodePos(nodeId: string, expectedGen?: number): void {
    const existing = this.speculativeNodePos.get(nodeId);
    if (!existing) return;
    if (expectedGen !== undefined && existing.gen !== expectedGen) return;
    this.speculativeNodePos.delete(nodeId);
    this.notify();
  }

  isGroupLocallyCreated(groupId: string): boolean {
    return this.groupCreated.has(groupId) && !this.groupDeleted.has(groupId);
  }

  /**
   * Reconciles a newly fetched or pushed snapshot against our write epoch and
   * confirmed baselines:
   * - Discards stale snapshot GET layouts whose read started before a committed PUT (P1-06).
   * - Drops any local delta whose field genuinely changed on the server away from
   *   its confirmed baseline (P1-04).
   * - Updates confirmed server baselines (strictly from `snapshot.layout`, never auto-layout).
   */
  reconcileIncomingSnapshot(
    raw: OpsCanvasSnapshotResponse,
    readStartEpoch?: number,
  ): OpsCanvasSnapshotResponse {
    const normalized = normalizeOpsCanvasSnapshot(raw);

    if (
      readStartEpoch !== undefined &&
      readStartEpoch < this.writeEpoch &&
      this.lastConfirmedLayout
    ) {
      return {
        ...normalized,
        layout: this.lastConfirmedLayout,
      };
    }

    this.reconcileWithRemoteSnapshot(normalized);
    return normalized;
  }

  reconcileWithRemoteSnapshot(snapshot: OpsCanvasSnapshotResponse): void {
    const normalized = normalizeOpsCanvasSnapshot(snapshot);
    const liveNodeIds = new Set(normalized.nodes.map((n) => n.id));
    const remoteNodes = normalized.layout?.nodes ?? {};
    const remoteGroups = Array.isArray(normalized.layout?.groups)
      ? normalized.layout.groups
      : [];
    const remoteGroupById = new Map<string, OpsCanvasGroupGeometry>();
    for (const group of remoteGroups) {
      remoteGroupById.set(group.id, group);
    }

    const remoteVp = normalized.layout?.viewport
      ? clampViewportLive(normalized.layout.viewport)
      : null;
    const remoteLens = normalized.layout?.viewMode
      ? normalizeLens(normalized.layout.viewMode)
      : null;

    if (this.hasHydratedConfirmed) {
      // Prune deleted nodes and supersede node deltas whose confirmed server value
      // genuinely changed away from our delta's baseline (P1-02, P1-04).
      for (const [nodeId, delta] of this.nodePos.entries()) {
        if (!liveNodeIds.has(nodeId)) {
          this.nodePos.delete(nodeId);
          continue;
        }
        const remote = remoteNodes[nodeId];
        if (!remote) continue;
        const prevConfirmed = this.confirmedServerNodes.get(nodeId);
        const serverMovedFromPrev =
          prevConfirmed !== undefined &&
          (remote.x !== prevConfirmed.x || remote.y !== prevConfirmed.y);
        const serverMovedFromBase =
          delta.baseX !== undefined &&
          delta.baseY !== undefined &&
          (remote.x !== delta.baseX || remote.y !== delta.baseY);
        const matchesDelta = remote.x === delta.x && remote.y === delta.y;
        if (
          !matchesDelta &&
          (serverMovedFromPrev || serverMovedFromBase) &&
          (!this.putInFlight || delta.opId <= this.inFlightOpId)
        ) {
          this.nodePos.delete(nodeId);
        }
      }

      for (const nodeId of this.speculativeNodePos.keys()) {
        if (!liveNodeIds.has(nodeId)) {
          this.speculativeNodePos.delete(nodeId);
        }
      }

      // Reconcile group field deltas against remote changes
      for (const [groupId, delta] of this.groupPos.entries()) {
        const remote = remoteGroupById.get(groupId);
        if (!remote) {
          if (!this.groupCreated.has(groupId)) {
            this.groupPos.delete(groupId);
          }
          continue;
        }
        const prev = this.confirmedServerGroups.get(groupId);
        const serverChanged =
          (prev !== undefined &&
            (remote.x !== prev.x || remote.y !== prev.y)) ||
          (delta.baseX !== undefined &&
            delta.baseY !== undefined &&
            (remote.x !== delta.baseX || remote.y !== delta.baseY));
        const matches = remote.x === delta.x && remote.y === delta.y;
        if (
          !matches &&
          serverChanged &&
          (!this.putInFlight || delta.opId <= this.inFlightOpId)
        ) {
          this.groupPos.delete(groupId);
        }
      }

      for (const [groupId, delta] of this.groupSize.entries()) {
        const remote = remoteGroupById.get(groupId);
        if (!remote) {
          if (!this.groupCreated.has(groupId)) {
            this.groupSize.delete(groupId);
          }
          continue;
        }
        const prev = this.confirmedServerGroups.get(groupId);
        const serverChanged =
          (prev !== undefined &&
            (remote.width !== prev.width || remote.height !== prev.height)) ||
          (delta.baseWidth !== undefined &&
            delta.baseHeight !== undefined &&
            (remote.width !== delta.baseWidth ||
              remote.height !== delta.baseHeight));
        const matches =
          remote.width === delta.width && remote.height === delta.height;
        if (
          !matches &&
          serverChanged &&
          (!this.putInFlight || delta.opId <= this.inFlightOpId)
        ) {
          this.groupSize.delete(groupId);
        }
      }

      for (const [groupId, delta] of this.groupLabel.entries()) {
        const remote = remoteGroupById.get(groupId);
        if (!remote) {
          if (!this.groupCreated.has(groupId)) {
            this.groupLabel.delete(groupId);
          }
          continue;
        }
        const prev = this.confirmedServerGroups.get(groupId);
        const serverChanged =
          (prev !== undefined && remote.label !== prev.label) ||
          (delta.baseLabel !== undefined && remote.label !== delta.baseLabel);
        if (
          remote.label !== delta.label &&
          serverChanged &&
          (!this.putInFlight || delta.opId <= this.inFlightOpId)
        ) {
          this.groupLabel.delete(groupId);
        }
      }

      for (const [groupId, delta] of this.groupMembers.entries()) {
        if (!remoteGroupById.has(groupId) && !this.groupCreated.has(groupId)) {
          this.groupMembers.delete(groupId);
          continue;
        }
        for (const id of delta.add) {
          if (!liveNodeIds.has(id)) delta.add.delete(id);
        }
        for (const id of delta.remove) {
          if (!liveNodeIds.has(id)) delta.remove.delete(id);
        }
        if (delta.add.size === 0 && delta.remove.size === 0) {
          this.groupMembers.delete(groupId);
        }
      }

      // Remote viewport/lens changes supersede untouched or older in-flight values
      if (remoteVp && this.viewportDelta) {
        const serverChanged =
          !sameViewport(this.confirmedViewport, remoteVp) ||
          (this.viewportDelta.base !== null &&
            !sameViewport(this.viewportDelta.base, remoteVp));
        if (
          serverChanged &&
          !sameViewport(remoteVp, this.viewportDelta.value) &&
          (!this.putInFlight || this.viewportDelta.opId <= this.inFlightOpId)
        ) {
          this.viewportDelta = null;
        }
      }
      if (remoteLens && this.lensDelta) {
        const serverChanged =
          this.confirmedLens !== remoteLens ||
          (this.lensDelta.base !== null && this.lensDelta.base !== remoteLens);
        if (
          serverChanged &&
          remoteLens !== this.lensDelta.value &&
          (!this.putInFlight || this.lensDelta.opId <= this.inFlightOpId)
        ) {
          this.lensDelta = null;
        }
      }
    }

    // Refresh confirmed server baselines strictly from snapshot.layout
    this.confirmedServerNodes = new Map(Object.entries(remoteNodes));
    this.confirmedServerGroups = remoteGroupById;
    if (remoteVp) this.confirmedViewport = remoteVp;
    if (remoteLens) this.confirmedLens = remoteLens;
    this.hasHydratedConfirmed = true;
  }

  recordNodePos(nodeId: string, x: number, y: number): number {
    const opId = this.nextOpId();
    const prev = this.nodePos.get(nodeId);
    const confirmed = this.confirmedServerNodes.get(nodeId);
    this.nodePos.set(nodeId, {
      baseX: prev ? prev.baseX : confirmed?.x,
      baseY: prev ? prev.baseY : confirmed?.y,
      opId,
      x,
      y,
    });
    this.notify();
    return opId;
  }

  recordGroupPos(groupId: string, x: number, y: number): number {
    const opId = this.nextOpId();
    const prev = this.groupPos.get(groupId);
    const confirmed = this.confirmedServerGroups.get(groupId);
    this.groupPos.set(groupId, {
      baseX: prev ? prev.baseX : confirmed?.x,
      baseY: prev ? prev.baseY : confirmed?.y,
      opId,
      x,
      y,
    });
    this.notify();
    return opId;
  }

  recordGroupSize(groupId: string, width: number, height: number): number {
    const opId = this.nextOpId();
    const prev = this.groupSize.get(groupId);
    const confirmed = this.confirmedServerGroups.get(groupId);
    this.groupSize.set(groupId, {
      baseHeight: prev ? prev.baseHeight : confirmed?.height,
      baseWidth: prev ? prev.baseWidth : confirmed?.width,
      height,
      opId,
      width,
    });
    this.notify();
    return opId;
  }

  recordGroupLabel(groupId: string, label: string): number {
    const opId = this.nextOpId();
    const prev = this.groupLabel.get(groupId);
    const confirmed = this.confirmedServerGroups.get(groupId);
    this.groupLabel.set(groupId, {
      baseLabel: prev ? prev.baseLabel : confirmed?.label,
      label,
      opId,
    });
    this.notify();
    return opId;
  }

  recordOrdinaryGroupMemberChange(
    groupId: string,
    nodeId: string,
    action: "add" | "remove",
  ): number {
    const opId = this.nextOpId();
    const existing = this.groupMembers.get(groupId);
    const add = new Set(existing?.add);
    const remove = new Set(existing?.remove);
    if (action === "add") {
      add.add(nodeId);
      remove.delete(nodeId);
    } else {
      remove.add(nodeId);
      add.delete(nodeId);
    }
    this.groupMembers.set(groupId, { add, opId, remove });
    this.notify();
    return opId;
  }

  recordGroupCreate(group: OpsCanvasGroupGeometry): number {
    const opId = this.nextOpId();
    this.groupDeleted.delete(group.id);
    this.groupCreated.set(group.id, { group, opId });
    this.notify();
    return opId;
  }

  recordGroupDelete(groupId: string): number {
    const opId = this.nextOpId();
    // P2-02: Always keep a versioned deletion tombstone even if the group was
    // created locally while a creation PUT is still in flight, so acknowledging
    // the creation PUT never resurrects the deleted group.
    this.groupCreated.delete(groupId);
    this.groupPos.delete(groupId);
    this.groupSize.delete(groupId);
    this.groupLabel.delete(groupId);
    this.groupMembers.delete(groupId);
    this.groupDeleted.set(groupId, { opId });
    this.notify();
    return opId;
  }

  /**
   * P2-03: Only marks viewport dirty if the incoming viewport genuinely differs
   * from the current live viewport (stationary clicks never mark viewport dirty).
   */
  recordViewport(
    next: OpsCanvasViewport,
    currentLive: OpsCanvasViewport,
  ): boolean {
    const clampedNext = clampViewportLive(next);
    if (sameViewport(clampedNext, currentLive)) {
      return false;
    }
    const opId = this.nextOpId();
    this.viewportDelta = {
      base: this.viewportDelta
        ? this.viewportDelta.base
        : this.confirmedViewport,
      opId,
      value: clampedNext,
    };
    return true;
  }

  recordLens(next: OpsCanvasLens, currentLive: OpsCanvasLens): boolean {
    if (next === currentLive) return false;
    const opId = this.nextOpId();
    this.lensDelta = {
      base: this.lensDelta ? this.lensDelta.base : this.confirmedLens,
      opId,
      value: next,
    };
    return true;
  }

  /**
   * Applies in-flight desired membership intents on top of snapshot zones so a
   * rapid enter -> leave sequence immediately sees the pending membership and
   * schedules the inverse remove-member call (P1-07).
   */
  getEffectiveZones(
    snapshot: OpsCanvasSnapshotResponse,
  ): OpsCanvasProjectZone[] {
    let zones = safeActiveZones(snapshot.zones);
    if (this.membershipIntents.size === 0) return zones;
    for (const intent of this.membershipIntents.values()) {
      if (!intent.running) continue;
      zones = zones.map((zone) => {
        if (zone.zoneId !== intent.zoneId) return zone;
        const rooms = safeStringList(zone.memberRoomIds);
        const agents = safeStringList(zone.memberAgentIds);
        const nextRooms =
          intent.member.kind === "room"
            ? intent.desired === "present"
              ? rooms.includes(intent.member.id)
                ? rooms
                : [...rooms, intent.member.id]
              : rooms.filter((id) => id !== intent.member.id)
            : rooms;
        const nextAgents =
          intent.member.kind === "agent"
            ? intent.desired === "present"
              ? agents.includes(intent.member.id)
                ? agents
                : [...agents, intent.member.id]
              : agents.filter((id) => id !== intent.member.id)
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
    return zones;
  }

  /**
   * Projects a normalized snapshot with all surviving unconfirmed local deltas.
   * When `includeSpeculative` is `false` (for layout PUTs), speculative zone-drop
   * coordinates are strictly excluded so unrelated PUTs never leak unconfirmed drops.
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
    const targetZones = safeActiveZones(snapshot.zones);

    const remoteLens = snapshot.layout?.viewMode
      ? normalizeLens(snapshot.layout.viewMode)
      : null;
    const effectiveLens = this.lensDelta
      ? this.lensDelta.value
      : options.forceInit
        ? (remoteLens ?? options.fallbackLens)
        : (remoteLens ?? options.fallbackLens);

    const rawMerged = mergeNodeGeometries(
      targetNodes,
      snapshot.edges,
      snapshot.conflicts,
      snapshot.layout?.nodes,
      effectiveLens,
    );
    const merged = new Map(rawMerged);

    for (const [nodeId, delta] of this.nodePos.entries()) {
      if (!liveNodeIds.has(nodeId)) continue;
      const base = merged.get(nodeId);
      if (base) {
        merged.set(nodeId, { ...base, x: delta.x, y: delta.y });
      }
    }

    if (options.includeSpeculative && this.speculativeNodePos.size > 0) {
      for (const [nodeId, spec] of this.speculativeNodePos.entries()) {
        if (!liveNodeIds.has(nodeId)) continue;
        const base = merged.get(nodeId);
        if (base) {
          merged.set(nodeId, { ...base, x: spec.x, y: spec.y });
        }
      }
    }

    const remoteVp = snapshot.layout?.viewport
      ? clampViewportLive(snapshot.layout.viewport)
      : null;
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
      reconciledGroups.push(
        this.applyGroupDeltas(remoteGroup, liveNodeIds, targetZones),
      );
    }

    for (const [groupId, created] of this.groupCreated.entries()) {
      if (this.groupDeleted.has(groupId) || seenGroupIds.has(groupId)) continue;
      seenGroupIds.add(groupId);
      reconciledGroups.push(
        this.applyGroupDeltas(created.group, liveNodeIds, targetZones),
      );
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

  private applyGroupDeltas(
    group: OpsCanvasGroupGeometry,
    liveNodeIds: ReadonlySet<string>,
    targetZones: readonly OpsCanvasProjectZone[],
  ): OpsCanvasGroupGeometry {
    let next = group;
    const pos = this.groupPos.get(group.id);
    if (pos) {
      next = { ...next, x: pos.x, y: pos.y };
    }
    const size = this.groupSize.get(group.id);
    if (size) {
      next = { ...next, height: size.height, width: size.width };
    }
    const label = this.groupLabel.get(group.id);
    if (label) {
      next = { ...next, label: label.label };
    }
    const isZone = targetZones.some((z) => z.zoneId === group.id);
    if (!isZone) {
      // P1-03: Rebase ordinary-group add/remove deltas onto remote member list
      // and prune any SSE-deleted node IDs automatically.
      const baseMembers = safeStringArray(next.nodeIds).filter((id) =>
        liveNodeIds.has(id),
      );
      const memberDelta = this.groupMembers.get(group.id);
      if (memberDelta) {
        const mergedMembers = new Set<string>(baseMembers);
        for (const id of memberDelta.remove) {
          mergedMembers.delete(id);
        }
        for (const id of memberDelta.add) {
          if (liveNodeIds.has(id)) mergedMembers.add(id);
        }
        next = { ...next, nodeIds: [...mergedMembers] };
      } else if (baseMembers.length !== (next.nodeIds?.length ?? 0)) {
        next = { ...next, nodeIds: baseMembers };
      }
    }
    return next;
  }

  /**
   * Resolves live member node IDs for a group/zone at commit time, including
   * locally added unconfirmed ordinary-group members (P1-03) and excluding
   * SSE-deleted or SSE-removed members (F03).
   */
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

  /**
   * Serialized, coalesced per-tenant layout PUT runner (P1-02, P1-04, P1-05, P1-06).
   * Survives component unmounts/remounts because execution lives on the
   * QueryClient-scoped store rather than React component refs.
   */
  scheduleLayoutPut(context: PendingLayoutPutContext): void {
    this.lastPutContext = context;
    if (this.putInFlight) {
      this.pendingPut = true;
      return;
    }
    void this.drainLayoutPutQueue();
  }

  private async drainLayoutPutQueue(): Promise<void> {
    if (this.putInFlight || !this.lastPutContext) return;
    const ctx = this.lastPutContext;
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);

    const rawCached =
      ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
    if (!rawCached) return;
    const baseSnapshot = normalizeOpsCanvasSnapshot(rawCached);
    this.reconcileWithRemoteSnapshot(baseSnapshot);

    const projected = this.projectLayout(baseSnapshot, {
      fallbackLens: ctx.fallbackLens,
      fallbackViewport: ctx.fallbackViewport,
      forceInit: false,
      includeSpeculative: false, // P1-09: strictly exclude unconfirmed zone-drop positions!
      stageSize: ctx.stageSize,
    });

    const prepared = prepareLayoutUpdatePayload(
      projected.merged,
      projected.reconciledGroups,
      projected.effectiveViewport,
      projected.effectiveLens,
    );
    if (!prepared.ok) {
      this.pendingPut = false;
      ctx.onError?.({
        code:
          prepared.reason === "payload_too_large"
            ? "OPS_CANVAS_PAYLOAD_TOO_LARGE"
            : "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED",
      });
      return;
    }

    const flushedOpId = this.opSeq;
    this.putInFlight = true;
    this.inFlightOpId = flushedOpId;
    this.pendingPut = false;

    // P1-06: Cancel any in-flight snapshot GET so a stale older read cannot race
    // past this PUT and revert the cache.
    void ctx.queryClient.cancelQueries({ exact: true, queryKey });

    try {
      const serverLayoutRaw = await teamHubData(
        ctx.client.api.PUT("/v0/tenants/{tenantId}/ops-canvas/layout", {
          body: prepared.payload,
          params: { path: { tenantId: this.tenantId } },
        }),
      );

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

      const latestCachedRaw =
        ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
      const latestCached = latestCachedRaw
        ? normalizeOpsCanvasSnapshot(latestCachedRaw)
        : null;

      const remoteLayoutChangedDuringFlight =
        Boolean(latestCached) &&
        !areCanvasLayoutsEqual(baseSnapshot.layout, latestCached?.layout);

      if (!remoteLayoutChangedDuringFlight) {
        this.advanceWriteEpoch(serverLayout);
        ctx.queryClient.setQueryData<OpsCanvasSnapshotResponse>(
          queryKey,
          (current) => {
            if (!current) return current;
            const norm = normalizeOpsCanvasSnapshot(current);
            if (!areCanvasLayoutsEqual(baseSnapshot.layout, norm.layout)) {
              return norm;
            }
            return { ...norm, layout: serverLayout };
          },
        );
        this.ackDeltasAndAdvanceBaselines(flushedOpId, serverLayout);
      } else if (latestCached) {
        // A newer SSE layout arrived while PUT was in flight: preserve the newer
        // SSE cache layout (P1-04 / F04), clear superseded deltas, and retain any
        // local deltas whose remote field in latestCached still sits at pre-edit base.
        this.reconcileAckAgainstNewerRemoteLayout(
          flushedOpId,
          latestCached,
          serverLayout,
        );
      }

      this.notify();
    } catch (err: unknown) {
      // P1-04: On PUT failure, immediately reconcile every unacked delta against
      // the latest confirmed snapshot in cache so any delta superseded by newer SSE
      // is discarded before draining queued/subsequent edits.
      const latestCachedRaw =
        ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
      if (latestCachedRaw) {
        const latestNorm = normalizeOpsCanvasSnapshot(latestCachedRaw);
        this.putInFlight = false;
        this.inFlightOpId = 0;
        this.reconcileWithRemoteSnapshot(latestNorm);
        // Drop failed deltas that match what we just failed to persist if remote
        // moved on; notify error listener.
        this.notify();
      }
      ctx.onError?.(extractSyncError(err));
    } finally {
      this.putInFlight = false;
      this.inFlightOpId = 0;
      if (this.pendingPut && this.lastPutContext) {
        this.pendingPut = false;
        void this.drainLayoutPutQueue();
      }
    }
  }

  /**
   * P1-02: Clears acknowledged deltas (`opId <= flushedOpId`) AND advances the
   * baseline of every surviving higher-`opId` delta (`opId > flushedOpId`) to
   * the newly confirmed server value so subsequent status-only SSE snapshots
   * never mistake the confirmed intermediate value for a newer remote edit.
   */
  private ackDeltasAndAdvanceBaselines(
    flushedOpId: number,
    serverLayout: OpsCanvasSnapshotResponse["layout"],
  ): void {
    const confirmedNodes = serverLayout.nodes ?? {};
    const confirmedGroupsById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of serverLayout.groups ?? []) {
      confirmedGroupsById.set(g.id, g);
    }
    const confirmedVp = serverLayout.viewport
      ? clampViewportLive(serverLayout.viewport)
      : null;
    const confirmedLens = serverLayout.viewMode
      ? normalizeLens(serverLayout.viewMode)
      : null;

    this.confirmedServerNodes = new Map(Object.entries(confirmedNodes));
    this.confirmedServerGroups = confirmedGroupsById;
    if (confirmedVp) this.confirmedViewport = confirmedVp;
    if (confirmedLens) this.confirmedLens = confirmedLens;

    for (const [id, delta] of this.nodePos.entries()) {
      if (delta.opId <= flushedOpId) {
        this.nodePos.delete(id);
      } else {
        const confirmed = confirmedNodes[id];
        if (confirmed) {
          delta.baseX = confirmed.x;
          delta.baseY = confirmed.y;
        }
      }
    }

    for (const [id, delta] of this.groupPos.entries()) {
      if (delta.opId <= flushedOpId) {
        this.groupPos.delete(id);
      } else {
        const confirmed = confirmedGroupsById.get(id);
        if (confirmed) {
          delta.baseX = confirmed.x;
          delta.baseY = confirmed.y;
        }
      }
    }

    for (const [id, delta] of this.groupSize.entries()) {
      if (delta.opId <= flushedOpId) {
        this.groupSize.delete(id);
      } else {
        const confirmed = confirmedGroupsById.get(id);
        if (confirmed) {
          delta.baseWidth = confirmed.width;
          delta.baseHeight = confirmed.height;
        }
      }
    }

    for (const [id, delta] of this.groupLabel.entries()) {
      if (delta.opId <= flushedOpId) {
        this.groupLabel.delete(id);
      } else {
        const confirmed = confirmedGroupsById.get(id);
        if (confirmed) {
          delta.baseLabel = confirmed.label;
        }
      }
    }

    for (const [id, delta] of this.groupMembers.entries()) {
      if (delta.opId <= flushedOpId) {
        this.groupMembers.delete(id);
      }
    }

    for (const [id, delta] of this.groupCreated.entries()) {
      if (delta.opId <= flushedOpId) {
        this.groupCreated.delete(id);
      }
    }

    // P2-02: Only clear deletion tombstones whose delete happened BEFORE or AT
    // the acknowledged PUT! Newer tombstones survive and hide/re-delete the group.
    for (const [id, tomb] of this.groupDeleted.entries()) {
      if (tomb.opId <= flushedOpId) {
        this.groupDeleted.delete(id);
      }
    }

    if (this.viewportDelta) {
      if (this.viewportDelta.opId <= flushedOpId) {
        this.viewportDelta = null;
      } else if (confirmedVp) {
        this.viewportDelta.base = confirmedVp;
      }
    }

    if (this.lensDelta) {
      if (this.lensDelta.opId <= flushedOpId) {
        this.lensDelta = null;
      } else if (confirmedLens) {
        this.lensDelta.base = confirmedLens;
      }
    }
  }

  private reconcileAckAgainstNewerRemoteLayout(
    flushedOpId: number,
    latestCached: OpsCanvasSnapshotResponse,
    _serverLayout: OpsCanvasSnapshotResponse["layout"],
  ): void {
    const remoteNodes = latestCached.layout?.nodes ?? {};
    const remoteGroupById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of latestCached.layout?.groups ?? []) {
      remoteGroupById.set(g.id, g);
    }

    for (const [id, delta] of this.nodePos.entries()) {
      if (delta.opId > flushedOpId) continue;
      const remote = remoteNodes[id];
      const stillAtBase =
        remote &&
        delta.baseX !== undefined &&
        delta.baseY !== undefined &&
        remote.x === delta.baseX &&
        remote.y === delta.baseY &&
        (remote.x !== delta.x || remote.y !== delta.y);
      if (!stillAtBase) {
        this.nodePos.delete(id);
      }
    }

    for (const [id, delta] of this.groupPos.entries()) {
      if (delta.opId > flushedOpId) continue;
      const remote = remoteGroupById.get(id);
      const stillAtBase =
        remote &&
        delta.baseX !== undefined &&
        delta.baseY !== undefined &&
        remote.x === delta.baseX &&
        remote.y === delta.baseY &&
        (remote.x !== delta.x || remote.y !== delta.y);
      if (!stillAtBase) {
        this.groupPos.delete(id);
      }
    }

    for (const [id, delta] of this.groupSize.entries()) {
      if (delta.opId > flushedOpId) continue;
      const remote = remoteGroupById.get(id);
      const stillAtBase =
        remote &&
        delta.baseWidth !== undefined &&
        delta.baseHeight !== undefined &&
        remote.width === delta.baseWidth &&
        remote.height === delta.baseHeight &&
        (remote.width !== delta.width || remote.height !== delta.height);
      if (!stillAtBase) {
        this.groupSize.delete(id);
      }
    }

    for (const [id, delta] of this.groupLabel.entries()) {
      if (delta.opId > flushedOpId) continue;
      const remote = remoteGroupById.get(id);
      const stillAtBase =
        remote &&
        delta.baseLabel !== undefined &&
        remote.label === delta.baseLabel &&
        remote.label !== delta.label;
      if (!stillAtBase) {
        this.groupLabel.delete(id);
      }
    }

    for (const [id, delta] of this.groupMembers.entries()) {
      if (delta.opId > flushedOpId) continue;
      const remote = remoteGroupById.get(id);
      if (!remote) {
        this.groupMembers.delete(id);
        continue;
      }
      const remoteSet = new Set(safeStringArray(remote.nodeIds));
      let stillNeeded = false;
      for (const added of delta.add) {
        if (!remoteSet.has(added)) stillNeeded = true;
      }
      for (const removed of delta.remove) {
        if (remoteSet.has(removed)) stillNeeded = true;
      }
      if (!stillNeeded) {
        this.groupMembers.delete(id);
      }
    }

    for (const [id, delta] of this.groupCreated.entries()) {
      if (delta.opId <= flushedOpId && remoteGroupById.has(id)) {
        this.groupCreated.delete(id);
      }
    }

    for (const [id, tomb] of this.groupDeleted.entries()) {
      if (tomb.opId <= flushedOpId && !remoteGroupById.has(id)) {
        this.groupDeleted.delete(id);
      }
    }

    if (this.viewportDelta && this.viewportDelta.opId <= flushedOpId) {
      this.viewportDelta = null;
    }
    if (this.lensDelta && this.lensDelta.opId <= flushedOpId) {
      this.lensDelta = null;
    }
  }

  /**
   * Executes a node drag-in / drag-out Project Zone membership transition with:
   * - Speculative visual overlay excluded from unrelated layout PUTs until confirmed (P1-09)
   * - Per-(tenant, zone, member) desired-membership intent serialization (P1-07)
   * - Live-zone check preventing resurrection of SSE-deleted zones (P1-08)
   * - Generation-guarded promotion or rollback without clobbering newer SSE coords (F05, P1-09)
   */
  runZoneMembershipDrop(params: ZoneMembershipDropParams): void {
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
      queryClient,
      stageSize,
    } = params;

    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);

    // P1-09: Hold unconfirmed drop coordinates ONLY in the speculative UI overlay
    // while membership enters are in flight (never polluting unrelated layout PUTs!).
    if (enteredZoneIds.length > 0) {
      this.setSpeculativeNodePos(nodeId, nodeGen, droppedPos.x, droppedPos.y);
    }

    const runSerialTransition = async (
      zoneId: string,
      desired: "present" | "absent",
    ): Promise<{ mounted: number; revoked: number; skipped: boolean }> => {
      const key = `${zoneId}:${member.kind}:${member.id}`;
      const opId = this.nextOpId();
      const existing = this.membershipIntents.get(key);
      if (existing && existing.running) {
        // P1-07: Record latest desired state instead of dropping the inverse
        // intent; the active loop will reconcile to `desired` as soon as the
        // in-flight request settles!
        existing.desired = desired;
        existing.latestOpId = opId;
        this.notify();
        return { mounted: 0, revoked: 0, skipped: true };
      }

      const entry: MembershipIntentEntry = {
        desired,
        latestOpId: opId,
        member,
        running: true,
        zoneId,
      };
      this.membershipIntents.set(key, entry);
      this.notify();

      let totalMounted = 0;
      let totalRevoked = 0;

      try {
        while (true) {
          const targetDesired = entry.desired;
          const cachedBefore =
            queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
          const zonesBefore = safeActiveZones(cachedBefore?.zones);
          const zoneBefore = zonesBefore.find((z) => z.zoneId === zoneId);
          const alreadyMember = zoneBefore
            ? member.kind === "room"
              ? safeStringList(zoneBefore.memberRoomIds).includes(member.id)
              : safeStringList(zoneBefore.memberAgentIds).includes(member.id)
            : false;

          if (targetDesired === "present") {
            if (!alreadyMember && cachedBefore) {
              queryClient.setQueryData<OpsCanvasSnapshotResponse>(
                queryKey,
                (curr) =>
                  curr
                    ? mutateZoneMemberInSnapshot(curr, zoneId, member, "add")
                    : curr,
              );
            }
            try {
              const res = await teamHubData(
                client.api.POST(
                  "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
                  {
                    body: member,
                    params: { path: { tenantId: this.tenantId, zoneId } },
                  },
                ),
              );
              totalMounted += res?.mountedRefCount ?? 0;
              totalRevoked += res?.revokedRefCount ?? 0;
              // P1-08: Only upsert into live existing zones — never resurrect an
              // SSE-deleted zone!
              if (res && typeof res === "object" && res.zone) {
                queryClient.setQueryData<OpsCanvasSnapshotResponse>(
                  queryKey,
                  (curr) =>
                    curr ? upsertExistingZoneInSnapshot(curr, res.zone) : curr,
                );
              }
            } catch (err: unknown) {
              if (!alreadyMember) {
                queryClient.setQueryData<OpsCanvasSnapshotResponse>(
                  queryKey,
                  (curr) =>
                    curr
                      ? mutateZoneMemberInSnapshot(
                          curr,
                          zoneId,
                          member,
                          "remove",
                        )
                      : curr,
                );
              }
              throw err;
            }
          } else {
            if (alreadyMember && cachedBefore) {
              queryClient.setQueryData<OpsCanvasSnapshotResponse>(
                queryKey,
                (curr) =>
                  curr
                    ? mutateZoneMemberInSnapshot(curr, zoneId, member, "remove")
                    : curr,
              );
            }
            try {
              const res = await teamHubData(
                client.api.DELETE(
                  "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
                  {
                    params: {
                      path: {
                        memberId: member.id,
                        memberKind: member.kind,
                        tenantId: this.tenantId,
                        zoneId,
                      },
                    },
                  },
                ),
              );
              totalMounted += res?.mountedRefCount ?? 0;
              totalRevoked += res?.revokedRefCount ?? 0;
              if (res && typeof res === "object" && res.zone) {
                queryClient.setQueryData<OpsCanvasSnapshotResponse>(
                  queryKey,
                  (curr) =>
                    curr ? upsertExistingZoneInSnapshot(curr, res.zone) : curr,
                );
              }
            } catch (err: unknown) {
              if (alreadyMember) {
                queryClient.setQueryData<OpsCanvasSnapshotResponse>(
                  queryKey,
                  (curr) =>
                    curr
                      ? mutateZoneMemberInSnapshot(curr, zoneId, member, "add")
                      : curr,
                );
              }
              throw err;
            }
          }

          onInvalidate?.();

          // P1-07: If user flipped desired membership while this request was in
          // flight (e.g. dragged in then immediately dragged out), continue looping
          // to converge server state to the latest desired membership!
          const liveZonesNow = safeActiveZones(
            queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey)
              ?.zones,
          );
          if (!liveZonesNow.some((z) => z.zoneId === zoneId)) {
            break;
          }
          if (entry.desired === targetDesired) {
            break;
          }
        }
      } finally {
        entry.running = false;
        this.membershipIntents.delete(key);
        this.notify();
      }

      return { mounted: totalMounted, revoked: totalRevoked, skipped: false };
    };

    void (async () => {
      const succeededEnteredZoneIds: string[] = [];
      let totalMounted = 0;
      let totalRevoked = 0;

      const handleFailure = async (err: unknown) => {
        if (succeededEnteredZoneIds.length > 0) {
          await Promise.allSettled(
            succeededEnteredZoneIds.map((enteredId) =>
              runSerialTransition(enteredId, "absent"),
            ),
          );
        }
        // P1-09: Clearing the speculative overlay lets UI fall back cleanly to
        // the latest live/remote coordinate (never overwriting newer SSE coords!).
        this.clearSpeculativeNodePos(nodeId, nodeGen);
        if (this.getNodeGen(nodeId) === nodeGen) {
          onError?.(extractSyncError(err));
        }
      };

      try {
        // Phase 1: Mount newly entered zones first
        const enterOutcomes = await Promise.allSettled(
          enteredZoneIds.map(async (zoneId) => {
            const res = await runSerialTransition(zoneId, "present");
            return { res, zoneId };
          }),
        );
        let firstError: unknown = null;
        for (const outcome of enterOutcomes) {
          if (outcome.status === "fulfilled") {
            if (!outcome.value.res.skipped) {
              succeededEnteredZoneIds.push(outcome.value.zoneId);
            }
            totalMounted += outcome.value.res.mounted;
            totalRevoked += outcome.value.res.revoked;
          } else if (firstError === null) {
            firstError = outcome.reason;
          }
        }
        if (firstError !== null) {
          await handleFailure(firstError);
          return;
        }

        // Phase 2: Revoke left zones (or record desired="absent" on an in-flight add!)
        const leaveOutcomes = await Promise.all(
          leftZoneIds.map((zoneId) => runSerialTransition(zoneId, "absent")),
        );
        for (const res of leaveOutcomes) {
          totalMounted += res.mounted;
          totalRevoked += res.revoked;
        }

        // If a newer drag superseded this drop, do NOT write obsolete coordinates
        if (this.getNodeGen(nodeId) !== nodeGen) {
          return;
        }

        this.clearSpeculativeNodePos(nodeId, nodeGen);

        const latestCached =
          queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
        const stillLive =
          !latestCached ||
          latestCached.nodes.some(
            (item) => item && safeIdString(item.id) === nodeId,
          );
        if (!stillLive) {
          return;
        }

        if (totalMounted > 0 || totalRevoked > 0) {
          onNotice?.({ mounted: totalMounted, revoked: totalRevoked });
        }

        // Promote confirmed drop coordinates into persistable node delta & flush PUT
        this.recordNodePos(nodeId, droppedPos.x, droppedPos.y);
        this.scheduleLayoutPut({
          client,
          fallbackLens,
          fallbackViewport,
          onError,
          queryClient,
          stageSize,
        });
      } catch (err: unknown) {
        await handleFailure(err);
      }
    })();
  }
}

const storesByQueryClient = new WeakMap<
  QueryClient,
  Map<string, OpsCanvasTenantSyncStore>
>();

export function getOpsCanvasTenantSyncStore(
  queryClient: QueryClient,
  tenantId: string,
): OpsCanvasTenantSyncStore {
  let byTenant = storesByQueryClient.get(queryClient);
  if (!byTenant) {
    byTenant = new Map();
    storesByQueryClient.set(queryClient, byTenant);
  }
  let store = byTenant.get(tenantId);
  if (!store) {
    store = new OpsCanvasTenantSyncStore(tenantId);
    byTenant.set(tenantId, store);
  }
  return store;
}
