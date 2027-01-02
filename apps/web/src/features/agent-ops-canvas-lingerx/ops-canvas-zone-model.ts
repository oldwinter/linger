import {
  countCodePoints,
  safeValidHandoffWires,
} from "./ops-canvas-handoff-model";
import { safeIdString, truncateCodePoints } from "./ops-canvas-model";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasMobileOutlineApprovalItem,
  OpsCanvasMobileOutlineApprovalKind,
  OpsCanvasMobileOutlineItem,
  OpsCanvasMobileOutlineResponse,
  OpsCanvasMobileOutlineZoneGroup,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasNodeStatus,
  OpsCanvasProjectZone,
  OpsCanvasSnapshotResponse,
  OpsCanvasStageSize,
  OpsCanvasViewport,
  OpsCanvasZoneMemberKind,
  OpsCanvasZoneWikiRef,
} from "./ops-canvas-types";
import {
  OPS_CANVAS_DETAIL_HEIGHT,
  OPS_CANVAS_DETAIL_WIDTH,
  clampCoordinate,
  clampGroupGeometry,
  isPointInsideGroup,
} from "./ops-canvas-viewport";

export const OPS_CANVAS_ZONE_ID_PREFIX = "pzone_";
export const OPS_CANVAS_ZONE_MAX_TITLE_CODEPOINTS = 120;
export const OPS_CANVAS_ZONE_MAX_WIKI_REFS = 50;
export const OPS_CANVAS_ZONE_MAX_SLOTS = 50;
export const OPS_CANVAS_ZONE_MAX_MEMBER_ROOMS = 200;
export const OPS_CANVAS_ZONE_MAX_MEMBER_AGENTS = 200;
export const OPS_CANVAS_ZONE_WIKI_PAGE_KEY_MAX = 512;

export const OPS_CANVAS_ZONE_PRESET_COLORS = [
  "#2563EB",
  "#059669",
  "#D97706",
  "#7C3AED",
  "#0891B2",
  "#DC2626",
] as const;

export type OpsCanvasZonePresetColor =
  (typeof OPS_CANVAS_ZONE_PRESET_COLORS)[number];

export const OPS_CANVAS_MOBILE_MAX_APPROVALS = 50;
export const OPS_CANVAS_MOBILE_MAX_ZONES = 50;
export const OPS_CANVAS_MOBILE_MAX_ITEMS_PER_ZONE = 25;
export const OPS_CANVAS_MOBILE_MAX_ACTIVE_ITEMS = 50;

const ZONE_FRAME_PAD_X = 44;
const ZONE_FRAME_PAD_TOP = 60;
const ZONE_FRAME_PAD_BOTTOM = 36;
const ZONE_FRAME_MIN_WIDTH = 460;
const ZONE_FRAME_MIN_HEIGHT = 320;
const ZONE_FRAME_STAGGER = 28;
const ZONE_HEADER_CLEARANCE = 44;

const ZONE_COLOR_REGEX = /^(?:[1-6]|#[0-9A-Fa-f]{6})$/;

let zoneOpSeq = 0;

export interface OpsCanvasZoneMemberRef {
  readonly kind: OpsCanvasZoneMemberKind;
  readonly id: string;
}

export interface ZoneTitleValidationResult {
  readonly ok: boolean;
  readonly trimmed: string;
  readonly codePoints: number;
  readonly error?: "empty" | "too_long";
}

export interface ZoneWikiPageKeyValidationResult {
  readonly ok: boolean;
  readonly canonical: string;
  readonly error?: "empty" | "too_long" | "invalid_chars" | "invalid_segment";
}

export interface NodeZoneMembershipDiff {
  readonly enteredZoneIds: readonly string[];
  readonly leftZoneIds: readonly string[];
}

function stripPrefix(value: string, prefix: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith(prefix)
    ? trimmed.slice(prefix.length).trim()
    : trimmed;
}

export function isProjectZoneGroupId(groupId: string): boolean {
  return (
    typeof groupId === "string" && groupId.startsWith(OPS_CANVAS_ZONE_ID_PREFIX)
  );
}

/**
 * Normalizes a zone color to a compliant 6-digit hex color.
 * Accepts backend `"1".."6"` palette indices or `#RRGGBB`, defaulting to `#2563EB`.
 */
export function normalizeZoneColor(raw: string | null | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!ZONE_COLOR_REGEX.test(trimmed)) {
    return OPS_CANVAS_ZONE_PRESET_COLORS[0];
  }
  if (trimmed.startsWith("#")) {
    return trimmed.toUpperCase();
  }
  const index = Number(trimmed) - 1;
  return (
    OPS_CANVAS_ZONE_PRESET_COLORS[index] ?? OPS_CANVAS_ZONE_PRESET_COLORS[0]
  );
}

/** Sanitizes a string array from potentially malformed JSON snapshots. */
export function safeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Sanitizes sharedWikiRefs from potentially malformed JSON snapshots. */
export function safeZoneWikiRefs(raw: unknown): OpsCanvasZoneWikiRef[] {
  if (!Array.isArray(raw)) return [];
  const out: OpsCanvasZoneWikiRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Partial<OpsCanvasZoneWikiRef>;
    if (
      typeof candidate.refId !== "string" ||
      (candidate.kind !== "document" && candidate.kind !== "wiki_page")
    ) {
      continue;
    }
    out.push({
      documentId:
        typeof candidate.documentId === "string"
          ? candidate.documentId
          : undefined,
      kind: candidate.kind,
      readOnly: candidate.readOnly !== false,
      refId: candidate.refId,
      title:
        typeof candidate.title === "string" && candidate.title.trim()
          ? candidate.title
          : candidate.wikiPageKey || candidate.documentId || candidate.refId,
      wikiPageKey:
        typeof candidate.wikiPageKey === "string"
          ? candidate.wikiPageKey
          : undefined,
    });
  }
  return out;
}

/** Normalizes a Project Zone entry defensively against null/missing fields. */
export function normalizeProjectZone(
  raw: unknown,
): OpsCanvasProjectZone | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<OpsCanvasProjectZone>;
  if (typeof candidate.zoneId !== "string" || !candidate.zoneId.trim()) {
    return null;
  }
  const memberRoomIds = safeStringList(candidate.memberRoomIds);
  const memberAgentIds = safeStringList(candidate.memberAgentIds);
  const sharedWikiRefs = safeZoneWikiRefs(candidate.sharedWikiRefs);
  const normalized: OpsCanvasProjectZone = {
    archivedAt:
      typeof candidate.archivedAt === "string" && candidate.archivedAt.trim()
        ? candidate.archivedAt
        : undefined,
    color: normalizeZoneColor(candidate.color),
    createdAt:
      typeof candidate.createdAt === "string" ? candidate.createdAt : "",
    memberAgentIds,
    memberRoomIds,
    mountedSlotCount:
      typeof candidate.mountedSlotCount === "number" &&
      Number.isFinite(candidate.mountedSlotCount) &&
      candidate.mountedSlotCount >= 0
        ? Math.floor(candidate.mountedSlotCount)
        : (memberRoomIds.length + memberAgentIds.length) *
          Math.min(sharedWikiRefs.length, OPS_CANVAS_ZONE_MAX_SLOTS),
    operationId:
      typeof candidate.operationId === "string"
        ? candidate.operationId
        : undefined,
    paused: Boolean(candidate.paused),
    pausedAt:
      typeof candidate.pausedAt === "string" && candidate.pausedAt.trim()
        ? candidate.pausedAt
        : undefined,
    sharedWikiRefs,
    title: typeof candidate.title === "string" ? candidate.title : "",
    updatedAt:
      typeof candidate.updatedAt === "string" ? candidate.updatedAt : "",
    zoneId: candidate.zoneId.trim(),
  };
  return normalized;
}

/** Extracts active (non-archived) normalized zones from an arbitrary array. */
export function safeActiveZones(raw: unknown): OpsCanvasProjectZone[] {
  if (!Array.isArray(raw)) return [];
  const out: OpsCanvasProjectZone[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const zone = normalizeProjectZone(item);
    if (!zone || zone.archivedAt || seen.has(zone.zoneId)) continue;
    seen.add(zone.zoneId);
    out.push(zone);
  }
  return out;
}

/** Extracts all normalized zones (including archived) from an arbitrary array. */
export function safeAllZones(raw: unknown): OpsCanvasProjectZone[] {
  if (!Array.isArray(raw)) return [];
  const out: OpsCanvasProjectZone[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const zone = normalizeProjectZone(item);
    if (!zone || seen.has(zone.zoneId)) continue;
    seen.add(zone.zoneId);
    out.push(zone);
  }
  return out;
}

/**
 * Converts a canvas node to its Track B3 dynamic membership identity.
 * `room` / `side_chat` -> `{ kind: "room", id }`; `agent` -> `{ kind: "agent", id }`;
 * `task` / `automation` / `approval` -> `null` (never eligible for zone membership).
 */
export function nodeToZoneMember(
  node: OpsCanvasNode | null | undefined,
): OpsCanvasZoneMemberRef | null {
  if (!node || typeof node !== "object") return null;
  const nodeId = safeIdString(node.id);
  switch (node.kind) {
    case "room": {
      const id = (
        safeIdString(node.roomId) || stripPrefix(nodeId, "room:")
      ).trim();
      return id ? { id, kind: "room" } : null;
    }
    case "side_chat": {
      const id = (
        safeIdString(node.roomId) || stripPrefix(nodeId, "side_chat:")
      ).trim();
      return id ? { id, kind: "room" } : null;
    }
    case "agent": {
      const id = (
        safeIdString(node.agentId) || stripPrefix(nodeId, "agent:")
      ).trim();
      return id ? { id, kind: "agent" } : null;
    }
    default:
      return null;
  }
}

/** Single-pass resolution of canvas node IDs belonging to a Project Context Zone. */
export function resolveZoneMemberNodeIds(
  zone: OpsCanvasProjectZone,
  nodes: readonly OpsCanvasNode[],
): string[] {
  const roomSet = new Set(safeStringList(zone.memberRoomIds));
  const agentSet = new Set(safeStringList(zone.memberAgentIds));
  if (roomSet.size === 0 && agentSet.size === 0) return [];

  const result: string[] = [];
  for (const node of nodes) {
    const member = nodeToZoneMember(node);
    if (!member) continue;
    if (member.kind === "room" && roomSet.has(member.id)) {
      result.push(node.id);
    } else if (member.kind === "agent" && agentSet.has(member.id)) {
      result.push(node.id);
    }
  }
  return result;
}

/** Returns all active (non-archived) zones currently containing the given node. */
export function getZonesForNode(
  zones: readonly OpsCanvasProjectZone[],
  node: OpsCanvasNode | null | undefined,
): OpsCanvasProjectZone[] {
  const member = nodeToZoneMember(node);
  if (!member) return [];
  const matches: OpsCanvasProjectZone[] = [];
  for (const zone of zones) {
    if (!zone || zone.archivedAt) continue;
    if (
      member.kind === "room" &&
      new Set(safeStringList(zone.memberRoomIds)).has(member.id)
    ) {
      matches.push(zone);
    } else if (
      member.kind === "agent" &&
      new Set(safeStringList(zone.memberAgentIds)).has(member.id)
    ) {
      matches.push(zone);
    }
  }
  return matches;
}

/** Mirrors backend mounted slot calculation: `(rooms + agents) * min(refs, 50)`. */
export function computeZoneMountedSlotCountClient(
  zone: Pick<
    OpsCanvasProjectZone,
    "memberRoomIds" | "memberAgentIds" | "sharedWikiRefs"
  >,
): number {
  const roomCount = safeStringList(zone.memberRoomIds).length;
  const agentCount = safeStringList(zone.memberAgentIds).length;
  const refCount = Math.min(
    Array.isArray(zone.sharedWikiRefs) ? zone.sharedWikiRefs.length : 0,
    OPS_CANVAS_ZONE_MAX_SLOTS,
  );
  return (roomCount + agentCount) * refCount;
}

/** UTF-16 surrogate-pair-safe title validator against `1..120` Unicode codepoints. */
export function validateZoneTitle(raw: string): ZoneTitleValidationResult {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const codePoints = countCodePoints(trimmed);
  if (codePoints === 0) {
    return { codePoints: 0, error: "empty", ok: false, trimmed };
  }
  if (codePoints > OPS_CANVAS_ZONE_MAX_TITLE_CODEPOINTS) {
    return { codePoints, error: "too_long", ok: false, trimmed };
  }
  return { codePoints, ok: true, trimmed };
}

/**
 * Client-side pre-validation matching Track B3 Go `validateZoneWikiPageKey` 1:1.
 * Rejects empty strings, `> 512` codepoints, `*`, `\`, `//`, `.`, `..`, and ASCII control chars.
 */
export function validateZoneWikiPageKeyClient(
  raw: string,
): ZoneWikiPageKeyValidationResult {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return { canonical: "", error: "empty", ok: false };
  }
  if (countCodePoints(trimmed) > OPS_CANVAS_ZONE_WIKI_PAGE_KEY_MAX) {
    return { canonical: "", error: "too_long", ok: false };
  }
  if (
    trimmed.includes("*") ||
    trimmed.includes("\\") ||
    trimmed.includes("//")
  ) {
    return { canonical: "", error: "invalid_chars", ok: false };
  }
  for (const ch of trimmed) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || cp === 0x7f) {
      return { canonical: "", error: "invalid_chars", ok: false };
    }
  }

  let canonical = trimmed.toLowerCase();
  while (canonical.startsWith("/")) {
    canonical = canonical.slice(1);
  }
  while (canonical.endsWith("/")) {
    canonical = canonical.slice(0, -1);
  }
  if (!canonical || canonical === ".md" || canonical.endsWith("/.md")) {
    return { canonical: "", error: "invalid_segment", ok: false };
  }
  if (!canonical.endsWith(".md")) {
    canonical = `${canonical}.md`;
  }
  if (countCodePoints(canonical) > OPS_CANVAS_ZONE_WIKI_PAGE_KEY_MAX) {
    return { canonical: "", error: "too_long", ok: false };
  }

  const segments = canonical.split("/");
  for (const seg of segments) {
    if (
      seg === "" ||
      seg === "." ||
      seg === ".." ||
      seg === "...md" ||
      seg === "..md"
    ) {
      return { canonical: "", error: "invalid_segment", ok: false };
    }
  }

  return { canonical, ok: true };
}

/** Generates an OpenAPI-compliant operationId matching `^[A-Za-z0-9][A-Za-z0-9._:-]*$`. */
export function generateZoneOperationId(): string {
  zoneOpSeq += 1;
  const ts = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 0xfffff)
    .toString(36)
    .padStart(4, "0");
  return `pzui_${ts}_${zoneOpSeq}_${rand}`;
}

/**
 * Zero-collision bridge between Track B3 `snapshot.zones[]` and Track B1 `layout.groups[]`:
 * - Keeps ordinary visual groups (`grp_*` not in `zonesById` and not `pzone_*`) 100% untouched.
 * - Auto-hides archived/deleted orphaned `pzone_*` frames not in active `zones`.
 * - For active zones with saved geometry, preserves `x/y/width/height` while overriding
 *   authoritative `label`, `color`, and `nodeIds`.
 * - For active zones without saved geometry, wraps members with generous padding
 *   (`44px` horizontal, `68px` top, `36px` bottom, min `460x320`) or centers empty zones
 *   in the viewport staggered by `28px`.
 */
export function reconcileZoneCanvasFrames(
  zones: readonly OpsCanvasProjectZone[],
  nodes: readonly OpsCanvasNode[],
  layoutGroups: readonly OpsCanvasGroupGeometry[],
  geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>,
  viewport: OpsCanvasViewport,
  stageSize: OpsCanvasStageSize,
): OpsCanvasGroupGeometry[] {
  const activeZones = safeActiveZones(zones);
  const zonesById = new Map<string, OpsCanvasProjectZone>();
  for (const zone of activeZones) {
    zonesById.set(zone.zoneId, zone);
  }

  const savedById = new Map<string, OpsCanvasGroupGeometry>();
  const ordinaryGroups: OpsCanvasGroupGeometry[] = [];
  for (const group of layoutGroups) {
    if (!group || typeof group !== "object" || typeof group.id !== "string") {
      continue;
    }
    if (zonesById.has(group.id)) {
      savedById.set(group.id, group);
      continue;
    }
    if (group.id.startsWith("zone:") && zonesById.has(group.id.slice(5))) {
      // Deduplicate legacy `zone:<zoneId>` shadow group so Project Zone and
      // ordinary group headers never stack atop each other.
      continue;
    }
    if (isProjectZoneGroupId(group.id)) {
      // Archived or deleted Project Zone frame: auto-hide cleanly.
      continue;
    }
    ordinaryGroups.push({
      ...group,
      label: typeof group.label === "string" ? group.label : "",
    });
  }

  const safeZoom =
    Number.isFinite(viewport.zoom) && viewport.zoom > 0 ? viewport.zoom : 1;
  let emptyStaggerIndex = 0;

  const zoneFrames: OpsCanvasGroupGeometry[] = [];
  for (const zone of activeZones) {
    const memberNodeIds = resolveZoneMemberNodeIds(zone, nodes);
    const saved =
      savedById.get(zone.zoneId) ?? savedById.get(`zone:${zone.zoneId}`);
    const color = normalizeZoneColor(zone.color);

    if (saved) {
      zoneFrames.push(
        clampGroupGeometry({
          ...saved,
          color,
          id: zone.zoneId,
          label: zone.title,
          nodeIds: memberNodeIds,
        }),
      );
      continue;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const nodeId of memberNodeIds) {
      const geom = geometries.get(nodeId);
      if (!geom) continue;
      const w = geom.width > 0 ? geom.width : OPS_CANVAS_DETAIL_WIDTH;
      const h = geom.height > 0 ? geom.height : OPS_CANVAS_DETAIL_HEIGHT;
      if (geom.x < minX) minX = geom.x;
      if (geom.y < minY) minY = geom.y;
      if (geom.x + w > maxX) maxX = geom.x + w;
      if (geom.y + h > maxY) maxY = geom.y + h;
    }

    if (Number.isFinite(minX) && Number.isFinite(minY)) {
      const x = clampCoordinate(minX - ZONE_FRAME_PAD_X);
      const y = clampCoordinate(minY - ZONE_FRAME_PAD_TOP);
      const width = Math.max(
        ZONE_FRAME_MIN_WIDTH,
        maxX - minX + ZONE_FRAME_PAD_X * 2,
      );
      const height = Math.max(
        ZONE_FRAME_MIN_HEIGHT,
        maxY - minY + ZONE_FRAME_PAD_TOP + ZONE_FRAME_PAD_BOTTOM,
      );
      let adjustedY = y;
      let adjustedHeight = height;
      for (const prev of zoneFrames) {
        const horizOverlap = x < prev.x + prev.width && x + width > prev.x;
        const headerOverlap =
          Math.abs(adjustedY - prev.y) < ZONE_HEADER_CLEARANCE;
        if (horizOverlap && headerOverlap) {
          adjustedY = clampCoordinate(prev.y - ZONE_HEADER_CLEARANCE);
          adjustedHeight += Math.max(0, y - adjustedY);
        }
      }
      zoneFrames.push(
        clampGroupGeometry({
          color,
          height: adjustedHeight,
          id: zone.zoneId,
          label: zone.title,
          nodeIds: memberNodeIds,
          width,
          x,
          y: adjustedY,
        }),
      );
      continue;
    }

    const offset = (emptyStaggerIndex % 6) * ZONE_FRAME_STAGGER;
    emptyStaggerIndex += 1;
    const x = clampCoordinate(
      Math.round(
        (stageSize.width / 2 - viewport.x) / safeZoom -
          ZONE_FRAME_MIN_WIDTH / 2 +
          offset,
      ),
    );
    const y = clampCoordinate(
      Math.round(
        (stageSize.height / 2 - viewport.y) / safeZoom -
          ZONE_FRAME_MIN_HEIGHT / 2 +
          offset,
      ),
    );
    zoneFrames.push(
      clampGroupGeometry({
        color,
        height: ZONE_FRAME_MIN_HEIGHT,
        id: zone.zoneId,
        label: zone.title,
        nodeIds: memberNodeIds,
        width: ZONE_FRAME_MIN_WIDTH,
        x,
        y,
      }),
    );
  }

  // Keep any ordinary group frame's header bar cleanly below overlapping
  // Project Zone header bars so double-stacked top bars never collide.
  const clearedOrdinaryGroups = ordinaryGroups.map((group) => {
    let adjustedY = group.y;
    for (const zoneFrame of zoneFrames) {
      const horizOverlap =
        group.x < zoneFrame.x + zoneFrame.width &&
        group.x + group.width > zoneFrame.x;
      const headerBandOverlap =
        adjustedY >= zoneFrame.y - 16 &&
        adjustedY < zoneFrame.y + ZONE_HEADER_CLEARANCE;
      if (horizOverlap && headerBandOverlap) {
        adjustedY = zoneFrame.y + ZONE_HEADER_CLEARANCE;
      }
    }
    return adjustedY === group.y
      ? group
      : clampGroupGeometry({ ...group, y: adjustedY });
  });

  return [...clearedOrdinaryGroups, ...zoneFrames];
}

/**
 * Computes which active Project Context Zones a dragged node entered or left,
 * using its dropped center coordinate against authoritative zone frame geometry.
 * Always returns empty diffs for non-member node kinds (`task`/`automation`/`approval`).
 */
export function computeNodeZoneMembershipDiff(
  node: OpsCanvasNode | null | undefined,
  nextCenter: { readonly x: number; readonly y: number },
  activeZones: readonly OpsCanvasProjectZone[],
  zoneFrames: readonly OpsCanvasGroupGeometry[],
): NodeZoneMembershipDiff {
  const member = nodeToZoneMember(node);
  if (!member) {
    return { enteredZoneIds: [], leftZoneIds: [] };
  }

  const frameById = new Map<string, OpsCanvasGroupGeometry>();
  for (const frame of zoneFrames) {
    if (frame && typeof frame.id === "string") {
      frameById.set(frame.id, frame);
    }
  }

  const enteredZoneIds: string[] = [];
  const leftZoneIds: string[] = [];

  for (const zone of activeZones) {
    if (!zone || zone.archivedAt) continue;
    const frame = frameById.get(zone.zoneId);
    if (!frame) continue;
    const inside = isPointInsideGroup(nextCenter.x, nextCenter.y, frame);
    const isCurrentlyMember =
      member.kind === "room"
        ? new Set(safeStringList(zone.memberRoomIds)).has(member.id)
        : new Set(safeStringList(zone.memberAgentIds)).has(member.id);

    if (inside && !isCurrentlyMember) {
      enteredZoneIds.push(zone.zoneId);
    } else if (!inside && isCurrentlyMember) {
      leftZoneIds.push(zone.zoneId);
    }
  }

  return { enteredZoneIds, leftZoneIds };
}

function mobileStatusPriority(status: OpsCanvasNodeStatus): number {
  switch (status) {
    case "needs_you":
      return 0;
    case "working":
      return 1;
    case "error":
      return 2;
    case "waiting":
      return 3;
    case "done":
      return 4;
    default:
      return 5;
  }
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function compareMobileItems(
  a: OpsCanvasMobileOutlineItem,
  b: OpsCanvasMobileOutlineItem,
): number {
  const pDiff = mobileStatusPriority(a.status) - mobileStatusPriority(b.status);
  if (pDiff !== 0) return pDiff;
  const tDiff = parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt);
  if (tDiff !== 0) return tDiff;
  return a.nodeId.localeCompare(b.nodeId);
}

/**
 * Mirrors TeamHub Track B3 Go `BuildMobileOutline` sorting, section ordering,
 * red-light prioritization, and bounds 1:1 for seamless fallback when
 * `GET /ops-canvas/mobile-outline` returns 404/501/503 or is unmocked.
 */
export function buildFallbackMobileOutline(
  snapshot: OpsCanvasSnapshotResponse | null | undefined,
): OpsCanvasMobileOutlineResponse {
  const generatedAt = snapshot?.generatedAt ?? new Date().toISOString();
  const revision = snapshot?.revision ?? "fallback-outline";
  const nodes = Array.isArray(snapshot?.nodes)
    ? snapshot.nodes.filter((item): item is OpsCanvasNode =>
        Boolean(
          item && typeof item === "object" && typeof item.id === "string",
        ),
      )
    : [];
  const handoffWires = safeValidHandoffWires(snapshot?.handoffWires);
  const activeZones = safeActiveZones(snapshot?.zones);

  const roomToZones = new Map<string, string[]>();
  const agentToZones = new Map<string, string[]>();
  const appendUnique = (
    map: Map<string, string[]>,
    key: string,
    zid: string,
  ) => {
    const existing = map.get(key) ?? [];
    if (!existing.includes(zid)) {
      map.set(key, [...existing, zid]);
    }
  };
  for (const zone of activeZones) {
    for (const rid of zone.memberRoomIds) {
      appendUnique(roomToZones, rid, zone.zoneId);
    }
    for (const aid of zone.memberAgentIds) {
      appendUnique(agentToZones, aid, zone.zoneId);
    }
  }

  const resolveNodeZones = (
    rawRoomId?: unknown,
    rawAgentId?: unknown,
  ): string[] => {
    const roomId = safeIdString(rawRoomId);
    const agentId = safeIdString(rawAgentId);
    const matched = new Set<string>();
    if (roomId) {
      for (const zid of roomToZones.get(roomId) ?? []) matched.add(zid);
    }
    if (agentId) {
      for (const zid of agentToZones.get(agentId) ?? []) matched.add(zid);
    }
    return [...matched].sort();
  };

  const handoffMetaByApprovalId = new Map<
    string,
    {
      readonly wireId: string;
      readonly operationId: string;
      readonly roomId?: string;
      readonly agentId?: string;
    }
  >();
  for (const wire of handoffWires) {
    if (!wire || typeof wire !== "object" || !Array.isArray(wire.pendingRuns)) {
      continue;
    }
    for (const run of wire.pendingRuns) {
      if (
        !run ||
        run.status !== "awaiting_approval" ||
        !run.approvalRequestId
      ) {
        continue;
      }
      handoffMetaByApprovalId.set(run.approvalRequestId, {
        agentId: wire.target?.kind === "agent" ? wire.target.id : undefined,
        operationId: run.operationId,
        roomId: wire.target?.kind === "room" ? wire.target.id : undefined,
        wireId: wire.wireId,
      });
    }
  }

  const approvals: OpsCanvasMobileOutlineApprovalItem[] = [];
  const redLightByZone = new Map<string, number>();
  const seenApprovalNodeIds = new Set<string>();

  for (const node of nodes) {
    if (node.kind === "approval") {
      seenApprovalNodeIds.add(node.id);
      let kind: OpsCanvasMobileOutlineApprovalKind = "approval";
      let wireId: string | undefined;
      let operationId: string | undefined;
      let roomId = node.roomId;
      let agentId = node.agentId;
      const meta = node.approvalId
        ? handoffMetaByApprovalId.get(node.approvalId)
        : undefined;
      if (meta) {
        kind = "handoff_approval";
        wireId = meta.wireId;
        operationId = meta.operationId;
        roomId = roomId || meta.roomId;
        agentId = agentId || meta.agentId;
      }
      const matchedZones = resolveNodeZones(roomId, agentId);
      const primaryZone = matchedZones[0];
      for (const zid of matchedZones) {
        redLightByZone.set(zid, (redLightByZone.get(zid) ?? 0) + 1);
      }
      approvals.push({
        agentId,
        approvalId: node.approvalId,
        kind,
        nodeId: node.id,
        operationId,
        roomId,
        summary: truncateCodePoints(node.summary, 120),
        taskId: node.taskId,
        title: truncateCodePoints(node.title || node.id, 120),
        updatedAt: node.updatedAt,
        wireId,
        zoneId: primaryZone,
      });
      continue;
    }

    if (
      node.status === "needs_you" &&
      (!Array.isArray(node.blockedBy) || node.blockedBy.length === 0)
    ) {
      const matchedZones = resolveNodeZones(node.roomId, node.agentId);
      const primaryZone = matchedZones[0];
      for (const zid of matchedZones) {
        redLightByZone.set(zid, (redLightByZone.get(zid) ?? 0) + 1);
      }
      approvals.push({
        agentId: node.agentId,
        kind: "terminal_alert",
        nodeId: node.id,
        roomId: node.roomId,
        summary: truncateCodePoints(node.summary, 120),
        taskId: node.taskId,
        title: truncateCodePoints(node.title || node.id, 120),
        updatedAt: node.updatedAt,
        zoneId: primaryZone,
      });
    }
  }

  approvals.sort((a, b) => {
    const tDiff = parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt);
    if (tDiff !== 0) return tDiff;
    return a.nodeId.localeCompare(b.nodeId);
  });

  let truncated = false;
  const totalNeedsYou = approvals.length;
  const boundedApprovals =
    approvals.length > OPS_CANVAS_MOBILE_MAX_APPROVALS
      ? ((truncated = true),
        approvals.slice(0, OPS_CANVAS_MOBILE_MAX_APPROVALS))
      : approvals;

  const zoneItemsMap = new Map<string, OpsCanvasMobileOutlineItem[]>();
  const ungrouped: OpsCanvasMobileOutlineItem[] = [];

  for (const node of nodes) {
    if (node.kind === "approval" || seenApprovalNodeIds.has(node.id)) {
      continue;
    }
    const normalizedRoomId = safeIdString(node.roomId) || undefined;
    const normalizedAgentId = safeIdString(node.agentId) || undefined;
    const normalizedTaskId = safeIdString(node.taskId) || undefined;
    const matchedZones = resolveNodeZones(normalizedRoomId, normalizedAgentId);
    const item: OpsCanvasMobileOutlineItem = {
      agentId: normalizedAgentId,
      kind: node.kind,
      nodeId: node.id,
      roomId: normalizedRoomId,
      status: node.status,
      summary: truncateCodePoints(node.summary, 120),
      taskId: normalizedTaskId,
      title: truncateCodePoints(node.title || node.id, 120),
      updatedAt: node.updatedAt,
    };
    if (matchedZones.length > 0) {
      for (const zid of matchedZones) {
        const list = zoneItemsMap.get(zid) ?? [];
        list.push(item);
        zoneItemsMap.set(zid, list);
      }
      continue;
    }
    if (node.status === "done") continue;
    ungrouped.push(item);
  }

  let pausedZoneCount = 0;
  const zoneGroups: OpsCanvasMobileOutlineZoneGroup[] = activeZones.map(
    (zone) => {
      if (zone.paused) pausedZoneCount += 1;
      const items = [...(zoneItemsMap.get(zone.zoneId) ?? [])].sort(
        compareMobileItems,
      );
      const activeMemberCount = items.filter(
        (it) => it.status !== "done",
      ).length;
      const boundedItems =
        items.length > OPS_CANVAS_MOBILE_MAX_ITEMS_PER_ZONE
          ? ((truncated = true),
            items.slice(0, OPS_CANVAS_MOBILE_MAX_ITEMS_PER_ZONE))
          : items;
      return {
        activeMemberCount,
        color: zone.color,
        items: boundedItems,
        memberAgentCount: zone.memberAgentIds.length,
        memberRoomCount: zone.memberRoomIds.length,
        paused: zone.paused,
        redLightCount: redLightByZone.get(zone.zoneId) ?? 0,
        sharedWikiRefCount: zone.sharedWikiRefs.length,
        title: truncateCodePoints(
          zone.title,
          OPS_CANVAS_ZONE_MAX_TITLE_CODEPOINTS,
        ),
        zoneId: zone.zoneId,
      };
    },
  );

  zoneGroups.sort((a, b) => {
    if (a.redLightCount !== b.redLightCount) {
      return b.redLightCount - a.redLightCount;
    }
    if (a.paused !== b.paused) {
      return a.paused ? 1 : -1;
    }
    if (a.activeMemberCount !== b.activeMemberCount) {
      return b.activeMemberCount - a.activeMemberCount;
    }
    const titleDiff = a.title.localeCompare(b.title);
    if (titleDiff !== 0) return titleDiff;
    return a.zoneId.localeCompare(b.zoneId);
  });

  const totalZoneCount = zoneGroups.length;
  const boundedZones =
    zoneGroups.length > OPS_CANVAS_MOBILE_MAX_ZONES
      ? ((truncated = true), zoneGroups.slice(0, OPS_CANVAS_MOBILE_MAX_ZONES))
      : zoneGroups;

  ungrouped.sort(compareMobileItems);
  const totalActiveItems = ungrouped.length;
  const boundedActiveItems =
    ungrouped.length > OPS_CANVAS_MOBILE_MAX_ACTIVE_ITEMS
      ? ((truncated = true),
        ungrouped.slice(0, OPS_CANVAS_MOBILE_MAX_ACTIVE_ITEMS))
      : ungrouped;

  return {
    activeItems: boundedActiveItems,
    counts: {
      activeItemCount: totalActiveItems,
      needsYouCount: totalNeedsYou,
      pausedZoneCount,
      truncated,
      zoneCount: totalZoneCount,
    },
    generatedAt,
    needsYouApprovals: boundedApprovals,
    revision,
    sectionOrder: ["needs_you_approvals", "zones", "active_items"],
    zones: boundedZones,
  };
}
