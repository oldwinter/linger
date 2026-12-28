import type { QueryClient } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  type TeamHubClient,
  TeamHubError,
} from "@/features/teamhub/teamhub-client";

import {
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
import {
  clampViewportLive,
  computeFitViewport,
  isSerializedViewportEquivalent,
} from "./ops-canvas-viewport";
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

function sameNodePos(
  a: { readonly x: number; readonly y: number } | null | undefined,
  b: { readonly x: number; readonly y: number } | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y;
}

function sameGroupSize(
  a: { readonly width: number; readonly height: number } | null | undefined,
  b: { readonly width: number; readonly height: number } | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.width === b.width && a.height === b.height;
}

/**
 * Single-point snapshot normalization at ingestion (P2-09, P2-10):
 * - Strips null/malformed nodes, edges, conflicts, queue rules, groups, and zones.
 * - Normalizes numeric/string node identity fields once so downstream handoff
 *   endpoint lookup, zone membership, mobile outline, and equality checks never
 *   see raw numbers or throw on malformed entries.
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

export function mutateZoneMemberInSnapshot(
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

/**
 * P1-08 & R4-10: Patches ONLY the confirmed member addition/removal onto the
 * existing live zone in cache. Never resurrects an SSE-deleted zone and never
 * clobbers newer SSE fields (`title`, `paused`, concurrent member additions or
 * removals) with a stale pre-SSE full-zone response payload.
 */
export function patchZoneMemberConfirmedInSnapshot(
  snapshot: OpsCanvasSnapshotResponse,
  zoneId: string,
  member: OpsCanvasZoneMemberRef,
  mode: "add" | "remove",
  rawServerZone?: OpsCanvasProjectZone | null,
): OpsCanvasSnapshotResponse {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  const existing = safeActiveZones(snapshot.zones);
  const idx = existing.findIndex((item) => item.zoneId === zoneId);
  if (idx < 0) return snapshot;
  const normalizedServer = rawServerZone
    ? normalizeProjectZone(rawServerZone)
    : null;
  if (normalizedServer?.archivedAt) {
    return {
      ...snapshot,
      zones: existing.filter((item) => item.zoneId !== zoneId),
    };
  }
  return mutateZoneMemberInSnapshot(snapshot, zoneId, member, mode);
}

// Explicit discriminated server baselines (R4-03): distinguish ABSENT confirmed
// geometry (auto-layout fallback only) from a confirmed server coordinate.
type PosBaseline =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly x: number; readonly y: number };

type SizeBaseline =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      readonly width: number;
      readonly height: number;
    };

type LabelBaseline =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly label: string };

interface NodePosDelta {
  opId: number;
  base: PosBaseline;
  x: number;
  y: number;
}

interface GroupPosDelta {
  opId: number;
  base: PosBaseline;
  x: number;
  y: number;
}

interface GroupSizeDelta {
  opId: number;
  base: SizeBaseline;
  width: number;
  height: number;
}

interface GroupLabelDelta {
  opId: number;
  base: LabelBaseline;
  label: string;
}

// R4-05: Independent per-(groupId, nodeId) versioned membership operation.
interface GroupMemberOpDelta {
  opId: number;
  action: "add" | "remove";
  basePresent: boolean;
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

export interface StagedOrdinaryGroupOp {
  readonly groupId: string;
  readonly nodeId: string;
  readonly action: "add" | "remove";
}

interface PendingPlacementTarget {
  readonly nodeId: string;
  nodeGen: number;
  x: number;
  y: number;
  ordinaryGroupOps: readonly StagedOrdinaryGroupOp[];
  fallbackLens: OpsCanvasLens;
  fallbackViewport: OpsCanvasViewport;
  stageSize: OpsCanvasStageSize;
  onNotice?: (counts: {
    readonly mounted: number;
    readonly revoked: number;
  }) => void;
  onError?: (err: OpsCanvasActionError) => void;
}

interface MemberTransitionWaiter {
  readonly ownerGen: number;
  readonly resolve: (res: { mounted: number; revoked: number }) => void;
  readonly reject: (err: unknown) => void;
}

interface MemberTransitionState {
  readonly memberKey: string;
  readonly member: OpsCanvasZoneMemberRef;
  desiredByZone: Map<string, "present" | "absent">;
  running: boolean;
  latestOwnerGen: number;
  stagedPlacement: PendingPlacementTarget | null;
  latestClient: TeamHubClient;
  latestQueryClient: QueryClient;
  latestOnInvalidate?: () => void;
  latestOnError?: (err: OpsCanvasActionError) => void;
  waiters: MemberTransitionWaiter[];
}

export interface PendingLayoutPutContext {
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
  readonly ordinaryGroupOps?: readonly StagedOrdinaryGroupOp[];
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

export interface InspectorZoneMemberParams {
  readonly client: TeamHubClient;
  readonly queryClient: QueryClient;
  readonly zoneId: string;
  readonly member: OpsCanvasZoneMemberRef;
  readonly desired: "present" | "absent";
  readonly onInvalidate?: () => void;
}

function makeMemberKey(member: OpsCanvasZoneMemberRef): string {
  return `${member.kind}:${member.id}`;
}

function isMemberInZone(
  zone: OpsCanvasProjectZone | undefined,
  member: OpsCanvasZoneMemberRef,
): boolean {
  if (!zone) return false;
  return member.kind === "room"
    ? safeStringList(zone.memberRoomIds).includes(member.id)
    : safeStringList(zone.memberAgentIds).includes(member.id);
}

/**
 * QueryClient-scoped per-tenant synchronization store (P1-01..P1-09, R4-01..R4-19).
 * Owns the field-level unconfirmed delta ledger, explicit ABSENT/present server
 * baselines, SSE-echo-safe PUT reconciliation, serialized coalesced layout PUT
 * queue, read/write epoch guard, resync preservation, speculative zone-drop
 * staging (including ordinary-group ops), and a single unified per-member
 * desired-state serializer shared across both canvas drag and Inspector.
 */
export class OpsCanvasTenantSyncStore {
  readonly tenantId: string;
  private readonly onIdleEvict?: () => void;

  private version = 0;
  private listeners = new Set<() => void>();

  private opSeq = 0;
  private writeEpoch = 0;
  private activeReadCount = 0;
  private lastConfirmedLayout: OpsCanvasSnapshotResponse["layout"] | null =
    null;

  // Authoritative confirmed server layout fields (strictly separated from auto-layout fallback)
  private confirmedServerNodes = new Map<string, OpsCanvasNodeGeometry>();
  private confirmedServerGroups = new Map<string, OpsCanvasGroupGeometry>();
  private confirmedViewport: OpsCanvasViewport | null = null;
  private confirmedLens: OpsCanvasLens | null = null;
  private hasHydratedConfirmed = false;

  // R4-19: Higher-precision local viewport retained across serialized 4-decimal PUT ACKs / SSE echoes
  private preferredPreciseViewport: OpsCanvasViewport | null = null;

  // Field-level unconfirmed local deltas
  private nodePos = new Map<string, NodePosDelta>();
  private groupPos = new Map<string, GroupPosDelta>();
  private groupSize = new Map<string, GroupSizeDelta>();
  private groupLabel = new Map<string, GroupLabelDelta>();
  private groupMembers = new Map<string, Map<string, GroupMemberOpDelta>>();
  private groupCreated = new Map<string, GroupCreateDelta>();
  private groupDeleted = new Map<string, GroupDeleteTombstone>();
  private viewportDelta: ViewportDelta | null = null;
  private lensDelta: LensDelta | null = null;

  // Per-node monotonic generation counter (pruned on snapshot reconcile when idle — R4-13)
  private nodeGen = new Map<string, number>();

  // Serialized layout PUT queue (max 1 in-flight + 1 coalesced pending per tenant)
  private putInFlight = false;
  private inFlightOpId = 0;
  private pendingPut = false;
  private pendingResyncAfterWrite = false;
  private lastPutContext: PendingLayoutPutContext | null = null;
  // R4-06: Retained ONLY while putInFlight/pendingPut/unconfirmed deltas exist,
  // so gcTime:0 query eviction across unmount/remount never strands queued PUTs.
  private lastConfirmedSnapshot: OpsCanvasSnapshotResponse | null = null;

  // R4-01: Track exact values sent in the currently in-flight PUT so an SSE echo
  // arriving before HTTP ACK advances higher-opId baselines instead of dropping edits.
  private inFlightSentNodes = new Map<string, { x: number; y: number }>();
  private inFlightSentGroups = new Map<string, OpsCanvasGroupGeometry>();
  private inFlightSentViewport: OpsCanvasViewport | null = null;
  private inFlightSentLens: OpsCanvasLens | null = null;
  private inFlightGroupMemberOps = new Map<
    string,
    Map<string, "add" | "remove">
  >();

  // R4-07/08/09/12/16: Single unified per-member desired-state serializer shared
  // by both canvas drag transitions and Inspector add/remove buttons.
  private memberTransitions = new Map<string, MemberTransitionState>();
  private nodeIdToMemberKey = new Map<string, string>();
  private memberOwnerSeq = 0;

  constructor(tenantId: string, onIdleEvict?: () => void) {
    this.tenantId = tenantId;
    this.onIdleEvict = onIdleEvict;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.evictIfIdle();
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

  private nextMemberOwnerGen(): number {
    this.memberOwnerSeq += 1;
    return this.memberOwnerSeq;
  }

  getWriteEpoch(): number {
    return this.writeEpoch;
  }

  isPutInFlight(): boolean {
    return this.putInFlight;
  }

  hasPendingPut(): boolean {
    return this.pendingPut;
  }

  beginSnapshotRead(): number {
    this.activeReadCount += 1;
    return this.writeEpoch;
  }

  endSnapshotRead(): void {
    if (this.activeReadCount > 0) {
      this.activeReadCount -= 1;
    }
    this.evictIfIdle();
  }

  markPendingResync(): void {
    this.pendingResyncAfterWrite = true;
  }

  clearPendingResync(): void {
    this.pendingResyncAfterWrite = false;
  }

  private hasUnconfirmedLayoutDeltas(): boolean {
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

  private hasAnyRunningMembershipTransition(): boolean {
    for (const state of this.memberTransitions.values()) {
      if (state.running || state.stagedPlacement !== null) return true;
    }
    return false;
  }

  private evictIfIdle(): void {
    if (
      this.listeners.size === 0 &&
      this.activeReadCount === 0 &&
      !this.putInFlight &&
      !this.pendingPut &&
      !this.pendingResyncAfterWrite &&
      !this.hasUnconfirmedLayoutDeltas() &&
      !this.hasAnyRunningMembershipTransition()
    ) {
      this.lastPutContext = null;
      this.lastConfirmedSnapshot = null;
      this.nodeGen.clear();
      this.nodeIdToMemberKey.clear();
      this.onIdleEvict?.();
    }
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
    return Boolean(state && state.running);
  }

  /**
   * R4-08: Updates ONLY the speculative placement (and optional staged
   * ordinary-group ops) for a node whose zone membership transition is still in
   * flight, keeping unconfirmed coordinates out of persisted layout PUTs until
   * membership settles.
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
      readonly onError?: (err: OpsCanvasActionError) => void;
    },
  ): boolean {
    const memberKey =
      (update.member ? makeMemberKey(update.member) : undefined) ??
      this.nodeIdToMemberKey.get(nodeId) ??
      nodeId;
    const state = this.memberTransitions.get(memberKey);
    if (!state || !state.running) return false;
    this.nodeIdToMemberKey.set(nodeId, memberKey);

    const prev = state.stagedPlacement;
    state.stagedPlacement = {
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
    if (update.onError) {
      state.latestOnError = update.onError;
    }
    this.notify();
    return true;
  }

  isGroupLocallyCreated(groupId: string): boolean {
    return this.groupCreated.has(groupId) && !this.groupDeleted.has(groupId);
  }

  /**
   * Reconciles a newly fetched or pushed snapshot against our write epoch and
   * confirmed baselines:
   * - Discards stale snapshot GET layouts whose read started before a committed PUT (P1-06, R4-02).
   * - Preserves higher-precision local viewport when incoming snapshot echoes its
   *   4-decimal serialized equivalent (R4-19).
   * - Drops any local delta whose field genuinely changed on the server away from
   *   its confirmed baseline (including ABSENT -> present transitions, R4-03), while
   *   recognizing SSE echoes of our in-flight PUT #1 (R4-01).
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

    const reconciledVp =
      normalized.layout?.viewport &&
      this.preferredPreciseViewport &&
      isSerializedViewportEquivalent(
        this.preferredPreciseViewport,
        normalized.layout.viewport,
      )
        ? this.preferredPreciseViewport
        : normalized.layout?.viewport;

    const withPreciseVp: OpsCanvasSnapshotResponse =
      reconciledVp && reconciledVp !== normalized.layout?.viewport
        ? {
            ...normalized,
            layout: {
              ...normalized.layout,
              viewport: reconciledVp,
            },
          }
        : normalized;

    this.reconcileWithRemoteSnapshot(withPreciseVp);
    return withPreciseVp;
  }

  reconcileWithRemoteSnapshot(snapshot: OpsCanvasSnapshotResponse): void {
    const normalized = normalizeOpsCanvasSnapshot(snapshot);
    const liveNodeIds = new Set(normalized.nodes.map((n) => n.id));
    const liveZoneIds = new Set(
      safeActiveZones(normalized.zones).map((z) => z.zoneId),
    );
    const remoteNodes = normalized.layout?.nodes ?? {};
    const remoteGroups = Array.isArray(normalized.layout?.groups)
      ? normalized.layout.groups
      : [];
    const remoteGroupById = new Map<string, OpsCanvasGroupGeometry>();
    for (const group of remoteGroups) {
      remoteGroupById.set(group.id, group);
    }

    const rawRemoteVp = normalized.layout?.viewport
      ? clampViewportLive(normalized.layout.viewport)
      : null;
    const remoteVp =
      rawRemoteVp &&
      this.preferredPreciseViewport &&
      isSerializedViewportEquivalent(this.preferredPreciseViewport, rawRemoteVp)
        ? this.preferredPreciseViewport
        : rawRemoteVp;
    if (
      rawRemoteVp &&
      this.preferredPreciseViewport &&
      !isSerializedViewportEquivalent(
        this.preferredPreciseViewport,
        rawRemoteVp,
      )
    ) {
      this.preferredPreciseViewport = rawRemoteVp;
    }

    const remoteLens = normalized.layout?.viewMode
      ? normalizeLens(normalized.layout.viewMode)
      : null;

    // R4-06: Keep base snapshot refreshed ONLY while work is pending
    if (
      this.putInFlight ||
      this.pendingPut ||
      this.hasUnconfirmedLayoutDeltas()
    ) {
      this.lastConfirmedSnapshot = normalized;
    }

    if (this.hasHydratedConfirmed) {
      // Node position deltas (R4-01 SSE echo + R4-03 ABSENT baseline transition)
      for (const [nodeId, delta] of this.nodePos.entries()) {
        if (!liveNodeIds.has(nodeId)) {
          this.nodePos.delete(nodeId);
          continue;
        }
        const remote = remoteNodes[nodeId];
        if (!remote) continue;

        const matchesDelta = remote.x === delta.x && remote.y === delta.y;
        const sent = this.putInFlight
          ? this.inFlightSentNodes.get(nodeId)
          : undefined;
        const isEchoOfInFlight =
          sent !== undefined && remote.x === sent.x && remote.y === sent.y;

        if (isEchoOfInFlight && delta.opId > this.inFlightOpId) {
          // R4-01: SSE echoed PUT #1 before HTTP ACK while a newer coalesced edit
          // is queued — advance the newer edit's baseline to the echoed value!
          delta.base = { kind: "present", x: remote.x, y: remote.y };
          continue;
        }

        const prevConfirmed = this.confirmedServerNodes.get(nodeId);
        const serverMovedFromPrev =
          prevConfirmed !== undefined
            ? remote.x !== prevConfirmed.x || remote.y !== prevConfirmed.y
            : true; // R4-03: ABSENT -> present materialization!
        const serverMovedFromBase =
          delta.base.kind === "absent"
            ? true
            : remote.x !== delta.base.x || remote.y !== delta.base.y;

        if (
          !matchesDelta &&
          !isEchoOfInFlight &&
          (serverMovedFromPrev || serverMovedFromBase) &&
          (!this.putInFlight || delta.opId <= this.inFlightOpId)
        ) {
          this.nodePos.delete(nodeId);
        }
      }

      // Drop speculative placements for deleted nodes
      for (const state of this.memberTransitions.values()) {
        if (
          state.stagedPlacement &&
          !liveNodeIds.has(state.stagedPlacement.nodeId)
        ) {
          state.stagedPlacement = null;
        }
      }

      // Group position deltas (R4-01 + R4-03 + R4-04 live synthesized zones)
      for (const [groupId, delta] of this.groupPos.entries()) {
        const remote = remoteGroupById.get(groupId);
        if (!remote) {
          if (!this.groupCreated.has(groupId) && !liveZoneIds.has(groupId)) {
            this.groupPos.delete(groupId);
          }
          continue;
        }
        const matches = remote.x === delta.x && remote.y === delta.y;
        const sent = this.putInFlight
          ? this.inFlightSentGroups.get(groupId)
          : undefined;
        const isEchoOfInFlight =
          sent !== undefined && remote.x === sent.x && remote.y === sent.y;

        if (isEchoOfInFlight && delta.opId > this.inFlightOpId) {
          delta.base = { kind: "present", x: remote.x, y: remote.y };
          continue;
        }

        const prev = this.confirmedServerGroups.get(groupId);
        const serverChanged =
          (prev !== undefined
            ? remote.x !== prev.x || remote.y !== prev.y
            : true) ||
          (delta.base.kind === "absent"
            ? true
            : remote.x !== delta.base.x || remote.y !== delta.base.y);
        if (
          !matches &&
          !isEchoOfInFlight &&
          serverChanged &&
          (!this.putInFlight || delta.opId <= this.inFlightOpId)
        ) {
          this.groupPos.delete(groupId);
        }
      }

      // Group size deltas (R4-01 + R4-03 + R4-04 live synthesized zones)
      for (const [groupId, delta] of this.groupSize.entries()) {
        const remote = remoteGroupById.get(groupId);
        if (!remote) {
          if (!this.groupCreated.has(groupId) && !liveZoneIds.has(groupId)) {
            this.groupSize.delete(groupId);
          }
          continue;
        }
        const matches =
          remote.width === delta.width && remote.height === delta.height;
        const sent = this.putInFlight
          ? this.inFlightSentGroups.get(groupId)
          : undefined;
        const isEchoOfInFlight =
          sent !== undefined &&
          remote.width === sent.width &&
          remote.height === sent.height;

        if (isEchoOfInFlight && delta.opId > this.inFlightOpId) {
          delta.base = {
            height: remote.height,
            kind: "present",
            width: remote.width,
          };
          continue;
        }

        const prev = this.confirmedServerGroups.get(groupId);
        const serverChanged =
          (prev !== undefined
            ? remote.width !== prev.width || remote.height !== prev.height
            : true) ||
          (delta.base.kind === "absent"
            ? true
            : remote.width !== delta.base.width ||
              remote.height !== delta.base.height);
        if (
          !matches &&
          !isEchoOfInFlight &&
          serverChanged &&
          (!this.putInFlight || delta.opId <= this.inFlightOpId)
        ) {
          this.groupSize.delete(groupId);
        }
      }

      // Group label deltas (R4-01 + R4-03 + R4-04)
      for (const [groupId, delta] of this.groupLabel.entries()) {
        const remote = remoteGroupById.get(groupId);
        if (!remote) {
          if (!this.groupCreated.has(groupId) && !liveZoneIds.has(groupId)) {
            this.groupLabel.delete(groupId);
          }
          continue;
        }
        const matches = remote.label === delta.label;
        const sent = this.putInFlight
          ? this.inFlightSentGroups.get(groupId)
          : undefined;
        const isEchoOfInFlight =
          sent !== undefined && remote.label === sent.label;

        if (isEchoOfInFlight && delta.opId > this.inFlightOpId) {
          delta.base = { kind: "present", label: remote.label };
          continue;
        }

        const prev = this.confirmedServerGroups.get(groupId);
        const serverChanged =
          (prev !== undefined ? remote.label !== prev.label : true) ||
          (delta.base.kind === "absent"
            ? true
            : remote.label !== delta.base.label);
        if (
          !matches &&
          !isEchoOfInFlight &&
          serverChanged &&
          (!this.putInFlight || delta.opId <= this.inFlightOpId)
        ) {
          this.groupLabel.delete(groupId);
        }
      }

      // R4-05: Per-(groupId, nodeId) ordinary-group membership deltas
      for (const [groupId, memberMap] of this.groupMembers.entries()) {
        if (!remoteGroupById.has(groupId) && !this.groupCreated.has(groupId)) {
          this.groupMembers.delete(groupId);
          continue;
        }
        for (const nodeId of memberMap.keys()) {
          if (!liveNodeIds.has(nodeId)) {
            memberMap.delete(nodeId);
          }
        }
        if (memberMap.size === 0) {
          this.groupMembers.delete(groupId);
        }
      }

      // Viewport delta (R4-01 + R4-19)
      if (remoteVp && this.viewportDelta) {
        const isEchoOfInFlight =
          this.putInFlight &&
          this.inFlightSentViewport !== null &&
          isSerializedViewportEquivalent(this.inFlightSentViewport, remoteVp);

        if (isEchoOfInFlight && this.viewportDelta.opId > this.inFlightOpId) {
          this.viewportDelta.base = remoteVp;
        } else {
          const matchesDelta =
            sameViewport(remoteVp, this.viewportDelta.value) ||
            isSerializedViewportEquivalent(this.viewportDelta.value, remoteVp);
          const serverChanged =
            (this.confirmedViewport !== null &&
              !isSerializedViewportEquivalent(
                this.confirmedViewport,
                remoteVp,
              )) ||
            (this.viewportDelta.base !== null &&
              !isSerializedViewportEquivalent(
                this.viewportDelta.base,
                remoteVp,
              ));
          if (
            serverChanged &&
            !matchesDelta &&
            !isEchoOfInFlight &&
            (!this.putInFlight || this.viewportDelta.opId <= this.inFlightOpId)
          ) {
            this.viewportDelta = null;
          }
        }
      }

      // Lens delta (R4-01)
      if (remoteLens && this.lensDelta) {
        const isEchoOfInFlight =
          this.putInFlight &&
          this.inFlightSentLens !== null &&
          this.inFlightSentLens === remoteLens;
        if (isEchoOfInFlight && this.lensDelta.opId > this.inFlightOpId) {
          this.lensDelta.base = remoteLens;
        } else {
          const serverChanged =
            (this.confirmedLens !== null &&
              this.confirmedLens !== remoteLens) ||
            (this.lensDelta.base !== null &&
              this.lensDelta.base !== remoteLens);
          if (
            serverChanged &&
            remoteLens !== this.lensDelta.value &&
            !isEchoOfInFlight &&
            (!this.putInFlight || this.lensDelta.opId <= this.inFlightOpId)
          ) {
            this.lensDelta = null;
          }
        }
      }
    }

    // R4-13: Prune obsolete nodeGen & nodeIdToMemberKey entries for nodes absent
    // from the live snapshot (unless currently active in a membership transition).
    for (const nodeId of this.nodeGen.keys()) {
      if (
        !liveNodeIds.has(nodeId) &&
        !this.hasActiveMembershipTransitionForNode(nodeId)
      ) {
        this.nodeGen.delete(nodeId);
        this.nodeIdToMemberKey.delete(nodeId);
      }
    }

    // Refresh confirmed server baselines strictly from snapshot.layout
    this.confirmedServerNodes = new Map(Object.entries(remoteNodes));
    this.confirmedServerGroups = remoteGroupById;
    if (remoteVp) {
      this.confirmedViewport = remoteVp;
      if (!this.preferredPreciseViewport) {
        this.preferredPreciseViewport = remoteVp;
      }
    }
    if (remoteLens) this.confirmedLens = remoteLens;
    if (normalized.layout) {
      this.lastConfirmedLayout = normalized.layout;
    }
    this.hasHydratedConfirmed = true;
  }

  recordNodePos(nodeId: string, x: number, y: number): number {
    const opId = this.nextOpId();
    const prev = this.nodePos.get(nodeId);
    const confirmed = this.confirmedServerNodes.get(nodeId);
    const base: PosBaseline = prev
      ? prev.base
      : confirmed
        ? { kind: "present", x: confirmed.x, y: confirmed.y }
        : { kind: "absent" };
    this.nodePos.set(nodeId, { base, opId, x, y });
    this.notify();
    return opId;
  }

  recordGroupPos(groupId: string, x: number, y: number): number {
    const opId = this.nextOpId();
    const prev = this.groupPos.get(groupId);
    const confirmed = this.confirmedServerGroups.get(groupId);
    const base: PosBaseline = prev
      ? prev.base
      : confirmed
        ? { kind: "present", x: confirmed.x, y: confirmed.y }
        : { kind: "absent" };
    this.groupPos.set(groupId, { base, opId, x, y });
    this.notify();
    return opId;
  }

  recordGroupSize(groupId: string, width: number, height: number): number {
    const opId = this.nextOpId();
    const prev = this.groupSize.get(groupId);
    const confirmed = this.confirmedServerGroups.get(groupId);
    const base: SizeBaseline = prev
      ? prev.base
      : confirmed
        ? { height: confirmed.height, kind: "present", width: confirmed.width }
        : { kind: "absent" };
    this.groupSize.set(groupId, { base, height, opId, width });
    this.notify();
    return opId;
  }

  recordGroupLabel(groupId: string, label: string): number {
    const opId = this.nextOpId();
    const prev = this.groupLabel.get(groupId);
    const confirmed = this.confirmedServerGroups.get(groupId);
    const base: LabelBaseline = prev
      ? prev.base
      : confirmed
        ? { kind: "present", label: confirmed.label }
        : { kind: "absent" };
    this.groupLabel.set(groupId, { base, label, opId });
    this.notify();
    return opId;
  }

  /**
   * R4-05: Tracks each `(groupId, nodeId)` ordinary-group membership change
   * with its own independent `opId` so retiring an ACKed removal never replays
   * when a subsequent add on the same group is queued.
   */
  recordOrdinaryGroupMemberChange(
    groupId: string,
    nodeId: string,
    action: "add" | "remove",
  ): number {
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
    const opId = this.nextOpId();
    this.groupDeleted.delete(group.id);
    this.groupCreated.set(group.id, { group, opId });
    this.notify();
    return opId;
  }

  recordGroupDelete(groupId: string): number {
    const opId = this.nextOpId();
    // P2-02: Keep a versioned deletion tombstone even if the group was created
    // locally while a creation PUT is in flight.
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
   * P2-03 & R4-19: Only marks viewport dirty if the incoming viewport genuinely
   * differs from the current live viewport, and records full-precision local
   * viewport so 4-decimal PUT ACKs never cause coordinate anchor drift.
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
    this.preferredPreciseViewport = clampedNext;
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
   * Applies in-flight desired membership intents (from BOTH canvas drags and
   * Inspector actions — R4-07, R4-12) on top of snapshot zones so subsequent
   * drops compute diffs against the latest desired state.
   */
  getEffectiveZones(
    snapshot: OpsCanvasSnapshotResponse,
  ): OpsCanvasProjectZone[] {
    let zones = safeActiveZones(snapshot.zones);
    if (this.memberTransitions.size === 0) return zones;
    for (const state of this.memberTransitions.values()) {
      if (!state.running || state.desiredByZone.size === 0) continue;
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
   * Projects a normalized snapshot with all surviving unconfirmed local deltas.
   * When `includeSpeculative` is `false` (for layout PUTs), speculative zone-drop
   * positions AND staged ordinary-group membership ops are strictly excluded
   * (P1-09, R4-08, R4-09, R4-16).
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

    // Collect staged speculative positions and ordinary-group ops (UI only!)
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

    const rawRemoteVp = snapshot.layout?.viewport
      ? clampViewportLive(snapshot.layout.viewport)
      : null;
    const remoteVp =
      rawRemoteVp &&
      this.preferredPreciseViewport &&
      isSerializedViewportEquivalent(this.preferredPreciseViewport, rawRemoteVp)
        ? this.preferredPreciseViewport
        : rawRemoteVp;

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
        this.applyGroupDeltas(
          remoteGroup,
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
    stagedOrdinaryOps?: readonly StagedOrdinaryGroupOp[],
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
   * Serialized, coalesced per-tenant layout PUT runner (R4-01..R4-06, R4-13, R4-14, R4-19).
   * Survives component unmounts/remounts and `gcTime: 0` query eviction.
   */
  scheduleLayoutPut(context: PendingLayoutPutContext): void {
    this.lastPutContext = context;
    const cached = context.queryClient.getQueryData<OpsCanvasSnapshotResponse>(
      opsCanvasSnapshotQueryKey(this.tenantId),
    );
    if (cached) {
      this.lastConfirmedSnapshot = normalizeOpsCanvasSnapshot(cached);
    }
    if (this.putInFlight) {
      this.pendingPut = true;
      return;
    }
    void this.drainLayoutPutQueue();
  }

  /**
   * R4-06: Resumes any queued PUT that paused because the query cache was
   * evicted before a base snapshot could be captured.
   */
  resumePendingPutIfNeeded(context: PendingLayoutPutContext): void {
    if (!this.pendingPut || this.putInFlight) return;
    this.scheduleLayoutPut(context);
  }

  private clearInFlightTracking(): void {
    this.inFlightSentNodes.clear();
    this.inFlightSentGroups.clear();
    this.inFlightSentViewport = null;
    this.inFlightSentLens = null;
    this.inFlightGroupMemberOps.clear();
  }

  private async drainLayoutPutQueue(): Promise<void> {
    if (this.putInFlight || !this.lastPutContext) return;
    const ctx = this.lastPutContext;
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);

    const rawCached =
      ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey) ??
      this.lastConfirmedSnapshot;
    if (!rawCached) {
      // R4-06: Keep pendingPut armed so remount rehydration immediately drains!
      this.pendingPut = true;
      return;
    }
    const baseSnapshot = normalizeOpsCanvasSnapshot(rawCached);
    this.lastConfirmedSnapshot = baseSnapshot;
    this.reconcileWithRemoteSnapshot(baseSnapshot);

    const projected = this.projectLayout(baseSnapshot, {
      fallbackLens: ctx.fallbackLens,
      fallbackViewport: ctx.fallbackViewport,
      forceInit: false,
      includeSpeculative: false, // P1-09 / R4-08 / R4-09: strictly exclude speculative drops!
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
      this.lastPutContext = null;
      ctx.onError?.({
        code:
          prepared.reason === "payload_too_large"
            ? "OPS_CANVAS_PAYLOAD_TOO_LARGE"
            : "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED",
      });
      this.evictIfIdle();
      return;
    }

    const flushedOpId = this.opSeq;
    const sentUnroundedViewport = clampViewportLive(
      projected.effectiveViewport,
    );

    // Snapshot exact sent values for R4-01 SSE-echo detection & per-field ACK merge
    this.clearInFlightTracking();
    for (const [id, geom] of Object.entries(prepared.payload.nodes)) {
      this.inFlightSentNodes.set(id, { x: geom.x, y: geom.y });
    }
    for (const group of prepared.payload.groups ?? []) {
      this.inFlightSentGroups.set(group.id, group);
    }
    this.inFlightSentViewport = sentUnroundedViewport;
    this.inFlightSentLens = prepared.payload.viewMode
      ? normalizeLens(prepared.payload.viewMode)
      : null;
    for (const [groupId, memberMap] of this.groupMembers.entries()) {
      const sentOps = new Map<string, "add" | "remove">();
      for (const [nodeId, entry] of memberMap.entries()) {
        if (entry.opId <= flushedOpId) {
          sentOps.set(nodeId, entry.action);
        }
      }
      if (sentOps.size > 0) {
        this.inFlightGroupMemberOps.set(groupId, sentOps);
      }
    }

    const sentCreatedGroupIds = new Set<string>();
    for (const [groupId, created] of this.groupCreated.entries()) {
      if (created.opId <= flushedOpId) sentCreatedGroupIds.add(groupId);
    }
    const sentDeletedGroupIds = new Set<string>();
    for (const [groupId, tomb] of this.groupDeleted.entries()) {
      if (tomb.opId <= flushedOpId) sentDeletedGroupIds.add(groupId);
    }

    this.putInFlight = true;
    this.inFlightOpId = flushedOpId;
    this.pendingPut = false;

    // R4-14: If cancelling an active snapshot GET (e.g. triggered by SSE stream.resync),
    // preserve the resync demand so we refetch cleanly once writes settle!
    if (
      this.activeReadCount > 0 ||
      ctx.queryClient.isFetching({ exact: true, queryKey }) > 0
    ) {
      this.markPendingResync();
    }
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

      // R4-01 / R4-02 / R4-05 / R4-19: Per-field reconciliation between base,
      // latest cache (which may contain an SSE echo OR genuinely newer remote edits),
      // and serverLayout. Preserves genuinely newer remote fields while confirming
      // our ACKed fields and unrounded local viewport precision!
      const reconciledLayout = this.mergeConfirmedPutLayout(
        baseSnapshot.layout,
        latestCached?.layout ?? null,
        serverLayout,
        sentUnroundedViewport,
        sentCreatedGroupIds,
        sentDeletedGroupIds,
      );

      // R4-02: UNCONDITIONALLY advance writeEpoch on EVERY successful layout PUT!
      this.advanceWriteEpoch(reconciledLayout);

      if (latestCachedRaw) {
        ctx.queryClient.setQueryData<OpsCanvasSnapshotResponse>(
          queryKey,
          (current) => {
            if (!current) return current;
            const norm = normalizeOpsCanvasSnapshot(current);
            return { ...norm, layout: reconciledLayout };
          },
        );
      }

      this.ackDeltasAndAdvanceBaselines(
        flushedOpId,
        reconciledLayout,
        serverLayout,
      );

      // R4-06: Update cached base snapshot if more work is queued so eviction
      // cannot strand PUT #2.
      if (this.pendingPut || this.hasUnconfirmedLayoutDeltas()) {
        this.lastConfirmedSnapshot = {
          ...(latestCached ?? baseSnapshot),
          layout: reconciledLayout,
        };
      }

      this.notify();
    } catch (err: unknown) {
      // P1-04 / R4-03: On PUT failure, clear in-flight status FIRST and reconcile
      // every unacked delta against the latest confirmed snapshot in cache so any
      // delta superseded by newer SSE (including ABSENT -> 910!) is discarded
      // BEFORE draining queued/subsequent edits.
      this.putInFlight = false;
      this.inFlightOpId = 0;
      this.clearInFlightTracking();
      const latestCachedRaw =
        ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
      if (latestCachedRaw) {
        const latestNorm = normalizeOpsCanvasSnapshot(latestCachedRaw);
        this.reconcileWithRemoteSnapshot(latestNorm);
        this.notify();
      }
      ctx.onError?.(extractSyncError(err));
    } finally {
      this.putInFlight = false;
      this.inFlightOpId = 0;
      this.clearInFlightTracking();
      if (this.pendingPut && this.lastPutContext) {
        this.pendingPut = false;
        void this.drainLayoutPutQueue();
      } else {
        // R4-13: Release captured callback context and snapshot once drained idle
        const shouldResync = this.pendingResyncAfterWrite;
        const savedQueryClient = this.lastPutContext?.queryClient;
        this.pendingResyncAfterWrite = false;
        this.lastPutContext = null;
        if (!this.hasUnconfirmedLayoutDeltas()) {
          this.lastConfirmedSnapshot = null;
        }
        // R4-14: Replay any SSE stream.resync refresh cancelled by this PUT
        if (shouldResync && savedQueryClient) {
          void savedQueryClient.invalidateQueries({
            exact: true,
            queryKey,
          });
        }
        this.evictIfIdle();
      }
    }
  }

  /**
   * Per-field merge of `(baseLayout, latestCachedLayout, serverLayout)` on PUT ACK:
   * - If `latestCachedLayout` matches `baseLayout` OR echoes `serverLayout`, adopts
   *   `serverLayout` (confirming our PUT cleanly).
   * - If `latestCachedLayout` genuinely diverged from BOTH `baseLayout` and
   *   `serverLayout` on a specific field, preserves the newer remote field!
   * - Retains unrounded `sentUnroundedViewport` when `serverLayout.viewport` is
   *   its 4-decimal serialized equivalent (R4-19).
   */
  private mergeConfirmedPutLayout(
    baseLayout: OpsCanvasSnapshotResponse["layout"] | undefined,
    cachedLayout: OpsCanvasSnapshotResponse["layout"] | null,
    serverLayout: OpsCanvasSnapshotResponse["layout"],
    sentUnroundedViewport: OpsCanvasViewport,
    sentCreatedGroupIds: ReadonlySet<string>,
    sentDeletedGroupIds: ReadonlySet<string>,
  ): OpsCanvasSnapshotResponse["layout"] {
    // 1. Reconcile viewport with R4-19 precision preservation
    const serverVp = serverLayout.viewport
      ? clampViewportLive(serverLayout.viewport)
      : undefined;
    const preciseServerVp =
      serverVp &&
      isSerializedViewportEquivalent(sentUnroundedViewport, serverVp)
        ? sentUnroundedViewport
        : serverVp;
    const baseVp = baseLayout?.viewport
      ? clampViewportLive(baseLayout.viewport)
      : undefined;
    const cachedVp = cachedLayout?.viewport
      ? clampViewportLive(cachedLayout.viewport)
      : undefined;
    let nextViewport = preciseServerVp ?? cachedVp ?? baseVp;
    if (
      cachedVp &&
      baseVp &&
      preciseServerVp &&
      !isSerializedViewportEquivalent(cachedVp, baseVp) &&
      !isSerializedViewportEquivalent(cachedVp, preciseServerVp)
    ) {
      nextViewport = cachedVp;
    }
    if (nextViewport) {
      this.preferredPreciseViewport = nextViewport;
    }

    // 2. Reconcile lens
    const baseLens = baseLayout?.viewMode
      ? normalizeLens(baseLayout.viewMode)
      : undefined;
    const cachedLens = cachedLayout?.viewMode
      ? normalizeLens(cachedLayout.viewMode)
      : undefined;
    const serverLens = normalizeLens(serverLayout.viewMode);
    const nextLens =
      cachedLens &&
      baseLens &&
      cachedLens !== baseLens &&
      cachedLens !== serverLens
        ? cachedLens
        : serverLens;

    // 3. Reconcile nodes per-node
    const baseNodes = baseLayout?.nodes ?? {};
    const cachedNodes = cachedLayout?.nodes ?? {};
    const serverNodes = serverLayout.nodes ?? {};
    const allNodeIds = new Set<string>([
      ...Object.keys(cachedNodes),
      ...Object.keys(serverNodes),
    ]);
    const nextNodes: Record<string, OpsCanvasNodeGeometry> = {};
    for (const id of allNodeIds) {
      const baseN = baseNodes[id];
      const cachedN = cachedNodes[id];
      const serverN = serverNodes[id];
      if (!serverN) {
        // Remote SSE added a node geometry while PUT was in flight
        if (cachedN) nextNodes[id] = cachedN;
        continue;
      }
      if (!cachedN) {
        // Server confirmed a geometry (e.g. newly persisted node)
        nextNodes[id] = serverN;
        continue;
      }
      const cachedDivergedFromBase = !sameNodePos(cachedN, baseN);
      const cachedMatchesServer = sameNodePos(cachedN, serverN);
      if (cachedDivergedFromBase && !cachedMatchesServer) {
        nextNodes[id] = cachedN;
      } else {
        nextNodes[id] = serverN;
      }
    }

    // 4. Reconcile groups per-group & per-field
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
        // Deleted by this PUT -> omit; created remotely during flight -> preserve
        if (cachedG && !sentDeletedGroupIds.has(id) && !baseG) {
          nextGroups.push(cachedG);
        }
        continue;
      }
      if (!cachedG) {
        // If group existed in base and was deleted remotely by SSE during flight,
        // do not resurrect it unless this PUT explicitly created it.
        if (baseG && !sentCreatedGroupIds.has(id) && cachedLayout !== null) {
          continue;
        }
        nextGroups.push(serverG);
        continue;
      }

      const posDiverged =
        !sameNodePos(cachedG, baseG) && !sameNodePos(cachedG, serverG);
      const sizeDiverged =
        !sameGroupSize(cachedG, baseG) && !sameGroupSize(cachedG, serverG);
      const labelDiverged =
        baseG !== undefined &&
        cachedG.label !== baseG.label &&
        cachedG.label !== serverG.label;

      // Per-member merge for ordinary-group nodeIds (R4-05)
      const baseMembers = new Set(safeStringArray(baseG?.nodeIds));
      const cachedMembers = new Set(safeStringArray(cachedG.nodeIds));
      const serverMembers = new Set(safeStringArray(serverG.nodeIds));
      const sentOps = this.inFlightGroupMemberOps.get(id);

      let nextNodeIds: string[];
      if (sentOps && sentOps.size > 0) {
        const merged = new Set(cachedMembers);
        for (const [nodeId, action] of sentOps.entries()) {
          if (action === "add" && serverMembers.has(nodeId)) {
            merged.add(nodeId);
          } else if (
            action === "remove" &&
            !serverMembers.has(nodeId) &&
            baseMembers.has(nodeId)
          ) {
            merged.delete(nodeId);
          }
        }
        nextNodeIds = [...merged];
      } else {
        const cachedChangedMembers =
          baseMembers.size !== cachedMembers.size ||
          [...cachedMembers].some((m) => !baseMembers.has(m));
        const cachedMatchesServerMembers =
          serverMembers.size === cachedMembers.size &&
          [...cachedMembers].every((m) => serverMembers.has(m));
        nextNodeIds =
          cachedChangedMembers && !cachedMatchesServerMembers
            ? [...cachedMembers]
            : [...serverMembers];
      }

      nextGroups.push({
        ...serverG,
        height: sizeDiverged ? cachedG.height : serverG.height,
        label: labelDiverged ? cachedG.label : serverG.label,
        nodeIds: nextNodeIds,
        width: sizeDiverged ? cachedG.width : serverG.width,
        x: posDiverged ? cachedG.x : serverG.x,
        y: posDiverged ? cachedG.y : serverG.y,
      });
    }

    return {
      ...serverLayout,
      groups: nextGroups,
      nodes: nextNodes,
      viewMode: nextLens,
      viewport: nextViewport ?? serverLayout.viewport,
    };
  }

  /**
   * P1-02 / R4-01 / R4-05: Retires acknowledged deltas (`opId <= flushedOpId`)
   * AND advances the baseline of every surviving higher-`opId` delta to the
   * newly confirmed value so neither an SSE echo nor a later status-only SSE
   * snapshot ever drops queued coalesced edits.
   */
  private ackDeltasAndAdvanceBaselines(
    flushedOpId: number,
    reconciledLayout: OpsCanvasSnapshotResponse["layout"],
    serverLayout: OpsCanvasSnapshotResponse["layout"],
  ): void {
    const confirmedNodes = reconciledLayout.nodes ?? {};
    const confirmedGroupsById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of reconciledLayout.groups ?? []) {
      confirmedGroupsById.set(g.id, g);
    }
    const serverNodes = serverLayout.nodes ?? {};
    const serverGroupsById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of serverLayout.groups ?? []) {
      serverGroupsById.set(g.id, g);
    }

    const confirmedVp = reconciledLayout.viewport
      ? clampViewportLive(reconciledLayout.viewport)
      : null;
    const serverVp = serverLayout.viewport
      ? clampViewportLive(serverLayout.viewport)
      : null;
    const confirmedLens = reconciledLayout.viewMode
      ? normalizeLens(reconciledLayout.viewMode)
      : null;
    const serverLens = serverLayout.viewMode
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
        const server = serverNodes[id];
        // Only advance surviving higher-opId baseline when server confirmed our
        // PUT value (not when reconciledLayout preserved a conflicting newer SSE edit).
        if (confirmed && server && sameNodePos(confirmed, server)) {
          delta.base = { kind: "present", x: confirmed.x, y: confirmed.y };
        }
      }
    }

    for (const [id, delta] of this.groupPos.entries()) {
      if (delta.opId <= flushedOpId) {
        this.groupPos.delete(id);
      } else {
        const confirmed = confirmedGroupsById.get(id);
        const server = serverGroupsById.get(id);
        if (confirmed && server && sameNodePos(confirmed, server)) {
          delta.base = { kind: "present", x: confirmed.x, y: confirmed.y };
        }
      }
    }

    for (const [id, delta] of this.groupSize.entries()) {
      if (delta.opId <= flushedOpId) {
        this.groupSize.delete(id);
      } else {
        const confirmed = confirmedGroupsById.get(id);
        const server = serverGroupsById.get(id);
        if (confirmed && server && sameGroupSize(confirmed, server)) {
          delta.base = {
            height: confirmed.height,
            kind: "present",
            width: confirmed.width,
          };
        }
      }
    }

    for (const [id, delta] of this.groupLabel.entries()) {
      if (delta.opId <= flushedOpId) {
        this.groupLabel.delete(id);
      } else {
        const confirmed = confirmedGroupsById.get(id);
        const server = serverGroupsById.get(id);
        if (confirmed && server && confirmed.label === server.label) {
          delta.base = { kind: "present", label: confirmed.label };
        }
      }
    }

    // R4-05: Retire strictly each (groupId, nodeId) entry whose opId <= flushedOpId!
    for (const [groupId, memberMap] of this.groupMembers.entries()) {
      const confirmedG = confirmedGroupsById.get(groupId);
      const confirmedMemberSet = confirmedG
        ? new Set(safeStringArray(confirmedG.nodeIds))
        : null;
      for (const [nodeId, entry] of memberMap.entries()) {
        if (entry.opId <= flushedOpId) {
          memberMap.delete(nodeId);
        } else if (confirmedMemberSet) {
          entry.basePresent = confirmedMemberSet.has(nodeId);
        }
      }
      if (memberMap.size === 0) {
        this.groupMembers.delete(groupId);
      }
    }

    for (const [id, delta] of this.groupCreated.entries()) {
      if (delta.opId <= flushedOpId) {
        this.groupCreated.delete(id);
      }
    }

    // P2-02: Only retire deletion tombstones at or before flushedOpId
    for (const [id, tomb] of this.groupDeleted.entries()) {
      if (tomb.opId <= flushedOpId) {
        this.groupDeleted.delete(id);
      }
    }

    if (this.viewportDelta) {
      if (this.viewportDelta.opId <= flushedOpId) {
        this.viewportDelta = null;
      } else if (
        confirmedVp &&
        serverVp &&
        isSerializedViewportEquivalent(confirmedVp, serverVp)
      ) {
        this.viewportDelta.base = confirmedVp;
      }
    }

    if (this.lensDelta) {
      if (this.lensDelta.opId <= flushedOpId) {
        this.lensDelta = null;
      } else if (confirmedLens && serverLens && confirmedLens === serverLens) {
        this.lensDelta.base = confirmedLens;
      }
    }
  }

  /**
   * R4-12: Enqueues an Inspector add/remove membership mutation through the
   * EXACT SAME per-member desired-state serializer used by canvas drags,
   * making concurrent POST/DELETE races for the same Room/Agent impossible.
   */
  enqueueInspectorZoneMemberMutation(
    params: InspectorZoneMemberParams,
  ): Promise<{ mounted: number; revoked: number }> {
    const memberKey = makeMemberKey(params.member);
    const ownerGen = this.nextMemberOwnerGen();

    let state = this.memberTransitions.get(memberKey);
    if (!state) {
      state = {
        desiredByZone: new Map(),
        latestClient: params.client,
        latestOnInvalidate: params.onInvalidate,
        latestOwnerGen: ownerGen,
        latestQueryClient: params.queryClient,
        member: params.member,
        memberKey,
        running: false,
        stagedPlacement: null,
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
   * the unified per-member desired-state serializer (R4-07, R4-08, R4-09, R4-10,
   * R4-12, R4-16).
   * - Holds BOTH enter and leave-only drop positions AND dependent ordinary-group
   *   edits in `stagedPlacement` until all desired zone transitions converge!
   * - Re-reads latest desired membership before every HTTP step so Beta -> Alpha -> Beta
   *   never revokes Beta.
   * - Routes any error (including inverse DELETE failure) to the latest owner and
   *   discards staged placement + ordinary-group ops cleanly.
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
      ordinaryGroupOps = [],
      queryClient,
      stageSize,
    } = params;

    const memberKey = makeMemberKey(member);
    this.nodeIdToMemberKey.set(nodeId, memberKey);
    const ownerGen = this.nextMemberOwnerGen();

    let state = this.memberTransitions.get(memberKey);
    if (!state) {
      state = {
        desiredByZone: new Map(),
        latestClient: client,
        latestOnError: onError,
        latestOnInvalidate: onInvalidate,
        latestOwnerGen: ownerGen,
        latestQueryClient: queryClient,
        member,
        memberKey,
        running: false,
        stagedPlacement: null,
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

    for (const zoneId of enteredZoneIds) {
      state.desiredByZone.set(zoneId, "present");
    }
    for (const zoneId of leftZoneIds) {
      state.desiredByZone.set(zoneId, "absent");
    }

    // Stage BOTH drop position AND dependent ordinary-group ops atomically (R4-08/09/16)
    state.stagedPlacement = {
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

    this.notify();

    if (!state.running) {
      void this.runMemberTransitionWorker(state);
    }
  }

  private async runMemberTransitionWorker(
    state: MemberTransitionState,
  ): Promise<void> {
    if (state.running) return;
    state.running = true;
    this.notify();

    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);
    const totals = { mounted: 0, revoked: 0 };

    const executeNextStep = async (): Promise<void> => {
      const client = state.latestClient;
      const queryClient = state.latestQueryClient;
      const cached =
        queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
      const liveZones = safeActiveZones(cached?.zones);
      const liveZoneById = new Map<string, OpsCanvasProjectZone>();
      for (const z of liveZones) liveZoneById.set(z.zoneId, z);

      // Pick next pending step by re-reading LATEST desiredByZone!
      // Always mount newly desired zones before revoking departed zones (R4-07).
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
          nextAction = { mode: "add", zoneId };
          break;
        }
      }

      if (!nextAction) {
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
        return;
      }

      const { mode, zoneId } = nextAction;

      if (cached) {
        queryClient.setQueryData<OpsCanvasSnapshotResponse>(queryKey, (curr) =>
          curr
            ? mutateZoneMemberInSnapshot(curr, zoneId, state.member, mode)
            : curr,
        );
      }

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
          totals.mounted += res?.mountedRefCount ?? 0;
          totals.revoked += res?.revokedRefCount ?? 0;
          queryClient.setQueryData<OpsCanvasSnapshotResponse>(
            queryKey,
            (curr) =>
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
          totals.mounted += res?.mountedRefCount ?? 0;
          totals.revoked += res?.revokedRefCount ?? 0;
          queryClient.setQueryData<OpsCanvasSnapshotResponse>(
            queryKey,
            (curr) =>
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
      } catch (err: unknown) {
        queryClient.setQueryData<OpsCanvasSnapshotResponse>(queryKey, (curr) =>
          curr
            ? mutateZoneMemberInSnapshot(
                curr,
                zoneId,
                state.member,
                mode === "add" ? "remove" : "add",
              )
            : curr,
        );
        const latestDesiredForZone = state.desiredByZone.get(zoneId);
        const actualAfterRollback = mode === "add" ? "absent" : "present";
        if (latestDesiredForZone !== actualAfterRollback) {
          throw err;
        }
      }

      await executeNextStep();
    };

    try {
      await executeNextStep();

      // All desired zone transitions converged cleanly!
      const staged = state.stagedPlacement;
      const onInvalidate = state.latestOnInvalidate;
      state.desiredByZone.clear();
      state.stagedPlacement = null;
      state.running = false;
      this.memberTransitions.delete(state.memberKey);

      const waiters = state.waiters.splice(0, state.waiters.length);
      for (const w of waiters) {
        w.resolve({ mounted: totals.mounted, revoked: totals.revoked });
      }

      // Promote staged placement + dependent ordinary-group ops atomically (R4-09)
      if (staged && this.getNodeGen(staged.nodeId) === staged.nodeGen) {
        const latestCached =
          state.latestQueryClient.getQueryData<OpsCanvasSnapshotResponse>(
            queryKey,
          );
        const stillLive =
          !latestCached ||
          latestCached.nodes.some(
            (item) => item && safeIdString(item.id) === staged.nodeId,
          );
        if (stillLive) {
          if (totals.mounted > 0 || totals.revoked > 0) {
            staged.onNotice?.({
              mounted: totals.mounted,
              revoked: totals.revoked,
            });
          }
          for (const op of staged.ordinaryGroupOps) {
            this.recordOrdinaryGroupMemberChange(
              op.groupId,
              op.nodeId,
              op.action,
            );
          }
          this.recordNodePos(staged.nodeId, staged.x, staged.y);
          this.scheduleLayoutPut({
            client: state.latestClient,
            fallbackLens: staged.fallbackLens,
            fallbackViewport: staged.fallbackViewport,
            onError: staged.onError,
            queryClient: state.latestQueryClient,
            stageSize: staged.stageSize,
          });
        }
      }

      onInvalidate?.();
      this.notify();
      this.evictIfIdle();
    } catch (err: unknown) {
      // R4-08 / R4-09 / R4-16: Discard staged drop coordinates + ordinary-group
      // ops cleanly and route error to the LATEST owner (never swallowed!).
      const latestStaged = state.stagedPlacement;
      const onInvalidate = state.latestOnInvalidate;
      const latestErrHandler = latestStaged?.onError ?? state.latestOnError;
      state.desiredByZone.clear();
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

      onInvalidate?.();
      this.notify();
      this.evictIfIdle();
    }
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
    store = new OpsCanvasTenantSyncStore(tenantId, () => {
      const currentMap = storesByQueryClient.get(queryClient);
      if (currentMap && currentMap.get(tenantId) === store) {
        currentMap.delete(tenantId);
        if (currentMap.size === 0) {
          storesByQueryClient.delete(queryClient);
        }
      }
    });
    byTenant.set(tenantId, store);
  }
  return store;
}
