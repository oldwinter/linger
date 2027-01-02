import { safeTitle } from "@/features/agent-tower-lingerx/tower-data-adapter";
import type { Input as TowerAdaptedInput } from "@/features/agent-tower-lingerx/plan";
import type { CalmStatusTone } from "@/features/rooms/calm-status-lingerx/calm-status-model";

import type {
  OpsCanvasConflict,
  OpsCanvasEdge,
  OpsCanvasGroupGeometry,
  OpsCanvasLayoutUpdateRequest,
  OpsCanvasLens,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasNodeKind,
  OpsCanvasNodeStatus,
  OpsCanvasProjectedNode,
  OpsCanvasQueueRule,
  OpsCanvasSnapshotResponse,
  OpsCanvasStageSize,
  OpsCanvasViewMode,
  OpsCanvasViewport,
} from "./ops-canvas-types";
import {
  OPS_CANVAS_DETAIL_HEIGHT,
  OPS_CANVAS_DETAIL_WIDTH,
  clampGroupGeometry,
  clampNodeGeometry,
  clampViewportForApi,
  computeVisibleWorldBounds,
  geometryIntersectsWorldRect,
} from "./ops-canvas-viewport";

export const OPS_CANVAS_MAX_LAYOUT_NODES = 2_000;
export const OPS_CANVAS_MAX_LAYOUT_GROUPS = 200;
export const OPS_CANVAS_MAX_GROUP_MEMBERS = 500;
export const OPS_CANVAS_MAX_LAYOUT_PAYLOAD_BYTES = 500 * 1024;

let operationCounter = 0;

/** Track B1 allows `queue-after` upstream only on completable node kinds. */
export function isCompletableNodeKind(kind: OpsCanvasNodeKind): boolean {
  return kind === "task" || kind === "agent" || kind === "automation";
}

/** Unified attention predicate shared across HUD, cards, mobile outline, and approval drawer. */
export function isNodeNeedingAttention(node: OpsCanvasNode): boolean {
  return (
    node.status === "needs_you" ||
    (node.kind === "approval" && node.status !== "done")
  );
}

export function normalizeLens(
  viewMode: OpsCanvasViewMode | null | undefined,
): OpsCanvasLens {
  if (viewMode === "lanes" || viewMode === "focus") return viewMode;
  return "topology";
}

export function statusToCalmTone(status: OpsCanvasNodeStatus): CalmStatusTone {
  switch (status) {
    case "working":
      return "running";
    case "needs_you":
      return "attention";
    case "waiting":
      return "queued";
    case "done":
      return "success";
    case "error":
      return "error";
    default:
      return "queued";
  }
}

/**
 * Single-pass O(n) Unicode codepoint truncator with zero regexes and strict
 * UTF-16 surrogate-pair safety. Collapses whitespace and strips ASCII/zero-width
 * control characters.
 */
export function truncateCodePoints(
  raw: string | null | undefined,
  maxCodePoints: number,
): string {
  if (typeof raw !== "string" || !raw || maxCodePoints <= 0) return "";
  let out = "";
  let count = 0;
  let pendingSpace = false;

  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0x20 || ch.trim() === "") {
      if (
        count > 0 &&
        cp !== 0xfeff &&
        (cp === 0x20 || (cp >= 0x09 && cp <= 0x0d) || cp > 0x7f)
      ) {
        pendingSpace = true;
      }
      continue;
    }
    if (
      (cp >= 0x7f && cp <= 0x9f) ||
      (cp >= 0xd800 && cp <= 0xdfff) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      cp === 0x200b ||
      cp === 0x200c ||
      cp === 0x2060
    ) {
      continue;
    }
    if (pendingSpace) {
      if (count + 1 >= maxCodePoints) return `${out}\u2026`;
      out += " ";
      count += 1;
      pendingSpace = false;
    }
    if (count >= maxCodePoints) return `${out}\u2026`;
    out += ch;
    count += 1;
  }

  return out;
}

export function sanitizeDetailReason(
  raw: unknown,
  maxCodePoints = 160,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = truncateCodePoints(raw, maxCodePoints);
  return cleaned || undefined;
}

/** Generates an OpenAPI-compliant operationId matching `^[A-Za-z0-9][A-Za-z0-9._:-]*$`. */
export function generateQueueOperationId(): string {
  operationCounter += 1;
  const ts = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 0xfffff)
    .toString(36)
    .padStart(4, "0");
  return `op-${ts}-${operationCounter}-${rand}`;
}

export type LocalCycleCheckResult =
  | { readonly kind: "self" }
  | { readonly kind: "cycle"; readonly path: readonly string[] }
  | null;

/**
 * Local O(V + E) BFS cycle pre-check before submitting `POST /queue-after`.
 * Checks whether `waitForNodeId` is already reachable from `queuedNodeId` along
 * active `queued_after`/`blocks` edges or active (`queued`/`ready`) queue rules.
 */
export function detectLocalCycle(
  edges: readonly OpsCanvasEdge[],
  queueRules: readonly OpsCanvasQueueRule[],
  waitForNodeId: string,
  queuedNodeId: string,
): LocalCycleCheckResult {
  if (!waitForNodeId || !queuedNodeId) return null;
  if (waitForNodeId === queuedNodeId) {
    return { kind: "self" };
  }

  const adjacency = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string) => {
    if (!from || !to) return;
    let neighbors = adjacency.get(from);
    if (!neighbors) {
      neighbors = new Set<string>();
      adjacency.set(from, neighbors);
    }
    neighbors.add(to);
  };

  for (const edge of edges) {
    if (!edge || typeof edge !== "object") continue;
    if (edge.kind === "queued_after" || edge.kind === "blocks") {
      addEdge(edge.fromNodeId, edge.toNodeId);
    }
  }
  for (const rule of queueRules) {
    if (!rule || typeof rule !== "object") continue;
    if (rule.status === "queued" || rule.status === "ready") {
      addEdge(rule.waitForNodeId, rule.queuedNodeId);
    }
  }

  const visited = new Set<string>([queuedNodeId]);
  const parent = new Map<string, string>();
  const queue: string[] = [queuedNodeId];
  let head = 0;

  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    const neighbors = adjacency.get(current);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (next === waitForNodeId) {
        const path: string[] = [waitForNodeId];
        let cursor: string | undefined = current;
        while (cursor !== undefined) {
          path.push(cursor);
          cursor = parent.get(cursor);
        }
        path.reverse();
        path.push(queuedNodeId);
        return { kind: "cycle", path };
      }
      if (!visited.has(next)) {
        visited.add(next);
        parent.set(next, current);
        queue.push(next);
      }
    }
  }

  return null;
}

const TOPOLOGY_COLUMN: Readonly<Record<OpsCanvasNodeKind, number>> = {
  room: 0,
  side_chat: 0,
  agent: 1,
  task: 2,
  approval: 3,
  automation: 3,
};

const LANE_ROW: Readonly<Record<OpsCanvasNodeKind, number>> = {
  approval: 0,
  room: 1,
  side_chat: 1,
  agent: 2,
  task: 2,
  automation: 3,
};

const STATUS_PRIORITY: Readonly<Record<OpsCanvasNodeStatus, number>> = {
  needs_you: 0,
  error: 1,
  working: 2,
  waiting: 3,
  done: 4,
};

function compareNodesForLayout(a: OpsCanvasNode, b: OpsCanvasNode): number {
  const statusDiff =
    (STATUS_PRIORITY[a.status] ?? 3) - (STATUS_PRIORITY[b.status] ?? 3);
  if (statusDiff !== 0) return statusDiff;
  return a.id.localeCompare(b.id);
}

/** Deterministic, overlap-free O(n log n) layout across the 3 Wave A1 lenses. */
export function computeAutoLayout(
  nodes: readonly OpsCanvasNode[],
  edges: readonly OpsCanvasEdge[],
  conflicts: readonly OpsCanvasConflict[],
  lens: OpsCanvasLens,
): Map<string, OpsCanvasNodeGeometry> {
  const result = new Map<string, OpsCanvasNodeGeometry>();
  const sorted = [...nodes].sort(compareNodesForLayout);
  const colStride = OPS_CANVAS_DETAIL_WIDTH + 96;
  const rowStride = OPS_CANVAS_DETAIL_HEIGHT + 84;

  if (lens === "lanes") {
    const laneCounts = new Map<number, number>();
    for (const node of sorted) {
      const row = LANE_ROW[node.kind] ?? 2;
      const col = laneCounts.get(row) ?? 0;
      laneCounts.set(row, col + 1);
      result.set(
        node.id,
        clampNodeGeometry({
          x: col * colStride,
          y: row * (rowStride + 40),
          width: OPS_CANVAS_DETAIL_WIDTH,
          height: OPS_CANVAS_DETAIL_HEIGHT,
        }),
      );
    }
    return result;
  }

  if (lens === "focus") {
    const hotIds = new Set<string>();
    for (const conflict of conflicts) {
      hotIds.add(conflict.nodeA);
      hotIds.add(conflict.nodeB);
    }
    for (const node of sorted) {
      if (node.status === "needs_you" || node.status === "error") {
        hotIds.add(node.id);
      }
    }
    const neighborIds = new Set<string>();
    for (const edge of edges) {
      if (hotIds.has(edge.fromNodeId) && !hotIds.has(edge.toNodeId)) {
        neighborIds.add(edge.toNodeId);
      }
      if (hotIds.has(edge.toNodeId) && !hotIds.has(edge.fromNodeId)) {
        neighborIds.add(edge.fromNodeId);
      }
    }

    const primary: OpsCanvasNode[] = [];
    const secondary: OpsCanvasNode[] = [];
    const calm: OpsCanvasNode[] = [];
    for (const node of sorted) {
      if (hotIds.has(node.id)) primary.push(node);
      else if (neighborIds.has(node.id)) secondary.push(node);
      else calm.push(node);
    }

    const placeBand = (list: readonly OpsCanvasNode[], startY: number) => {
      const cols = Math.max(1, Math.min(4, list.length));
      list.forEach((node, index) => {
        const col = index % cols;
        const row = Math.floor(index / cols);
        result.set(
          node.id,
          clampNodeGeometry({
            x: col * colStride,
            y: startY + row * rowStride,
            width: OPS_CANVAS_DETAIL_WIDTH,
            height: OPS_CANVAS_DETAIL_HEIGHT,
          }),
        );
      });
      return Math.ceil(list.length / Math.max(1, cols));
    };

    let yCursor = 0;
    if (primary.length > 0) {
      const rows = placeBand(primary, yCursor);
      yCursor += rows * rowStride + 64;
    }
    if (secondary.length > 0) {
      const rows = placeBand(secondary, yCursor);
      yCursor += rows * rowStride + 64;
    }
    if (calm.length > 0) {
      placeBand(calm, yCursor);
    }
    return result;
  }

  // Default "topology" lens: left-to-right operational columns.
  const colCounts = new Map<number, number>();
  for (const node of sorted) {
    const col = TOPOLOGY_COLUMN[node.kind] ?? 2;
    const row = colCounts.get(col) ?? 0;
    colCounts.set(col, row + 1);
    result.set(
      node.id,
      clampNodeGeometry({
        x: col * colStride,
        y: row * rowStride,
        width: OPS_CANVAS_DETAIL_WIDTH,
        height: OPS_CANVAS_DETAIL_HEIGHT,
      }),
    );
  }
  return result;
}

/**
 * Safely reads persisted node geometry into a `Map` (never prototype-pollutable)
 * and fills any newly discovered nodes using `computeAutoLayout`.
 */
export function mergeNodeGeometries(
  nodes: readonly OpsCanvasNode[],
  edges: readonly OpsCanvasEdge[],
  conflicts: readonly OpsCanvasConflict[],
  persistedNodes: Record<string, OpsCanvasNodeGeometry> | null | undefined,
  lens: OpsCanvasLens,
): Map<string, OpsCanvasNodeGeometry> {
  const auto = computeAutoLayout(nodes, edges, conflicts, lens);
  const persistedMap = new Map<string, OpsCanvasNodeGeometry>();
  if (persistedNodes && typeof persistedNodes === "object") {
    for (const [key, value] of Object.entries(persistedNodes)) {
      const trimmed = key.trim();
      if (!trimmed || !value || typeof value !== "object") continue;
      persistedMap.set(trimmed, clampNodeGeometry(value));
    }
  }

  const merged = new Map<string, OpsCanvasNodeGeometry>();
  for (const node of nodes) {
    const saved = persistedMap.get(node.id);
    if (saved) {
      merged.set(node.id, saved);
    } else {
      merged.set(
        node.id,
        auto.get(node.id) ??
          clampNodeGeometry({
            x: 0,
            y: 0,
            width: OPS_CANVAS_DETAIL_WIDTH,
            height: OPS_CANVAS_DETAIL_HEIGHT,
          }),
      );
    }
  }
  // De-overlap approval cards that heavily collide with an existing non-approval
  // card (e.g. legacy layouts placing an approval badge directly atop an agent),
  // nudging them into the nearest clear spot to the right without touching clean layouts.
  const rectOverlapArea = (
    a: OpsCanvasNodeGeometry,
    b: OpsCanvasNodeGeometry,
  ) => {
    const ow = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    if (ow <= 0) return 0;
    const oh = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return oh > 0 ? ow * oh : 0;
  };
  for (const node of nodes) {
    if (node.kind !== "approval") continue;
    const g = merged.get(node.id);
    if (!g) continue;
    const gArea = Math.max(1, g.width * g.height);
    let blocker: OpsCanvasNodeGeometry | null = null;
    for (const other of nodes) {
      if (other.id === node.id) continue;
      const og = merged.get(other.id);
      if (!og) continue;
      if (rectOverlapArea(g, og) / gArea > 0.3) {
        blocker = og;
        break;
      }
    }
    if (!blocker) continue;
    let candidate = clampNodeGeometry({
      ...g,
      x: blocker.x + blocker.width + 44,
    });
    for (let step = 0; step < 6; step++) {
      let collides = false;
      for (const other of nodes) {
        if (other.id === node.id) continue;
        const og = merged.get(other.id);
        if (og && rectOverlapArea(candidate, og) > 0) {
          collides = true;
          candidate = clampNodeGeometry({
            ...candidate,
            y: og.y + og.height + 28,
          });
          break;
        }
      }
      if (!collides) break;
    }
    merged.set(node.id, candidate);
  }
  return merged;
}

/** Structural equality check to prevent status-only SSE ticks from replacing geometry references. */
export function areNodeGeometriesEqual(
  a: ReadonlyMap<string, OpsCanvasNodeGeometry>,
  b: ReadonlyMap<string, OpsCanvasNodeGeometry>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [id, geomA] of a.entries()) {
    const geomB = b.get(id);
    if (
      !geomB ||
      geomA.x !== geomB.x ||
      geomA.y !== geomB.y ||
      geomA.width !== geomB.width ||
      geomA.height !== geomB.height
    ) {
      return false;
    }
  }
  return true;
}

/** Structural equality check for group/zone frame arrays during SSE reconciliation. */
export function areGroupGeometriesEqual(
  a: readonly OpsCanvasGroupGeometry[],
  b: readonly OpsCanvasGroupGeometry[],
): boolean {
  if (a === b) return true;
  const safeA = Array.isArray(a)
    ? a.filter((g): g is OpsCanvasGroupGeometry =>
        Boolean(g && typeof g === "object" && typeof g.id === "string"),
      )
    : [];
  const safeB = Array.isArray(b)
    ? b.filter((g): g is OpsCanvasGroupGeometry =>
        Boolean(g && typeof g === "object" && typeof g.id === "string"),
      )
    : [];
  if (safeA.length !== safeB.length) return false;
  for (let i = 0; i < safeA.length; i += 1) {
    const ga = safeA[i]!;
    const gb = safeB[i]!;
    if (
      ga.id !== gb.id ||
      ga.label !== gb.label ||
      ga.color !== gb.color ||
      ga.x !== gb.x ||
      ga.y !== gb.y ||
      ga.width !== gb.width ||
      ga.height !== gb.height
    ) {
      return false;
    }
    const membersA = safeStringArray(ga.nodeIds);
    const membersB = safeStringArray(gb.nodeIds);
    if (membersA.length !== membersB.length) return false;
    for (let j = 0; j < membersA.length; j += 1) {
      if (membersA[j] !== membersB[j]) return false;
    }
  }
  return true;
}

/** Structural equality check for persisted canvas layout payloads (nodes, groups, viewport, viewMode). */
export function areCanvasLayoutsEqual(
  a: OpsCanvasSnapshotResponse["layout"] | undefined,
  b: OpsCanvasSnapshotResponse["layout"] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (normalizeLens(a.viewMode) !== normalizeLens(b.viewMode)) return false;
  const vpA = a.viewport;
  const vpB = b.viewport;
  if (Boolean(vpA) !== Boolean(vpB)) return false;
  if (
    vpA &&
    vpB &&
    (vpA.x !== vpB.x || vpA.y !== vpB.y || vpA.zoom !== vpB.zoom)
  ) {
    return false;
  }
  const nodesA = a.nodes ?? {};
  const nodesB = b.nodes ?? {};
  const keysA = Object.keys(nodesA);
  const keysB = Object.keys(nodesB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(nodesB, key)) return false;
    const ga = nodesA[key];
    const gb = nodesB[key];
    if (!ga || !gb) {
      if (ga !== gb) return false;
      continue;
    }
    if (
      ga.x !== gb.x ||
      ga.y !== gb.y ||
      ga.width !== gb.width ||
      ga.height !== gb.height
    ) {
      return false;
    }
  }
  const groupsA = Array.isArray(a.groups) ? a.groups : [];
  const groupsB = Array.isArray(b.groups) ? b.groups : [];
  return areGroupGeometriesEqual(groupsA, groupsB);
}

/** AABB viewport culling keeping visible nodes plus pinned interactive nodes. */
/** Coerces string or finite numeric IDs safely at snapshot/layout boundaries. */
export function safeIdString(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return "";
}

/** Normalizes an untrusted ID list (rejecting non-arrays like strings, numbers, or objects). */
export function safeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const id = safeIdString(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function cullVisibleNodes<T extends { readonly node: OpsCanvasNode }>(
  items: readonly T[],
  geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>,
  viewport: OpsCanvasViewport,
  stageSize: OpsCanvasStageSize,
  pinnedIds?: ReadonlySet<string>,
  cardSizeResolver?: (nodeId: string) => {
    readonly width: number;
    readonly height: number;
  },
  overscanScreenPx = 160,
): T[] {
  const worldRect = computeVisibleWorldBounds(
    viewport,
    stageSize,
    overscanScreenPx,
  );
  const visible: T[] = [];
  for (const item of items) {
    const nodeId = item.node.id;
    if (pinnedIds?.has(nodeId)) {
      visible.push(item);
      continue;
    }
    const geom = geometries.get(nodeId);
    if (!geom) continue;
    const resolvedSize = cardSizeResolver?.(nodeId);
    const bounds = resolvedSize
      ? {
          height: resolvedSize.height,
          width: resolvedSize.width,
          x: geom.x,
          y: geom.y,
        }
      : geom;
    if (geometryIntersectsWorldRect(bounds, worldRect)) {
      visible.push(item);
    }
  }
  return visible;
}

export interface OpsCanvasProjectionFallbacks {
  readonly untitledByKind: Readonly<Record<OpsCanvasNodeKind, string>>;
  readonly everydaySummaryByStatus: Readonly<
    Record<OpsCanvasNodeStatus, string>
  >;
}

/**
 * Projects raw Track B1 nodes into Everyday (`simple=true`, zero jargon via
 * `safeTitle`) or Engineering (`simple=false`) card display models.
 */
export function projectNodes(
  nodes: readonly OpsCanvasNode[],
  conflicts: readonly OpsCanvasConflict[],
  queueRules: readonly OpsCanvasQueueRule[],
  simple: boolean,
  fallbacks: OpsCanvasProjectionFallbacks,
): OpsCanvasProjectedNode[] {
  const conflictNodeIds = new Set<string>();
  for (const conflict of conflicts) {
    if (!conflict || typeof conflict !== "object") continue;
    conflictNodeIds.add(conflict.nodeA);
    conflictNodeIds.add(conflict.nodeB);
  }

  const activeRuleByQueuedId = new Map<string, OpsCanvasQueueRule>();
  for (const rule of queueRules) {
    if (!rule || typeof rule !== "object") continue;
    if (
      (rule.status === "queued" || rule.status === "ready") &&
      !activeRuleByQueuedId.has(rule.queuedNodeId)
    ) {
      activeRuleByQueuedId.set(rule.queuedNodeId, rule);
    }
  }

  const validNodes = nodes.filter((node): node is OpsCanvasNode =>
    Boolean(node && typeof node === "object" && typeof node.id === "string"),
  );

  const titleById = new Map<string, string>();
  for (const node of validNodes) {
    const fallbackTitle =
      fallbacks.untitledByKind[node.kind] ?? fallbacks.untitledByKind.task;
    const clean = safeTitle(node.title || "", fallbackTitle, simple);
    titleById.set(node.id, truncateCodePoints(clean, 56) || fallbackTitle);
  }

  return validNodes.map((node) => {
    const fallbackTitle =
      fallbacks.untitledByKind[node.kind] ?? fallbacks.untitledByKind.task;
    const title = titleById.get(node.id) ?? fallbackTitle;
    const rawSummary = truncateCodePoints(node.summary, 110);
    const everydayFallback =
      fallbacks.everydaySummaryByStatus[node.status] ??
      fallbacks.everydaySummaryByStatus.waiting;
    const summary = simple
      ? safeTitle(rawSummary, everydayFallback, true)
      : rawSummary || everydayFallback;
    const activeQueueRule = activeRuleByQueuedId.get(node.id) ?? null;
    const queuedBehindTitle = activeQueueRule
      ? (titleById.get(activeQueueRule.waitForNodeId) ??
        truncateCodePoints(activeQueueRule.waitForNodeId, 32))
      : null;

    return {
      node,
      title,
      summary,
      completable: isCompletableNodeKind(node.kind),
      runBadgeId:
        !simple && node.runId ? truncateCodePoints(node.runId, 16) : null,
      blockedByCount: Array.isArray(node.blockedBy) ? node.blockedBy.length : 0,
      triggerCount: Array.isArray(node.triggers) ? node.triggers.length : 0,
      activeQueueRule,
      queuedBehindTitle,
      hasConflict: conflictNodeIds.has(node.id),
    };
  });
}

export type PreparedLayoutResult =
  | {
      readonly ok: true;
      readonly payload: OpsCanvasLayoutUpdateRequest;
      readonly bytes: number;
    }
  | {
      readonly ok: false;
      readonly reason: "payload_too_large" | "limit_exceeded";
    };

/**
 * Deduplicates `nodes` by trimmed ID into a null-prototype object, enforces
 * Track B1 hard limits (<= 2000 nodes, <= 200 groups, <= 500 members/group),
 * clamps coordinates/dimensions/zoom, and checks `< 500 KiB` UTF-8 size.
 */
export function prepareLayoutUpdatePayload(
  geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>,
  groups: readonly OpsCanvasGroupGeometry[],
  viewport: OpsCanvasViewport,
  lens: OpsCanvasLens,
): PreparedLayoutResult {
  if (
    geometries.size > OPS_CANVAS_MAX_LAYOUT_NODES ||
    groups.length > OPS_CANVAS_MAX_LAYOUT_GROUPS
  ) {
    return { ok: false, reason: "limit_exceeded" };
  }

  const dedupedNodes = Object.create(null) as Record<
    string,
    OpsCanvasNodeGeometry
  >;
  let nodeCount = 0;
  for (const [rawId, geom] of geometries.entries()) {
    const id = rawId.trim();
    if (!id) continue;
    if (Object.hasOwn(dedupedNodes, id)) continue;
    if (nodeCount >= OPS_CANVAS_MAX_LAYOUT_NODES) {
      return { ok: false, reason: "limit_exceeded" };
    }
    dedupedNodes[id] = clampNodeGeometry(geom);
    nodeCount += 1;
  }

  const normalizedGroups: OpsCanvasGroupGeometry[] = [];
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const trimmedMembers = safeStringArray(group.nodeIds);
    if (trimmedMembers.length > OPS_CANVAS_MAX_GROUP_MEMBERS) {
      return { ok: false, reason: "limit_exceeded" };
    }
    const safeGroupId = safeIdString(group.id);
    const safeLabel = typeof group.label === "string" ? group.label : "";
    const clamped = clampGroupGeometry({
      ...group,
      id: truncateCodePoints(safeGroupId, 128) || "grp",
      label: truncateCodePoints(safeLabel, 200) || "Group",
      nodeIds: trimmedMembers,
    });
    normalizedGroups.push(clamped);
  }

  const payload: OpsCanvasLayoutUpdateRequest = {
    version: 1,
    viewMode: lens,
    nodes: dedupedNodes,
    groups: normalizedGroups,
    viewport: clampViewportForApi(viewport),
  };

  const serialized = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(serialized).byteLength;
  if (bytes >= OPS_CANVAS_MAX_LAYOUT_PAYLOAD_BYTES) {
    return { ok: false, reason: "payload_too_large" };
  }

  return { ok: true, payload, bytes };
}

function mapTowerStateToCanvasStatus(state: string): OpsCanvasNodeStatus {
  switch (state) {
    case "needs_you":
      return "needs_you";
    case "error":
      return "error";
    case "working":
    case "conference":
    case "look_around":
      return "working";
    case "done":
      return "done";
    default:
      return "waiting";
  }
}

/**
 * Read-only legacy fallback snapshot built strictly from `tower-data-adapter`'s
 * `adapt(...)` output when Track B1 endpoints return 404/501/503.
 */
export function buildLegacyFallbackSnapshot(
  adapted: TowerAdaptedInput,
  nowIso = new Date().toISOString(),
): OpsCanvasSnapshotResponse {
  const nodes: OpsCanvasNode[] = [];
  const edges: OpsCanvasEdge[] = [];
  const seenNodeIds = new Set<string>();

  const pushNode = (node: OpsCanvasNode) => {
    if (seenNodeIds.has(node.id)) return;
    seenNodeIds.add(node.id);
    nodes.push(node);
  };

  for (const room of adapted.rooms) {
    pushNode({
      id: `room:${room.id}`,
      kind: "room",
      title: room.title,
      status: mapTowerStateToCanvasStatus(room.state),
      summary: "",
      roomId: room.id,
      blockedBy: [],
      triggers: [],
      updatedAt: nowIso,
    });
  }

  const signalByActor = new Map<string, TowerAdaptedInput["signals"][number]>();
  for (const signal of adapted.signals) {
    const existing = signalByActor.get(signal.actor);
    if (
      !existing ||
      STATUS_PRIORITY[mapTowerStateToCanvasStatus(signal.state)] <
        STATUS_PRIORITY[mapTowerStateToCanvasStatus(existing.state)]
    ) {
      signalByActor.set(signal.actor, signal);
    }
  }

  for (const person of adapted.people) {
    const signal = signalByActor.get(person.id);
    const status = signal
      ? mapTowerStateToCanvasStatus(signal.state)
      : "waiting";
    const agentNodeId = `agent:${person.id}`;
    pushNode({
      id: agentNodeId,
      kind: "agent",
      title: person.name,
      status,
      summary: "",
      agentId: person.id,
      roomId: signal?.room ?? person.direct,
      taskId: signal?.work,
      approvalId: signal?.decision,
      blockedBy: signal?.decision ? [`approval:${signal.decision}`] : [],
      triggers: [],
      updatedAt: nowIso,
    });

    if (signal?.room && seenNodeIds.has(`room:${signal.room}`)) {
      edges.push({
        id: `edge:contains:room:${signal.room}->${agentNodeId}`,
        fromNodeId: `room:${signal.room}`,
        toNodeId: agentNodeId,
        kind: "contains",
      });
    }

    if (signal?.decision) {
      const approvalNodeId = `approval:${signal.decision}`;
      pushNode({
        id: approvalNodeId,
        kind: "approval",
        title: person.name,
        status: "needs_you",
        summary: "",
        approvalId: signal.decision,
        agentId: person.id,
        roomId: signal.room,
        taskId: signal.work,
        blockedBy: [],
        triggers: [],
        updatedAt: nowIso,
      });
      edges.push({
        id: `edge:approval_for:${approvalNodeId}->${agentNodeId}`,
        fromNodeId: approvalNodeId,
        toNodeId: agentNodeId,
        kind: "approval_for",
      });
    }
  }

  return {
    generatedAt: nowIso,
    revision: `legacy-fallback-${nodes.length}`,
    nodes,
    edges,
    conflicts: [],
    queueRules: [],
    layout: {
      version: 1,
      viewMode: "topology",
      nodes: {},
      groups: [],
      updatedAt: nowIso,
    },
  };
}
