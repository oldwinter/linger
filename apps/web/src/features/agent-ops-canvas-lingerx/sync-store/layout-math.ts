import {
  areCanvasLayoutsEqual,
  normalizeLens,
  safeIdString,
  safeStringArray,
} from "../ops-canvas-model";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectZone,
  OpsCanvasSnapshotResponse,
  OpsCanvasViewport,
  OpsCanvasZoneWikiRef,
} from "../ops-canvas-types";
import {
  clampViewportLive,
  isExactSerializedViewportEcho,
} from "../ops-canvas-viewport";
import {
  type OpsCanvasZoneMemberRef,
  computeZoneMountedSlotCountClient,
  normalizeProjectZone,
  safeActiveZones,
  safeStringList,
} from "../ops-canvas-zone-model";

import type { InFlightFieldTracker } from "./types";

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

export function samePos(
  a: { readonly x: number; readonly y: number } | null | undefined,
  b: { readonly x: number; readonly y: number } | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y;
}

export function sameSize(
  a: { readonly width: number; readonly height: number } | null | undefined,
  b: { readonly width: number; readonly height: number } | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.width === b.width && a.height === b.height;
}

// R15-01 & R17: Bounded forward-progress threshold for queued layout PUTs during
// sustained lifecycle `ops-canvas` invalidation bursts. Requires 4 consecutive
// accepted full-GETs within the SAME writeEpoch returning an identical RAW
// topology/layout signature (`S, S, S, S`, i.e. 3 consecutive unchanged
// comparisons) before allowing one conditional PUT to proceed while preserving
// a strict post-settlement refresh gate. Genuine topology/layout/re-entry
// chains reset the streak to 0 on every change and are NEVER capped; transport
// resyncs (`stream.resync`/`room.resync`) and `409` rebase GETs are NEVER bypassed.

export function samePersistedGroupGeometry(
  a: OpsCanvasGroupGeometry,
  b: OpsCanvasGroupGeometry,
): boolean {
  if (
    a.id !== b.id ||
    a.label !== b.label ||
    a.x !== b.x ||
    a.y !== b.y ||
    a.width !== b.width ||
    a.height !== b.height ||
    (a.color ?? "") !== (b.color ?? "")
  ) {
    return false;
  }
  const aIds = [...new Set(safeStringArray(a.nodeIds))].sort(compareAscii);
  const bIds = [...new Set(safeStringArray(b.nodeIds))].sort(compareAscii);
  if (aIds.length !== bIds.length) return false;
  for (let i = 0; i < aIds.length; i += 1) {
    if (aIds[i] !== bIds[i]) return false;
  }
  return true;
}

export function layoutsMatchCommittedServerLayout(
  reconciled: OpsCanvasSnapshotResponse["layout"],
  server: OpsCanvasSnapshotResponse["layout"],
): boolean {
  if (areCanvasLayoutsEqual(reconciled, server)) {
    return true;
  }
  if (
    reconciled.viewport &&
    server.viewport &&
    isExactSerializedViewportEcho(reconciled.viewport, server.viewport)
  ) {
    return areCanvasLayoutsEqual(
      { ...reconciled, viewport: server.viewport },
      server,
    );
  }
  return false;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === undefined || value === null) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareAscii)) {
      sorted[key] = canonicalizeJsonValue(record[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * R15-01 & P3-01: Computes a canonical, recursively key-sorted JSON signature
 * over the RAW incoming snapshot's topology, nodes (including `blockedBy` and
 * `triggers`), edges, queue rules, handoff wires (including `handoffPromptTemplate`
 * and pending-run `hopCount`), zones, and persisted layout BEFORE
 * `normalizeOpsCanvasSnapshot`, `normalizeProjectZone`, `normalizeLens`, or
 * `clampViewportLive`.
 * - Ignores volatile lifecycle/status fields (`generatedAt`, `revision`, node
 *   `status`/`summary`/`updatedAt`, `conflicts`, layout/zone timestamps).
 * - Preserves raw layout tokens (e.g. `"compact"` vs `"topology"`, unclamped
 *   zoom `0.1`/`0.2` or `3`/`4`, raw zone color `"1"` vs `"#2563EB"` vs
 *   `"#2563eb"`) and recursively canonicalizes nested object keys.
 */
export function computeRawCanvasPersistenceSignature(
  snapshot: OpsCanvasSnapshotResponse,
): string {
  if (!snapshot || typeof snapshot !== "object") {
    return "null";
  }

  const rawNodes = Array.isArray(snapshot.nodes)
    ? snapshot.nodes
        .filter((n): n is OpsCanvasNode => Boolean(n && typeof n === "object"))
        .map((n) => ({
          agentId: n.agentId ?? null,
          approvalId: n.approvalId ?? null,
          automationId: n.automationId ?? null,
          blockedBy: Array.isArray(n.blockedBy)
            ? [...n.blockedBy].sort(compareAscii)
            : [],
          id: n.id ?? null,
          kind: n.kind ?? null,
          parentRoomId: n.parentRoomId ?? null,
          roomId: n.roomId ?? null,
          taskId: n.taskId ?? null,
          triggers: Array.isArray(n.triggers)
            ? n.triggers
                .filter((tr) => Boolean(tr && typeof tr === "object"))
                .map((tr) => ({
                  deliveryTarget: tr.deliveryTarget ?? null,
                  source: tr.source ?? null,
                  targetAgentId: tr.targetAgentId ?? null,
                  targetRoomId: tr.targetRoomId ?? null,
                }))
                .sort((a, b) =>
                  compareAscii(
                    JSON.stringify(canonicalizeJsonValue(a)),
                    JSON.stringify(canonicalizeJsonValue(b)),
                  ),
                )
            : [],
        }))
        .sort((a, b) => compareAscii(String(a.id ?? ""), String(b.id ?? "")))
    : [];

  const rawEdges = Array.isArray(snapshot.edges)
    ? snapshot.edges
        .filter((e) => Boolean(e && typeof e === "object"))
        .map((e) => ({
          fromNodeId: e.fromNodeId ?? null,
          id: e.id ?? null,
          kind: e.kind ?? null,
          label: e.label ?? null,
          toNodeId: e.toNodeId ?? null,
        }))
        .sort((a, b) => compareAscii(String(a.id ?? ""), String(b.id ?? "")))
    : [];

  const rawQueueRules = Array.isArray(snapshot.queueRules)
    ? snapshot.queueRules
        .filter((r) => Boolean(r && typeof r === "object"))
        .map((r) => ({
          queuedNodeId: r.queuedNodeId ?? null,
          ruleId: r.ruleId ?? null,
          status: r.status ?? null,
          waitForNodeId: r.waitForNodeId ?? null,
        }))
        .sort((a, b) =>
          compareAscii(String(a.ruleId ?? ""), String(b.ruleId ?? "")),
        )
    : [];

  const rawHandoffWires = Array.isArray(snapshot.handoffWires)
    ? snapshot.handoffWires
        .filter((w) => Boolean(w && typeof w === "object"))
        .map((w) => ({
          enabled: w.enabled ?? null,
          handIn: w.handIn ?? null,
          handoffPromptTemplate: w.handoffPromptTemplate ?? null,
          maxHops: w.maxHops ?? null,
          operationId: w.operationId ?? null,
          pendingRuns: Array.isArray(w.pendingRuns)
            ? w.pendingRuns
                .filter((run) => Boolean(run && typeof run === "object"))
                .map((run) => ({
                  approvalRequestId: run.approvalRequestId ?? null,
                  hopCount: run.hopCount ?? null,
                  operationId: run.operationId ?? null,
                  status: run.status ?? null,
                }))
                .sort((a, b) =>
                  compareAscii(
                    String(a.operationId ?? ""),
                    String(b.operationId ?? ""),
                  ),
                )
            : [],
          requireOwnerApproval: w.requireOwnerApproval ?? null,
          sendBackLimit: w.sendBackLimit ?? null,
          source: canonicalizeJsonValue(w.source ?? null),
          sourceStepId: w.sourceStepId ?? null,
          target: canonicalizeJsonValue(w.target ?? null),
          targetStepId: w.targetStepId ?? null,
          trigger: w.trigger ?? null,
          wireId: w.wireId ?? null,
          workflowTemplateId: w.workflowTemplateId ?? null,
          youReview: w.youReview ?? null,
        }))
        .sort((a, b) =>
          compareAscii(String(a.wireId ?? ""), String(b.wireId ?? "")),
        )
    : [];

  const rawZones = Array.isArray(snapshot.zones)
    ? snapshot.zones
        .filter((z): z is OpsCanvasProjectZone =>
          Boolean(z && typeof z === "object"),
        )
        .map((z) => ({
          archivedAt: z.archivedAt ?? null,
          color: z.color ?? null,
          memberAgentIds: Array.isArray(z.memberAgentIds)
            ? [...z.memberAgentIds].sort(compareAscii)
            : [],
          memberRoomIds: Array.isArray(z.memberRoomIds)
            ? [...z.memberRoomIds].sort(compareAscii)
            : [],
          mountedSlotCount: z.mountedSlotCount ?? null,
          operationId: z.operationId ?? null,
          paused: z.paused ?? null,
          pausedAt: z.pausedAt ?? null,
          sharedWikiRefs: Array.isArray(z.sharedWikiRefs)
            ? z.sharedWikiRefs
                .filter((ref): ref is OpsCanvasZoneWikiRef =>
                  Boolean(ref && typeof ref === "object"),
                )
                .map((ref) => ({
                  documentId: ref.documentId ?? null,
                  kind: ref.kind ?? null,
                  readOnly: ref.readOnly ?? null,
                  refId: ref.refId ?? null,
                  title: ref.title ?? null,
                  wikiPageKey: ref.wikiPageKey ?? null,
                }))
                .sort((a, b) =>
                  compareAscii(
                    `${String(a.refId ?? "")}:${String(a.kind ?? "")}:${String(a.documentId ?? "")}:${String(a.wikiPageKey ?? "")}`,
                    `${String(b.refId ?? "")}:${String(b.kind ?? "")}:${String(b.documentId ?? "")}:${String(b.wikiPageKey ?? "")}`,
                  ),
                )
            : [],
          title: z.title ?? null,
          zoneId: z.zoneId ?? null,
        }))
        .sort((a, b) =>
          compareAscii(String(a.zoneId ?? ""), String(b.zoneId ?? "")),
        )
    : [];

  const rawLayout = snapshot.layout;
  const layoutSig =
    rawLayout && typeof rawLayout === "object"
      ? {
          groups: Array.isArray(rawLayout.groups)
            ? rawLayout.groups
                .filter((g): g is OpsCanvasGroupGeometry =>
                  Boolean(g && typeof g === "object"),
                )
                .map((g) => ({
                  color: g.color ?? null,
                  height: g.height ?? null,
                  id: g.id ?? null,
                  label: g.label ?? null,
                  nodeIds: Array.isArray(g.nodeIds)
                    ? [...g.nodeIds].sort(compareAscii)
                    : [],
                  width: g.width ?? null,
                  x: g.x ?? null,
                  y: g.y ?? null,
                }))
                .sort((a, b) =>
                  compareAscii(String(a.id ?? ""), String(b.id ?? "")),
                )
            : [],
          nodes:
            rawLayout.nodes && typeof rawLayout.nodes === "object"
              ? Object.entries(rawLayout.nodes)
                  .sort(([a], [b]) => compareAscii(a, b))
                  .map(([id, geom]) => [
                    id,
                    geom && typeof geom === "object"
                      ? {
                          height: geom.height ?? null,
                          width: geom.width ?? null,
                          x: geom.x ?? null,
                          y: geom.y ?? null,
                        }
                      : null,
                  ])
              : [],
          version: rawLayout.version ?? null,
          viewMode: rawLayout.viewMode ?? null,
          viewport:
            rawLayout.viewport && typeof rawLayout.viewport === "object"
              ? {
                  x: rawLayout.viewport.x ?? null,
                  y: rawLayout.viewport.y ?? null,
                  zoom: rawLayout.viewport.zoom ?? null,
                }
              : null,
        }
      : null;

  return JSON.stringify(
    canonicalizeJsonValue({
      edges: rawEdges,
      handoffWires: rawHandoffWires,
      layout: layoutSig,
      nodes: rawNodes,
      queueRules: rawQueueRules,
      zones: rawZones,
    }),
  );
}

/**
 * Single-point snapshot normalization at ingestion (P2-09, P2-10):
 * - Strips null/malformed nodes, edges, conflicts, queue rules, groups, and zones.
 * - Normalizes numeric/string node identity fields once so downstream lookups
 *   and equality checks never see raw numbers or throw on malformed entries.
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
      nodes.push({
        ...item,
        agentId: safeIdString(item.agentId) || undefined,
        approvalId: safeIdString(item.approvalId) || undefined,
        automationId: safeIdString(item.automationId) || undefined,
        blockedBy: safeStringArray(item.blockedBy),
        id,
        parentRoomId: safeIdString(item.parentRoomId) || undefined,
        roomId: safeIdString(item.roomId) || undefined,
        taskId: safeIdString(item.taskId) || undefined,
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
 * clobbers newer SSE fields (`title`, `paused`, concurrent member changes).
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
// geometry (auto-layout fallback only) from a confirmed server value.

export function makeMemberKey(member: OpsCanvasZoneMemberRef): string {
  return `${member.kind}:${member.id}`;
}

export function isMemberInZone(
  zone: OpsCanvasProjectZone | undefined,
  member: OpsCanvasZoneMemberRef,
): boolean {
  if (!zone) return false;
  return member.kind === "room"
    ? safeStringList(zone.memberRoomIds).includes(member.id)
    : safeStringList(zone.memberAgentIds).includes(member.id);
}

export function advanceFieldTracker<T>(
  tracker: InFlightFieldTracker<T>,
  remote: T,
  equals: (a: T, b: T) => boolean,
): "echo" | "overridden" | "unchanged" {
  // R7-01: Any newer authoritative present value transitions the tracker out of
  // ABSENT so restored geometry is never discarded on PUT ACK.
  tracker.remoteClearedToAbsent = false;
  if (!tracker.remoteOverridden && equals(remote, tracker.sent)) {
    tracker.echoSeen = true;
    return "echo";
  }
  const differsFromBase =
    tracker.base.kind === "absent" || !equals(remote, tracker.base.value);
  if (tracker.remoteOverridden || tracker.echoSeen || differsFromBase) {
    tracker.remoteOverridden = true;
    return "overridden";
  }
  return "unchanged";
}
