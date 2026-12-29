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
  OpsCanvasLayout,
  OpsCanvasLayoutUpdateRequest,
  OpsCanvasLens,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectZone,
  OpsCanvasSnapshotResponse,
  OpsCanvasStageSize,
  OpsCanvasViewport,
  OpsCanvasZoneWikiRef,
} from "./ops-canvas-types";
import {
  clampViewportLive,
  computeFitViewport,
  isExactSerializedViewportEcho,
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

function isMatchingSnapshotKey(
  queryKey: readonly unknown[],
  tenantId: string,
): boolean {
  return (
    queryKey.length === 3 &&
    queryKey[0] === "teamhub" &&
    queryKey[1] === tenantId &&
    queryKey[2] === "ops-canvas-snapshot"
  );
}

function extractSyncError(error: unknown): OpsCanvasActionError {
  if (error instanceof OpsCanvasLayoutConflictError) {
    return { code: error.code };
  }
  if (error instanceof OpsCanvasPreconditionUnresolvedError) {
    return { code: error.code };
  }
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
  if (isOpsCanvasLayoutConflictError(error)) {
    return { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
  }
  if (error && typeof error === "object") {
    const candidate = error as { readonly code?: unknown };
    if (
      typeof candidate.code === "string" &&
      candidate.code.trim().length > 0
    ) {
      return { code: candidate.code.trim() };
    }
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

function samePos(
  a: { readonly x: number; readonly y: number } | null | undefined,
  b: { readonly x: number; readonly y: number } | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y;
}

function sameSize(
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
const UNCHANGED_WRITE_DRAIN_FORWARD_PROGRESS_STREAK = 3;
// R18 [P3-01]: Strictly 5 total PUT attempts per edit generation (1 initial + 4 retries).
const MAX_TOTAL_LAYOUT_CONFLICT_ATTEMPTS = 5;

export type CachedSnapshotTokenProvenance =
  | { readonly kind: "tokenized"; readonly token: string }
  | { readonly kind: "tokenless" };

export type ParsedOpsCanvasETag =
  | { readonly kind: "strong"; readonly token: string }
  | { readonly kind: "weak"; readonly raw: string }
  | { readonly kind: "absent" }
  | { readonly kind: "invalid"; readonly raw: string };

const STRONG_OPS_CANVAS_TOKEN_RE = /^[0-9a-f]{64}$/;
const STRONG_OPS_CANVAS_ETAG_RE = /^"([0-9a-f]{64})"$/;

export function isValidStrongOpsCanvasToken(token: string): boolean {
  return STRONG_OPS_CANVAS_TOKEN_RE.test(token);
}

export class OpsCanvasLayoutConflictError extends Error {
  readonly status = 409;
  readonly code = "OPS_CANVAS_LAYOUT_CONFLICT";

  constructor(message = "Ops canvas layout changed before save") {
    super(message);
    this.name = "OpsCanvasLayoutConflictError";
  }
}

export class OpsCanvasPreconditionUnresolvedError extends Error {
  readonly status = 412;
  readonly code = "OPS_CANVAS_PRECONDITION_UNRESOLVED";

  constructor(
    message = "Ops canvas layout concurrency precondition could not be resolved",
  ) {
    super(message);
    this.name = "OpsCanvasPreconditionUnresolvedError";
  }
}

export function isOpsCanvasLayoutConflictError(error: unknown): boolean {
  if (error instanceof OpsCanvasLayoutConflictError) {
    return true;
  }
  if (error instanceof TeamHubError) {
    return error.status === 409 && error.code === "OPS_CANVAS_LAYOUT_CONFLICT";
  }
  if (error && typeof error === "object") {
    const candidate = error as {
      readonly code?: unknown;
      readonly status?: unknown;
    };
    return (
      candidate.status === 409 &&
      candidate.code === "OPS_CANVAS_LAYOUT_CONFLICT"
    );
  }
  return false;
}

const TERMINAL_LAYOUT_REJECTION_CODES = new Set<string>([
  "INVALID_REQUEST",
  "OPS_CANVAS_INVALID_PRECONDITION",
  "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED",
  "OPS_CANVAS_PAYLOAD_TOO_LARGE",
  "OPS_CANVAS_PRECONDITION_FAILED",
  "OPS_CANVAS_PRECONDITION_UNRESOLVED",
]);

function isTerminalLayoutRejectionError(error: unknown): boolean {
  if (error instanceof OpsCanvasPreconditionUnresolvedError) {
    return true;
  }
  if (error instanceof TeamHubError) {
    return (
      error.status === 400 ||
      error.status === 412 ||
      error.status === 413 ||
      error.status === 422 ||
      TERMINAL_LAYOUT_REJECTION_CODES.has(error.code)
    );
  }
  if (error && typeof error === "object") {
    const candidate = error as {
      readonly code?: unknown;
      readonly status?: unknown;
    };
    if (
      candidate.status === 400 ||
      candidate.status === 412 ||
      candidate.status === 413 ||
      candidate.status === 422
    ) {
      return true;
    }
    if (
      typeof candidate.code === "string" &&
      TERMINAL_LAYOUT_REJECTION_CODES.has(candidate.code)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * R19 [P2-1]: Strictly parses HTTP `ETag` response headers while preserving
 * validator strength. NEVER strips `W/` to promote a weak validator into a
 * strong concurrency token.
 */
export function parseOpsCanvasETag(
  response?: {
    readonly headers?: { get?(name: string): string | null };
  } | null,
): ParsedOpsCanvasETag {
  const raw =
    response?.headers?.get?.("etag") ?? response?.headers?.get?.("ETag");
  if (typeof raw !== "string") {
    return { kind: "absent" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { kind: "invalid", raw };
  }
  if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
    return { kind: "weak", raw: trimmed };
  }
  const strongMatch = STRONG_OPS_CANVAS_ETAG_RE.exec(trimmed);
  if (strongMatch?.[1]) {
    return { kind: "strong", token: strongMatch[1] };
  }
  return { kind: "invalid", raw: trimmed };
}

export function extractOpsCanvasETag(
  response?: {
    readonly headers?: { get?(name: string): string | null };
  } | null,
): string | null {
  const parsed = parseOpsCanvasETag(response);
  return parsed.kind === "strong" ? parsed.token : null;
}

function samePersistedGroupGeometry(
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

function layoutsMatchCommittedServerLayout(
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
type Baseline<T> =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly value: T };

interface FieldDelta<T> {
  opId: number;
  base: Baseline<T>;
  value: T;
}

// R18 [P2-04]: Component-wise geometry deltas so width vs height and x vs y
// rebase independently across 409 conflicts without silently discarding a
// non-overlapping local axis edit.
interface AxisPairDelta {
  opId: number;
  x?: FieldDelta<number>;
  y?: FieldDelta<number>;
}

interface SizePairDelta {
  opId: number;
  width?: FieldDelta<number>;
  height?: FieldDelta<number>;
}

// F01 & F02: Per-field in-flight tracker so multi-revision SSE sequences
// (`rev=2 (echo)` -> `rev=3 (remote revert to original baseline)`) are detected
// cleanly without losing newer remote changes or dropping queued edits.
interface InFlightFieldTracker<T> {
  readonly base: Baseline<T>;
  readonly sent: T;
  echoSeen: boolean;
  remoteOverridden: boolean;
  remoteClearedToAbsent?: boolean;
}

interface InFlightPosTracker {
  x?: InFlightFieldTracker<number>;
  y?: InFlightFieldTracker<number>;
}

interface InFlightSizeTracker {
  width?: InFlightFieldTracker<number>;
  height?: InFlightFieldTracker<number>;
}

interface InFlightGroupCreateTracker {
  echoSeen: boolean;
  remoteDeleted: boolean;
  remoteDiverged: boolean;
  sentGroup: OpsCanvasGroupGeometry;
}

interface OptimisticLifecycleHiddenZone {
  zone: OpsCanvasProjectZone;
  frame: Baseline<OpsCanvasGroupGeometry>;
  authoritativelyDeleted: boolean;
  count: number;
}

interface SuspendedFallbackPromotion {
  readonly client: TeamHubClient;
  readonly queryClient: QueryClient;
  readonly member: OpsCanvasZoneMemberRef;
  readonly placement: PendingPlacementTarget;
  readonly totals: { readonly mounted: number; readonly revoked: number };
  readonly requireGenMatch: boolean;
  readonly requiredConfirmedZoneId?: string;
}

interface GroupMemberOpDelta {
  opId: number;
  action: "add" | "remove";
  basePresent: boolean;
}

interface InFlightMemberTracker {
  readonly action: "add" | "remove";
  readonly basePresent: boolean;
  echoSeen: boolean;
  remoteOverridden: boolean;
}

interface ActiveZoneStepObserver {
  readonly zoneId: string;
  readonly member: OpsCanvasZoneMemberRef;
  readonly mode: "add" | "remove";
  echoSeen: boolean;
  remoteOverridden: boolean;
  zoneDeleted: boolean;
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
  onError?: OpsCanvasErrorHandler;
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
  requiredDestinationZoneIds: Set<string>;
  running: boolean;
  suspendedWaitingForSnapshot: boolean;
  abortedDueToMissingDestination: boolean;
  supersededByRemoteOverride: boolean;
  accumulatedTotals: { mounted: number; revoked: number };
  latestOwnerGen: number;
  stagedPlacement: PendingPlacementTarget | null;
  lastEnteredPlacementsByZone: Map<string, PendingPlacementTarget>;
  confirmedAddedZoneIds: Set<string>;
  latestClient: TeamHubClient;
  latestQueryClient: QueryClient;
  latestOnInvalidate?: () => void;
  latestOnError?: OpsCanvasErrorHandler;
  waiters: MemberTransitionWaiter[];
}

export type OpsCanvasErrorHandler = (err: OpsCanvasActionError) => unknown;

export interface PendingLayoutPutContext {
  client: TeamHubClient;
  queryClient: QueryClient;
  stageSize: OpsCanvasStageSize;
  fallbackViewport: OpsCanvasViewport;
  fallbackLens: OpsCanvasLens;
  onError?: OpsCanvasErrorHandler;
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
  readonly onError?: OpsCanvasErrorHandler;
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

function advanceFieldTracker<T>(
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

/**
 * QueryClient-scoped per-tenant synchronization store (R4-R6).
 *
 * Core invariants:
 * 1. Single live store identity per `(QueryClient, tenantId)` via deferred idle
 *    eviction so React 19 `<StrictMode>` mount/cleanup/remount never splits stores (F04).
 * 2. Strict separation between confirmed server state (observed via QueryCache +
 *    read/write epochs) and optimistic UI display overlays (speculative zone
 *    memberships, drop coordinates, staged ordinary-group ops — F01-F11).
 */
export class OpsCanvasTenantSyncStore {
  readonly tenantId: string;
  private readonly queryClient: QueryClient;
  private readonly onIdleEvict?: () => void;
  private unsubscribeQueryCache: (() => void) | null = null;
  private evictTimer: ReturnType<typeof setTimeout> | null = null;
  private statusRefreshRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private isInternalCacheWrite = false;
  private lastObservedRawSnapshot: OpsCanvasSnapshotResponse | null = null;

  private version = 0;
  private listeners = new Set<() => void>();
  // R23 [F8]: Active tenant-scoped error consumers (newest-first delivery so
  // an unmounted view's captured callback can never consume a conflict meant
  // for a mounted replacement view).
  private errorConsumers: OpsCanvasErrorHandler[] = [];

  private opSeq = 0;
  private writeEpoch = 0;
  // Pillar 1 (R8-01..04), R9-01 & R11-01: Explicit monotonic full-GET
  // fetchEpoch counters & active epoch set (100% independent of JS object
  // identity / TanStack structuralSharing / aborted older fetches).
  private fetchSeq = 0;
  private latestActiveFetchEpoch = 0;
  private lastAcceptedAuthoritativeFetchEpoch = 0;
  private lastAcceptedAuthoritativeEntry: {
    readonly fetchEpoch: number;
    readonly provenance: CachedSnapshotTokenProvenance | null;
    readonly snapshot: OpsCanvasSnapshotResponse;
    readonly writeEpoch: number;
  } | null = null;
  private lastAcceptedConcurrencyToken: string | null = null;
  // R18/R20/R21 [P2-03 & P2-3]: Token provenance bound strictly to the current
  // authoritative snapshot + full projection signature & fetchEpoch.
  private cachedTokenProvenance: CachedSnapshotTokenProvenance | null = null;
  private lastCommittedResyncCacheRef: OpsCanvasSnapshotResponse | null = null;
  private pendingAuthoritativeProvenanceCommit: {
    readonly fetchEpoch: number;
    readonly provenance: CachedSnapshotTokenProvenance | null;
    readonly rawSignature: string;
    readonly snapshot: OpsCanvasSnapshotResponse;
  } | null = null;
  // R17 [P2-02]: Single-point write-drain streak state strictly bound to writeEpoch.
  private writeDrainTrackingActive = false;
  private writeDrainStreakWriteEpoch: number | null = null;
  private writeDrainStreakLastSig: string | null = null;
  private writeDrainUnchangedCount = 0;
  private writeDrainStreakLastFetchEpoch = 0;
  private activeAuthoritativeFetchEpochs = new Set<number>();
  private failureRecoveryFollowUpWriteEpoch = -1;
  private lastWriteEpochSupersededFetchEpoch = 0;
  private fetchStartMeta = new Map<
    number,
    {
      readonly forceRebaseSeq: number;
      readonly genuineResyncSeq: number;
      readonly nonLayoutRefreshSeq: number;
      readonly postWriteRefreshSeq: number;
      readonly transportResyncSeq: number;
      readonly writeEpoch: number;
    }
  >();
  private activeFetchSettledResolvers: Array<() => void> = [];
  private requiredResyncFetchEpoch = 0;
  private resyncFailureRequiredFetchEpoch = 0;
  private minRemountFetchEpoch = 0;
  private evictionFetchEpoch = 0;
  private cacheEvictedAwaitingAuthoritativeGet = false;
  private pendingResumeAfterAuthoritativeCommit = false;
  private lastConfirmedLayout: OpsCanvasSnapshotResponse["layout"] | null =
    null;

  // Authoritative confirmed server baselines (strictly separated from auto-layout fallback)
  private confirmedServerNodes = new Map<string, OpsCanvasNodeGeometry>();
  private confirmedServerGroups = new Map<string, OpsCanvasGroupGeometry>();
  private confirmedViewport: OpsCanvasViewport | null = null;
  private confirmedLens: OpsCanvasLens | null = null;
  private hasHydratedConfirmed = false;

  // F14: Exact serialized echo precision retention ONLY for local PUTs
  private lastLocalPutViewportRaw: OpsCanvasViewport | null = null;

  // Field-level unconfirmed local deltas (R18 [P2-04]: independent x/y & width/height)
  private nodePos = new Map<string, AxisPairDelta>();
  private groupPos = new Map<string, AxisPairDelta>();
  private groupSize = new Map<string, SizePairDelta>();
  private groupLabel = new Map<string, FieldDelta<string>>();
  private groupMembers = new Map<string, Map<string, GroupMemberOpDelta>>();
  private groupCreated = new Map<
    string,
    {
      dispatchedOnce: boolean;
      echoSeen: boolean;
      group: OpsCanvasGroupGeometry;
      lastDispatchedGroup?: OpsCanvasGroupGeometry;
      opId: number;
    }
  >();
  private groupDeleted = new Map<
    string,
    { opId: number; baseGroup: OpsCanvasGroupGeometry | null }
  >();
  private viewportDelta: FieldDelta<OpsCanvasViewport> | null = null;
  private lensDelta: FieldDelta<OpsCanvasLens> | null = null;

  // F11 & R6-06/R6-07: Optimistically hidden zones (in-flight local delete/archive)
  // tracked separately from authoritative server deletions, with held frames kept
  // in sync across intervening geometry PUTs.
  private optimisticLifecycleHiddenZones = new Map<
    string,
    OptimisticLifecycleHiddenZone
  >();

  // Per-node monotonic generation counter (pruned on snapshot reconcile when idle)
  private nodeGen = new Map<string, number>();

  // Serialized layout PUT queue (max 1 in-flight + 1 coalesced pending per tenant)
  private putInFlight = false;
  private settlingPut = false;
  private resyncInFlight = false;
  private resyncBlockedByFailure = false;
  private resyncFailedAtMs = 0;
  private pendingPutResumeOnFreshSnapshot = false;
  private nonLayoutRefreshRequestedSeq = 0;
  private nonLayoutRefreshServicedSeq = 0;
  private inFlightOpId = 0;
  private pendingPut = false;
  // Pillar 3 & R11-03/R11-07/R17: Genuine layout-critical resync demand plus
  // non-bypassable transport resync (`stream.resync`/`room.resync`), post-write
  // refresh (`P2-03`), and `409 Conflict` rebase (`P2-01`) channels.
  private genuineResyncRequestedSeq = 0;
  private genuineResyncServicedSeq = 0;
  private transportResyncRequiredSeq = 0;
  private transportResyncServicedSeq = 0;
  private transportResyncRequiredFetchEpoch = 0;
  private activePutRequiresPostWriteRefresh = false;
  private postWriteRefreshRequiredSeq = 0;
  private postWriteRefreshServicedSeq = 0;
  private postWriteRefreshRequiredFetchEpoch = 0;
  private forceRebaseRequiredSeq = 0;
  private forceRebaseServicedSeq = 0;
  private forceRebaseRequiredFetchEpoch = 0;
  // R18/R19 [P3-2 & P2-6]: Per-edit-generation conflict attempt counter (strictly 5 max)
  // and full-lifecycle conflict flags (covering pre-409 visibility overrides,
  // partial conflicts, and delete-vs-edit conflicts).
  private editGeneration = 0;
  private conflictAttemptsForEditGen = 0;
  private pendingPutFromConflictRebase = false;
  private conflictDetectedInEditGen = false;
  private deleteConflictDetectedInEditGen = false;
  private conflictObservedDuringDrain = false;
  // R21 [P2-5]: Dedicated unreported conflict error that survives delayed 200
  // ACKs and subsequent unrelated local edits until delivered ONCE via onError.
  private unreportedConflictError: OpsCanvasActionError | null = null;
  private lastPutContext: PendingLayoutPutContext | null = null;
  // R21 [P2-3]: Atomic detached snapshot + provenance tuple (NEVER decouple
  // detached lastConfirmedSnapshot from the provenance of THAT exact snapshot).
  private lastConfirmedSnapshotEntry: {
    readonly provenance: CachedSnapshotTokenProvenance | null;
    readonly snapshot: OpsCanvasSnapshotResponse;
  } | null = null;
  // R22 [P2-3]: Latches whenever an external non-authoritative cache write
  // invalidates provenance; cleared ONLY by an accepted authoritative full-GET
  // so a delayed PUT ACK can NEVER restore a token onto externally replaced topology!
  private detachedProvenanceInvalidatedByExternalWrite = false;

  // F01, F02, R6-02 & R18 [P2-04]: Per-field/per-axis in-flight trackers for the active layout PUT
  private inFlightNodeTrackers = new Map<string, InFlightPosTracker>();
  private inFlightGroupPosTrackers = new Map<string, InFlightPosTracker>();
  private inFlightGroupSizeTrackers = new Map<string, InFlightSizeTracker>();
  private inFlightGroupLabelTrackers = new Map<
    string,
    InFlightFieldTracker<string>
  >();
  private inFlightGroupCreateTrackers = new Map<
    string,
    InFlightGroupCreateTracker
  >();
  private inFlightGroupMemberTrackers = new Map<
    string,
    Map<string, InFlightMemberTracker>
  >();
  private inFlightViewportTracker: InFlightFieldTracker<OpsCanvasViewport> | null =
    null;
  private inFlightLensTracker: InFlightFieldTracker<OpsCanvasLens> | null =
    null;

  // F03, F07-F10, R4-12 & R7-05: Unified per-member desired-state serializer +
  // live-cache-gated fallback placement queue
  private memberTransitions = new Map<string, MemberTransitionState>();
  private suspendedFallbackPromotions: SuspendedFallbackPromotion[] = [];
  private activeZoneSteps = new Map<string, ActiveZoneStepObserver>();
  private nodeIdToMemberKey = new Map<string, string>();
  private memberOwnerSeq = 0;

  constructor(
    queryClient: QueryClient,
    tenantId: string,
    onIdleEvict?: () => void,
  ) {
    this.queryClient = queryClient;
    this.tenantId = tenantId;
    this.onIdleEvict = onIdleEvict;
    this.restoreCachedTokenProvenanceFromQuery();
    this.attachQueryCacheObserver();
    // R8-07: Structural safeguard — any store created without subscribers
    // arms deferred idle eviction immediately so it can NEVER leak a QueryCache listener.
    this.scheduleIdleEvictionIfIdle();
  }

  private restoreCachedTokenProvenanceFromQuery(): void {
    const restored = readQuerySnapshotTokenProvenance(
      this.queryClient,
      this.tenantId,
    );
    if (restored.provenance) {
      this.cachedTokenProvenance = restored.provenance;
      this.lastAcceptedConcurrencyToken =
        restored.provenance.kind === "tokenized"
          ? restored.provenance.token
          : null;
    }
  }

  private attachQueryCacheObserver(): void {
    if (this.unsubscribeQueryCache) return;
    this.unsubscribeQueryCache = this.queryClient
      .getQueryCache()
      .subscribe((event) => {
        if (!isMatchingSnapshotKey(event.query.queryKey, this.tenantId)) {
          return;
        }
        // R8-04: Track query cache eviction explicitly so rollback-created
        // cache entries can NEVER resume suspended writes or promotions without
        // a genuine authoritative full-snapshot GET completing after eviction.
        if (event.type === "removed") {
          this.pendingAuthoritativeProvenanceCommit = null;
          if (
            this.putInFlight ||
            this.pendingPut ||
            this.hasAnyActiveMembershipTransition() ||
            this.suspendedFallbackPromotions.length > 0
          ) {
            this.markCacheEvicted();
          }
          return;
        }
        if (this.isInternalCacheWrite) return;
        const isAddedWithData =
          event.type === "added" && event.query.state.data !== undefined;
        const isUpdatedSuccess =
          event.type === "updated" && event.action.type === "success";
        if (!isAddedWithData && !isUpdatedSuccess) {
          return;
        }
        const data = event.query.state.data as
          | OpsCanvasSnapshotResponse
          | undefined;
        if (!data || typeof data !== "object") return;
        // R18/R20 [P2-03]: Bind authoritative GET token provenance ONLY when
        // the committed snapshot matches the exact pending authoritative commit
        // (same object OR TanStack structuralSharing equivalent of that exact
        // revision/generatedAt/layout). Unrelated setQueryData writes ALWAYS
        // clear any stale pending commit and invalidate token provenance!
        const pendingCommit = this.pendingAuthoritativeProvenanceCommit;
        this.pendingAuthoritativeProvenanceCommit = null;
        // R18/R20/R21 [P2-3]: Bind authoritative GET token provenance STRICTLY
        // when fetchEpoch matches the latest accepted authoritative GET AND
        // the committed snapshot matches BOTH identity/revision/generatedAt AND
        // full projection-relevant persistence signature (nodes, zones, edges,
        // handoffWires, layout). Any unrelated setQueryData invalidates both
        // Query provenance AND store/detached provenance immediately!
        const matchesPendingCommit =
          Boolean(pendingCommit) &&
          pendingCommit!.fetchEpoch ===
            this.lastAcceptedAuthoritativeFetchEpoch &&
          (data === pendingCommit!.snapshot ||
            (data.revision === pendingCommit!.snapshot.revision &&
              data.generatedAt === pendingCommit!.snapshot.generatedAt &&
              computeRawCanvasPersistenceSignature(data) ===
                pendingCommit!.rawSignature));
        if (matchesPendingCommit && pendingCommit) {
          bindQuerySnapshotTokenProvenance(
            event.query,
            data,
            pendingCommit.provenance,
          );
        } else {
          invalidateQuerySnapshotTokenOnExternalWrite(event.query, data);
          const afterExternal = readQuerySnapshotTokenProvenance(
            this.queryClient,
            this.tenantId,
          );
          const isSameRefBoundSnapshot =
            Boolean(afterExternal.provenance) &&
            querySnapshotTokenRecords.get(event.query)?.data === data;
          if (!isSameRefBoundSnapshot) {
            // R27/R28 [P2-1 & F1]: Genuine external cache replacement clears
            // earlier accepted authoritative GET entry so a subsequent PUT
            // failure catch cannot replay stale state, while same-reference
            // cache updates preserve both token binding and accepted entry.
            this.lastAcceptedAuthoritativeEntry = null;
          }
          if (!afterExternal.provenance) {
            this.cachedTokenProvenance = null;
            this.lastAcceptedConcurrencyToken = null;
            this.detachedProvenanceInvalidatedByExternalWrite = true;
          } else {
            this.cachedTokenProvenance = afterExternal.provenance;
            this.lastAcceptedConcurrencyToken =
              afterExternal.provenance.kind === "tokenized"
                ? afterExternal.provenance.token
                : null;
          }
          if (this.lastConfirmedSnapshotEntry) {
            this.lastConfirmedSnapshotEntry = {
              provenance: afterExternal.provenance,
              snapshot: this.lastConfirmedSnapshotEntry.snapshot,
            };
          }
        }
        // Pillar 1 (R8-01, R8-02, R8-03, R8-04): Generic QueryCache `updated`
        // events (e.g. manual `setQueryData`, partial PATCH/pause/wire updates,
        // or TanStack structuralSharing commits) NEVER clear resyncBlockedByFailure,
        // NEVER clear cacheEvictedAwaitingAuthoritativeGet, and NEVER infer
        // authoritative server deletion of optimistically hidden zones.
        this.reconcileWithRemoteSnapshot(data, {
          allowClearResyncFailure: false,
          authoritativeFullSnapshot: false,
        });
        if (!this.cacheEvictedAwaitingAuthoritativeGet) {
          this.resumeSuspendedMemberTransitions();
          this.resumeSuspendedFallbackPromotions();
        }
        if (this.pendingResumeAfterAuthoritativeCommit) {
          this.pendingResumeAfterAuthoritativeCommit = false;
          this.resumeSuspendedMemberTransitions();
          this.resumeSuspendedFallbackPromotions();
        }
        // R10-01: Wake any resync waiters AFTER TanStack Query has committed
        // the authoritative snapshot into QueryCache so `drainLayoutPutQueue`
        // ALWAYS reads the newly committed snapshot (e.g. 580, never stale 440)!
        if (this.activeFetchSettledResolvers.length > 0) {
          const waiters = this.activeFetchSettledResolvers.splice(
            0,
            this.activeFetchSettledResolvers.length,
          );
          for (const resolve of waiters) resolve();
        }
        this.resumePendingPutAfterFreshSnapshot();
      });
  }

  private markCacheEvicted(): void {
    // R9-02: Strictly idempotent for the same eviction episode so late
    // membership settlements while post-eviction rehydration GET is in flight
    // NEVER bump evictionFetchEpoch past the active rehydration GET!
    if (this.cacheEvictedAwaitingAuthoritativeGet) {
      return;
    }
    this.cacheEvictedAwaitingAuthoritativeGet = true;
    this.evictionFetchEpoch = Math.max(
      this.evictionFetchEpoch,
      this.fetchSeq + 1,
    );
  }

  private setCacheInternally(
    queryClient: QueryClient,
    updater: (
      current: OpsCanvasSnapshotResponse | undefined,
    ) => OpsCanvasSnapshotResponse | undefined,
  ): OpsCanvasSnapshotResponse | undefined {
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);
    this.isInternalCacheWrite = true;
    try {
      const cachedQuery = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey });
      const prevCacheData = cachedQuery?.state.data;
      const prevRec = cachedQuery
        ? querySnapshotTokenRecords.get(cachedQuery)
        : undefined;
      const next = queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        queryKey,
        updater,
      );
      if (next && typeof next === "object") {
        this.lastObservedRawSnapshot = next;
        // Keep internal optimistic non-layout cache patches (e.g. zone hide)
        // from invalidating our own already-bound Query provenance ONLY when
        // `prevRec.data` matches the exact pre-write cache object (R25 [F1]:
        // never rebind stale provenance onto an externally replaced snapshot!).
        if (
          cachedQuery &&
          prevRec &&
          prevRec.provenance &&
          prevCacheData !== undefined &&
          prevRec.data === prevCacheData
        ) {
          bindQuerySnapshotTokenProvenance(
            cachedQuery,
            next,
            prevRec.provenance,
          );
        }
      }
      return next;
    } finally {
      this.isInternalCacheWrite = false;
    }
  }

  /**
   * Applies a local optimistic cache mutation or optimistic error rollback
   * without triggering authoritative remote snapshot reconciliation (R7-04,
   * R7-06, R7-07, R8-07).
   */
  applyLocalCachePatch(
    queryClient: QueryClient,
    updater: (
      current: OpsCanvasSnapshotResponse | undefined,
    ) => OpsCanvasSnapshotResponse | undefined,
  ): void {
    this.setCacheInternally(queryClient, updater);
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  cancelPendingEviction(): void {
    if (this.evictTimer !== null) {
      clearTimeout(this.evictTimer);
      this.evictTimer = null;
    }
    const wasDetached = this.unsubscribeQueryCache === null;
    this.attachQueryCacheObserver();
    if (wasDetached && !this.hasHydratedConfirmed) {
      const liveCache =
        this.queryClient.getQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(this.tenantId),
        );
      if (liveCache) {
        this.hydrateIfUnseeded(liveCache);
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.cancelPendingEviction();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.clearStatusRefreshRetryTimer();
      }
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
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

  isQueueBusy(): boolean {
    return this.putInFlight || this.resyncInFlight;
  }

  /**
   * Single unified write-queue dispatch gate (Invariant B: R7-02, R7-03, R7-04).
   * Prevents any PUT from firing while a PUT is in flight, a resync GET drain
   * loop is in flight, or a failed resync is awaiting an authoritative remote
   * snapshot completion.
   */
  private isWriteDispatchBlocked(): boolean {
    return (
      this.putInFlight || this.resyncInFlight || this.resyncBlockedByFailure
    );
  }

  hasPendingPut(): boolean {
    return this.pendingPut;
  }

  hasPendingTransportResync(): boolean {
    return this.transportResyncRequiredSeq > this.transportResyncServicedSeq;
  }

  hasPendingPostWriteRefresh(): boolean {
    return this.postWriteRefreshRequiredSeq > this.postWriteRefreshServicedSeq;
  }

  hasPendingForceRebase(): boolean {
    return this.forceRebaseRequiredSeq > this.forceRebaseServicedSeq;
  }

  hasPendingGenuineResync(): boolean {
    return (
      this.genuineResyncRequestedSeq > this.genuineResyncServicedSeq ||
      this.hasPendingTransportResync() ||
      this.hasPendingPostWriteRefresh() ||
      this.hasPendingForceRebase()
    );
  }

  getLastAcceptedConcurrencyToken(): string | null {
    return this.lastAcceptedConcurrencyToken;
  }

  hasPendingResync(): boolean {
    return this.hasPendingGenuineResync();
  }

  isBlockedByResyncFailure(): boolean {
    return this.resyncBlockedByFailure;
  }

  private hasActiveAuthoritativeFetchCovering(minEpoch: number): boolean {
    for (const ep of this.activeAuthoritativeFetchEpochs) {
      if (ep >= minEpoch) return true;
    }
    return false;
  }

  private hasActiveAuthoritativeFetchCoveringStatusDemand(
    excludeFetchEpoch?: number,
  ): boolean {
    const targetSeq = this.nonLayoutRefreshRequestedSeq;
    for (const ep of this.activeAuthoritativeFetchEpochs) {
      if (ep < this.latestActiveFetchEpoch) {
        continue;
      }
      if (excludeFetchEpoch !== undefined && ep === excludeFetchEpoch) {
        continue;
      }
      const meta = this.fetchStartMeta.get(ep);
      if (meta && meta.nonLayoutRefreshSeq >= targetSeq) {
        return true;
      }
    }
    return false;
  }

  private hasActiveAuthoritativeFetchAtCurrentWriteEpoch(): boolean {
    for (const ep of this.activeAuthoritativeFetchEpochs) {
      if (ep < this.latestActiveFetchEpoch) {
        continue;
      }
      const meta = this.fetchStartMeta.get(ep);
      if (
        meta &&
        meta.writeEpoch === this.writeEpoch &&
        ep >= this.resyncFailureRequiredFetchEpoch
      ) {
        return true;
      }
    }
    return false;
  }

  private maxActiveAuthoritativeFetchEpoch(): number {
    let maxEp = 0;
    for (const ep of this.activeAuthoritativeFetchEpochs) {
      if (ep > maxEp) maxEp = ep;
    }
    return maxEp;
  }

  /**
   * Pillar 1 (R8-01..04), R10-01 & R11-01/02: Explicit full-snapshot GET
   * lifecycle hook returning a monotonic integer `fetchEpoch` and current
   * `writeEpoch`. If this GET is a warm-remount replacement fetch for a query
   * marked in `abandonedRefreshQueries`, arms write-queue resync protection
   * bound directly to this `fetchEpoch` WITHOUT prematurely clearing the
   * query-lifetime marker (cleared ONLY on non-aborted full-GET completion!).
   */
  beginAuthoritativeSnapshotFetch(): {
    readonly fetchEpoch: number;
    readonly writeEpoch: number;
  } {
    this.cancelPendingEviction();
    this.fetchSeq += 1;
    const fetchEpoch = this.fetchSeq;
    this.latestActiveFetchEpoch = Math.max(
      this.latestActiveFetchEpoch,
      fetchEpoch,
    );
    this.activeAuthoritativeFetchEpochs.add(fetchEpoch);
    if (
      fetchEpoch >= this.minRemountFetchEpoch &&
      hasQueryAbandonedRefresh(this.queryClient, this.tenantId)
    ) {
      this.genuineResyncRequestedSeq = Math.max(
        this.genuineResyncRequestedSeq,
        this.genuineResyncServicedSeq + 1,
      );
      this.requiredResyncFetchEpoch = Math.max(
        this.requiredResyncFetchEpoch,
        fetchEpoch,
      );
    }
    // R19 [P2-7]: Capture the exact resync sequences armed at GET start so
    // completion can NEVER consume a newer invalidation that arrived while this
    // GET was in flight!
    this.fetchStartMeta.set(fetchEpoch, {
      forceRebaseSeq: this.forceRebaseRequiredSeq,
      genuineResyncSeq: this.genuineResyncRequestedSeq,
      nonLayoutRefreshSeq: this.nonLayoutRefreshRequestedSeq,
      postWriteRefreshSeq: this.postWriteRefreshRequiredSeq,
      transportResyncSeq: this.transportResyncRequiredSeq,
      writeEpoch: this.writeEpoch,
    });
    return { fetchEpoch, writeEpoch: this.writeEpoch };
  }

  /**
   * R10-01 & R11-01/02: Arms write-queue resync protection synchronously on
   * warm remount when an abandoned idle-SSE teardown left a cached query
   * requiring an authoritative full-GET (independent of `isInvalidated`).
   * Binds ONLY to a post-remount active fetch (`>= minRemountFetchEpoch`) or
   * the next fetch epoch (`fetchSeq + 1`), NEVER to a cancelled pre-unmount GET.
   */
  armStaleCacheRefetchLock(): number {
    this.cancelPendingEviction();
    this.genuineResyncRequestedSeq = Math.max(
      this.genuineResyncRequestedSeq,
      this.genuineResyncServicedSeq + 1,
    );
    const activeMax = this.maxActiveAuthoritativeFetchEpoch();
    const targetEpoch =
      activeMax >=
        Math.max(this.requiredResyncFetchEpoch, this.minRemountFetchEpoch) &&
      activeMax > 0
        ? activeMax
        : Math.max(this.minRemountFetchEpoch, this.fetchSeq + 1);
    this.requiredResyncFetchEpoch = Math.max(
      this.requiredResyncFetchEpoch,
      targetEpoch,
    );
    return this.genuineResyncRequestedSeq;
  }

  failAuthoritativeSnapshotFetch(
    fetchEpoch: number,
    options?: { readonly aborted?: boolean },
  ): void {
    // R9-01 & R11-01: An aborted fetch OR a superseded older fetch (older than
    // either an already-accepted GET or a newer started GET) must NEVER release
    // pending resync demand and must NEVER arm resyncBlockedByFailure.
    if (
      options?.aborted ||
      fetchEpoch < this.lastAcceptedAuthoritativeFetchEpoch ||
      fetchEpoch < this.latestActiveFetchEpoch
    ) {
      return;
    }
    // R30 [F5]: Any non-aborted current/newer HTTP failure clears any earlier
    // clean writeEpoch-supersession marker so a later failed fetch can never
    // be misclassified as clean supersession.
    this.lastWriteEpochSupersededFetchEpoch = 0;
    if (
      this.hasPendingResync() &&
      fetchEpoch >= this.requiredResyncFetchEpoch &&
      !this.resyncInFlight
    ) {
      // R12-03: If the last subscriber already unmounted with ZERO unconfirmed
      // local edits before this idle GET failed, release the abandoned idle
      // resync cleanly (marking any warm Query in `abandonedRefreshQueries`)
      // instead of permanently stranding the store & QueryCache listener.
      if (this.listeners.size === 0 && !this.hasPendingLocalWork()) {
        this.lastPutContext = null;
        this.lastConfirmedSnapshotEntry = null;
        this.releaseAbandonedIdleResyncOnLastUnmount();
        return;
      }
      this.resetWriteDrainProgress();
      this.resyncBlockedByFailure = true;
      this.resyncFailedAtMs = Date.now();
      const nextFailureEpoch = this.fetchSeq + 1;
      this.resyncFailureRequiredFetchEpoch = Math.max(
        this.resyncFailureRequiredFetchEpoch,
        nextFailureEpoch,
      );
      this.requiredResyncFetchEpoch = Math.max(
        this.requiredResyncFetchEpoch,
        nextFailureEpoch,
      );
    } else if (this.writeDrainTrackingActive) {
      this.resetWriteDrainProgress();
    }
    // R30 [F4]: Evaluate mounted uncovered status demand whenever
    // `resyncBlockedByFailure` is already active — even when a newer layout
    // invalidation bumped `requiredResyncFetchEpoch` past this failing retry.
    if (
      this.resyncBlockedByFailure &&
      this.listeners.size > 0 &&
      !this.putInFlight &&
      !this.resyncInFlight &&
      this.hasPendingNonLayoutRefresh() &&
      !this.hasActiveAuthoritativeFetchCoveringStatusDemand(fetchEpoch)
    ) {
      this.scheduleBoundedFailedResyncStatusRefresh(this.queryClient);
    }
  }

  endAuthoritativeSnapshotFetch(fetchEpoch?: number): void {
    if (fetchEpoch !== undefined) {
      this.activeAuthoritativeFetchEpochs.delete(fetchEpoch);
      this.fetchStartMeta.delete(fetchEpoch);
    } else if (this.activeAuthoritativeFetchEpochs.size > 0) {
      const oldest = this.activeAuthoritativeFetchEpochs.values().next().value;
      if (oldest !== undefined) {
        this.activeAuthoritativeFetchEpochs.delete(oldest);
        this.fetchStartMeta.delete(oldest);
      }
    }
    // R11-01: Do NOT wake resync waiters prematurely when an older/aborted GET
    // settles while a newer replacement GET covering requiredResyncFetchEpoch
    // is still actively in flight!
    const stillCovered = this.hasActiveAuthoritativeFetchCovering(
      this.requiredResyncFetchEpoch,
    );
    if (
      this.activeFetchSettledResolvers.length > 0 &&
      (!stillCovered ||
        (fetchEpoch !== undefined &&
          fetchEpoch >= this.requiredResyncFetchEpoch))
    ) {
      // Defer wakeup by one macrotask fallback so TanStack Query's own
      // `query.setData(...)` commit (which wakes waiters immediately via
      // QueryCache.subscribe above) ALWAYS lands BEFORE `drainLayoutPutQueue`
      // reads `queryClient.getQueryData(queryKey)`, while errors/aborts still
      // wake waiters promptly!
      setTimeout(() => {
        if (
          this.activeFetchSettledResolvers.length > 0 &&
          !this.hasActiveAuthoritativeFetchCovering(
            this.requiredResyncFetchEpoch,
          )
        ) {
          const waiters = this.activeFetchSettledResolvers.splice(
            0,
            this.activeFetchSettledResolvers.length,
          );
          for (const resolve of waiters) resolve();
        }
      }, 0);
    }
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  beginSnapshotRead(): number {
    return this.beginAuthoritativeSnapshotFetch().writeEpoch;
  }

  endSnapshotRead(): void {
    this.endAuthoritativeSnapshotFetch();
  }

  markPendingResync(): number {
    this.cancelPendingEviction();
    this.genuineResyncRequestedSeq += 1;
    this.requiredResyncFetchEpoch = Math.max(
      this.requiredResyncFetchEpoch,
      this.fetchSeq + 1,
    );
    return this.genuineResyncRequestedSeq;
  }

  /**
   * R17 [P2-01]: Arms a non-bypassable transport resync (`stream.resync` /
   * `room.resync`) requiring an authoritative full-GET started after this
   * signal before any bounded forward-progress escape can fire.
   */
  markTransportResync(): number {
    this.markPendingResync();
    this.transportResyncRequiredSeq += 1;
    this.transportResyncRequiredFetchEpoch = Math.max(
      this.transportResyncRequiredFetchEpoch,
      this.fetchSeq + 1,
    );
    this.requiredResyncFetchEpoch = Math.max(
      this.requiredResyncFetchEpoch,
      this.transportResyncRequiredFetchEpoch,
    );
    this.resetWriteDrainProgress();
    return this.transportResyncRequiredSeq;
  }

  private markForceRebaseResync(): void {
    this.markPendingResync();
    this.forceRebaseRequiredSeq += 1;
    this.forceRebaseRequiredFetchEpoch = Math.max(
      this.forceRebaseRequiredFetchEpoch,
      this.fetchSeq + 1,
    );
    this.requiredResyncFetchEpoch = Math.max(
      this.requiredResyncFetchEpoch,
      this.forceRebaseRequiredFetchEpoch,
    );
    this.resetWriteDrainProgress();
  }

  private armPostWriteRefreshAfterPutSettlement(): void {
    this.postWriteRefreshRequiredSeq += 1;
    this.postWriteRefreshRequiredFetchEpoch = Math.max(
      this.postWriteRefreshRequiredFetchEpoch,
      this.fetchSeq + 1,
    );
    this.genuineResyncRequestedSeq = Math.max(
      this.genuineResyncRequestedSeq,
      this.genuineResyncServicedSeq + 1,
    );
    this.requiredResyncFetchEpoch = Math.max(
      this.requiredResyncFetchEpoch,
      this.postWriteRefreshRequiredFetchEpoch,
    );
    this.resetWriteDrainProgress();
  }

  /**
   * R9-03 & R10-01: Arms resync demand for a debounced idle layout-critical
   * SSE signal and returns its sequence token so immediate unmount of the LAST
   * subscriber before the 250ms debounce fires can release abandoned idle demand
   * cleanly (0/32 listeners).
   */
  markIdleSsePendingResync(): number {
    return this.markPendingResync();
  }

  /**
   * R9-03, R10-01, R11-04 & R11-05: Releases ALL idle-only pending/failed
   * resync demand when the LAST visible subscriber unmounts AND zero local user
   * work exists, so the store evicts cleanly (0/32 listeners & stores) while
   * marking any warm cached `Query` object in `abandonedRefreshQueries`
   * (Query-lifetime WeakMap, 0 leaked tenant IDs on gcTime:0 eviction!).
   * Preserves `resyncBlockedByFailure` whenever local user work exists (R8-05).
   */
  private hasPendingLocalWork(): boolean {
    return (
      this.putInFlight ||
      this.pendingPut ||
      this.hasUnconfirmedLayoutDeltas() ||
      this.hasAnyActiveMembershipTransition() ||
      this.suspendedFallbackPromotions.length > 0 ||
      this.optimisticLifecycleHiddenZones.size > 0
    );
  }

  releaseAbandonedIdleResyncOnLastUnmount(): boolean {
    if (this.resyncInFlight || this.hasPendingLocalWork()) {
      return false;
    }
    const hadPendingOrFailed =
      this.hasPendingResync() ||
      this.resyncBlockedByFailure ||
      this.hasPendingNonLayoutRefresh() ||
      hasQueryAbandonedRefresh(this.queryClient, this.tenantId);

    this.genuineResyncServicedSeq = Math.max(
      this.genuineResyncServicedSeq,
      this.genuineResyncRequestedSeq,
    );
    this.transportResyncServicedSeq = Math.max(
      this.transportResyncServicedSeq,
      this.transportResyncRequiredSeq,
    );
    this.postWriteRefreshServicedSeq = Math.max(
      this.postWriteRefreshServicedSeq,
      this.postWriteRefreshRequiredSeq,
    );
    this.forceRebaseServicedSeq = Math.max(
      this.forceRebaseServicedSeq,
      this.forceRebaseRequiredSeq,
    );
    this.activePutRequiresPostWriteRefresh = false;
    this.conflictAttemptsForEditGen = 0;
    this.pendingPutFromConflictRebase = false;
    this.conflictDetectedInEditGen = false;
    this.deleteConflictDetectedInEditGen = false;
    this.resetWriteDrainProgress();
    this.resyncBlockedByFailure = false;
    this.resyncFailureRequiredFetchEpoch = 0;
    this.resyncFailedAtMs = 0;
    this.failureRecoveryFollowUpWriteEpoch = -1;
    this.lastWriteEpochSupersededFetchEpoch = 0;
    this.nonLayoutRefreshServicedSeq = this.nonLayoutRefreshRequestedSeq;
    this.clearStatusRefreshRetryTimer();
    if (hadPendingOrFailed) {
      // R11-01: Any GET started BEFORE this unmount can NEVER satisfy the
      // replacement GET required on a subsequent warm remount!
      this.minRemountFetchEpoch = Math.max(
        this.minRemountFetchEpoch,
        this.fetchSeq + 1,
      );
      markQueryAbandonedRefresh(this.queryClient, this.tenantId);
    }
    this.scheduleIdleEvictionIfIdle();
    return hadPendingOrFailed;
  }

  /**
   * Backward-compatible single-token helper used by unit tests.
   */
  releaseAbandonedIdleSseResync(armedSeq: number): boolean {
    if (this.genuineResyncServicedSeq >= armedSeq) {
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
      return false;
    }
    if (this.genuineResyncRequestedSeq !== armedSeq) {
      return false;
    }
    return this.releaseAbandonedIdleResyncOnLastUnmount();
  }

  hasPendingNonLayoutRefresh(): boolean {
    return this.nonLayoutRefreshRequestedSeq > this.nonLayoutRefreshServicedSeq;
  }

  private clearStatusRefreshRetryTimer(): void {
    if (this.statusRefreshRetryTimer !== null) {
      clearTimeout(this.statusRefreshRetryTimer);
      this.statusRefreshRetryTimer = null;
    }
  }

  /**
   * R27/R28 [P2-6 & F4]: Schedules one bounded active-query refresh when a
   * mounted resync fails with uncovered status demand while keeping write
   * failure gating active until an authoritative GET succeeds.
   */
  private scheduleBoundedFailedResyncStatusRefresh(
    queryClient: QueryClient,
  ): void {
    if (this.statusRefreshRetryTimer !== null) return;
    const targetStatusSeq = this.nonLayoutRefreshRequestedSeq;
    this.statusRefreshRetryTimer = setTimeout(() => {
      this.statusRefreshRetryTimer = null;
      if (
        this.listeners.size === 0 ||
        this.putInFlight ||
        this.resyncInFlight ||
        !this.hasPendingNonLayoutRefresh() ||
        this.hasActiveAuthoritativeFetchCoveringStatusDemand()
      ) {
        return;
      }
      this.nonLayoutRefreshServicedSeq = Math.max(
        this.nonLayoutRefreshServicedSeq,
        targetStatusSeq,
      );
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(this.tenantId),
      });
    }, 250);
  }

  /**
   * R28 [F5]: Schedules one current-epoch authoritative follow-up refresh when
   * a successful recovery GET is superseded by a newer writeEpoch while
   * resyncBlockedByFailure still holds queued local work. Bounded strictly to
   * once per writeEpoch; HTTP failures never enter this path.
   */
  private scheduleSupersededFailureRecoveryRefresh(): boolean {
    if (this.failureRecoveryFollowUpWriteEpoch >= this.writeEpoch) return false;
    if (this.hasActiveAuthoritativeFetchAtCurrentWriteEpoch()) return false;
    this.failureRecoveryFollowUpWriteEpoch = this.writeEpoch;
    this.clearStatusRefreshRetryTimer();
    this.statusRefreshRetryTimer = setTimeout(() => {
      this.statusRefreshRetryTimer = null;
      if (
        this.listeners.size === 0 ||
        !this.resyncBlockedByFailure ||
        this.putInFlight ||
        this.resyncInFlight ||
        (!this.hasUnconfirmedLayoutDeltas() &&
          !this.pendingPut &&
          !this.hasPendingResync()) ||
        this.hasActiveAuthoritativeFetchAtCurrentWriteEpoch()
      ) {
        return;
      }
      this.nonLayoutRefreshServicedSeq = Math.max(
        this.nonLayoutRefreshServicedSeq,
        this.nonLayoutRefreshRequestedSeq,
      );
      void this.queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(this.tenantId),
      });
    }, 0);
    return true;
  }

  /**
   * R26/R27 [P2-5]: Centralized post-lock abandoned-resync release + idle eviction.
   * When zero subscribers, zero error consumers, zero active fetches, zero
   * active locks, and zero local user operations remain, releases any stranded
   * `resyncBlockedByFailure` or pending resync/refresh demand while preserving
   * Query-scoped `abandonedRefreshQueries` and `pendingUndeliveredConflictByQuery`
   * markers, then schedules deferred idle eviction (0 stores, 0 QueryCache listeners).
   */
  private releaseAbandonedResyncAndScheduleEvictionIfIdle(): void {
    if (
      this.listeners.size === 0 &&
      this.errorConsumers.length === 0 &&
      this.activeAuthoritativeFetchEpochs.size === 0 &&
      !this.putInFlight &&
      !this.settlingPut &&
      !this.resyncInFlight &&
      !this.hasPendingLocalWork()
    ) {
      const hasAbandonedResync =
        this.resyncBlockedByFailure ||
        this.hasPendingResync() ||
        this.hasPendingNonLayoutRefresh() ||
        this.statusRefreshRetryTimer !== null;
      if (hasAbandonedResync) {
        this.lastPutContext = null;
        this.lastConfirmedSnapshotEntry = null;
        this.releaseAbandonedIdleResyncOnLastUnmount();
        return;
      }
    }
    this.scheduleIdleEvictionIfIdle();
  }

  markPendingNonLayoutRefresh(): void {
    this.cancelPendingEviction();
    this.nonLayoutRefreshRequestedSeq += 1;
  }

  clearPendingResync(): void {
    this.genuineResyncServicedSeq = this.genuineResyncRequestedSeq;
  }

  /**
   * F11 & R6-06/R6-07/R7-06/R7-07: Registers a local optimistic delete/archive
   * hide and updates the query cache internally so the cache observer NEVER
   * mistakes our own optimistic hide for an authoritative server deletion.
   */
  beginOptimisticZoneLifecycleHide(
    queryClient: QueryClient,
    zoneId: string,
    removedZone: OpsCanvasProjectZone,
    removedFrame: OpsCanvasGroupGeometry | undefined,
    applyHide: (
      current: OpsCanvasSnapshotResponse,
    ) => OpsCanvasSnapshotResponse,
  ): void {
    this.cancelPendingEviction();
    const existing = this.optimisticLifecycleHiddenZones.get(zoneId);
    if (existing) {
      existing.count += 1;
      existing.zone = removedZone;
      existing.authoritativelyDeleted = false;
      existing.frame = removedFrame
        ? { kind: "present", value: removedFrame }
        : { kind: "absent" };
    } else {
      this.optimisticLifecycleHiddenZones.set(zoneId, {
        authoritativelyDeleted: false,
        count: 1,
        frame: removedFrame
          ? { kind: "present", value: removedFrame }
          : { kind: "absent" },
        zone: removedZone,
      });
    }
    this.setCacheInternally(queryClient, (current) =>
      current ? applyHide(current) : current,
    );
  }

  /**
   * F11 & R6-06/R6-07/R7-06/R7-07: Ends an optimistic zone lifecycle hide.
   * - `"confirmed"`: marks active membership steps for this zone as deleted.
   * - `"reverted"`: returns the latest confirmed `{ zone, frame, authoritativelyDeleted }`
   *   so rollback reflects intervening geometry PUTs, authoritative frame
   *   removals (`kind: "absent"`), member confirmations, or server deletions.
   */
  endOptimisticZoneLifecycleHide(
    zoneId: string,
    outcome: "confirmed" | "reverted",
  ):
    | {
        readonly authoritativelyDeleted: boolean;
        readonly frame: Baseline<OpsCanvasGroupGeometry>;
        readonly zone: OpsCanvasProjectZone;
      }
    | undefined {
    const existing = this.optimisticLifecycleHiddenZones.get(zoneId);
    if (!existing) {
      if (outcome === "confirmed") {
        for (const step of this.activeZoneSteps.values()) {
          if (step.zoneId === zoneId) {
            step.zoneDeleted = true;
          }
        }
      }
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
      return undefined;
    }
    const snapshot = {
      authoritativelyDeleted: existing.authoritativelyDeleted,
      frame: existing.frame,
      zone: existing.zone,
    };
    existing.count -= 1;
    if (existing.count <= 0) {
      this.optimisticLifecycleHiddenZones.delete(zoneId);
    }
    if (outcome === "confirmed") {
      for (const step of this.activeZoneSteps.values()) {
        if (step.zoneId === zoneId) {
          step.zoneDeleted = true;
        }
      }
    }
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
    return snapshot;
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

  /**
   * R24 [P3-4]: True when any unconfirmed local layout delta was recorded
   * strictly AFTER the currently in-flight PUT's `inFlightOpId` (or any delta
   * exists when idle). Distinguishes in-flight PUT `X`'s own deltas from truly
   * queued follow-up work when cancelling an unsent create+delete pair.
   */
  private hasQueuedLayoutDeltasAfterInFlight(): boolean {
    if (!this.putInFlight) {
      return this.hasUnconfirmedLayoutDeltas();
    }
    const minOpId = this.inFlightOpId;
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

  private hasAnyActiveMembershipTransition(): boolean {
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

  private isCompletelyIdle(): boolean {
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
  private scheduleIdleEvictionIfIdle(): void {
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
      this.activePutRequiresPostWriteRefresh = false;
      this.resetWriteDrainProgress();
      this.lastObservedRawSnapshot = null;
      this.hasHydratedConfirmed = false;
      this.confirmedServerNodes.clear();
      this.confirmedServerGroups.clear();
      this.confirmedViewport = null;
      this.confirmedLens = null;
      this.nodeGen.clear();
      this.nodeIdToMemberKey.clear();
      this.onIdleEvict?.();
    }, 0);
  }

  advanceWriteEpoch(
    confirmedLayout?: OpsCanvasSnapshotResponse["layout"],
    nextConcurrencyToken?: string | null,
  ): number {
    this.writeEpoch += 1;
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
  recordObservedStrongTokenCapability(): void {
    markTenantEverTokenized(this.queryClient, this.tenantId);
    markQueryEverTokenized(this.queryClient, this.tenantId);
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
  private sanitizeProvenanceForDispatch(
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
  private dispatchErrorToRecipient(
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
  private deliverUnreportedConflictIfPossible(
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

  private resolveEchoedViewportPrecision(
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
  private ingestAuthoritativeSnapshotWithStatus(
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
  private observeAuthoritativeZoneState(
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
      if (remoteVp) this.confirmedViewport = remoteVp;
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

  private resumePendingPutAfterFreshSnapshot(): void {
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

  private reconcileScalarAxisInFlight(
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
        if (deltaAxis && deltaAxis.opId <= this.inFlightOpId) {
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

  private reconcileScalarAxisIdle(
    deltaAxis: FieldDelta<number> | undefined,
    remoteVal: number | undefined,
    prevConfirmedVal: number | undefined,
  ): FieldDelta<number> | undefined {
    if (!deltaAxis) return undefined;
    if (remoteVal === undefined) {
      if (
        deltaAxis.base.kind === "present" &&
        (!this.putInFlight || deltaAxis.opId <= this.inFlightOpId)
      ) {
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

  private reconcileNodeDeltas(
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
  private isUnEchoedGroupCreation(groupId: string): boolean {
    const created = this.groupCreated.get(groupId);
    if (created?.echoSeen) {
      return false;
    }
    const createTracker = this.inFlightGroupCreateTrackers.get(groupId);
    if (createTracker) {
      return !createTracker.echoSeen && !createTracker.remoteDeleted;
    }
    return Boolean(created) && !this.confirmedServerGroups.has(groupId);
  }

  private reconcileGroupDeltas(
    liveNodeIds: ReadonlySet<string>,
    liveZoneById: ReadonlyMap<string, OpsCanvasProjectZone>,
    remoteGroupById: ReadonlyMap<string, OpsCanvasGroupGeometry>,
    isAuthoritativeFullSnapshot: boolean,
    skipTopologyAbsencePruning = false,
  ): void {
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
          if (created) created.echoSeen = true;
          if (tracker) {
            tracker.echoSeen = true;
            const remoteG = remoteGroupById.get(groupId)!;
            if (!samePersistedGroupGeometry(remoteG, tracker.sentGroup)) {
              tracker.remoteDiverged = true;
            }
          }
        } else if (created?.echoSeen || tracker?.echoSeen) {
          if (tracker) tracker.remoteDeleted = true;
          const maxOp = this.putInFlight
            ? this.inFlightOpId
            : Number.MAX_SAFE_INTEGER;
          if (created && created.opId <= maxOp) {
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
          if (this.groupMembers.delete(groupId)) {
            this.conflictDetectedInEditGen = true;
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
        }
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
        }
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
            if (delta && delta.opId <= this.inFlightOpId) {
              // R20 [P2-07]: Record conflict when a visibility/authoritative GET
              // shows remote group deletion overriding an in-flight rename!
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
        }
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
        for (const [nodeId, tracker] of trackerMap.entries()) {
          const remoteHas = remoteSet.has(nodeId);
          const sentHas = tracker.action === "add";
          if (!tracker.remoteOverridden && remoteHas === sentHas) {
            tracker.echoSeen = true;
            const pending = pendingMap?.get(nodeId);
            if (pending) {
              pending.basePresent = remoteHas;
            }
          } else if (
            tracker.remoteOverridden ||
            tracker.echoSeen ||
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

  private reconcileViewportAndLensDeltas(
    remoteVp: OpsCanvasViewport | null,
    remoteLens: OpsCanvasLens | null,
    isAuthoritativeFullSnapshot: boolean,
  ): void {
    if (remoteVp) {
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

  private bumpEditGeneration(): void {
    this.editGeneration += 1;
    // R18/R19 [P3-2 & P2-6]: Every new user edit starts a fresh 5-attempt
    // conflict budget and fresh edit-generation conflict state.
    this.conflictAttemptsForEditGen = 0;
    this.conflictDetectedInEditGen = false;
    this.deleteConflictDetectedInEditGen = false;
  }

  private buildAxisDelta(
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
    this.notify();
    return opId;
  }

  /**
   * R23 [F4]: Reject scalar or member edits targeting a group that already has
   * a pending deletion tombstone instead of staging unrepresentable deltas that
   * a deletion PUT could silently swallow.
   */
  private rejectEditTargetingPendingGroupDelete(groupId: string): boolean {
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

  private applyGroupDeltas(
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

  scheduleLayoutPut(context: PendingLayoutPutContext): void {
    if (
      !this.hasQueuedLayoutDeltasAfterInFlight() &&
      !this.pendingPutFromConflictRebase
    ) {
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
      return;
    }
    this.cancelPendingEviction();
    this.lastPutContext = context;
    const cached = context.queryClient.getQueryData<OpsCanvasSnapshotResponse>(
      opsCanvasSnapshotQueryKey(this.tenantId),
    );
    if (cached) {
      const liveProv = readQuerySnapshotTokenProvenance(
        context.queryClient,
        this.tenantId,
      ).provenance;
      this.lastConfirmedSnapshotEntry = {
        provenance: liveProv,
        snapshot: normalizeOpsCanvasSnapshot(cached),
      };
    }
    // Invariant B & R8-05: NEVER send a premature PUT while blocked by an active
    // PUT, active resync GET, or failed-resync guard. After the bounded recovery
    // cooldown (2s), a fresh user edit triggers an authoritative recovery GET
    // (holding the lock so 0 premature PUTs can ever fire before GET succeeds).
    if (this.isWriteDispatchBlocked()) {
      this.pendingPut = true;
      if (this.resyncInFlight && !this.writeDrainTrackingActive) {
        this.resetWriteDrainProgress();
        this.writeDrainTrackingActive = true;
      }
      if (
        this.resyncBlockedByFailure &&
        !this.putInFlight &&
        !this.resyncInFlight &&
        Date.now() - this.resyncFailedAtMs >= 2_000
      ) {
        this.resyncFailedAtMs = Date.now();
        this.genuineResyncRequestedSeq = Math.max(
          this.genuineResyncRequestedSeq,
          this.genuineResyncServicedSeq + 1,
        );
        void this.drainStandaloneResync(context);
      }
      return;
    }
    void this.drainLayoutPutQueue();
  }

  /**
   * R8-05: Warm remount recovery — if a mounted view attaches onto a store
   * guarded by an earlier resync failure, kick one authoritative resync GET
   * immediately so queued edits never stay stranded across navigation.
   */
  recoverBlockedResyncOnMount(context: PendingLayoutPutContext): void {
    if (
      !this.resyncBlockedByFailure ||
      this.putInFlight ||
      this.resyncInFlight
    ) {
      return;
    }
    this.cancelPendingEviction();
    this.lastPutContext = context;
    this.resyncFailedAtMs = Date.now();
    this.genuineResyncRequestedSeq = Math.max(
      this.genuineResyncRequestedSeq,
      this.genuineResyncServicedSeq + 1,
    );
    void this.drainStandaloneResync(context);
  }

  resumePendingPutIfNeeded(context: PendingLayoutPutContext): void {
    if (!this.pendingPut || this.isWriteDispatchBlocked()) {
      return;
    }
    this.scheduleLayoutPut(context);
  }

  /**
   * R22/R23 [P2-7 & F1]: Unified settlement guard run BEFORE
   * `clearInFlightTrackers()` on ALL PUT exit paths (HTTP 200 ACK AND
   * 409/4xx/5xx/lost-response catch). Aborts any queued destructive group
   * deletion whose group experienced a remote override while this PUT was in
   * flight (including same-field `Old -> New -> Old` reversals), preserving
   * independent queued edits and latching ONE `OPS_CANVAS_LAYOUT_CONFLICT`.
   */
  private abortOverriddenQueuedDeletes(flushedOpId: number): boolean {
    let abortedQueuedDelete = false;
    for (const [id, tomb] of this.groupDeleted.entries()) {
      if (tomb.opId <= flushedOpId) continue;
      const posTracker = this.inFlightGroupPosTrackers.get(id);
      const sizeTracker = this.inFlightGroupSizeTrackers.get(id);
      const labelTracker = this.inFlightGroupLabelTrackers.get(id);
      const memberTrackers = this.inFlightGroupMemberTrackers.get(id);
      const createTracker = this.inFlightGroupCreateTrackers.get(id);
      let anyMemberOverridden = false;
      if (memberTrackers) {
        for (const t of memberTrackers.values()) {
          if (t.remoteOverridden) {
            anyMemberOverridden = true;
            break;
          }
        }
      }
      const anyInFlightGroupOpOverridden = Boolean(
        createTracker?.remoteDeleted ||
        createTracker?.remoteDiverged ||
        posTracker?.x?.remoteOverridden ||
        posTracker?.y?.remoteOverridden ||
        sizeTracker?.width?.remoteOverridden ||
        sizeTracker?.height?.remoteOverridden ||
        labelTracker?.remoteOverridden ||
        anyMemberOverridden,
      );
      if (anyInFlightGroupOpOverridden) {
        abortedQueuedDelete = true;
        this.groupDeleted.delete(id);
        this.conflictDetectedInEditGen = true;
        this.deleteConflictDetectedInEditGen = true;
        this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
      }
    }
    return abortedQueuedDelete;
  }

  private clearInFlightTrackers(): void {
    this.inFlightNodeTrackers.clear();
    this.inFlightGroupPosTrackers.clear();
    this.inFlightGroupSizeTrackers.clear();
    this.inFlightGroupLabelTrackers.clear();
    this.inFlightGroupCreateTrackers.clear();
    this.inFlightGroupMemberTrackers.clear();
    this.inFlightViewportTracker = null;
    this.inFlightLensTracker = null;
  }

  private resetWriteDrainProgress(): void {
    this.writeDrainStreakWriteEpoch = null;
    this.writeDrainStreakLastSig = null;
    this.writeDrainUnchangedCount = 0;
    this.writeDrainStreakLastFetchEpoch = 0;
  }

  private canTriggerBoundedForwardProgress(): boolean {
    if (
      !this.writeDrainTrackingActive ||
      this.hasPendingTransportResync() ||
      this.hasPendingPostWriteRefresh() ||
      this.hasPendingForceRebase()
    ) {
      return false;
    }
    return (
      this.writeDrainStreakWriteEpoch === this.writeEpoch &&
      this.writeDrainUnchangedCount >=
        UNCHANGED_WRITE_DRAIN_FORWARD_PROGRESS_STREAK
    );
  }

  private async performEpochGuardedResync(
    ctx: PendingLayoutPutContext,
  ): Promise<{
    readonly ok: boolean;
    readonly snapshot?: OpsCanvasSnapshotResponse;
    readonly superseded: boolean;
  }> {
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);
    const fetchTokens = this.beginAuthoritativeSnapshotFetch();
    try {
      const res = await ctx.client.api.GET(
        "/v0/tenants/{tenantId}/ops-canvas/snapshot",
        {
          params: { path: { tenantId: this.tenantId } },
        },
      );
      const raw = res.data as OpsCanvasSnapshotResponse;
      const etagState = parseOpsCanvasETag(res.response);
      const result = this.ingestAuthoritativeSnapshotWithStatus(
        raw,
        fetchTokens,
        { etagState },
      );
      // R20 [P2-03]: performEpochGuardedResync writes via setCacheInternally
      // (not TanStack queryFn commit). ALWAYS clear pendingAuthoritativeProvenanceCommit
      // even when QueryCache has no entry (`undefined`) so a later unrelated
      // `setQueryData` can NEVER inherit this detached GET's token!
      this.pendingAuthoritativeProvenanceCommit = null;
      const writeEpochSuperseded = fetchTokens.writeEpoch < this.writeEpoch;
      const isSuperseded = result.superseded || writeEpochSuperseded;
      if (!isSuperseded) {
        this.lastConfirmedSnapshotEntry = {
          provenance: this.cachedTokenProvenance,
          snapshot: result.snapshot,
        };
        if (ctx.queryClient.getQueryData(queryKey) !== undefined) {
          const nextCached = this.setCacheInternally(
            ctx.queryClient,
            () => result.snapshot,
          );
          if (nextCached) {
            this.lastCommittedResyncCacheRef = nextCached;
            recordQuerySnapshotTokenProvenance(
              ctx.queryClient,
              this.tenantId,
              nextCached,
              this.cachedTokenProvenance,
            );
          }
        }
        this.notify();
      }
      return {
        ok: true,
        snapshot: result.snapshot,
        superseded: isSuperseded,
      };
    } catch {
      // R6-03, R7-04 & R9-01: Refresh failed — preserve pending edits without
      // sending a stale PUT over unknown remote state, unless a newer GET
      // already superseded this fetchEpoch.
      const superseded =
        fetchTokens.fetchEpoch < this.lastAcceptedAuthoritativeFetchEpoch ||
        fetchTokens.fetchEpoch < this.latestActiveFetchEpoch;
      this.failAuthoritativeSnapshotFetch(fetchTokens.fetchEpoch);
      return { ok: false, superseded };
    } finally {
      this.endAuthoritativeSnapshotFetch(fetchTokens.fetchEpoch);
    }
  }

  /**
   * Invariant B, Pillar 3 & R9-01/R11-01/R11-03/R15-01/R17: Single exclusive resync drain loop.
   * - Holds `resyncInFlight = true` continuously across chained genuine
   *   layout-critical resync signals (`genuineResyncRequestedSeq > genuineResyncServicedSeq`).
   * - Awaits an already-in-flight authoritative GET covering `requiredResyncFetchEpoch`
   *   instead of firing a duplicate GET (Idle-SSE & warm-remount lock).
   * - Ignores superseded GET completions/failures (`fetchEpoch < lastAcceptedAuthoritativeFetchEpoch`
   *   or `< latestActiveFetchEpoch`) so an older GET #1 can NEVER overwrite a newer GET #2.
   * - Streak samples are recorded EXCLUSIVELY inside `ingestAuthoritativeSnapshotWithStatus`,
   *   strictly bound to `this.writeEpoch`, and invalidated on any signature change,
   *   writeEpoch advance, failed GET, or transport resync (`P2-02`).
   * - Bounded forward-progress NEVER bypasses `stream.resync`/`room.resync`,
   *   post-write refresh (`P2-03`), or `409` rebase GETs (`P2-01`).
   */
  private async drainPendingResyncs(
    ctx: PendingLayoutPutContext,
    options?: { readonly forQueuedWrite?: boolean },
  ): Promise<
    | "complete"
    | "bounded-forward-progress"
    | "failed"
    | "superseded-by-write-epoch"
  > {
    if (!this.hasPendingResync()) return "complete";
    const MAX_CONSECUTIVE_RESYNC_FAILURES = 2;
    let consecutiveFailures = 0;
    this.resetWriteDrainProgress();
    this.writeDrainTrackingActive =
      Boolean(options?.forQueuedWrite) || this.pendingPut;
    this.resyncInFlight = true;
    try {
      while (this.hasPendingResync()) {
        if (
          !this.writeDrainTrackingActive &&
          (Boolean(options?.forQueuedWrite) || this.pendingPut)
        ) {
          this.resetWriteDrainProgress();
          this.writeDrainTrackingActive = true;
        }
        const targetGenuineSeq = this.genuineResyncRequestedSeq;
        if (
          this.hasActiveAuthoritativeFetchCovering(
            this.requiredResyncFetchEpoch,
          )
        ) {
          let minAwaitedEpoch = Number.POSITIVE_INFINITY;
          for (const ep of this.activeAuthoritativeFetchEpochs) {
            if (ep >= this.requiredResyncFetchEpoch && ep < minAwaitedEpoch) {
              minAwaitedEpoch = ep;
            }
          }
          await new Promise<void>((resolve) => {
            this.activeFetchSettledResolvers.push(resolve);
          });
          if (!this.hasPendingResync()) {
            this.resyncBlockedByFailure = false;
            this.resyncFailedAtMs = 0;
            return "complete";
          }
          if (this.canTriggerBoundedForwardProgress()) {
            this.resyncBlockedByFailure = false;
            this.resyncFailedAtMs = 0;
            return "bounded-forward-progress";
          }
          if (
            this.hasActiveAuthoritativeFetchCovering(
              this.requiredResyncFetchEpoch,
            )
          ) {
            continue;
          }
          if (this.resyncBlockedByFailure) {
            if (
              minAwaitedEpoch < Number.POSITIVE_INFINITY &&
              this.lastWriteEpochSupersededFetchEpoch >= minAwaitedEpoch
            ) {
              return "superseded-by-write-epoch";
            }
            consecutiveFailures += 1;
            if (
              this.genuineResyncRequestedSeq > targetGenuineSeq &&
              consecutiveFailures < MAX_CONSECUTIVE_RESYNC_FAILURES
            ) {
              continue;
            }
            return "failed";
          }
        }

        const resyncResult = await this.performEpochGuardedResync(ctx);
        if (resyncResult.ok) {
          consecutiveFailures = 0;
          if (!resyncResult.superseded) {
            this.genuineResyncServicedSeq = Math.max(
              this.genuineResyncServicedSeq,
              targetGenuineSeq,
            );
          }
          if (!this.hasPendingResync()) {
            break;
          }
          if (this.canTriggerBoundedForwardProgress()) {
            this.resyncBlockedByFailure = false;
            this.resyncFailedAtMs = 0;
            return "bounded-forward-progress";
          }
          continue;
        }

        // R9-01: If a newer authoritative GET already satisfied resync (or
        // superseded this failing older GET), do NOT treat it as a failure!
        if (!this.hasPendingResync()) {
          break;
        }
        if (resyncResult.superseded) {
          continue;
        }

        this.resetWriteDrainProgress();
        consecutiveFailures += 1;
        if (
          this.genuineResyncRequestedSeq > targetGenuineSeq &&
          consecutiveFailures < MAX_CONSECUTIVE_RESYNC_FAILURES
        ) {
          continue;
        }
        this.resyncBlockedByFailure = true;
        this.resyncFailedAtMs = Date.now();
        this.requiredResyncFetchEpoch = Math.max(
          this.requiredResyncFetchEpoch,
          this.fetchSeq + 1,
        );
        return "failed";
      }
      this.resyncBlockedByFailure = false;
      this.resyncFailedAtMs = 0;
      return "complete";
    } finally {
      this.resyncInFlight = false;
      this.writeDrainTrackingActive = false;
      this.resetWriteDrainProgress();
    }
  }

  /**
   * R20/R21/R22 [P2-01 & P2-1]: Surgically prunes ONLY local layout deltas at
   * or before `maxOpId` (the rejected PUT's `flushedOpId`), keeping independent
   * newer queued edits (`opId > maxOpId`) intact — while ALSO explicitly
   * pruning and reporting ANY surviving dependent deltas (including a queued
   * `groupDeleted` tombstone!) targeting a newly created group whose parent
   * creation was dispatched in the rejected PUT!
   */
  private pruneLocalLayoutDeltasUpTo(
    maxOpId: number,
    dispatchedCreatedGroupIds?: ReadonlySet<string>,
  ): {
    readonly rejectedDependentGroupIds: ReadonlySet<string>;
  } {
    for (const [id, delta] of this.nodePos.entries()) {
      if (delta.x && delta.x.opId <= maxOpId) {
        delta.x = undefined;
      }
      if (delta.y && delta.y.opId <= maxOpId) {
        delta.y = undefined;
      }
      if (!delta.x && !delta.y) {
        this.nodePos.delete(id);
      }
    }
    for (const [id, delta] of this.groupPos.entries()) {
      if (delta.x && delta.x.opId <= maxOpId) {
        delta.x = undefined;
      }
      if (delta.y && delta.y.opId <= maxOpId) {
        delta.y = undefined;
      }
      if (!delta.x && !delta.y) {
        this.groupPos.delete(id);
      }
    }
    for (const [id, delta] of this.groupSize.entries()) {
      if (delta.width && delta.width.opId <= maxOpId) {
        delta.width = undefined;
      }
      if (delta.height && delta.height.opId <= maxOpId) {
        delta.height = undefined;
      }
      if (!delta.width && !delta.height) {
        this.groupSize.delete(id);
      }
    }
    for (const [id, delta] of this.groupLabel.entries()) {
      if (delta.opId <= maxOpId) {
        this.groupLabel.delete(id);
      }
    }
    for (const [groupId, memberMap] of this.groupMembers.entries()) {
      for (const [nodeId, entry] of memberMap.entries()) {
        if (entry.opId <= maxOpId) {
          memberMap.delete(nodeId);
        }
      }
      if (memberMap.size === 0) {
        this.groupMembers.delete(groupId);
      }
    }
    const rejectedCreatedGroupIds = new Set<string>();
    for (const [id, delta] of this.groupCreated.entries()) {
      if (delta.opId <= maxOpId) {
        this.groupCreated.delete(id);
        if (!this.confirmedServerGroups.has(id)) {
          rejectedCreatedGroupIds.add(id);
        }
      }
    }
    if (dispatchedCreatedGroupIds) {
      for (const id of dispatchedCreatedGroupIds) {
        if (!this.confirmedServerGroups.has(id)) {
          rejectedCreatedGroupIds.add(id);
        }
      }
    }
    for (const [id, tomb] of this.groupDeleted.entries()) {
      if (tomb.opId <= maxOpId) {
        this.groupDeleted.delete(id);
      }
    }
    // R21/R22 [P2-1]: Explicitly prune any surviving dependent deltas (including
    // queued groupDeleted tombstones!) targeting a group whose parent creation
    // was rejected so they are NEVER stranded or silently swallowed!
    const rejectedDependentGroupIds = new Set<string>();
    for (const groupId of rejectedCreatedGroupIds) {
      let prunedDependent = false;
      if (this.groupPos.delete(groupId)) prunedDependent = true;
      if (this.groupSize.delete(groupId)) prunedDependent = true;
      if (this.groupLabel.delete(groupId)) prunedDependent = true;
      if (this.groupMembers.delete(groupId)) prunedDependent = true;
      if (this.groupDeleted.delete(groupId)) prunedDependent = true;
      if (prunedDependent) {
        rejectedDependentGroupIds.add(groupId);
      }
    }
    if (this.viewportDelta && this.viewportDelta.opId <= maxOpId) {
      this.viewportDelta = null;
    }
    if (this.lensDelta && this.lensDelta.opId <= maxOpId) {
      this.lensDelta = null;
    }
    return { rejectedDependentGroupIds };
  }

  private clearLocalLayoutDeltas(): void {
    this.nodePos.clear();
    this.groupPos.clear();
    this.groupSize.clear();
    this.groupLabel.clear();
    this.groupMembers.clear();
    this.groupCreated.clear();
    this.groupDeleted.clear();
    this.viewportDelta = null;
    this.lensDelta = null;
    this.pendingPut = false;
    this.pendingPutFromConflictRebase = false;
    this.conflictAttemptsForEditGen = 0;
    this.conflictDetectedInEditGen = false;
    this.deleteConflictDetectedInEditGen = false;
    // R22 [P2-5]: NEVER erase `unreportedConflictError` here — it is consumed
    // strictly by `deliverUnreportedConflictIfPossible` when delivered!
  }

  /**
   * R18 [P3-02]: Unified terminal cleanup for payload validation failure,
   * irreconcilable 409 conflict rebase, and exhausted 409 retry budget.
   * Ensures rejected local deltas never strand idle eviction and both genuine
   * trailing resyncs and pending non-layout (`work-items`) refreshes flush cleanly.
   */
  private finishTerminalWriteExit(
    savedCtx: PendingLayoutPutContext | null,
  ): void {
    // R23 [F7]: Never discard a latched conflict on terminal exit while any
    // active consumer or saved context handler can still receive it.
    this.deliverUnreportedConflictIfPossible(savedCtx?.onError);
    if (this.hasPendingResync() && savedCtx && !this.isWriteDispatchBlocked()) {
      void this.drainStandaloneResync(savedCtx);
      return;
    }
    const shouldFlushNonLayout = this.hasPendingNonLayoutRefresh();
    this.nonLayoutRefreshServicedSeq = this.nonLayoutRefreshRequestedSeq;
    this.clearStatusRefreshRetryTimer();
    const savedQueryClient =
      savedCtx?.queryClient ?? this.lastPutContext?.queryClient;
    if (!this.pendingPut && !this.resyncBlockedByFailure) {
      this.failureRecoveryFollowUpWriteEpoch = -1;
      this.lastPutContext = null;
      if (
        !this.hasUnconfirmedLayoutDeltas() &&
        !this.hasAnyActiveMembershipTransition() &&
        this.suspendedFallbackPromotions.length === 0
      ) {
        this.lastConfirmedSnapshotEntry = null;
      }
    }
    if (shouldFlushNonLayout && savedQueryClient) {
      void savedQueryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(this.tenantId),
      });
    }
    this.notify();
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  private async drainStandaloneResync(
    ctx: PendingLayoutPutContext,
  ): Promise<void> {
    if (this.putInFlight || this.resyncInFlight) return;
    const outcome = await this.drainPendingResyncs(ctx, {
      forQueuedWrite: this.pendingPut,
    });
    if (
      outcome !== "failed" &&
      outcome !== "superseded-by-write-epoch" &&
      this.pendingPut &&
      this.lastPutContext &&
      !this.putInFlight
    ) {
      void this.drainLayoutPutQueue({
        skipInitialResync: outcome === "bounded-forward-progress",
      });
      return;
    }
    // R12-03 & R25/R26/R29 [F6, P2-5 & P2-6]: Unified failed/superseded resync exit.
    if (outcome === "failed" || outcome === "superseded-by-write-epoch") {
      this.handleFailedResyncExit(
        ctx,
        this.pendingPutFromConflictRebase,
        outcome === "superseded-by-write-epoch",
      );
      return;
    }
    if (!this.pendingPut && !this.resyncBlockedByFailure) {
      this.finishTerminalWriteExit(ctx);
      return;
    }
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  /**
   * R25/R26/R29 [F6, P2-5 & P2-6]: Unified failed/superseded resync exit for
   * both `drainLayoutPutQueue` and `drainStandaloneResync`.
   */
  private handleFailedResyncExit(
    ctx: PendingLayoutPutContext,
    fromConflictRebase: boolean,
    supersededByWriteEpoch = false,
  ): void {
    this.deliverUnreportedConflictIfPossible(ctx.onError);
    const hasRemainingDeltas = this.hasUnconfirmedLayoutDeltas();
    this.pendingPut = hasRemainingDeltas;
    this.pendingPutFromConflictRebase =
      hasRemainingDeltas && fromConflictRebase;
    this.conflictObservedDuringDrain = false;
    let scheduledSupersededRecovery = false;
    if (
      supersededByWriteEpoch &&
      this.resyncBlockedByFailure &&
      this.listeners.size > 0 &&
      (hasRemainingDeltas || this.pendingPut || this.hasPendingResync()) &&
      !this.putInFlight &&
      !this.resyncInFlight
    ) {
      scheduledSupersededRecovery =
        this.scheduleSupersededFailureRecoveryRefresh();
    }
    if (
      !scheduledSupersededRecovery &&
      this.listeners.size > 0 &&
      this.hasPendingNonLayoutRefresh() &&
      !this.putInFlight &&
      !this.resyncInFlight &&
      !this.hasActiveAuthoritativeFetchCoveringStatusDemand()
    ) {
      this.scheduleBoundedFailedResyncStatusRefresh(ctx.queryClient);
    }
    this.notify();
    this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
  }

  private advanceMaterializedBaselinesFromAuthoritativeReplay(
    replayLayout: OpsCanvasSnapshotResponse["layout"] | undefined,
    mat: {
      readonly payloadGroupById: ReadonlyMap<string, OpsCanvasGroupGeometry>;
      readonly payloadNodes: Readonly<Record<string, OpsCanvasNodeGeometry>>;
      readonly trackedGroupHIds: ReadonlySet<string>;
      readonly trackedGroupLabelIds: ReadonlySet<string>;
      readonly trackedGroupWIds: ReadonlySet<string>;
      readonly trackedGroupXIds: ReadonlySet<string>;
      readonly trackedGroupYIds: ReadonlySet<string>;
      readonly trackedNodeXIds: ReadonlySet<string>;
      readonly trackedNodeYIds: ReadonlySet<string>;
      readonly untrackedLensSent: OpsCanvasLens | null;
      readonly untrackedViewportSent: OpsCanvasViewport | null;
    },
  ): void {
    if (!replayLayout) return;
    const replayVp = replayLayout.viewport
      ? clampViewportLive(replayLayout.viewport)
      : null;
    if (
      this.viewportDelta &&
      replayVp &&
      mat.untrackedViewportSent &&
      (this.viewportDelta.base.kind === "absent" ||
        sameViewport(
          this.viewportDelta.base.value,
          mat.untrackedViewportSent,
        )) &&
      (sameViewport(mat.untrackedViewportSent, replayVp) ||
        isExactSerializedViewportEcho(mat.untrackedViewportSent, replayVp))
    ) {
      this.viewportDelta.base = { kind: "present", value: replayVp };
      this.confirmedViewport = replayVp;
    }

    const replayLens = replayLayout.viewMode
      ? normalizeLens(replayLayout.viewMode)
      : null;
    if (
      this.lensDelta &&
      replayLens &&
      mat.untrackedLensSent &&
      this.lensDelta.base.kind === "absent" &&
      replayLens === mat.untrackedLensSent
    ) {
      this.lensDelta.base = { kind: "present", value: replayLens };
      this.confirmedLens = replayLens;
    }

    const replayNodes = replayLayout.nodes ?? {};
    for (const [id, delta] of this.nodePos.entries()) {
      const replayN = replayNodes[id];
      const payloadN = mat.payloadNodes[id];
      if (!replayN || !payloadN) continue;
      if (
        delta.x &&
        delta.x.base.kind === "absent" &&
        !mat.trackedNodeXIds.has(id) &&
        replayN.x === payloadN.x
      ) {
        delta.x.base = { kind: "present", value: replayN.x };
      }
      if (
        delta.y &&
        delta.y.base.kind === "absent" &&
        !mat.trackedNodeYIds.has(id) &&
        replayN.y === payloadN.y
      ) {
        delta.y.base = { kind: "present", value: replayN.y };
      }
    }

    const replayGroupsById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of replayLayout.groups ?? []) {
      replayGroupsById.set(g.id, g);
    }
    for (const [id, delta] of this.groupPos.entries()) {
      const replayG = replayGroupsById.get(id);
      const payloadG = mat.payloadGroupById.get(id);
      if (!replayG || !payloadG) continue;
      if (
        delta.x &&
        delta.x.base.kind === "absent" &&
        !mat.trackedGroupXIds.has(id) &&
        replayG.x === payloadG.x
      ) {
        delta.x.base = { kind: "present", value: replayG.x };
      }
      if (
        delta.y &&
        delta.y.base.kind === "absent" &&
        !mat.trackedGroupYIds.has(id) &&
        replayG.y === payloadG.y
      ) {
        delta.y.base = { kind: "present", value: replayG.y };
      }
    }
    for (const [id, delta] of this.groupSize.entries()) {
      const replayG = replayGroupsById.get(id);
      const payloadG = mat.payloadGroupById.get(id);
      if (!replayG || !payloadG) continue;
      if (
        delta.width &&
        delta.width.base.kind === "absent" &&
        !mat.trackedGroupWIds.has(id) &&
        replayG.width === payloadG.width
      ) {
        delta.width.base = { kind: "present", value: replayG.width };
      }
      if (
        delta.height &&
        delta.height.base.kind === "absent" &&
        !mat.trackedGroupHIds.has(id) &&
        replayG.height === payloadG.height
      ) {
        delta.height.base = { kind: "present", value: replayG.height };
      }
    }
    for (const [id, delta] of this.groupLabel.entries()) {
      const replayG = replayGroupsById.get(id);
      const payloadG = mat.payloadGroupById.get(id);
      if (!replayG || !payloadG) continue;
      if (
        delta.base.kind === "absent" &&
        !mat.trackedGroupLabelIds.has(id) &&
        replayG.label === payloadG.label
      ) {
        delta.base = { kind: "present", value: replayG.label };
      }
    }
  }

  private reconcileSurvivingQueuedDeltasAfterPutClear(
    acceptedAuthEpochAtPutStart: number,
    writeEpochAtPutStart: number,
    putMaterialization?: {
      readonly payloadGroupById: ReadonlyMap<string, OpsCanvasGroupGeometry>;
      readonly payloadNodes: Readonly<Record<string, OpsCanvasNodeGeometry>>;
      readonly trackedGroupHIds: ReadonlySet<string>;
      readonly trackedGroupLabelIds: ReadonlySet<string>;
      readonly trackedGroupWIds: ReadonlySet<string>;
      readonly trackedGroupXIds: ReadonlySet<string>;
      readonly trackedGroupYIds: ReadonlySet<string>;
      readonly trackedNodeXIds: ReadonlySet<string>;
      readonly trackedNodeYIds: ReadonlySet<string>;
      readonly untrackedLensSent: OpsCanvasLens | null;
      readonly untrackedViewportSent: OpsCanvasViewport | null;
    },
  ): void {
    if (
      !this.hasUnconfirmedLayoutDeltas() ||
      this.detachedProvenanceInvalidatedByExternalWrite ||
      this.hasPendingForceRebase()
    ) {
      return;
    }
    const authEntry = this.lastAcceptedAuthoritativeEntry;
    if (
      authEntry &&
      authEntry.fetchEpoch > acceptedAuthEpochAtPutStart &&
      authEntry.writeEpoch === this.writeEpoch
    ) {
      if (putMaterialization) {
        this.advanceMaterializedBaselinesFromAuthoritativeReplay(
          authEntry.snapshot.layout,
          putMaterialization,
        );
      }
      this.lastObservedRawSnapshot = null;
      this.reconcileWithRemoteSnapshot(authEntry.snapshot, {
        allowClearResyncFailure: false,
        authoritativeFullSnapshot: true,
        observeZones: false,
        snapshotProvenance: authEntry.provenance,
      });
      return;
    }
    // R29/R32 [P2-1, F7, F8]: Reconcile surviving queued fields against a newer
    // committed layout from an intervening public ACK using layout-only
    // authority so stale queued coordinates retire with conflict while
    // confirmed own materializations / rounded viewport echoes advance cleanly.
    if (this.writeEpoch > writeEpochAtPutStart && this.lastConfirmedLayout) {
      const baseSnap =
        this.queryClient.getQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(this.tenantId),
        ) ?? this.lastConfirmedSnapshotEntry?.snapshot;
      if (baseSnap) {
        if (putMaterialization) {
          this.advanceMaterializedBaselinesFromAuthoritativeReplay(
            this.lastConfirmedLayout,
            putMaterialization,
          );
        }
        const committedLayoutSnap: OpsCanvasSnapshotResponse = {
          ...normalizeOpsCanvasSnapshot(baseSnap),
          layout: this.lastConfirmedLayout,
        };
        this.lastObservedRawSnapshot = null;
        this.reconcileWithRemoteSnapshot(committedLayoutSnap, {
          allowClearResyncFailure: false,
          authoritativeFullSnapshot: true,
          observeZones: false,
          skipTopologyAbsencePruning: true,
          snapshotProvenance: this.cachedTokenProvenance,
        });
      }
    }
  }

  private async drainLayoutPutQueue(options?: {
    readonly skipInitialResync?: boolean;
  }): Promise<void> {
    if (this.isWriteDispatchBlocked() || !this.lastPutContext) return;
    const ctx = this.lastPutContext;
    const queryKey = opsCanvasSnapshotQueryKey(this.tenantId);
    const fromConflictRebase = this.pendingPutFromConflictRebase;
    const hadDeltasAtDrainStart = this.hasUnconfirmedLayoutDeltas();
    // R25 [F5]: Unify pending-work gating on `hasUnconfirmedLayoutDeltas()` so
    // an already-retired queued delta never triggers an empty full-layout PUT!
    if (!hadDeltasAtDrainStart) {
      this.pendingPut = false;
      this.pendingPutFromConflictRebase = false;
      this.finishTerminalWriteExit(ctx);
      return;
    }
    this.conflictObservedDuringDrain = false;
    let dispatchedViaBoundedEscape = Boolean(options?.skipInitialResync);

    // R18/R19 [P2-03 & P2-4]: Strictly distinguish unknown provenance (forcing
    // a guarded authoritative GET regardless of `everTokenized`, e.g. cold
    // hydrated cache, external `setQueryData`, weak ETag, or missing ETag after
    // observing a tokenized server) from confirmed tokenized and confirmed
    // legacy tokenless provenance!
    if (!fromConflictRebase) {
      const liveCacheForProv =
        ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
      if (liveCacheForProv !== undefined) {
        const queryTokenState = readQuerySnapshotTokenProvenance(
          ctx.queryClient,
          this.tenantId,
        );
        const safeLiveProv = this.sanitizeProvenanceForDispatch(
          queryTokenState.provenance,
        );
        if (safeLiveProv) {
          this.cachedTokenProvenance = safeLiveProv;
          this.lastAcceptedConcurrencyToken =
            safeLiveProv.kind === "tokenized" ? safeLiveProv.token : null;
        } else {
          this.cachedTokenProvenance = null;
          this.lastAcceptedConcurrencyToken = null;
          this.markForceRebaseResync();
        }
      } else {
        // R21/R22 [P2-3 & P2-4]: When live QueryCache is absent/evicted,
        // validate against the atomic `lastConfirmedSnapshotEntry` provenance
        // AND re-enforce `everTokenized` (NEVER emit unconditional PUT!).
        const detachedProv = this.sanitizeProvenanceForDispatch(
          this.lastConfirmedSnapshotEntry?.provenance ?? null,
        );
        if (detachedProv) {
          this.cachedTokenProvenance = detachedProv;
          this.lastAcceptedConcurrencyToken =
            detachedProv.kind === "tokenized" ? detachedProv.token : null;
        } else {
          this.cachedTokenProvenance = null;
          this.lastAcceptedConcurrencyToken = null;
          this.markForceRebaseResync();
        }
      }

      // R25/R26 [F4 & P2-6]: Any surviving queued deletion targeting a group
      // absent from normalized `knownGroupIds` (e.g. after uncertain creation
      // 504) MUST run an authoritative GET BEFORE issuing another PUT so
      // confirmed absence retires the tombstone instead of stranding it across
      // a 200 ACK! Normalize raw cache entries first so null elements never throw.
      if (this.groupDeleted.size > 0) {
        const currentForDeleteRaw =
          liveCacheForProv ?? this.lastConfirmedSnapshotEntry?.snapshot;
        const currentForDelete = currentForDeleteRaw
          ? normalizeOpsCanvasSnapshot(currentForDeleteRaw)
          : undefined;
        const currentKnownGroupIds = new Set<string>([
          ...(currentForDelete?.layout?.groups ?? []).map((g) => g.id),
          ...safeActiveZones(currentForDelete?.zones).map((z) => z.zoneId),
        ]);
        for (const groupId of this.groupDeleted.keys()) {
          if (!currentKnownGroupIds.has(groupId)) {
            this.markForceRebaseResync();
            break;
          }
        }
      }
    }

    // R6-03, R7-02, R8-05, Idle-SSE, R15-01 & R17/R18/R19: Drain armed
    // layout-critical resync refreshes under the exclusive resyncInFlight lock
    // BEFORE projecting PUT!
    let didInitialResync = false;
    this.lastCommittedResyncCacheRef = null;
    if (
      (!options?.skipInitialResync || this.hasPendingForceRebase()) &&
      this.hasPendingResync()
    ) {
      didInitialResync = true;
      const resyncOutcome = await this.drainPendingResyncs(ctx, {
        forQueuedWrite: true,
      });
      if (
        resyncOutcome === "failed" ||
        resyncOutcome === "superseded-by-write-epoch"
      ) {
        this.handleFailedResyncExit(
          ctx,
          fromConflictRebase,
          resyncOutcome === "superseded-by-write-epoch",
        );
        return;
      }
      if (resyncOutcome === "bounded-forward-progress") {
        dispatchedViaBoundedEscape = true;
      }
      if (this.isWriteDispatchBlocked() || !this.lastPutContext) return;
    }

    this.pendingPutFromConflictRebase = false;

    // R20/R21/R22 [P2-03, P2-3 & P2-4]: Revalidate live Query (or detached
    // atomic entry) provenance IMMEDIATELY AFTER awaiting resync and IMMEDIATELY
    // BEFORE projection, enforcing `everTokenized` on every path!
    let liveCacheRaw =
      ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
    if (liveCacheRaw !== undefined) {
      const liveProv = this.sanitizeProvenanceForDispatch(
        readQuerySnapshotTokenProvenance(ctx.queryClient, this.tenantId)
          .provenance,
      );
      if (liveProv) {
        this.cachedTokenProvenance = liveProv;
        this.lastAcceptedConcurrencyToken =
          liveProv.kind === "tokenized" ? liveProv.token : null;
      } else {
        this.cachedTokenProvenance = null;
        this.lastAcceptedConcurrencyToken = null;
        const alreadyCommittedByOwnResync =
          didInitialResync && liveCacheRaw === this.lastCommittedResyncCacheRef;
        if (!options?.skipInitialResync && !alreadyCommittedByOwnResync) {
          this.markForceRebaseResync();
          const revalidateOutcome = await this.drainPendingResyncs(ctx, {
            forQueuedWrite: true,
          });
          if (
            revalidateOutcome === "failed" ||
            revalidateOutcome === "superseded-by-write-epoch"
          ) {
            this.handleFailedResyncExit(
              ctx,
              fromConflictRebase,
              revalidateOutcome === "superseded-by-write-epoch",
            );
            return;
          }
          if (this.isWriteDispatchBlocked() || !this.lastPutContext) return;
          liveCacheRaw =
            ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
          if (liveCacheRaw !== undefined) {
            const refreshedProv = this.sanitizeProvenanceForDispatch(
              readQuerySnapshotTokenProvenance(ctx.queryClient, this.tenantId)
                .provenance,
            );
            this.cachedTokenProvenance = refreshedProv;
            this.lastAcceptedConcurrencyToken =
              refreshedProv?.kind === "tokenized" ? refreshedProv.token : null;
          } else {
            const detachedProv = this.sanitizeProvenanceForDispatch(
              this.lastConfirmedSnapshotEntry?.provenance ?? null,
            );
            this.cachedTokenProvenance = detachedProv;
            this.lastAcceptedConcurrencyToken =
              detachedProv?.kind === "tokenized" ? detachedProv.token : null;
          }
        }
      }
    } else {
      const detachedProv = this.sanitizeProvenanceForDispatch(
        this.lastConfirmedSnapshotEntry?.provenance ?? null,
      );
      this.cachedTokenProvenance = detachedProv;
      this.lastAcceptedConcurrencyToken =
        detachedProv?.kind === "tokenized" ? detachedProv.token : null;
      if (
        detachedProv === null &&
        !options?.skipInitialResync &&
        !didInitialResync
      ) {
        this.markForceRebaseResync();
        const revalidateOutcome = await this.drainPendingResyncs(ctx, {
          forQueuedWrite: true,
        });
        if (
          revalidateOutcome === "failed" ||
          revalidateOutcome === "superseded-by-write-epoch"
        ) {
          this.handleFailedResyncExit(
            ctx,
            fromConflictRebase,
            revalidateOutcome === "superseded-by-write-epoch",
          );
          return;
        }
        if (this.isWriteDispatchBlocked() || !this.lastPutContext) return;
        liveCacheRaw =
          ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
        const refreshedProv = this.sanitizeProvenanceForDispatch(
          liveCacheRaw
            ? readQuerySnapshotTokenProvenance(ctx.queryClient, this.tenantId)
                .provenance
            : (this.lastConfirmedSnapshotEntry?.provenance ?? null),
        );
        this.cachedTokenProvenance = refreshedProv;
        this.lastAcceptedConcurrencyToken =
          refreshedProv?.kind === "tokenized" ? refreshedProv.token : null;
      }
    }

    const rawCached = liveCacheRaw ?? this.lastConfirmedSnapshotEntry?.snapshot;
    if (!rawCached) {
      this.pendingPut = this.hasUnconfirmedLayoutDeltas();
      return;
    }
    const baseSnapshot = normalizeOpsCanvasSnapshot(rawCached);
    this.cachedTokenProvenance = this.sanitizeProvenanceForDispatch(
      this.cachedTokenProvenance,
    );
    this.lastAcceptedConcurrencyToken =
      this.cachedTokenProvenance?.kind === "tokenized"
        ? this.cachedTokenProvenance.token
        : null;
    this.lastConfirmedSnapshotEntry = {
      provenance: this.cachedTokenProvenance,
      snapshot: baseSnapshot,
    };
    if (liveCacheRaw) {
      this.reconcileWithRemoteSnapshot(liveCacheRaw, {
        allowClearResyncFailure: false,
      });
    }

    // R19/R20/R21/R22 [P2-1, P2-03, P2-4 & P2-5]: If even AFTER guarded
    // authoritative refresh we STILL lack confirmed live provenance, deliver
    // any latched conflict BEFORE exiting (NEVER erasing it via
    // clearLocalLayoutDeltas!) and surface OPS_CANVAS_PRECONDITION_UNRESOLVED!
    if (this.cachedTokenProvenance === null) {
      const savedCtx = this.lastPutContext;
      this.deliverUnreportedConflictIfPossible(ctx.onError);
      this.clearLocalLayoutDeltas();
      this.dispatchErrorToRecipient(
        { code: "OPS_CANVAS_PRECONDITION_UNRESOLVED" },
        ctx.onError,
      );
      this.finishTerminalWriteExit(savedCtx);
      return;
    }

    // R21/R24 [P2-7 & P2-1]: Before projecting/dispatching any queued group
    // deletion B, compare live authoritative remote group state against B's
    // strictly local-delta-advanced `baseGroup` (or reject conservatively if a
    // genuinely unknown tombstone `baseGroup === null` encounters a present
    // group!). If a remote writer edited ANY field, abort the destructive
    // delete BEFORE sending PUT B and surface OPS_CANVAS_LAYOUT_CONFLICT!
    if (this.groupDeleted.size > 0) {
      const liveGroupsById = new Map<string, OpsCanvasGroupGeometry>();
      for (const g of baseSnapshot.layout?.groups ?? []) {
        liveGroupsById.set(g.id, g);
      }
      for (const [groupId, tomb] of this.groupDeleted.entries()) {
        const remoteG = liveGroupsById.get(groupId);
        if (
          remoteG &&
          (!tomb.baseGroup ||
            !samePersistedGroupGeometry(remoteG, tomb.baseGroup))
        ) {
          this.groupDeleted.delete(groupId);
          this.conflictDetectedInEditGen = true;
          this.deleteConflictDetectedInEditGen = true;
          this.conflictObservedDuringDrain = true;
          this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
        }
      }
    }

    // R19/R20/R21/R22/R24 [P2-6, P2-07, P2-5 & P2-2]: Surface explicit
    // OPS_CANVAS_LAYOUT_CONFLICT ONCE via centralized delivery, and decouple
    // no-surviving-deltas abort gating from consumer notification consumption!
    const shouldReportConflict =
      this.unreportedConflictError !== null ||
      this.conflictDetectedInEditGen ||
      this.deleteConflictDetectedInEditGen ||
      this.conflictObservedDuringDrain;
    if (shouldReportConflict) {
      if (this.unreportedConflictError === null) {
        this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
      }
      this.deliverUnreportedConflictIfPossible(ctx.onError);
      this.conflictDetectedInEditGen = false;
      this.deleteConflictDetectedInEditGen = false;
      this.conflictObservedDuringDrain = false;
    }
    if (
      (fromConflictRebase || shouldReportConflict || hadDeltasAtDrainStart) &&
      !this.hasUnconfirmedLayoutDeltas()
    ) {
      const savedCtx = this.lastPutContext;
      this.clearLocalLayoutDeltas();
      this.finishTerminalWriteExit(savedCtx);
      return;
    }

    const projected = this.projectLayout(baseSnapshot, {
      fallbackLens: ctx.fallbackLens,
      fallbackViewport: ctx.fallbackViewport,
      forceInit: false,
      includeSpeculative: false,
      stageSize: ctx.stageSize,
    });

    const prepared = prepareLayoutUpdatePayload(
      projected.merged,
      projected.reconciledGroups,
      projected.effectiveViewport,
      projected.effectiveLens,
    );
    if (!prepared.ok) {
      const savedCtx = this.lastPutContext;
      this.deliverUnreportedConflictIfPossible(ctx.onError);
      this.clearLocalLayoutDeltas();
      this.dispatchErrorToRecipient(
        {
          code:
            prepared.reason === "payload_too_large"
              ? "OPS_CANVAS_PAYLOAD_TOO_LARGE"
              : "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED",
        },
        ctx.onError,
      );
      // R18 [P3-02]: Unified terminal cleanup clears rejected deltas so idle
      // eviction succeeds AND flushes trailing genuine + non-layout refreshes.
      this.finishTerminalWriteExit(savedCtx);
      return;
    }

    const flushedOpId = this.opSeq;
    const sentEditGen = this.editGeneration;
    const sentUnroundedViewport = clampViewportLive(
      projected.effectiveViewport,
    );

    // Snapshot per-field / per-axis trackers STRICTLY for fields that actually
    // have local deltas at or before `flushedOpId` (F01, F02, F14, R18 [P2-04]).
    this.clearInFlightTrackers();
    for (const [id, delta] of this.nodePos.entries()) {
      const sent = prepared.payload.nodes[id];
      if (!sent) continue;
      const tracker: InFlightPosTracker = {};
      if (delta.x && delta.x.opId <= flushedOpId) {
        tracker.x = {
          base: delta.x.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.x,
        };
      }
      if (delta.y && delta.y.opId <= flushedOpId) {
        tracker.y = {
          base: delta.y.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.y,
        };
      }
      if (tracker.x || tracker.y) {
        this.inFlightNodeTrackers.set(id, tracker);
      }
    }
    const payloadGroupById = new Map<string, OpsCanvasGroupGeometry>();
    for (const g of prepared.payload.groups ?? []) {
      payloadGroupById.set(g.id, g);
    }
    for (const [id, delta] of this.groupPos.entries()) {
      const sent = payloadGroupById.get(id);
      if (!sent) continue;
      const tracker: InFlightPosTracker = {};
      if (delta.x && delta.x.opId <= flushedOpId) {
        tracker.x = {
          base: delta.x.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.x,
        };
      }
      if (delta.y && delta.y.opId <= flushedOpId) {
        tracker.y = {
          base: delta.y.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.y,
        };
      }
      if (tracker.x || tracker.y) {
        this.inFlightGroupPosTrackers.set(id, tracker);
      }
    }
    for (const [id, delta] of this.groupSize.entries()) {
      const sent = payloadGroupById.get(id);
      if (!sent) continue;
      const tracker: InFlightSizeTracker = {};
      if (delta.width && delta.width.opId <= flushedOpId) {
        tracker.width = {
          base: delta.width.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.width,
        };
      }
      if (delta.height && delta.height.opId <= flushedOpId) {
        tracker.height = {
          base: delta.height.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.height,
        };
      }
      if (tracker.width || tracker.height) {
        this.inFlightGroupSizeTrackers.set(id, tracker);
      }
    }
    for (const [id, delta] of this.groupLabel.entries()) {
      const sent = payloadGroupById.get(id);
      if (delta.opId <= flushedOpId && sent) {
        this.inFlightGroupLabelTrackers.set(id, {
          base: delta.base,
          echoSeen: false,
          remoteOverridden: false,
          sent: sent.label,
        });
      }
    }
    // R19/R23 [P2-2 & F2]: Attach caller-known node/group IDs FIRST so
    // represented member removals match Go service.go:876-888 verbatim
    // (`!sentMemberSet.has(nodeId) && sentKnownNodeIds.has(nodeId)`).
    const knownNodeIds = [...projected.liveNodeIds];
    const knownGroupIds = [
      ...new Set([
        ...(baseSnapshot.layout?.groups ?? []).map((g) => g.id),
        ...projected.targetZones.map((z) => z.zoneId),
      ]),
    ];
    const knownGroupIdSet = new Set<string>(knownGroupIds);

    // R22/R23 [P2-2 & F2]: Freeze exact represented member additions & removals
    // strictly from outgoing `prepared.payload.groups` AND `knownNodeIds`!
    const sentGroupMemberAdditions = new Map<string, Set<string>>();
    const sentGroupMemberRemovals = new Map<string, Set<string>>();
    for (const [groupId, memberMap] of this.groupMembers.entries()) {
      const sentG = payloadGroupById.get(groupId);
      if (!sentG) continue;
      const sentMemberSet = new Set<string>(safeStringArray(sentG.nodeIds));
      const trackerMap = new Map<string, InFlightMemberTracker>();
      for (const [nodeId, entry] of memberMap.entries()) {
        if (entry.opId > flushedOpId) continue;
        const represented =
          (entry.action === "add" &&
            sentMemberSet.has(nodeId) &&
            projected.liveNodeIds.has(nodeId)) ||
          (entry.action === "remove" &&
            !sentMemberSet.has(nodeId) &&
            projected.liveNodeIds.has(nodeId));
        if (!represented) continue;
        if (entry.action === "add") {
          let addSet = sentGroupMemberAdditions.get(groupId);
          if (!addSet) {
            addSet = new Set<string>();
            sentGroupMemberAdditions.set(groupId, addSet);
          }
          addSet.add(nodeId);
        } else {
          let removeSet = sentGroupMemberRemovals.get(groupId);
          if (!removeSet) {
            removeSet = new Set<string>();
            sentGroupMemberRemovals.set(groupId, removeSet);
          }
          removeSet.add(nodeId);
        }
        trackerMap.set(nodeId, {
          action: entry.action,
          basePresent: entry.basePresent,
          echoSeen: false,
          remoteOverridden: false,
        });
      }
      if (trackerMap.size > 0) {
        this.inFlightGroupMemberTrackers.set(groupId, trackerMap);
      }
    }
    if (this.viewportDelta && this.viewportDelta.opId <= flushedOpId) {
      this.inFlightViewportTracker = {
        base: this.viewportDelta.base,
        echoSeen: false,
        remoteOverridden: false,
        sent: sentUnroundedViewport,
      };
      this.lastLocalPutViewportRaw = sentUnroundedViewport;
    }
    if (this.lensDelta && this.lensDelta.opId <= flushedOpId) {
      this.inFlightLensTracker = {
        base: this.lensDelta.base,
        echoSeen: false,
        remoteOverridden: false,
        sent: this.lensDelta.value,
      };
    }

    const sentCreatedGroupIds = new Set<string>();
    for (const [groupId, created] of this.groupCreated.entries()) {
      const sentG = payloadGroupById.get(groupId);
      if (created.opId <= flushedOpId && sentG) {
        const frozenSent: OpsCanvasGroupGeometry = {
          ...sentG,
          nodeIds: [...safeStringArray(sentG.nodeIds)],
        };
        created.dispatchedOnce = true;
        created.lastDispatchedGroup = frozenSent;
        sentCreatedGroupIds.add(groupId);
        // R22/R24 [P2-6 & P2-1]: Seed in-flight tracker with persisted
        // `created.echoSeen` and frozen dispatched payload `sentGroup` so echo
        // and divergence history survive retries and lost responses!
        this.inFlightGroupCreateTrackers.set(groupId, {
          echoSeen: created.echoSeen,
          remoteDeleted: false,
          remoteDiverged: false,
          sentGroup: frozenSent,
        });
        const createdNodeIds = safeStringArray(frozenSent.nodeIds);
        if (createdNodeIds.length > 0) {
          let trackerMap = this.inFlightGroupMemberTrackers.get(groupId);
          if (!trackerMap) {
            trackerMap = new Map();
            this.inFlightGroupMemberTrackers.set(groupId, trackerMap);
          }
          for (const nodeId of createdNodeIds) {
            if (!trackerMap.has(nodeId)) {
              trackerMap.set(nodeId, {
                action: "add",
                basePresent: false,
                echoSeen: false,
                remoteOverridden: false,
              });
            }
          }
        }
      }
    }
    const trackedNodeXIds = new Set<string>();
    const trackedNodeYIds = new Set<string>();
    for (const [id, t] of this.inFlightNodeTrackers.entries()) {
      if (t.x) trackedNodeXIds.add(id);
      if (t.y) trackedNodeYIds.add(id);
    }
    const trackedGroupXIds = new Set<string>();
    const trackedGroupYIds = new Set<string>();
    for (const [id, t] of this.inFlightGroupPosTrackers.entries()) {
      if (t.x) trackedGroupXIds.add(id);
      if (t.y) trackedGroupYIds.add(id);
    }
    const trackedGroupWIds = new Set<string>();
    const trackedGroupHIds = new Set<string>();
    for (const [id, t] of this.inFlightGroupSizeTrackers.entries()) {
      if (t.width) trackedGroupWIds.add(id);
      if (t.height) trackedGroupHIds.add(id);
    }
    const putMaterialization = {
      payloadGroupById,
      payloadNodes: prepared.payload.nodes ?? {},
      trackedGroupHIds,
      trackedGroupLabelIds: new Set<string>(
        this.inFlightGroupLabelTrackers.keys(),
      ),
      trackedGroupWIds,
      trackedGroupXIds,
      trackedGroupYIds,
      trackedNodeXIds,
      trackedNodeYIds,
      untrackedLensSent: this.inFlightLensTracker
        ? null
        : normalizeLens(prepared.payload.viewMode),
      untrackedViewportSent: this.inFlightViewportTracker
        ? null
        : sentUnroundedViewport,
    };
    // R22 [P2-2]: Freeze effective deleted group IDs strictly as groups absent
    // from `prepared.payload.groups` AND explicitly present in `knownGroupIds`!
    const sentDeletedGroupIds = new Set<string>();
    for (const [groupId, tomb] of this.groupDeleted.entries()) {
      if (
        tomb.opId <= flushedOpId &&
        !payloadGroupById.has(groupId) &&
        knownGroupIdSet.has(groupId)
      ) {
        sentDeletedGroupIds.add(groupId);
      }
    }

    this.resetWriteDrainProgress();
    // R17 [P2-03]: Retain a post-write refresh gate whenever this PUT escaped
    // via bounded forward-progress (or while trailing resync demand is armed)
    // so ONLY a GET started strictly AFTER PUT settlement can satisfy it!
    this.activePutRequiresPostWriteRefresh =
      dispatchedViaBoundedEscape || this.hasPendingResync();
    const expectedConcurrencyToken =
      this.cachedTokenProvenance?.kind === "tokenized"
        ? this.cachedTokenProvenance.token
        : null;
    const putRequestBody = {
      ...prepared.payload,
      ...(expectedConcurrencyToken ? { expectedConcurrencyToken } : {}),
      knownGroupIds,
      knownNodeIds,
    } as OpsCanvasLayoutUpdateRequest;
    const acceptedAuthEpochAtPutStart =
      this.lastAcceptedAuthoritativeFetchEpoch;
    const writeEpochAtPutStart = this.writeEpoch;
    this.putInFlight = true;
    this.inFlightOpId = flushedOpId;
    this.pendingPut = false;

    if (ctx.queryClient.isFetching({ exact: true, queryKey }) > 0) {
      // R8-06: Cancelled non-layout status GETs schedule a non-blocking
      // post-write refresh instead of arming a blocking layout resync.
      this.markPendingNonLayoutRefresh();
    }
    void ctx.queryClient.cancelQueries({ exact: true, queryKey });

    try {
      const putRes = await ctx.client.api.PUT(
        "/v0/tenants/{tenantId}/ops-canvas/layout",
        {
          body: putRequestBody,
          params: { path: { tenantId: this.tenantId } },
        },
      );
      this.settlingPut = true;
      const serverLayoutRaw =
        putRes.data as OpsCanvasSnapshotResponse["layout"];
      const parsedPutETag = parseOpsCanvasETag(putRes.response);
      // R20 [P2-04]: IMMEDIATELY record strong token capability whenever a PUT
      // returns a strong ETag, independently of whether ACK later binds that
      // ETag to the retained cache layout (and invalidate stale "tokenless"!).
      if (parsedPutETag.kind === "strong") {
        this.recordObservedStrongTokenCapability();
      }
      if (this.editGeneration === sentEditGen) {
        this.conflictAttemptsForEditGen = 0;
        this.conflictDetectedInEditGen = false;
        this.deleteConflictDetectedInEditGen = false;
      }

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

      // F05 & R26 [P2-3]: Derive confirmed ACK baselines strictly from
      // authoritative sources (live QueryCache ONLY when provenance-verified
      // and not externally invalidated, else a newer accepted authoritative GET
      // in the current writeEpoch, else `lastConfirmedLayout` / `baseSnapshot`),
      // NEVER promoting speculative non-authoritative display-cache coordinates!
      const liveCacheRaw =
        ctx.queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
      const latestEffective = liveCacheRaw
        ? normalizeOpsCanvasSnapshot(liveCacheRaw)
        : (this.lastConfirmedSnapshotEntry?.snapshot ?? null);
      if (liveCacheRaw) {
        this.reconcileWithRemoteSnapshot(liveCacheRaw);
      }

      const liveCacheIsAuthoritative = Boolean(
        liveCacheRaw &&
        !this.detachedProvenanceInvalidatedByExternalWrite &&
        resolveSnapshotBoundProvenance(
          ctx.queryClient,
          this.tenantId,
          liveCacheRaw,
        ) !== null,
      );
      const authoritativeRemoteLayout = liveCacheIsAuthoritative
        ? (latestEffective?.layout ?? null)
        : this.lastAcceptedAuthoritativeEntry &&
            this.lastAcceptedAuthoritativeEntry.fetchEpoch >
              acceptedAuthEpochAtPutStart &&
            this.lastAcceptedAuthoritativeEntry.writeEpoch === this.writeEpoch
          ? (this.lastAcceptedAuthoritativeEntry.snapshot.layout ?? null)
          : (this.lastConfirmedLayout ?? baseSnapshot.layout ?? null);

      const reconciledLayout = this.mergeConfirmedPutLayout(
        baseSnapshot.layout,
        authoritativeRemoteLayout,
        serverLayout,
        sentUnroundedViewport,
        sentCreatedGroupIds,
        sentDeletedGroupIds,
      );

      // R19/R20 [P2-1, P2-04, P2-5 & P2-06]:
      // 1. Bind PUT 200 ETag STRICTLY when reconciledLayout matches serverLayout
      //    AND parsedPutETag is a valid strong 64-hex validator.
      // 2. If reconciledLayout retained newer remote state (e.g. newer group
      //    color from a concurrent GET) and matches latestEffective.layout
      //    whose Query already holds a valid strong ETag_2, RETAIN ETag_2!
      // 3. Otherwise (hybrid merge, weak ETag, or tokenized server omitting
      //    ETag), set provenance to unknown (`null`) so the next write runs a
      //    guarded authoritative refresh!
      const prevCacheTokenState = liveCacheRaw
        ? readQuerySnapshotTokenProvenance(ctx.queryClient, this.tenantId)
        : null;
      const cacheMatchesServerLayout = layoutsMatchCommittedServerLayout(
        reconciledLayout,
        serverLayout,
      );
      const latestLayout = authoritativeRemoteLayout;
      const reconciledMatchesNewerCacheLayout =
        Boolean(latestLayout) &&
        layoutsMatchCommittedServerLayout(reconciledLayout, latestLayout);
      const wasTokenized = isTenantEverTokenized(
        ctx.queryClient,
        this.tenantId,
      );
      // R22 [P2-3]: Preserve provenance invalidation across delayed ACK
      // settlement whenever an external non-authoritative cache write
      // invalidated live or detached provenance while this PUT was in flight
      // (while preserving legitimate internal optimistic cache patches like
      // R6-06 zone hide!).
      const prevDetachedInvalidated =
        this.detachedProvenanceInvalidatedByExternalWrite ||
        (liveCacheRaw !== undefined
          ? prevCacheTokenState?.provenance === null
          : this.lastConfirmedSnapshotEntry !== null &&
            this.lastConfirmedSnapshotEntry.provenance === null);
      const canBindAckProvenanceToRetainedSnapshot = !prevDetachedInvalidated;

      let ackProvenance: CachedSnapshotTokenProvenance | null = null;
      if (
        canBindAckProvenanceToRetainedSnapshot &&
        cacheMatchesServerLayout &&
        parsedPutETag.kind === "strong"
      ) {
        ackProvenance = { kind: "tokenized", token: parsedPutETag.token };
      } else if (
        canBindAckProvenanceToRetainedSnapshot &&
        reconciledMatchesNewerCacheLayout &&
        prevCacheTokenState?.provenance?.kind === "tokenized"
      ) {
        ackProvenance = prevCacheTokenState.provenance;
      } else if (
        canBindAckProvenanceToRetainedSnapshot &&
        parsedPutETag.kind === "absent" &&
        !wasTokenized &&
        this.cachedTokenProvenance?.kind === "tokenless"
      ) {
        ackProvenance = { kind: "tokenless" };
      }

      this.advanceWriteEpoch(reconciledLayout);
      this.cachedTokenProvenance = ackProvenance;
      this.lastAcceptedConcurrencyToken =
        ackProvenance?.kind === "tokenized" ? ackProvenance.token : null;

      // R6-06 & R7-06: Advance held optimistic lifecycle frames whenever an
      // intervening geometry PUT confirms a newer frame for a still-live zone!
      if (this.optimisticLifecycleHiddenZones.size > 0) {
        for (const group of reconciledLayout.groups ?? []) {
          const held = this.optimisticLifecycleHiddenZones.get(group.id);
          if (held && !held.authoritativelyDeleted) {
            held.frame = { kind: "present", value: group };
          }
        }
      }

      if (liveCacheRaw) {
        const nextCached = this.setCacheInternally(
          ctx.queryClient,
          (current) => {
            if (!current) return current;
            const norm = normalizeOpsCanvasSnapshot(current);
            return { ...norm, layout: reconciledLayout };
          },
        );
        if (nextCached) {
          recordQuerySnapshotTokenProvenance(
            ctx.queryClient,
            this.tenantId,
            nextCached,
            ackProvenance,
          );
        }
      }

      const representedNodeIds = new Set<string>(
        Object.keys(prepared.payload.nodes ?? {}),
      );
      this.ackDeltasAndAdvanceBaselines(flushedOpId, reconciledLayout, {
        payloadGroupById,
        payloadLens: normalizeLens(prepared.payload.viewMode),
        payloadNodes: prepared.payload.nodes ?? {},
        payloadViewport: sentUnroundedViewport,
        representedNodeIds,
        sentCreatedGroupIds,
        sentDeletedGroupIds,
        sentGroupMemberAdditions,
        sentGroupMemberRemovals,
      });
      // R22/R25 [P2-7 & F5]: Unconditionally clear redundant `pendingPut`
      // whenever zero unconfirmed local deltas survive after ACK settlement
      // (whether aborted on override OR retired by authoritative GET while in
      // flight!), preventing empty follow-up full-layout PUTs!
      if (
        !this.hasUnconfirmedLayoutDeltas() &&
        !this.pendingPutFromConflictRebase
      ) {
        this.pendingPut = false;
      }

      if (
        this.pendingPut ||
        this.hasPendingResync() ||
        this.hasUnconfirmedLayoutDeltas() ||
        this.hasAnyActiveMembershipTransition()
      ) {
        this.lastConfirmedSnapshotEntry = {
          provenance: ackProvenance,
          snapshot: {
            ...(latestEffective ?? baseSnapshot),
            layout: reconciledLayout,
          },
        };
      }

      // R21/R22 [P2-5]: Deliver any unreported conflict (from visibility GET
      // deletion, obsolete unrepresented ops, or same-field reversal on queued
      // delete) ONLY when a non-null handler exists; otherwise keep latched!
      this.deliverUnreportedConflictIfPossible(ctx.onError);

      this.notify();
    } catch (err: unknown) {
      this.settlingPut = true;
      this.putInFlight = false;
      this.inFlightOpId = 0;
      // R23 [F1]: Evaluate overridden queued deletions BEFORE clearing
      // in-flight trackers on ALL failure paths (409, 4xx, 5xx, lost response)!
      this.abortOverriddenQueuedDeletes(flushedOpId);
      this.clearInFlightTrackers();
      // R19 [P3-2]: Bind each in-flight PUT strictly to its originating
      // `sentEditGen`. A 409 on an OLD edit generation NEVER charges an attempt
      // against a newer edit generation; the SAME edit generation is strictly
      // capped at 5 total PUT attempts (1 initial + 4 retries).
      if (isOpsCanvasLayoutConflictError(err)) {
        if (this.editGeneration !== sentEditGen) {
          this.conflictAttemptsForEditGen = 0;
          this.activePutRequiresPostWriteRefresh = false;
          this.lastAcceptedConcurrencyToken = null;
          this.cachedTokenProvenance = null;
          this.markForceRebaseResync();
          const hasSurvivingDeltas = this.hasUnconfirmedLayoutDeltas();
          this.pendingPut = hasSurvivingDeltas;
          this.pendingPutFromConflictRebase = hasSurvivingDeltas;
          return;
        }
        this.conflictAttemptsForEditGen += 1;
        if (
          this.conflictAttemptsForEditGen < MAX_TOTAL_LAYOUT_CONFLICT_ATTEMPTS
        ) {
          this.activePutRequiresPostWriteRefresh = false;
          this.lastAcceptedConcurrencyToken = null;
          this.cachedTokenProvenance = null;
          this.markForceRebaseResync();
          const hasSurvivingDeltas = this.hasUnconfirmedLayoutDeltas();
          this.pendingPut = hasSurvivingDeltas;
          this.pendingPutFromConflictRebase = hasSurvivingDeltas;
          return;
        }
        // Exhausted 5 total PUT attempts for this edit generation -> clear
        // rejected deltas, report exact OPS_CANVAS_LAYOUT_CONFLICT, and exit
        // through unified `finally` cleanup (R25 [F7])!
        this.activePutRequiresPostWriteRefresh = false;
        this.clearLocalLayoutDeltas();
        this.unreportedConflictError = extractSyncError(err);
        this.deliverUnreportedConflictIfPossible(ctx.onError);
        return;
      }
      // R19/R20/R21/R22/R23/R29: Terminal non-retryable server rejections
      // (400/412/413/422) prune deltas `<= flushedOpId` and dependent deltas,
      // reconcile surviving queued deltas against latest authoritative/committed
      // layout, and deliver both the rejection and any latched conflict!
      if (isTerminalLayoutRejectionError(err)) {
        const pruneResult = this.pruneLocalLayoutDeltasUpTo(
          flushedOpId,
          sentCreatedGroupIds,
        );
        this.reconcileSurvivingQueuedDeltasAfterPutClear(
          acceptedAuthEpochAtPutStart,
          writeEpochAtPutStart,
        );
        this.dispatchErrorToRecipient(extractSyncError(err), ctx.onError);
        if (pruneResult.rejectedDependentGroupIds.size > 0) {
          this.unreportedConflictError = { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
        }
        this.deliverUnreportedConflictIfPossible(ctx.onError);
        if (this.hasUnconfirmedLayoutDeltas()) {
          this.pendingPut = true;
          this.pendingPutFromConflictRebase = false;
          this.conflictAttemptsForEditGen = 0;
          this.notify();
          return;
        }
        this.activePutRequiresPostWriteRefresh = false;
        this.clearLocalLayoutDeltas();
        return;
      }
      this.conflictAttemptsForEditGen = 0;
      // R25 [F4]: When an uncertain creation fails (e.g. 504) while a queued
      // deletion for that group survives, require an authoritative GET resync
      // before any follow-up PUT so confirmed absence retires the tombstone.
      for (const createdGroupId of sentCreatedGroupIds) {
        if (this.groupDeleted.has(createdGroupId)) {
          this.markForceRebaseResync();
          break;
        }
      }
      this.reconcileSurvivingQueuedDeltasAfterPutClear(
        acceptedAuthEpochAtPutStart,
        writeEpochAtPutStart,
        putMaterialization,
      );
      if (
        !this.hasUnconfirmedLayoutDeltas() &&
        !this.pendingPutFromConflictRebase
      ) {
        this.pendingPut = false;
      }
      this.notify();
      this.dispatchErrorToRecipient(extractSyncError(err), ctx.onError);
      this.deliverUnreportedConflictIfPossible(ctx.onError);
    } finally {
      this.settlingPut = false;
      this.putInFlight = false;
      this.inFlightOpId = 0;
      this.clearInFlightTrackers();

      // R17 [P2-03]: Arm post-write refresh gate strictly AFTER PUT settlement
      // (requiring fetchEpoch >= fetchSeq + 1) so no visibility/unrelated GET
      // that completed BEFORE PUT ACK can ever satisfy it!
      const needsPostWriteRefresh = this.activePutRequiresPostWriteRefresh;
      this.activePutRequiresPostWriteRefresh = false;
      if (needsPostWriteRefresh) {
        this.armPostWriteRefreshAfterPutSettlement();
      }

      // R18/R25/R26 [P2-05, F7 & P2-5]: Single unified post-PUT exit path AFTER
      // clearing `settlingPut = false` and `putInFlight = false`, releasing any
      // abandoned failed-resync guard and scheduling idle eviction (while
      // preserving warm-Query abandoned-refresh & stashed conflict markers).
      if (this.pendingPut && this.lastPutContext) {
        if (!this.isWriteDispatchBlocked()) {
          void this.drainLayoutPutQueue();
        }
      } else if (this.hasPendingResync() && this.lastPutContext) {
        if (!this.isWriteDispatchBlocked()) {
          void this.drainStandaloneResync(this.lastPutContext);
        }
      } else if (!this.resyncBlockedByFailure) {
        this.finishTerminalWriteExit(this.lastPutContext ?? ctx);
      } else {
        this.notify();
      }
      if (
        this.resyncBlockedByFailure &&
        !this.putInFlight &&
        !this.resyncInFlight &&
        !this.settlingPut &&
        !this.pendingPut &&
        !this.hasUnconfirmedLayoutDeltas() &&
        this.unreportedConflictError !== null &&
        this.errorConsumers.length > 0
      ) {
        this.deliverUnreportedConflictIfPossible(
          (this.lastPutContext ?? ctx).onError,
        );
      }
      if (
        this.resyncBlockedByFailure &&
        this.listeners.size > 0 &&
        this.hasPendingNonLayoutRefresh() &&
        !this.putInFlight &&
        !this.resyncInFlight &&
        !this.hasActiveAuthoritativeFetchCoveringStatusDemand()
      ) {
        this.scheduleBoundedFailedResyncStatusRefresh(
          (this.lastPutContext ?? ctx).queryClient,
        );
      }
      this.releaseAbandonedResyncAndScheduleEvictionIfIdle();
    }
  }

  /**
   * F01, F02, F05, F14: Strict tracker-driven per-field merge on PUT ACK.
   * Only fields that THIS PUT explicitly edited AND that were NOT remotely
   * overridden while in flight adopt `serverLayout`; all untouched or remotely
   * overridden fields (including node `width`/`height`, first remote viewport,
   * remote `900 -> 800` reversions, and restored group members) preserve `cachedLayout`.
   */
  private mergeConfirmedPutLayout(
    baseLayout: OpsCanvasSnapshotResponse["layout"] | undefined,
    cachedLayout: OpsCanvasSnapshotResponse["layout"] | null,
    serverLayout: OpsCanvasSnapshotResponse["layout"],
    sentUnroundedViewport: OpsCanvasViewport,
    sentCreatedGroupIds: ReadonlySet<string>,
    sentDeletedGroupIds: ReadonlySet<string>,
  ): OpsCanvasSnapshotResponse["layout"] {
    // 1. Viewport (F01 + F14)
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

    let nextViewport: OpsCanvasViewport | undefined;
    if (
      this.inFlightViewportTracker &&
      !this.inFlightViewportTracker.remoteOverridden
    ) {
      nextViewport = preciseServerVp ?? cachedVp;
    } else {
      nextViewport = cachedVp ?? preciseServerVp;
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
      if (!cachedG) {
        const createTracker = this.inFlightGroupCreateTrackers.get(id);
        if (createTracker?.remoteDeleted) {
          // R6-02: Server echoed our group creation and then remotely deleted
          // it before HTTP ACK — retire cleanly without resurrecting it!
          continue;
        }
        if (baseG && !sentCreatedGroupIds.has(id) && cachedLayout !== null) {
          continue;
        }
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
      ...serverLayout,
      groups: nextGroups,
      nodes: nextNodes,
      viewMode: nextLens,
      viewport: nextViewport ?? serverLayout.viewport,
    };
  }

  private ackDeltasAndAdvanceBaselines(
    flushedOpId: number,
    reconciledLayout: OpsCanvasSnapshotResponse["layout"],
    ackMeta: {
      readonly payloadGroupById: ReadonlyMap<string, OpsCanvasGroupGeometry>;
      readonly payloadLens: OpsCanvasLens;
      readonly payloadNodes: Readonly<Record<string, OpsCanvasNodeGeometry>>;
      readonly payloadViewport: OpsCanvasViewport;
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
    if (confirmedVp) this.confirmedViewport = confirmedVp;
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
        const canMatchPayloadViewport =
          !this.inFlightViewportTracker &&
          (this.viewportDelta.base.kind === "absent" ||
            sameViewport(
              this.viewportDelta.base.value,
              ackMeta.payloadViewport,
            ));
        this.viewportDelta =
          reconcileSurvivingScalarOnAck(
            this.viewportDelta,
            confirmedVp ?? undefined,
            this.inFlightViewportTracker ?? undefined,
            canMatchPayloadViewport ? ackMeta.payloadViewport : undefined,
            false,
            sameViewport,
            (sent, remote) =>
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

  private resumeSuspendedMemberTransitions(): void {
    for (const state of this.memberTransitions.values()) {
      if (state.suspendedWaitingForSnapshot && !state.running) {
        state.suspendedWaitingForSnapshot = false;
        void this.runMemberTransitionWorker(state);
      }
    }
  }

  private executePromotionOnLiveCache(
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

  private promotePlacement(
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

  private resumeSuspendedFallbackPromotions(): void {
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

  private async runMemberTransitionWorker(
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

const storesByQueryClient = new WeakMap<
  QueryClient,
  Map<string, OpsCanvasTenantSyncStore>
>();

// R11-02 & R11-06: Query-lifetime WeakMap keyed directly on TanStack's `Query`
// object instance. Holds ZERO strong references to tenant IDs or Query objects
// (automatically GC-reclaimed on `gcTime: 0` eviction -> 0/32 leaked tenant IDs)
// AND survives partial `setQueryData` writes that clear TanStack's `isInvalidated`
// flag until a genuine non-aborted authoritative full-GET completes!
const abandonedRefreshQueries = new WeakMap<object, true>();

// R24 [P2-6]: Query-lifetime WeakMap stashing an undelivered conflict across
// zero-delay idle store eviction when a view unmounts before its in-flight PUT
// settles and a replacement view later remounts onto the still-warm Query.
const pendingUndeliveredConflictByQuery = new WeakMap<
  object,
  OpsCanvasActionError
>();

interface QuerySnapshotTokenRecord {
  data: OpsCanvasSnapshotResponse | null;
  everTokenized: boolean;
  provenance: CachedSnapshotTokenProvenance | null;
}

// R18/R19 [P2-03 & P2-4]: Query-lifetime WeakMap binding concurrency token
// provenance directly to TanStack's Query instance + originating cached
// snapshot data, plus a QueryClient-scoped set of tenants that have ever
// observed a strong ETag (preventing silent downgrade to `"tokenless"`).
const querySnapshotTokenRecords = new WeakMap<
  object,
  QuerySnapshotTokenRecord
>();

const tokenizedTenantsByQueryClient = new WeakMap<QueryClient, Set<string>>();

export function markTenantEverTokenized(
  queryClient: QueryClient,
  tenantId: string,
): void {
  let set = tokenizedTenantsByQueryClient.get(queryClient);
  if (!set) {
    set = new Set<string>();
    tokenizedTenantsByQueryClient.set(queryClient, set);
  }
  set.add(tenantId);
}

export function markQueryEverTokenized(
  queryClient: QueryClient,
  tenantId: string,
): void {
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  if (!cachedQuery) return;
  const prev = querySnapshotTokenRecords.get(cachedQuery);
  if (!prev) {
    querySnapshotTokenRecords.set(cachedQuery, {
      data: null,
      everTokenized: true,
      provenance: null,
    });
    return;
  }
  if (prev.provenance?.kind === "tokenless") {
    querySnapshotTokenRecords.set(cachedQuery, {
      data: null,
      everTokenized: true,
      provenance: null,
    });
    return;
  }
  if (!prev.everTokenized) {
    querySnapshotTokenRecords.set(cachedQuery, {
      ...prev,
      everTokenized: true,
    });
  }
}

export function isTenantEverTokenized(
  queryClient: QueryClient,
  tenantId: string,
): boolean {
  return Boolean(tokenizedTenantsByQueryClient.get(queryClient)?.has(tenantId));
}

function bindQuerySnapshotTokenProvenance(
  query: object,
  data: OpsCanvasSnapshotResponse,
  provenance: CachedSnapshotTokenProvenance | null,
): void {
  const prev = querySnapshotTokenRecords.get(query);
  const everTokenized =
    Boolean(prev?.everTokenized) || provenance?.kind === "tokenized";
  querySnapshotTokenRecords.set(query, {
    data,
    everTokenized,
    provenance,
  });
}

function invalidateQuerySnapshotTokenOnExternalWrite(
  query: object,
  data: OpsCanvasSnapshotResponse,
): void {
  const prev = querySnapshotTokenRecords.get(query);
  if (!prev) return;
  if (prev.data === data) return;
  // On a confirmed legacy tokenless server (`!everTokenized` and prior
  // authoritative GET already confirmed `"tokenless"`), partial cache patches
  // keep `"tokenless"` for queue writes while clearing `rec.data` so strict
  // `sourceSnapshot` identity checks still reject unverified snapshots.
  // On any tokenized server (`everTokenized === true`), ANY external write
  // clears provenance to `null` (forcing guarded authoritative refresh).
  if (!prev.everTokenized && prev.provenance?.kind === "tokenless") {
    querySnapshotTokenRecords.set(query, {
      data: null,
      everTokenized: false,
      provenance: { kind: "tokenless" },
    });
    return;
  }
  querySnapshotTokenRecords.set(query, {
    data: null,
    everTokenized: prev.everTokenized,
    provenance: null,
  });
}

export function recordQuerySnapshotTokenProvenance(
  queryClient: QueryClient,
  tenantId: string,
  data: OpsCanvasSnapshotResponse,
  provenance: CachedSnapshotTokenProvenance | null,
): void {
  if (provenance?.kind === "tokenized") {
    markTenantEverTokenized(queryClient, tenantId);
  }
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  if (!cachedQuery) return;
  bindQuerySnapshotTokenProvenance(cachedQuery, data, provenance);
}

export function readQuerySnapshotTokenProvenance(
  queryClient: QueryClient,
  tenantId: string,
): {
  readonly everTokenized: boolean;
  readonly provenance: CachedSnapshotTokenProvenance | null;
} {
  const clientTokenized = isTenantEverTokenized(queryClient, tenantId);
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  if (!cachedQuery) {
    return { everTokenized: clientTokenized, provenance: null };
  }
  const rec = querySnapshotTokenRecords.get(cachedQuery);
  if (!rec) {
    return { everTokenized: clientTokenized, provenance: null };
  }
  const everTokenized = clientTokenized || rec.everTokenized;
  const liveData = cachedQuery.state.data as
    | OpsCanvasSnapshotResponse
    | undefined;
  if (liveData && rec.data === liveData && rec.provenance) {
    if (everTokenized && rec.provenance.kind === "tokenless") {
      return { everTokenized: true, provenance: null };
    }
    return { everTokenized, provenance: rec.provenance };
  }
  if (!everTokenized && rec.provenance?.kind === "tokenless") {
    return { everTokenized: false, provenance: rec.provenance };
  }
  return { everTokenized, provenance: null };
}

export function resolveSnapshotBoundProvenance(
  queryClient: QueryClient,
  tenantId: string,
  sourceSnapshot: OpsCanvasSnapshotResponse,
): CachedSnapshotTokenProvenance | null {
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  if (!cachedQuery) return null;
  const liveData = cachedQuery.state.data as
    | OpsCanvasSnapshotResponse
    | undefined;
  // R20 [P2-05]: STRICTLY enforce live cache identity (`cachedQuery.state.data === sourceSnapshot`)
  // so stale original references after store eviction + external setQueryData(B)
  // NEVER resolve (neither to a stale token nor to unconditional "tokenless")!
  if (!liveData || liveData !== sourceSnapshot) {
    return null;
  }
  const rec = querySnapshotTokenRecords.get(cachedQuery);
  if (!rec || rec.data !== sourceSnapshot || !rec.provenance) {
    return null;
  }
  if (
    rec.provenance.kind === "tokenless" &&
    (rec.everTokenized || isTenantEverTokenized(queryClient, tenantId))
  ) {
    return null;
  }
  return rec.provenance;
}

export function resolveSnapshotBoundConcurrencyToken(
  queryClient: QueryClient,
  tenantId: string,
  sourceSnapshot: OpsCanvasSnapshotResponse,
): string | null {
  const prov = resolveSnapshotBoundProvenance(
    queryClient,
    tenantId,
    sourceSnapshot,
  );
  return prov?.kind === "tokenized" ? prov.token : null;
}

export function markQueryAbandonedRefresh(
  queryClient: QueryClient,
  tenantId: string,
): void {
  const key = opsCanvasSnapshotQueryKey(tenantId);
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: key });
  if (!cachedQuery || cachedQuery.state.data === undefined) {
    return;
  }
  abandonedRefreshQueries.set(cachedQuery, true);
  void queryClient.invalidateQueries({
    exact: true,
    queryKey: key,
    refetchType: "none",
  });
}

export function hasQueryAbandonedRefresh(
  queryClient: QueryClient,
  tenantId: string,
): boolean {
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  return Boolean(cachedQuery && abandonedRefreshQueries.has(cachedQuery));
}

export function clearQueryAbandonedRefresh(
  queryClient: QueryClient,
  tenantId: string,
): void {
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: opsCanvasSnapshotQueryKey(tenantId) });
  if (cachedQuery) {
    abandonedRefreshQueries.delete(cachedQuery);
  }
}

/**
 * R8-07: Non-creating lookup for late mutation callbacks / error rollbacks.
 * Returns `undefined` if no store currently exists for `(queryClient, tenantId)`
 * without allocating a store or attaching a `QueryCache` listener.
 */
export function peekOpsCanvasTenantSyncStore(
  queryClient: QueryClient,
  tenantId: string,
): OpsCanvasTenantSyncStore | undefined {
  return storesByQueryClient.get(queryClient)?.get(tenantId);
}

/**
 * R24 [P2-3]: Store-aware atomic ACK commit for public `useSaveOpsCanvasLayout`.
 * Executes `setQueryData` inside the subscribed store's internal write guard
 * (when a store exists, without allocating one when absent) so consecutive valid
 * saves never self-trigger external-write provenance invalidation, while still
 * keeping provenance `null` after genuine external/topological replacement (`F5`).
 */
export function commitPublicSaveOpsCanvasLayoutAck(
  queryClient: QueryClient,
  tenantId: string,
  params: {
    readonly baseSnapshot: OpsCanvasSnapshotResponse | undefined;
    readonly layout: OpsCanvasLayout;
    readonly parsedETag: ParsedOpsCanvasETag;
  },
): void {
  const store = peekOpsCanvasTenantSyncStore(queryClient, tenantId);
  const queryKey = opsCanvasSnapshotQueryKey(tenantId);
  const prevCacheBeforeWrite =
    queryClient.getQueryData<OpsCanvasSnapshotResponse>(queryKey);
  if (!prevCacheBeforeWrite) {
    return;
  }
  const normalizedPrev = normalizeOpsCanvasSnapshot(prevCacheBeforeWrite);
  const normalizedBase = params.baseSnapshot
    ? normalizeOpsCanvasSnapshot(params.baseSnapshot)
    : undefined;
  // R25 [F1]: Inspect the live Query snapshot BEFORE any cache write. If the
  // cached layout already moved on (e.g. external replacement after eviction),
  // skip `setCacheInternally` / `setQueryData` completely so neither the
  // snapshot nor its provenance is touched!
  if (
    normalizedBase &&
    prevCacheBeforeWrite !== params.baseSnapshot &&
    !areCanvasLayoutsEqual(normalizedBase.layout, normalizedPrev.layout)
  ) {
    return;
  }

  const prevQueryState = readQuerySnapshotTokenProvenance(
    queryClient,
    tenantId,
  );
  const prevExactBoundProvenance = resolveSnapshotBoundProvenance(
    queryClient,
    tenantId,
    prevCacheBeforeWrite,
  );
  const prevStoreExternallyInvalidated = Boolean(
    store?.isProvenanceInvalidatedByExternalWrite(),
  );
  const cacheTopologyOrIdentityReplaced =
    !prevExactBoundProvenance ||
    prevStoreExternallyInvalidated ||
    Boolean(
      normalizedBase &&
      prevCacheBeforeWrite !== params.baseSnapshot &&
      computeRawCanvasPersistenceSignature(normalizedBase) !==
        computeRawCanvasPersistenceSignature(normalizedPrev),
    );

  const updater = (
    current: OpsCanvasSnapshotResponse | undefined,
  ): OpsCanvasSnapshotResponse | undefined => {
    if (!current) return current;
    return { ...normalizeOpsCanvasSnapshot(current), layout: params.layout };
  };

  const nextCached = store
    ? store.commitPublicHookCacheUpdate(queryClient, updater)
    : queryClient.setQueryData<OpsCanvasSnapshotResponse>(queryKey, updater);

  const canBindAckProvenance = !cacheTopologyOrIdentityReplaced;
  const wasTokenized =
    prevQueryState.everTokenized ||
    isTenantEverTokenized(queryClient, tenantId);
  let ackProvenance: CachedSnapshotTokenProvenance | null = null;
  if (canBindAckProvenance) {
    if (params.parsedETag.kind === "strong") {
      ackProvenance = { kind: "tokenized", token: params.parsedETag.token };
    } else if (
      params.parsedETag.kind === "absent" &&
      !wasTokenized &&
      prevQueryState.provenance?.kind === "tokenless"
    ) {
      ackProvenance = { kind: "tokenless" };
    }
  }

  // R25 [F1]: Bind final Query provenance BEFORE notifying store subscribers
  // so no synchronous subscriber inside `notify()` ever transiently observes
  // `nextCached` paired with the old token!
  if (nextCached) {
    recordQuerySnapshotTokenProvenance(
      queryClient,
      tenantId,
      nextCached,
      ackProvenance,
    );
  }
  if (store) {
    store.applyPublicHookAckState(
      params.layout,
      ackProvenance,
      canBindAckProvenance,
      nextCached,
    );
  }
}

export function registerOpsCanvasErrorConsumer(
  queryClient: QueryClient,
  tenantId: string,
  consumer: OpsCanvasErrorHandler,
): () => void {
  return getOpsCanvasTenantSyncStore(
    queryClient,
    tenantId,
  ).registerErrorConsumer(consumer);
}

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
  if (store) {
    store.cancelPendingEviction();
    return store;
  }
  store = new OpsCanvasTenantSyncStore(queryClient, tenantId, () => {
    const currentMap = storesByQueryClient.get(queryClient);
    if (currentMap && currentMap.get(tenantId) === store) {
      currentMap.delete(tenantId);
      if (currentMap.size === 0) {
        storesByQueryClient.delete(queryClient);
      }
    }
  });
  byTenant.set(tenantId, store);
  return store;
}
