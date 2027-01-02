import type {
  LiveStudioAgentEntry,
  LiveStudioHandoffEdge,
  StudioAgentState,
} from "./types";

/**
 * Unified 2.5D Day-Night Cinema Palette (WCAG AA/AAA verified).
 * Kept in TypeScript so Canvas renderers and SVG layers stay strictly aligned
 * without introducing arbitrary hex utilities into `.tsx` files.
 */
export const CINEMA_PALETTE = {
  // Frame shell (Town warm obsidian)
  shellBg: "#1B1B18",
  shellBorder: "rgba(245, 184, 76, 0.2)",

  // Sky & atmosphere (23:00 -> 06:30)
  nightSkyTop: "#0C101D",
  nightSkyMid: "#121726",
  nightSkyHorizon: "#1D243C",
  preDawnTop: "#1E2540",
  preDawnMid: "#2E3554",
  preDawnHorizon: "#6E566A",
  dawnSkyTop: "#4B5D84",
  dawnSkyMid: "#C48458",
  dawnSkyHorizon: "#F5C470",
  daySkyTop: "#334866",
  daySkyMid: "#5A7394",
  daySkyHorizon: "#E3B474",

  // Volumetric dawn sunbeam (32 deg diagonal)
  dawnBeam: "rgba(245, 184, 76, 0.24)",
  dawnBeamSoft: "rgba(245, 184, 76, 0.08)",
  dawnMote: "#FFE5A3",

  // 2.5D Warm Wood Room architecture
  wallUpper: "#28221D",
  wallLower: "#201B17",
  wallTrim: "#46392F",
  windowFrame: "#3D3128",
  windowFrameHighlight: "#5A4A3E",
  woodFloor: "#221D1A",
  woodFloorPlank: "#2B2420",
  woodFloorSeam: "#181412",
  aisleRug: "#2E2520",
  aisleRugBorder: "#4A3C32",

  // 2.5D Extruded Wooden Desks
  deskSurface: "#4B3E34",
  deskBevel: "#6A584A",
  deskExtrusion: "#342A23",
  deskLeg: "#1B1613",
  monitorBody: "#11110F",
  monitorBezel: "#23231F",

  // Frosted warm obsidian cards (AA/AAA: 15.8:1 & 10.6:1)
  cardBg: "#1B1B18",
  cardBgAlpha: "rgba(27, 27, 24, 0.92)",
  cardBorder: "rgba(248, 245, 238, 0.16)",
  textPrimary: "#F8F5EE",
  textSecondary: "#C5C4BC",

  // Warm dawn ivory accent card tokens (AA/AAA: 17.4:1 / 7.6:1 / 5.5:1)
  ivoryBg: "#FFFDF8",
  ivoryPrimary: "#1A1816",
  ivorySecondary: "#57524A",
  ivoryAmber: "#9A5800",

  // 7-State Accents (AA/AAA on #1B1B18)
  stateWorking: "#5BB8FF",
  stateLookAround: "#5BB8FF",
  stateNeedsYou: "#F5B84C",
  stateError: "#FF7B6B",
  stateWaitingQuota: "#F5B84C",
  stateDone: "#6EE08E",
  stateIdle: "#A3A29A",

  // Handoff lanes & props
  protocolCopper: "#C68B59",
  floorShadow: "rgba(0, 0, 0, 0.34)",
  smokeDark: "#505666",
  smokeLight: "#878EA0",
  lampWarm: "#F5B84C",
  plantLeaf: "#4E7A56",
  plantPot: "#8E553D",
  bookshelfWood: "#3B2E26",
} as const;

export type StudioLayoutVariant = "compact-loft" | "open-studio";

export interface StudioDeskSlot {
  readonly col: number;
  readonly row: number;
  /** Center X in normalized 1000x560 stage coordinates. */
  readonly x: number;
  /** Center Y in normalized 1000x560 stage coordinates. */
  readonly y: number;
  /** Perspective depth scale factor (back row slightly smaller, front row slightly larger). */
  readonly depthScale: number;
}

const STATE_PRIORITY: Readonly<Record<StudioAgentState, number>> = {
  needs_you: 0,
  error: 1,
  working: 2,
  look_around: 3,
  waiting_quota: 4,
  done: 5,
  idle: 6,
};

export const MAX_SEATED_DESKS = 6;

/**
 * Ranks Agents for adaptive 2.5D studio seating:
 * `needs_you` > `error` (higher streak first) > `working` > `look_around` >
 * `waiting_quota` > `done` > `idle`, preserving relative order on ties.
 */
export function rankStudioAgents(agents: readonly LiveStudioAgentEntry[]): {
  readonly layoutVariant: StudioLayoutVariant;
  readonly overflow: readonly LiveStudioAgentEntry[];
  readonly seated: readonly LiveStudioAgentEntry[];
} {
  if (agents.length <= MAX_SEATED_DESKS) {
    return {
      layoutVariant: agents.length <= 3 ? "compact-loft" : "open-studio",
      overflow: [],
      seated: agents,
    };
  }

  const indexed = agents.map((agent, index) => ({ agent, index }));
  indexed.sort((a, b) => {
    const pa = STATE_PRIORITY[a.agent.state];
    const pb = STATE_PRIORITY[b.agent.state];
    if (pa !== pb) return pa - pb;
    if (a.agent.state === "error" && b.agent.state === "error") {
      if (a.agent.error_streak !== b.agent.error_streak) {
        return b.agent.error_streak - a.agent.error_streak;
      }
    }
    return a.index - b.index;
  });

  return {
    layoutVariant: "open-studio",
    overflow: indexed.slice(MAX_SEATED_DESKS).map((entry) => entry.agent),
    seated: indexed.slice(0, MAX_SEATED_DESKS).map((entry) => entry.agent),
  };
}

/**
 * Computes 2.5D staggered diorama coordinates inside the canonical `1000x560`
 * Live Studio stage coordinate space:
 * - 1-3 bots ("Compact Twin-Window Loft"): centered hero row with generous breathing room
 * - 4-6 bots ("Open 6-Desk Miniature Studio"): two staggered depth rows flanking a central patrol & vacuum aisle
 */
export function computeLiveStageSlots(count: number): StudioDeskSlot[] {
  const clamped = Math.max(0, Math.min(MAX_SEATED_DESKS, count));
  if (clamped === 0) return [];

  if (clamped === 1) {
    return [{ col: 0, depthScale: 1.06, row: 0, x: 500, y: 345 }];
  }
  if (clamped === 2) {
    return [
      { col: 0, depthScale: 1.02, row: 0, x: 325, y: 342 },
      { col: 1, depthScale: 1.02, row: 0, x: 675, y: 342 },
    ];
  }
  if (clamped === 3) {
    return [
      { col: 0, depthScale: 0.98, row: 0, x: 225, y: 332 },
      { col: 1, depthScale: 1.03, row: 0, x: 500, y: 358 },
      { col: 2, depthScale: 0.98, row: 0, x: 775, y: 332 },
    ];
  }

  // 4-6 bots: Open 6-Desk Miniature Studio (back row + staggered front row)
  const backCount = clamped === 4 ? 2 : 3;
  const frontCount = clamped - backCount;
  const slots: StudioDeskSlot[] = [];

  const backXs = backCount === 2 ? [315, 685] : [205, 500, 795];
  for (let col = 0; col < backCount; col += 1) {
    slots.push({
      col,
      depthScale: 0.94,
      row: 0,
      x: backXs[col]!,
      y: 252,
    });
  }

  const frontXs =
    frontCount === 1 ? [500] : frontCount === 2 ? [340, 660] : [232, 500, 768];
  for (let col = 0; col < frontCount; col += 1) {
    slots.push({
      col,
      depthScale: 1.03,
      row: 1,
      x: frontXs[col]!,
      y: 432,
    });
  }

  return slots;
}

export type HandoffLaneMode = "smart" | "xray" | "hidden";

export type HandoffSpotlightRole = "out" | "in" | "both";

export interface HandoffPoint {
  readonly x: number;
  readonly y: number;
}

export interface HandoffLaneGeometry {
  readonly control: HandoffPoint;
  readonly end: HandoffPoint;
  readonly floorControl: HandoffPoint;
  readonly floorEnd: HandoffPoint;
  readonly floorPathD: string;
  readonly floorStart: HandoffPoint;
  readonly midpoint: HandoffPoint;
  readonly pathD: string;
  readonly start: HandoffPoint;
}

export function cycleHandoffLaneMode(
  current: HandoffLaneMode,
): HandoffLaneMode {
  if (current === "smart") return "xray";
  if (current === "xray") return "hidden";
  return "smart";
}

/**
 * Computes deterministic fallback coordinates for an Agent card inside an
 * N-column responsive grid when DOM bounds are unavailable (e.g. SSR or jsdom).
 */
export function computeGridFallbackPoint(
  index: number,
  total: number,
  cols: number,
  stageWidth: number,
  stageHeight: number,
): HandoffPoint {
  const effectiveCols = Math.max(1, Math.min(cols, Math.max(1, total)));
  const rows = Math.max(1, Math.ceil(Math.max(1, total) / effectiveCols));
  const col = index % effectiveCols;
  const row = Math.floor(index / effectiveCols);
  return {
    x: ((col + 0.5) / effectiveCols) * stageWidth,
    y: ((row + 0.44) / rows) * stageHeight,
  };
}

/**
 * Computes a dual-layer aerial Bézier curve PLUS its projected flat floor
 * shadow arc. Uses the directed perpendicular normal from `from -> to` so
 * reciprocal edges (`A -> B` and `B -> A`) split symmetrically to opposite
 * sides of the chord with zero visual overlap.
 */
export function computeHandoffLaneGeometry(
  from: HandoffPoint,
  to: HandoffPoint,
  options: {
    readonly aerialLift?: number;
    readonly anchorOffsetY?: number;
    readonly floorDropY?: number;
    readonly lateralOffset?: number;
    readonly maxControlY?: number;
    readonly minControlY?: number;
    readonly parallelIndex?: number;
  } = {},
): HandoffLaneGeometry {
  const {
    aerialLift = 72,
    anchorOffsetY = 26,
    floorDropY = 66,
    lateralOffset = 34,
    maxControlY,
    minControlY,
    parallelIndex = 0,
  } = options;

  const startY = from.y - anchorOffsetY;
  const endY = to.y - anchorOffsetY;
  const dx = to.x - from.x;
  const dy = endY - startY;
  const len = Math.max(1, Math.hypot(dx, dy));

  // Directed left-hand normal: automatically flips sign for B -> A vs A -> B.
  const nx = -dy / len;
  const ny = dx / len;
  const splitMag = lateralOffset + parallelIndex * 18;

  const midX = (from.x + to.x) * 0.5;
  const midY = (startY + endY) * 0.5;

  // Lift smoothly into the aerial plane while preserving asymmetric split.
  const lift = Math.min(aerialLift, Math.max(20, len * 0.22));
  let controlY = midY + ny * splitMag - lift;
  if (minControlY !== undefined) {
    controlY = Math.max(minControlY, controlY);
  }
  if (maxControlY !== undefined) {
    controlY = Math.min(maxControlY, controlY);
  }
  const control: HandoffPoint = {
    x: midX + nx * splitMag,
    y: controlY,
  };

  const start: HandoffPoint = { x: from.x, y: startY };
  const end: HandoffPoint = { x: to.x, y: endY };
  const midpoint = evalQuadBezier(start, control, end, 0.5);

  const floorStart: HandoffPoint = { x: from.x, y: from.y + floorDropY * 0.55 };
  const floorEnd: HandoffPoint = { x: to.x, y: to.y + floorDropY * 0.55 };
  const floorControl: HandoffPoint = {
    x: midX + nx * (splitMag * 0.65),
    y: (floorStart.y + floorEnd.y) * 0.5 + ny * (splitMag * 0.45),
  };

  const fmt = (n: number) => Math.round(n * 10) / 10;

  return {
    control,
    end,
    floorControl,
    floorEnd,
    floorPathD: `M ${fmt(floorStart.x)} ${fmt(floorStart.y)} Q ${fmt(floorControl.x)} ${fmt(floorControl.y)} ${fmt(floorEnd.x)} ${fmt(floorEnd.y)}`,
    floorStart,
    midpoint,
    pathD: `M ${fmt(start.x)} ${fmt(start.y)} Q ${fmt(control.x)} ${fmt(control.y)} ${fmt(end.x)} ${fmt(end.y)}`,
    start,
  };
}

export {
  routeHandoffLaneAroundCards,
  type HandoffObstacleRect,
} from "./handoff-lane-routing";

/** Evaluates a point on a quadratic Bézier curve at `t in [0, 1]`. */
export function evalQuadBezier(
  p0: HandoffPoint,
  p1: HandoffPoint,
  p2: HandoffPoint,
  t: number,
): HandoffPoint {
  const clamped = Math.max(0, Math.min(1, t));
  const u = 1 - clamped;
  return {
    x: u * u * p0.x + 2 * u * clamped * p1.x + clamped * clamped * p2.x,
    y: u * u * p0.y + 2 * u * clamped * p1.y + clamped * clamped * p2.y,
  };
}

/** Evaluates the curve tangent angle in radians at `t in [0, 1]`. */
export function evalQuadBezierTangentRad(
  p0: HandoffPoint,
  p1: HandoffPoint,
  p2: HandoffPoint,
  t: number,
): number {
  const clamped = Math.max(0, Math.min(1, t));
  const u = 1 - clamped;
  const dx = 2 * u * (p1.x - p0.x) + 2 * clamped * (p2.x - p1.x);
  const dy = 2 * u * (p1.y - p0.y) + 2 * clamped * (p2.y - p1.y);
  return Math.atan2(dy, dx);
}

/**
 * Temporal heat decay from `occurred_at`: hot recent handoffs (`<= 5 min`)
 * return `1.0`, gradually cooling to a warm `0.42` afterglow over 2 hours so
 * older lanes never create screen-wide light pollution.
 */
export function computeHandoffHeat(
  occurredAt: string | undefined,
  nowMs: number,
): number {
  if (!occurredAt) return 0.72;
  const parsed = Date.parse(occurredAt);
  if (!Number.isFinite(parsed)) return 0.72;
  const ageMin = Math.max(0, (nowMs - parsed) / 60_000);
  if (ageMin <= 5) return 1;
  if (ageMin >= 120) return 0.42;
  const ratio = (ageMin - 5) / 115;
  return Math.round((1 - ratio * 0.58) * 100) / 100;
}

/**
 * Classifies connected desks around a hovered/focused Agent into `out`, `in`,
 * or `both` (bidirectional) spotlight roles.
 */
export function classifyHandoffSpotlight(
  focusedActorId: string | null,
  edges: readonly LiveStudioHandoffEdge[],
): {
  readonly connectedEdgeIndices: ReadonlySet<number>;
  readonly rolesByActor: ReadonlyMap<string, HandoffSpotlightRole>;
} {
  const connectedEdgeIndices = new Set<number>();
  const rolesByActor = new Map<string, HandoffSpotlightRole>();
  if (!focusedActorId) {
    return { connectedEdgeIndices, rolesByActor };
  }

  const addRole = (actorId: string, role: "in" | "out") => {
    const existing = rolesByActor.get(actorId);
    if (!existing) {
      rolesByActor.set(actorId, role);
    } else if (existing !== role) {
      rolesByActor.set(actorId, "both");
    }
  };

  edges.forEach((edge, index) => {
    if (edge.from_actor_id === focusedActorId) {
      connectedEdgeIndices.add(index);
      addRole(edge.to_actor_id, "in");
    } else if (edge.to_actor_id === focusedActorId) {
      connectedEdgeIndices.add(index);
      addRole(edge.from_actor_id, "out");
    }
  });

  return { connectedEdgeIndices, rolesByActor };
}

/**
 * Produces a privacy-safe label for the Flight Pill. When `redact` is true,
 * private raw labels (which could contain repo/client names) are replaced by a
 * generic localized kind label.
 */
export function formatPrivacySafeHandoffLabel(
  edge: Pick<LiveStudioHandoffEdge, "kind" | "label">,
  options: {
    readonly liveFallback: string;
    readonly maxLength?: number;
    readonly protocolFallback: string;
    readonly redact: boolean;
  },
): string {
  const fallback =
    edge.kind === "recent_handoff"
      ? options.liveFallback
      : options.protocolFallback;
  if (options.redact || !edge.label?.trim()) {
    return fallback;
  }
  const clean = edge.label.trim().replace(/\s+/gu, " ");
  const limit = options.maxLength ?? 52;
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

/** Formats relative time since `occurred_at` for the Flight Pill. */
export function formatHandoffRelativeTime(
  occurredAt: string | undefined,
  nowMs: number,
  labels: {
    readonly hoursAgo: (count: number) => string;
    readonly justNow: string;
    readonly minutesAgo: (count: number) => string;
  },
): string | null {
  if (!occurredAt) return null;
  const parsed = Date.parse(occurredAt);
  if (!Number.isFinite(parsed)) return null;
  const diffMin = Math.max(0, Math.floor((nowMs - parsed) / 60_000));
  if (diffMin < 1) return labels.justNow;
  if (diffMin < 60) return labels.minutesAgo(diffMin);
  return labels.hoursAgo(Math.min(24, Math.floor(diffMin / 60)));
}

/**
 * Lifts muted mascot background hex colors into luminous high-contrast hues
 * so dual-actor handoff arcs glow cleanly over the dark timber cinema stage.
 */
export function brightenCinemaAccent(hex: string): string {
  const match = /^#?([0-9a-fA-F]{6})$/u.exec(hex.trim());
  if (!match) return CINEMA_PALETTE.stateWorking;
  const raw = match[1]!;
  const r = Number.parseInt(raw.slice(0, 2), 16);
  const g = Number.parseInt(raw.slice(2, 4), 16);
  const b = Number.parseInt(raw.slice(4, 6), 16);
  // Mix 44% toward warm ivory while preserving chromatic saturation.
  const lift = (channel: number) =>
    Math.min(255, Math.round(channel + (255 - channel) * 0.44));
  const hexByte = (value: number) => value.toString(16).padStart(2, "0");
  return `#${hexByte(lift(r))}${hexByte(lift(g))}${hexByte(lift(b))}`;
}
