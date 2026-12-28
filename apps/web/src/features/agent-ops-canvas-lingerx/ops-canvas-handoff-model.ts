import type { Message } from "@/i18n/messages";

import { isCompletableNodeKind } from "./ops-canvas-model";
import { safeIdString } from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasActionError,
  OpsCanvasConflictReasonKind,
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffRunStatus,
  OpsCanvasHandoffSource,
  OpsCanvasHandoffTarget,
  OpsCanvasHandoffWire,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasNodeKind,
} from "./ops-canvas-types";

export type OpsCanvasTranslator = (
  message: Message,
  values?: Record<string, number | string>,
) => string;

export const OPS_CANVAS_HANDOFF_PROMPT_MIN = 1;
export const OPS_CANVAS_HANDOFF_PROMPT_MAX = 2_000;
export const OPS_CANVAS_HANDOFF_MAX_HOPS_MIN = 1;
export const OPS_CANVAS_HANDOFF_MAX_HOPS_MAX = 5;
export const OPS_CANVAS_HANDOFF_DEFAULT_MAX_HOPS = 5;

export type WireDropPairClassification =
  | "handoff_only"
  | "handoff_or_queue"
  | "queue_only"
  | "unsupported";

export type HandoffWireVisualState =
  | "awaiting_approval"
  | "blocked"
  | "failed"
  | "active"
  | "dispatched"
  | "paused";

export type LocalHandoffCycleResult =
  | { readonly kind: "self"; readonly path: readonly string[] }
  | { readonly kind: "cycle"; readonly path: readonly string[] }
  | null;

export interface HandoffWireCurveGeometry {
  readonly wireId: string;
  readonly d: string;
  readonly midX: number;
  readonly midY: number;
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  readonly p1x: number;
  readonly p1y: number;
  readonly p2x: number;
  readonly p2y: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export interface PendingHandoffMatch {
  readonly wire: OpsCanvasHandoffWire;
  readonly run: OpsCanvasHandoffRunReceipt;
}

export interface HandoffPromptValidationResult {
  readonly ok: boolean;
  readonly trimmed: string;
  readonly codePoints: number;
  readonly error?: "empty" | "too_long";
}

let handoffOpSeq = 0;

function stripNodePrefix(nodeId: unknown, prefix: string): string {
  const trimmed = safeIdString(nodeId);
  if (trimmed.startsWith(prefix)) {
    return trimmed.slice(prefix.length).trim();
  }
  return trimmed;
}

/** Converts a canvas node to an unprefixed Track B2 handoff source, or null if unsupported. */
export function nodeToHandoffSource(
  node: OpsCanvasNode,
): OpsCanvasHandoffSource | null {
  switch (node.kind) {
    case "room": {
      const id = safeIdString(node.roomId) || stripNodePrefix(node.id, "room:");
      return id ? { id, kind: "room" } : null;
    }
    case "side_chat": {
      const id =
        safeIdString(node.roomId) || stripNodePrefix(node.id, "side_chat:");
      return id ? { id, kind: "room" } : null;
    }
    case "agent": {
      const id =
        safeIdString(node.agentId) || stripNodePrefix(node.id, "agent:");
      return id ? { id, kind: "agent" } : null;
    }
    case "task": {
      const id = safeIdString(node.taskId) || stripNodePrefix(node.id, "task:");
      return id ? { id, kind: "task" } : null;
    }
    default:
      return null;
  }
}

/** Converts a canvas node to an unprefixed Track B2 handoff target, or null if unsupported. */
export function nodeToHandoffTarget(
  node: OpsCanvasNode,
): OpsCanvasHandoffTarget | null {
  switch (node.kind) {
    case "room": {
      const id = safeIdString(node.roomId) || stripNodePrefix(node.id, "room:");
      return id ? { id, kind: "room" } : null;
    }
    case "side_chat": {
      const id =
        safeIdString(node.roomId) || stripNodePrefix(node.id, "side_chat:");
      return id ? { id, kind: "room" } : null;
    }
    case "agent": {
      const id =
        safeIdString(node.agentId) || stripNodePrefix(node.id, "agent:");
      return id ? { id, kind: "agent" } : null;
    }
    default:
      return null;
  }
}

const VALID_HANDOFF_SOURCE_KINDS = new Set<OpsCanvasHandoffSource["kind"]>([
  "room",
  "agent",
  "task",
]);
const VALID_HANDOFF_TARGET_KINDS = new Set<OpsCanvasHandoffTarget["kind"]>([
  "room",
  "agent",
]);

/**
 * Validates and normalizes a single Track B2 handoff wire entry at the snapshot/query
 * boundary. Drops wires missing valid non-empty string `wireId`, `source.id`, or
 * `target.id` (or unknown endpoint kinds) and coerces nullable `handoffPromptTemplate`
 * to `""` so neither desktop nor mobile views ever crash on malformed payloads.
 */
export function normalizeHandoffWire(
  raw: unknown,
): OpsCanvasHandoffWire | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<OpsCanvasHandoffWire>;
  if (typeof item.wireId !== "string" || !item.wireId.trim()) {
    return null;
  }
  const source = item.source as
    | { readonly kind?: unknown; readonly id?: unknown }
    | null
    | undefined;
  if (
    !source ||
    typeof source !== "object" ||
    typeof source.id !== "string" ||
    !source.id.trim() ||
    typeof source.kind !== "string" ||
    !VALID_HANDOFF_SOURCE_KINDS.has(
      source.kind as OpsCanvasHandoffSource["kind"],
    )
  ) {
    return null;
  }
  const target = item.target as
    | { readonly kind?: unknown; readonly id?: unknown }
    | null
    | undefined;
  if (
    !target ||
    typeof target !== "object" ||
    typeof target.id !== "string" ||
    !target.id.trim() ||
    typeof target.kind !== "string" ||
    !VALID_HANDOFF_TARGET_KINDS.has(
      target.kind as OpsCanvasHandoffTarget["kind"],
    )
  ) {
    return null;
  }
  const pendingRuns = Array.isArray(item.pendingRuns)
    ? item.pendingRuns.filter((run): run is OpsCanvasHandoffRunReceipt =>
        Boolean(
          run && typeof run === "object" && typeof run.operationId === "string",
        ),
      )
    : [];
  const lastRunReceipt =
    item.lastRunReceipt && typeof item.lastRunReceipt === "object"
      ? item.lastRunReceipt
      : null;

  return {
    ...item,
    createdAt: typeof item.createdAt === "string" ? item.createdAt : "",
    enabled: item.enabled !== false,
    handoffPromptTemplate:
      typeof item.handoffPromptTemplate === "string"
        ? item.handoffPromptTemplate
        : "",
    lastRunReceipt,
    maxHops: clampMaxHops(
      typeof item.maxHops === "number"
        ? item.maxHops
        : OPS_CANVAS_HANDOFF_DEFAULT_MAX_HOPS,
    ),
    pendingRuns,
    requireOwnerApproval: Boolean(item.requireOwnerApproval),
    source: {
      id: source.id.trim(),
      kind: source.kind as OpsCanvasHandoffSource["kind"],
    },
    target: {
      id: target.id.trim(),
      kind: target.kind as OpsCanvasHandoffTarget["kind"],
    },
    trigger:
      item.trigger === "on_complete" || item.trigger === "on_approval"
        ? item.trigger
        : "on_complete",
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : "",
    wireId: item.wireId.trim(),
  };
}

/** Filters and normalizes an arbitrary handoffWires array from snapshot or cache. */
export function safeValidHandoffWires(raw: unknown): OpsCanvasHandoffWire[] {
  if (!Array.isArray(raw)) return [];
  const out: OpsCanvasHandoffWire[] = [];
  for (const item of raw) {
    const normalized = normalizeHandoffWire(item);
    if (normalized) {
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Resolves a Track B2 wire endpoint (`{ kind, id }`) back to a live canvas node ID.
 * For `kind === "room"`, checks `room:<id>`, then `side_chat:<id>`, then falls back
 * to matching `node.roomId === id` so Side Chat endpoints render accurately.
 */
export function resolveWireEndpointNodeId(
  endpoint: OpsCanvasHandoffSource | OpsCanvasHandoffTarget | null | undefined,
  geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>,
  nodes: readonly OpsCanvasNode[],
): string | null {
  if (!endpoint || typeof endpoint !== "object") {
    return null;
  }
  const id = safeIdString(endpoint.id);
  if (!id) return null;

  if (endpoint.kind === "room") {
    const roomKey = `room:${id}`;
    if (geometries.has(roomKey)) return roomKey;
    const sideChatKey = `side_chat:${id}`;
    if (geometries.has(sideChatKey)) return sideChatKey;
    for (const node of nodes) {
      if (
        node &&
        (node.kind === "room" || node.kind === "side_chat") &&
        safeIdString(node.roomId) === id &&
        geometries.has(node.id)
      ) {
        return node.id;
      }
    }
    return null;
  }

  if (endpoint.kind === "agent") {
    const agentKey = `agent:${id}`;
    if (geometries.has(agentKey)) return agentKey;
    for (const node of nodes) {
      if (
        node &&
        node.kind === "agent" &&
        safeIdString(node.agentId) === id &&
        geometries.has(node.id)
      ) {
        return node.id;
      }
    }
    return null;
  }

  const taskKey = `task:${id}`;
  if (geometries.has(taskKey)) return taskKey;
  for (const node of nodes) {
    if (
      node &&
      node.kind === "task" &&
      safeIdString(node.taskId) === id &&
      geometries.has(node.id)
    ) {
      return node.id;
    }
  }
  return null;
}

/** All canvas node kinds except `approval` expose the right drag-wire port. */
export function canStartCanvasWire(kind: OpsCanvasNodeKind): boolean {
  return kind !== "approval";
}

export function isHandoffSourceKind(kind: OpsCanvasNodeKind): boolean {
  return (
    kind === "room" ||
    kind === "side_chat" ||
    kind === "agent" ||
    kind === "task"
  );
}

export function isHandoffTargetKind(kind: OpsCanvasNodeKind): boolean {
  return kind === "room" || kind === "side_chat" || kind === "agent";
}

/** Classifies a canvas wire drop pair into handoff, queue-after, both, or unsupported. */
export function classifyWireDropPair(
  sourceNode: OpsCanvasNode | null | undefined,
  targetNode: OpsCanvasNode | null | undefined,
): WireDropPairClassification {
  if (!sourceNode || !targetNode) return "unsupported";
  if (sourceNode.kind === "approval" || targetNode.kind === "approval") {
    return "unsupported";
  }
  const canHandoff = Boolean(
    nodeToHandoffSource(sourceNode) && nodeToHandoffTarget(targetNode),
  );
  const canQueue = isCompletableNodeKind(sourceNode.kind);
  if (canHandoff && canQueue) return "handoff_or_queue";
  if (canHandoff) return "handoff_only";
  if (canQueue) return "queue_only";
  return "unsupported";
}

function canonicalEndpointKey(
  endpoint: OpsCanvasHandoffSource | OpsCanvasHandoffTarget | null | undefined,
): string {
  if (
    !endpoint ||
    typeof endpoint !== "object" ||
    typeof endpoint.id !== "string"
  ) {
    return "";
  }
  const id = endpoint.id.trim();
  return id ? `${endpoint.kind}:${id}` : "";
}

/**
 * Mirrors TeamHub Track B2 `buildTargetCompletionAliases`:
 * direct rooms (with `node.agentId`) and their side chats alias to `agent:<agentId>`,
 * and top-level direct rooms also alias from `agent:<agentId>` back to `room:<roomId>`.
 */
function buildTargetCompletionAliases(
  nodes: readonly OpsCanvasNode[],
): Map<string, string[]> {
  const aliases = new Map<string, Set<string>>();
  const addAlias = (from: string, to: string) => {
    if (!from || !to || from === to) return;
    let set = aliases.get(from);
    if (!set) {
      set = new Set<string>();
      aliases.set(from, set);
    }
    set.add(to);
  };

  const parentDirectAgent = new Map<string, string>();
  for (const node of nodes) {
    const directAgent = safeIdString(node.agentId);
    if (node.kind === "room" && directAgent) {
      const roomId =
        safeIdString(node.roomId) || stripNodePrefix(node.id, "room:");
      if (roomId) {
        parentDirectAgent.set(roomId, directAgent);
      }
    }
  }

  for (const node of nodes) {
    if (node.kind !== "room" && node.kind !== "side_chat") continue;
    const roomId =
      safeIdString(node.roomId) || stripNodePrefix(node.id, `${node.kind}:`);
    if (!roomId) continue;

    let directAgent = safeIdString(node.agentId);
    const parentRoomId = safeIdString(node.parentRoomId);
    if (!directAgent && parentRoomId) {
      directAgent = parentDirectAgent.get(parentRoomId) ?? "";
    }
    if (!directAgent) continue;

    const roomKey = `room:${roomId}`;
    const agentKey = `agent:${directAgent}`;
    addAlias(roomKey, agentKey);
    if (!parentRoomId) {
      addAlias(agentKey, roomKey);
    }
  }

  const sorted = new Map<string, string[]>();
  for (const [key, set] of aliases.entries()) {
    sorted.set(key, [...set].sort());
  }
  return sorted;
}

/**
 * O(V + E) alias-aware BFS cycle pre-check over `enabled === true` handoff wires.
 * Mirrors Track B2 `findWireCyclePath`, handling self-loops, direct room <-> agent
 * execution aliases, multi-hop cycles, and excluding `excludeWireId` during edits.
 */
export function detectLocalHandoffCycle(
  wires: readonly OpsCanvasHandoffWire[],
  nodes: readonly OpsCanvasNode[],
  candidateSource: OpsCanvasHandoffSource,
  candidateTarget: OpsCanvasHandoffTarget,
  excludeWireId?: string,
): LocalHandoffCycleResult {
  const fromNode = canonicalEndpointKey(candidateSource);
  const toNode = canonicalEndpointKey(candidateTarget);
  if (!fromNode || !toNode) return null;

  if (fromNode === toNode) {
    return { kind: "self", path: [fromNode, toNode] };
  }

  const aliases = buildTargetCompletionAliases(nodes);
  const toAliases = aliases.get(toNode);
  if (toAliases?.includes(fromNode)) {
    return { kind: "self", path: [fromNode, toNode, fromNode] };
  }

  const adjacency = new Map<string, string[]>();
  for (const wire of wires) {
    if (!wire.enabled) continue;
    if (excludeWireId && wire.wireId === excludeWireId) continue;
    const u = canonicalEndpointKey(wire.source);
    const v = canonicalEndpointKey(wire.target);
    if (!u || !v) continue;
    let neighbors = adjacency.get(u);
    if (!neighbors) {
      neighbors = [];
      adjacency.set(u, neighbors);
    }
    neighbors.push(v);
  }

  const parent = new Map<string, string>();
  parent.set(toNode, "");
  const queue: string[] = [toNode];

  if (toAliases) {
    for (const alias of toAliases) {
      if (!alias || alias === toNode || parent.has(alias)) continue;
      parent.set(alias, toNode);
      queue.push(alias);
    }
  }

  const reconstructPath = (hitNode: string): string[] => {
    const chain: string[] = [hitNode];
    let cursor = parent.get(hitNode) ?? "";
    while (cursor) {
      chain.push(cursor);
      cursor = parent.get(cursor) ?? "";
    }
    chain.reverse();
    return [fromNode, ...chain];
  };

  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    const neighbors = adjacency.get(current);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (next === fromNode) {
        parent.set(next, current);
        return { kind: "cycle", path: reconstructPath(next) };
      }
      const nextAliases = aliases.get(next);
      if (nextAliases?.includes(fromNode)) {
        if (!parent.has(next)) {
          parent.set(next, current);
        }
        parent.set(fromNode, next);
        return { kind: "cycle", path: reconstructPath(fromNode) };
      }
      if (!parent.has(next)) {
        parent.set(next, current);
        queue.push(next);
      }
      if (nextAliases) {
        for (const alias of nextAliases) {
          if (!alias || parent.has(alias)) continue;
          parent.set(alias, next);
          queue.push(alias);
        }
      }
    }
  }

  return null;
}

/**
 * Computes a cubic Bezier path and exact `t = 0.5` midpoint for a handoff wire,
 * offsetting parallel wires between the same unordered node pair by
 * `(laneIndex - (laneCount - 1) / 2) * 28`.
 */
export function computeHandoffWireGeometry(
  wire: Pick<OpsCanvasHandoffWire, "wireId">,
  fromGeom: OpsCanvasNodeGeometry,
  toGeom: OpsCanvasNodeGeometry,
  cardWidth: number,
  cardHeight: number,
  laneIndex: number,
  laneCount: number,
  toCardHeight = cardHeight,
): HandoffWireCurveGeometry {
  const safeCount = Math.max(1, laneCount);
  const laneOffset = (laneIndex - (safeCount - 1) / 2) * 28;
  const sameColumn = Math.abs(fromGeom.x - toGeom.x) < cardWidth * 0.6;

  let p0x: number;
  let p0y: number;
  let p1x: number;
  let p1y: number;
  let p2x: number;
  let p2y: number;
  let p3x: number;
  let p3y: number;

  if (sameColumn) {
    const topToBottom = fromGeom.y <= toGeom.y;
    p0x = fromGeom.x + cardWidth / 2;
    p0y = topToBottom ? fromGeom.y + cardHeight : fromGeom.y;
    p3x = toGeom.x + cardWidth / 2;
    p3y = topToBottom ? toGeom.y : toGeom.y + toCardHeight;
    const dirY = topToBottom ? 1 : -1;
    const dy = Math.max(40, Math.abs(p3y - p0y) * 0.45) * dirY;
    p1x = p0x + laneOffset;
    p1y = p0y + dy;
    p2x = p3x + laneOffset;
    p2y = p3y - dy;
  } else {
    const leftToRight = fromGeom.x <= toGeom.x;
    p0x = leftToRight ? fromGeom.x + cardWidth : fromGeom.x;
    p0y = fromGeom.y + cardHeight / 2;
    p3x = leftToRight ? toGeom.x : toGeom.x + cardWidth;
    p3y = toGeom.y + toCardHeight / 2;
    const dirX = leftToRight ? 1 : -1;
    const dx = Math.max(56, Math.abs(p3x - p0x) * 0.42) * dirX;
    p1x = p0x + dx;
    p1y = p0y + laneOffset;
    p2x = p3x - dx;
    p2y = p3y + laneOffset;
  }

  const midX = 0.125 * p0x + 0.375 * p1x + 0.375 * p2x + 0.125 * p3x;
  const midY = 0.125 * p0y + 0.375 * p1y + 0.375 * p2y + 0.125 * p3y;

  return {
    d: `M ${p0x} ${p0y} C ${p1x} ${p1y}, ${p2x} ${p2y}, ${p3x} ${p3y}`,
    fromX: p0x,
    fromY: p0y,
    maxX: Math.max(p0x, p1x, p2x, p3x),
    maxY: Math.max(p0y, p1y, p2y, p3y),
    midX,
    midY,
    minX: Math.min(p0x, p1x, p2x, p3x),
    minY: Math.min(p0y, p1y, p2y, p3y),
    p1x,
    p1y,
    p2x,
    p2y,
    toX: p3x,
    toY: p3y,
    wireId: wire.wireId,
  };
}

const WIRE_PILL_CANDIDATE_T = [0.5, 0.34, 0.66, 0.24, 0.76, 0.18, 0.82];
const WIRE_PILL_OFFCURVE_T = [0.5, 0.34, 0.66];
const WIRE_PILL_NORMAL_OFFSETS = [28, -28, 48, -48, 72, -72, 96, -96];

function evaluateCubicBezierPoint(
  curve: HandoffWireCurveGeometry,
  t: number,
): { readonly x: number; readonly y: number } {
  const u = 1 - t;
  const u2 = u * u;
  const u3 = u2 * u;
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x:
      u3 * curve.fromX +
      3 * u2 * t * curve.p1x +
      3 * u * t2 * curve.p2x +
      t3 * curve.toX,
    y:
      u3 * curve.fromY +
      3 * u2 * t * curve.p1y +
      3 * u * t2 * curve.p2y +
      t3 * curve.toY,
  };
}

function evaluateCubicBezierNormal(
  curve: HandoffWireCurveGeometry,
  t: number,
): { readonly nx: number; readonly ny: number } {
  const u = 1 - t;
  const dx =
    3 * u * u * (curve.p1x - curve.fromX) +
    6 * u * t * (curve.p2x - curve.p1x) +
    3 * t * t * (curve.toX - curve.p2x);
  const dy =
    3 * u * u * (curve.p1y - curve.fromY) +
    6 * u * t * (curve.p2y - curve.p1y) +
    3 * t * t * (curve.toY - curve.p2y);
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) {
    return { nx: 0, ny: -1 };
  }
  return { nx: -dy / len, ny: dx / len };
}

function computePillOverlapArea(
  pt: { readonly x: number; readonly y: number },
  obstacleRects: readonly {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
  }[],
  pillHalfW: number,
  pillHalfH: number,
  margin: number,
): number {
  const pillLeft = pt.x - pillHalfW - margin;
  const pillRight = pt.x + pillHalfW + margin;
  const pillTop = pt.y - pillHalfH - margin;
  const pillBottom = pt.y + pillHalfH + margin;
  let totalArea = 0;
  for (const rect of obstacleRects) {
    const overlapW =
      Math.min(pillRight, rect.right) - Math.max(pillLeft, rect.left);
    if (overlapW <= 0) continue;
    const overlapH =
      Math.min(pillBottom, rect.bottom) - Math.max(pillTop, rect.top);
    if (overlapH <= 0) continue;
    totalArea += overlapW * overlapH;
  }
  return totalArea;
}

/**
 * Picks a collision-free point along a cubic handoff curve so wire pills
 * (especially actionable approval pills) avoid overlapping cards, live resize
 * handles, and previously placed pills while staying inside visible stage bounds
 * whenever possible (P2-11, R4-20, F15, F16).
 *
 * Ranking priority:
 * 1. Zero overlap AND full pill rect strictly inside `stageBounds` (closest to midpoint)
 * 2. Zero overlap anywhere (closest to midpoint)
 * 3. Minimum overlap area inside `stageBounds`
 * 4. Minimum overlap area anywhere
 */
export function findClearWirePillPosition(
  curve: HandoffWireCurveGeometry,
  obstacleRects: readonly {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
  }[],
  pillHalfW: number,
  pillHalfH: number,
  stageBounds?: {
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
  } | null,
): { readonly x: number; readonly y: number } {
  const margin = 8;
  const padX = pillHalfW + margin + 1;
  const padY = pillHalfH + margin + 1;

  const isInsideStage = (pt: {
    readonly x: number;
    readonly y: number;
  }): boolean => {
    if (!stageBounds) return true;
    return (
      pt.x - pillHalfW >= stageBounds.minX &&
      pt.x + pillHalfW <= stageBounds.maxX &&
      pt.y - pillHalfH >= stageBounds.minY &&
      pt.y + pillHalfH <= stageBounds.maxY
    );
  };

  if (obstacleRects.length === 0) {
    const mid = { x: curve.midX, y: curve.midY };
    if (isInsideStage(mid) || !stageBounds) {
      return mid;
    }
    return {
      x: Math.max(
        stageBounds.minX + pillHalfW,
        Math.min(stageBounds.maxX - pillHalfW, mid.x),
      ),
      y: Math.max(
        stageBounds.minY + pillHalfH,
        Math.min(stageBounds.maxY - pillHalfH, mid.y),
      ),
    };
  }

  const best: {
    visibleClear: {
      readonly x: number;
      readonly y: number;
      readonly dist2: number;
    } | null;
    anyClear: {
      readonly x: number;
      readonly y: number;
      readonly dist2: number;
    } | null;
    visibleOverlap: {
      readonly x: number;
      readonly y: number;
      readonly overlap: number;
      readonly dist2: number;
    } | null;
    anyOverlap: {
      readonly x: number;
      readonly y: number;
      readonly overlap: number;
      readonly dist2: number;
    };
  } = {
    anyClear: null,
    anyOverlap: {
      dist2: 0,
      overlap: Infinity,
      x: curve.midX,
      y: curve.midY,
    },
    visibleClear: null,
    visibleOverlap: null,
  };

  const evaluateCandidate = (pt: {
    readonly x: number;
    readonly y: number;
  }): boolean => {
    const dx = pt.x - curve.midX;
    const dy = pt.y - curve.midY;
    const dist2 = dx * dx + dy * dy;
    const inside = isInsideStage(pt);
    const overlap = computePillOverlapArea(
      pt,
      obstacleRects,
      pillHalfW,
      pillHalfH,
      margin,
    );
    if (overlap === 0) {
      if (inside) {
        if (!best.visibleClear || dist2 < best.visibleClear.dist2) {
          best.visibleClear = { dist2, x: pt.x, y: pt.y };
        }
        return true;
      }
      if (!best.anyClear || dist2 < best.anyClear.dist2) {
        best.anyClear = { dist2, x: pt.x, y: pt.y };
      }
      return false;
    }
    if (inside) {
      if (
        !best.visibleOverlap ||
        overlap < best.visibleOverlap.overlap ||
        (overlap === best.visibleOverlap.overlap &&
          dist2 < best.visibleOverlap.dist2)
      ) {
        best.visibleOverlap = { dist2, overlap, x: pt.x, y: pt.y };
      }
    }
    if (
      overlap < best.anyOverlap.overlap ||
      (overlap === best.anyOverlap.overlap && dist2 < best.anyOverlap.dist2)
    ) {
      best.anyOverlap = { dist2, overlap, x: pt.x, y: pt.y };
    }
    return false;
  };

  // Phase 1: On-curve candidates
  for (const t of WIRE_PILL_CANDIDATE_T) {
    const pt =
      t === 0.5
        ? { x: curve.midX, y: curve.midY }
        : evaluateCubicBezierPoint(curve, t);
    if (evaluateCandidate(pt)) return pt;
  }

  // Phase 2: Small off-curve normal offsets
  for (const offset of WIRE_PILL_NORMAL_OFFSETS) {
    for (const t of WIRE_PILL_OFFCURVE_T) {
      const base =
        t === 0.5
          ? { x: curve.midX, y: curve.midY }
          : evaluateCubicBezierPoint(curve, t);
      const normal = evaluateCubicBezierNormal(curve, t);
      const pt = {
        x: Math.round((base.x + normal.nx * offset) * 100) / 100,
        y: Math.round((base.y + normal.ny * offset) * 100) / 100,
      };
      evaluateCandidate(pt);
    }
    if (best.visibleClear) {
      return { x: best.visibleClear.x, y: best.visibleClear.y };
    }
  }

  // Phase 3 (F15 & F16): Bounded obstacle-derived clearance + reachable gap +
  // full cluster-perimeter search so dense multi-row/column grids always find
  // either an interior vacant slot or a clean perimeter placement inside stageBounds.
  const derivedCandidates: Array<{
    readonly x: number;
    readonly y: number;
    readonly inside: boolean;
    readonly dist2: number;
  }> = [];
  const seenKeys = new Set<string>();

  const pushCandidate = (x: number, y: number) => {
    const rx = Math.round(x * 100) / 100;
    const ry = Math.round(y * 100) / 100;
    const key = `${rx}:${ry}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    const dx = rx - curve.midX;
    const dy = ry - curve.midY;
    derivedCandidates.push({
      dist2: dx * dx + dy * dy,
      inside: isInsideStage({ x: rx, y: ry }),
      x: rx,
      y: ry,
    });
  };

  const addEscapePointsForRect = (
    base: { readonly x: number; readonly y: number },
    normal: { readonly nx: number; readonly ny: number },
    rect: {
      readonly left: number;
      readonly right: number;
      readonly top: number;
      readonly bottom: number;
    },
  ) => {
    const cx = (rect.left + rect.right) / 2;
    const cy = (rect.top + rect.bottom) / 2;

    // Cardinal escapes aligned to base AND to obstacle center (reaches interior vacant cells!)
    pushCandidate(base.x, rect.top - padY);
    pushCandidate(base.x, rect.bottom + padY);
    pushCandidate(rect.left - padX, base.y);
    pushCandidate(rect.right + padX, base.y);
    pushCandidate(cx, rect.top - padY);
    pushCandidate(cx, rect.bottom + padY);
    pushCandidate(rect.left - padX, cy);
    pushCandidate(rect.right + padX, cy);

    // Corner-diagonal escapes
    pushCandidate(rect.left - padX, rect.top - padY);
    pushCandidate(rect.right + padX, rect.top - padY);
    pushCandidate(rect.left - padX, rect.bottom + padY);
    pushCandidate(rect.right + padX, rect.bottom + padY);

    // Exact normal-ray projection clearance beyond all 4 obstacle corners
    const corners = [
      [rect.left, rect.top],
      [rect.right, rect.top],
      [rect.left, rect.bottom],
      [rect.right, rect.bottom],
    ] as const;
    let minProj = Infinity;
    let maxProj = -Infinity;
    for (const [qx, qy] of corners) {
      const proj = (qx - base.x) * normal.nx + (qy - base.y) * normal.ny;
      if (proj < minProj) minProj = proj;
      if (proj > maxProj) maxProj = proj;
    }
    const pillNormalHalf =
      Math.abs(normal.nx) * padX + Math.abs(normal.ny) * padY;
    pushCandidate(
      base.x + normal.nx * (maxProj + pillNormalHalf),
      base.y + normal.ny * (maxProj + pillNormalHalf),
    );
    pushCandidate(
      base.x + normal.nx * (minProj - pillNormalHalf),
      base.y + normal.ny * (minProj - pillNormalHalf),
    );
  };

  // Probe the nearest obstacles around the midpoint to catch reachable interior
  // vacant cells (e.g. a single open slot inside a dense 7x8 grid — F15).
  const nearestObstacles = obstacleRects
    .map((rect) => {
      const cx = (rect.left + rect.right) / 2;
      const cy = (rect.top + rect.bottom) / 2;
      const dx = cx - curve.midX;
      const dy = cy - curve.midY;
      return { dist2: dx * dx + dy * dy, rect };
    })
    .sort((a, b) => a.dist2 - b.dist2)
    .slice(0, 36);

  const midPt = { x: curve.midX, y: curve.midY };
  const midNormal = evaluateCubicBezierNormal(curve, 0.5);
  for (const item of nearestObstacles) {
    const r = item.rect;
    const cx = (r.left + r.right) / 2;
    const cy = (r.top + r.bottom) / 2;
    pushCandidate(cx, r.top - padY);
    pushCandidate(cx, r.bottom + padY);
    pushCandidate(r.left - padX, cy);
    pushCandidate(r.right + padX, cy);
  }

  // Expand touching obstacle cluster to fixed point (bounded at 16 passes) to
  // guarantee clean cluster-perimeter escapes even when no interior gap exists.
  for (const t of WIRE_PILL_OFFCURVE_T) {
    const base = t === 0.5 ? midPt : evaluateCubicBezierPoint(curve, t);
    const normal = t === 0.5 ? midNormal : evaluateCubicBezierNormal(curve, t);

    let clusterLeft = base.x - padX;
    let clusterRight = base.x + padX;
    let clusterTop = base.y - padY;
    let clusterBottom = base.y + padY;
    let foundBlocking = false;

    for (const rect of obstacleRects) {
      const overlapsBase =
        Math.min(base.x + padX, rect.right) >
          Math.max(base.x - padX, rect.left) &&
        Math.min(base.y + padY, rect.bottom) >
          Math.max(base.y - padY, rect.top);
      if (!overlapsBase) continue;
      foundBlocking = true;
      addEscapePointsForRect(base, normal, rect);
      if (rect.left < clusterLeft) clusterLeft = rect.left;
      if (rect.right > clusterRight) clusterRight = rect.right;
      if (rect.top < clusterTop) clusterTop = rect.top;
      if (rect.bottom > clusterBottom) clusterBottom = rect.bottom;
    }

    if (foundBlocking) {
      for (let pass = 0; pass < 16; pass += 1) {
        let expanded = false;
        const probeLeft = clusterLeft - padX * 2;
        const probeRight = clusterRight + padX * 2;
        const probeTop = clusterTop - padY * 2;
        const probeBottom = clusterBottom + padY * 2;
        for (const rect of obstacleRects) {
          const touches =
            Math.min(probeRight, rect.right) > Math.max(probeLeft, rect.left) &&
            Math.min(probeBottom, rect.bottom) > Math.max(probeTop, rect.top);
          if (!touches) continue;
          if (rect.left < clusterLeft) {
            clusterLeft = rect.left;
            expanded = true;
          }
          if (rect.right > clusterRight) {
            clusterRight = rect.right;
            expanded = true;
          }
          if (rect.top < clusterTop) {
            clusterTop = rect.top;
            expanded = true;
          }
          if (rect.bottom > clusterBottom) {
            clusterBottom = rect.bottom;
            expanded = true;
          }
        }
        if (pass < 3 || !expanded) {
          addEscapePointsForRect(base, normal, {
            bottom: clusterBottom,
            left: clusterLeft,
            right: clusterRight,
            top: clusterTop,
          });
        }
        if (!expanded) break;
      }
    }
  }

  // Evaluate visible candidates first (sorted by distance to midpoint), then
  // off-stage candidates, capped at a bounded budget of 200 evaluations.
  derivedCandidates.sort((a, b) => {
    if (a.inside !== b.inside) return a.inside ? -1 : 1;
    return a.dist2 - b.dist2;
  });

  const maxEvaluations = Math.min(derivedCandidates.length, 200);
  for (let i = 0; i < maxEvaluations; i += 1) {
    const cand = derivedCandidates[i]!;
    if (evaluateCandidate(cand)) {
      return { x: cand.x, y: cand.y };
    }
    // If we already finished all inside-stage candidates and found a clear one, stop early.
    if (!cand.inside && best.anyClear) {
      break;
    }
  }

  const chosenClear = best.visibleClear ?? best.anyClear;
  if (chosenClear) {
    return { x: chosenClear.x, y: chosenClear.y };
  }
  const chosenFallback = best.visibleOverlap ?? best.anyOverlap;
  return { x: chosenFallback.x, y: chosenFallback.y };
}

/** Returns valid pending run entries even when a wire payload omits `pendingRuns`. */
export function safeWirePendingRuns(
  wire: OpsCanvasHandoffWire | null | undefined,
): OpsCanvasHandoffRunReceipt[] {
  if (!wire || typeof wire !== "object" || !Array.isArray(wire.pendingRuns)) {
    return [];
  }
  return wire.pendingRuns.filter((run): run is OpsCanvasHandoffRunReceipt =>
    Boolean(run && typeof run === "object"),
  );
}

/** Derives the semantic visual state of a handoff wire for SVG and pill styling. */
export function deriveHandoffWireVisualState(
  wire: OpsCanvasHandoffWire,
): HandoffWireVisualState {
  if (!wire.enabled) return "paused";
  if (
    safeWirePendingRuns(wire).some((run) => run.status === "awaiting_approval")
  ) {
    return "awaiting_approval";
  }
  const receiptStatus = wire.lastRunReceipt?.status;
  if (
    receiptStatus === "blocked_max_hops" ||
    receiptStatus === "blocked_cycle"
  ) {
    return "blocked";
  }
  if (receiptStatus === "failed") {
    return "failed";
  }
  if (receiptStatus === "dispatched") {
    return "dispatched";
  }
  return "active";
}

/** Finds a pending `awaiting_approval` handoff run by its `approvalRequestId` (`hwapr_...`). */
export function findPendingHandoffByApprovalId(
  wires: readonly OpsCanvasHandoffWire[],
  approvalId: string | null | undefined,
): PendingHandoffMatch | null {
  const trimmed = approvalId?.trim();
  if (!trimmed) return null;
  for (const wire of wires) {
    for (const run of safeWirePendingRuns(wire)) {
      if (
        run.status === "awaiting_approval" &&
        run.approvalRequestId === trimmed
      ) {
        return { run, wire };
      }
    }
  }
  return null;
}

/**
 * Finds the first pending `awaiting_approval` handoff run associated with a canvas node,
 * matching either an `approval:hwapr_...` node directly, `node.blockedBy`, or target endpoint.
 */
export function findPendingHandoffForNode(
  wires: readonly OpsCanvasHandoffWire[],
  node: OpsCanvasNode,
): PendingHandoffMatch | null {
  if (node.approvalId) {
    const direct = findPendingHandoffByApprovalId(wires, node.approvalId);
    if (direct) return direct;
  }
  if (node.id.startsWith("approval:")) {
    const direct = findPendingHandoffByApprovalId(
      wires,
      node.id.slice("approval:".length),
    );
    if (direct) return direct;
  }
  for (const blockerId of node.blockedBy ?? []) {
    if (blockerId.startsWith("approval:")) {
      const fromBlocker = findPendingHandoffByApprovalId(
        wires,
        blockerId.slice("approval:".length),
      );
      if (fromBlocker) return fromBlocker;
    }
  }
  const target = nodeToHandoffTarget(node);
  if (target) {
    for (const wire of wires) {
      if (
        wire?.target &&
        typeof wire.target === "object" &&
        wire.target.kind === target.kind &&
        wire.target.id === target.id
      ) {
        const pending = safeWirePendingRuns(wire).find(
          (run) =>
            run.status === "awaiting_approval" &&
            Boolean(run.approvalRequestId),
        );
        if (pending) {
          return { run: pending, wire };
        }
      }
    }
  }
  return null;
}

/** Single-pass O(n) UTF-16 surrogate-pair-safe Unicode codepoint counter. */
export function countCodePoints(raw: unknown): number {
  if (typeof raw !== "string") return 0;
  let count = 0;
  for (const _ch of raw) {
    count += 1;
  }
  return count;
}

/** Validates a handoff prompt template against Track B2's `1..2000` Unicode codepoint bounds. */
export function validateHandoffPrompt(
  raw: unknown,
): HandoffPromptValidationResult {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const codePoints = countCodePoints(trimmed);
  if (codePoints < OPS_CANVAS_HANDOFF_PROMPT_MIN) {
    return { codePoints, error: "empty", ok: false, trimmed };
  }
  if (codePoints > OPS_CANVAS_HANDOFF_PROMPT_MAX) {
    return { codePoints, error: "too_long", ok: false, trimmed };
  }
  return { codePoints, ok: true, trimmed };
}

/** Clamps a user or server maxHops value strictly into `[1, 5]`. */
export function clampMaxHops(value: number): number {
  if (!Number.isFinite(value)) return OPS_CANVAS_HANDOFF_DEFAULT_MAX_HOPS;
  const rounded = Math.round(value);
  if (rounded < OPS_CANVAS_HANDOFF_MAX_HOPS_MIN) {
    return OPS_CANVAS_HANDOFF_MAX_HOPS_MIN;
  }
  if (rounded > OPS_CANVAS_HANDOFF_MAX_HOPS_MAX) {
    return OPS_CANVAS_HANDOFF_MAX_HOPS_MAX;
  }
  return rounded;
}

/** Generates an OpenAPI-compliant operationId matching `^[A-Za-z0-9][A-Za-z0-9._:-]*$`. */
export function generateHandoffOperationId(): string {
  handoffOpSeq += 1;
  const ts = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 0xfffff)
    .toString(36)
    .padStart(4, "0");
  return `hwui_${ts}_${handoffOpSeq}_${rand}`;
}

/** Maps all Track B1 and Track B2 error codes strictly by `error.code`. */
export function formatOpsCanvasError(
  error: OpsCanvasActionError,
  t: OpsCanvasTranslator,
  simple = true,
): string {
  switch (error.code) {
    case "OPS_CANVAS_UNSUPPORTED_PAIR":
      return t(m.handoffUnsupportedPair);
    case "OPS_CANVAS_NON_COMPLETABLE_SOURCE":
      return t(
        simple
          ? m.noticeNonCompletableSourceEveryday
          : m.noticeNonCompletableSourceEngineering,
      );
    case "OPS_CANVAS_SELF_DEPENDENCY":
      return t(m.errSelfDependency);
    case "OPS_CANVAS_DEPENDENCY_CYCLE":
      return error.detailReason
        ? t(m.errDependencyCycleWithDetail, { detail: error.detailReason })
        : t(m.errDependencyCycle);
    case "OPS_CANVAS_WIRE_CYCLE_DETECTED":
      return error.detailReason
        ? t(m.errWireCycleDetectedWithDetail, { detail: error.detailReason })
        : t(m.errWireCycleDetected);
    case "OPS_CANVAS_WIRE_NOT_FOUND":
      return t(m.errWireNotFound);
    case "OPS_CANVAS_DUPLICATE_HANDOFF_WIRE":
      return t(m.errDuplicateHandoffWire);
    case "OPS_CANVAS_WIRE_LIMIT_EXCEEDED":
      return t(m.errWireLimitExceeded);
    case "OPS_CANVAS_WIRE_DISABLED":
      return t(m.errWireDisabled);
    case "OPS_CANVAS_WIRE_CUT":
      return t(m.errWireCut);
    case "OPS_CANVAS_HANDOFF_RUN_NOT_FOUND":
      return t(m.errHandoffRunNotFound);
    case "OPS_CANVAS_HANDOFF_RUN_NOT_AWAITING_APPROVAL":
      return t(m.errHandoffRunNotAwaitingApproval);
    case "OPS_CANVAS_HANDOFF_RUN_ALREADY_DISPATCHED":
      return t(m.errHandoffRunAlreadyDispatched);
    case "OPS_CANVAS_HANDOFF_RUN_IN_FLIGHT":
      return t(m.errHandoffRunInFlight);
    case "OPS_CANVAS_MAX_HOPS_EXCEEDED":
      return t(m.errMaxHopsExceeded);
    case "OPS_CANVAS_TARGET_UNAUTHORIZED":
      return t(m.errTargetUnauthorized);
    case "OPS_CANVAS_TARGET_UNAVAILABLE":
      return t(m.errTargetUnavailable);
    case "OPS_CANVAS_ZONE_NOT_FOUND":
      return t(m.errZoneNotFound);
    case "OPS_CANVAS_ZONE_ARCHIVED":
      return t(m.errZoneArchived);
    case "OPS_CANVAS_ZONE_PAUSED":
      return t(m.errZonePaused);
    case "OPS_CANVAS_ZONE_LIMIT_EXCEEDED":
      return t(m.errZoneLimitExceeded);
    case "OPS_CANVAS_WIKI_REF_NOT_FOUND":
      return t(m.errWikiRefNotFound);
    case "IDEMPOTENCY_KEY_REUSED":
      return t(m.errIdempotencyKeyReused);
    case "OPS_CANVAS_DUPLICATE_QUEUE_RULE":
      return t(m.errDuplicateQueueRule);
    case "OPS_CANVAS_RULE_ALREADY_DISPATCHED":
      return t(m.errRuleAlreadyDispatched);
    case "OPS_CANVAS_QUEUE_LIMIT_EXCEEDED":
      return t(m.errQueueLimitExceeded);
    case "OPS_CANVAS_NODE_NOT_FOUND":
      return t(m.errNodeNotFound);
    case "OPS_CANVAS_RULE_NOT_FOUND":
      return t(m.errRuleNotFound);
    case "OPS_CANVAS_PAYLOAD_TOO_LARGE":
      return t(m.errPayloadTooLarge);
    case "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED":
      return t(m.errLayoutLimitExceeded);
    case "INVALID_REQUEST":
      return t(m.errInvalidRequest);
    case "UNAUTHENTICATED":
      return t(m.errUnauthenticated);
    case "NOT_FOUND":
      return t(m.errNotFound);
    case "OPS_CANVAS_UNAVAILABLE":
      return t(m.errUnavailable);
    default:
      return t(m.errGeneric);
  }
}

/** Localizes conflict overlap reasons for Everyday vs Engineering modes. */
export function formatConflictReason(
  reasonKind: OpsCanvasConflictReasonKind,
  simple: boolean,
  t: OpsCanvasTranslator,
): string {
  if (simple) {
    switch (reasonKind) {
      case "workspace_overlap":
        return t(m.conflictReasonWorkspaceEveryday);
      case "worktree_overlap":
        return t(m.conflictReasonWorktreeEveryday);
      case "branch_overlap":
        return t(m.conflictReasonBranchEveryday);
      case "resource_lock":
        return t(m.conflictReasonResourceEveryday);
      default:
        return t(m.conflictReasonResourceEveryday);
    }
  }
  switch (reasonKind) {
    case "workspace_overlap":
      return t(m.conflictReasonWorkspaceEngineering);
    case "worktree_overlap":
      return t(m.conflictReasonWorktreeEngineering);
    case "branch_overlap":
      return t(m.conflictReasonBranchEngineering);
    case "resource_lock":
      return t(m.conflictReasonResourceEngineering);
    default:
      return t(m.conflictReasonResourceEngineering);
  }
}

/** Localizes all Track B2 `reasonCode` values with status-accurate neutral fallback. */
export function formatHandoffReasonCode(
  reasonCode: string | undefined,
  t: OpsCanvasTranslator,
  status?: OpsCanvasHandoffRunStatus,
): string {
  switch (reasonCode) {
    case "owner_approval_required":
      return t(m.handoffReasonOwnerApprovalRequired);
    case "external_channel_target":
      return t(m.handoffReasonExternalChannelTarget);
    case "cross_trust_domain":
      return t(m.handoffReasonCrossTrustDomain);
    case "external_egress_risk":
      return t(m.handoffReasonExternalEgressRisk);
    case "policy_approval_required":
      return t(m.handoffReasonPolicyApprovalRequired);
    case "policy_evaluation_failed":
      return t(m.handoffReasonPolicyEvaluationFailed);
    case "risk_evaluation_failed":
      return t(m.handoffReasonRiskEvaluationFailed);
    case "owner_approved":
      return t(m.handoffReasonOwnerApproved);
    case "owner_rejected":
      return t(m.handoffReasonOwnerRejected);
    case "wire_cut":
      return t(m.handoffReasonWireCut);
    case "zone_paused":
      return t(m.handoffReasonZonePaused);
    case "max_hops_exceeded":
      return t(m.handoffReasonMaxHopsExceeded);
    case "runtime_cycle_detected":
      return t(m.handoffReasonRuntimeCycleDetected);
    case "target_unauthorized":
      return t(m.handoffReasonTargetUnauthorized);
    case "target_unavailable":
      return t(m.handoffReasonTargetUnavailable);
    case "dispatcher_unavailable":
      return t(m.handoffReasonDispatcherUnavailable);
    case "dispatch_failed":
      return t(m.handoffReasonDispatchFailed);
    default:
      switch (status) {
        case "awaiting_approval":
          return t(m.handoffReasonFallbackAwaitingApproval);
        case "queued":
          return t(m.handoffReasonFallbackQueued);
        case "dispatched":
          return t(m.handoffReasonFallbackDispatched);
        case "cancelled":
          return t(m.handoffReasonFallbackCancelled);
        case "blocked_max_hops":
          return t(m.handoffReasonMaxHopsExceeded);
        case "blocked_cycle":
          return t(m.handoffReasonRuntimeCycleDetected);
        case "failed":
          return t(m.handoffReasonDispatchFailed);
        default:
          return t(m.handoffReasonFallbackDefault);
      }
  }
}
