import type { LiveStudioHandoffEdge } from "@/features/live-studio/types";

import type {
  ResolvedTowerScale,
  TowerAgentPlacement,
  TowerAgentRecord,
  TowerColliderRect,
  TowerConferenceSeat,
  TowerDeskSlot,
  TowerFloorPlan,
  TowerMeetingGroup,
  TowerPoint2D,
  TowerRouteStep,
  TowerScalePreference,
  TowerSpatialPlan,
  TowerZoneAnchor,
  TowerZoneKind,
} from "./types";

export const LOFT_MAX_AUTO_AGENTS = 8;
export const TOWER_AGENTS_PER_FLOOR = 8;
export const FLOOR_HEIGHT = 3.4;
export const BASEMENT_HEIGHT = 3.2;
export const ROOFTOP_HEIGHT = 2.6;
export const FOOTPRINT_WIDTH = 13.6;
export const FOOTPRINT_DEPTH = 9.4;
export const ELEVATOR_X = 7.82;
export const ELEVATOR_Z = -2.4;
export const STAIRS_X = 5.55;
export const STAIRS_Z = -1.0;
export const STAIRS_FOOT_Z = 0.55;
export const STAIRS_TOP_Z = -2.55;
export const STAIRWELL_MIN_X = 4.9;
export const STAIRWELL_MAX_X = 6.2;
export const STAIRWELL_MIN_Z = -2.55;
export const STAIRWELL_MAX_Z = 0.75;

const HALF_W = FOOTPRINT_WIDTH / 2;
const HALF_D = FOOTPRINT_DEPTH / 2;

const ACTIVE_MEETING_STATES = new Set([
  "working",
  "needs_you",
  "look_around",
  "done",
]);

/** Stable 32-bit FNV-1a hash used for deterministic desk and species assignment. */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Resolves `"loft"` (<=8 agents) vs `"tower"` (>=9 agents) unless overridden. */
export function resolveTowerScale(
  preference: TowerScalePreference,
  agentCount: number,
): ResolvedTowerScale {
  if (preference === "loft" || preference === "tower") {
    return preference;
  }
  return agentCount <= LOFT_MAX_AUTO_AGENTS ? "loft" : "tower";
}

function buildOfficeDeskSlots(
  floorId: string,
  includeHeroDesk: boolean,
): {
  readonly deskSlots: readonly TowerDeskSlot[];
  readonly colliders: readonly TowerColliderRect[];
} {
  // 8 workstation bays arranged in 2 calm rows facing forward (+Z) or slightly inward,
  // leaving a generous central aisle and right-side circulation lane to stairs/elevator.
  const specs: readonly {
    readonly x: number;
    readonly z: number;
    readonly seatOffsetZ: number;
    readonly facingYaw: number;
  }[] = [
    // Back row (near -Z wall): Slot 0 is the prime 2F Hero Desk for Another Me
    { x: -4.4, z: -2.4, seatOffsetZ: 0.92, facingYaw: Math.PI },
    { x: -1.6, z: -2.4, seatOffsetZ: 0.92, facingYaw: Math.PI },
    { x: 1.0, z: -2.4, seatOffsetZ: 0.92, facingYaw: Math.PI },
    { x: 3.3, z: -2.4, seatOffsetZ: 0.92, facingYaw: Math.PI },
    // Front row (closer to cutaway edge): crisp diorama visibility
    { x: -4.4, z: 1.4, seatOffsetZ: 0.92, facingYaw: Math.PI },
    { x: -1.6, z: 1.4, seatOffsetZ: 0.92, facingYaw: Math.PI },
    { x: 1.0, z: 1.4, seatOffsetZ: 0.92, facingYaw: Math.PI },
    { x: 3.3, z: 1.4, seatOffsetZ: 0.92, facingYaw: Math.PI },
  ];

  const deskSlots: TowerDeskSlot[] = [];
  const colliders: TowerColliderRect[] = [];

  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const isHero = includeHeroDesk && i === 0;
    const halfDeskW = isHero ? 1.05 : 0.88;
    const halfDeskD = isHero ? 0.52 : 0.44;
    deskSlots.push({
      id: `${floorId}-desk-${i}`,
      floorId,
      slotIndex: i,
      isHero,
      deskPosition: { x: spec.x, z: spec.z },
      seatPosition: { x: spec.x, z: spec.z + spec.seatOffsetZ },
      facingYaw: spec.facingYaw,
    });
    colliders.push({
      minX: spec.x - halfDeskW,
      maxX: spec.x + halfDeskW,
      minZ: spec.z - halfDeskD,
      maxZ: spec.z + halfDeskD,
    });
    if (isHero) {
      // Hero desk L-return wing sits strictly to the left of main desktop
      colliders.push({
        minX: spec.x - 1.65,
        maxX: spec.x - 0.98,
        minZ: spec.z - 0.24,
        maxZ: spec.z + 0.68,
      });
    }
  }

  return { deskSlots, colliders };
}

function buildLobbyFloor(
  scale: ResolvedTowerScale,
  yBase: number,
  levelIndex: number,
): TowerFloorPlan {
  // 1F: Left-rear Coffee Bar & Vinyl Corner, Left-front Lounge & Arcade,
  // Center-right 6-seat Long Conference Table, Far-right Transit (Stairs or Elevator).
  const tableX = 1.0;
  const tableZ = 0.6;
  const conferenceSeats: TowerConferenceSeat[] = [
    // North side of long conference table (facing +Z)
    {
      seatIndex: 0,
      position: { x: tableX - 1.35, z: tableZ - 1.15 },
      facingYaw: 0,
    },
    { seatIndex: 1, position: { x: tableX, z: tableZ - 1.15 }, facingYaw: 0 },
    {
      seatIndex: 2,
      position: { x: tableX + 1.35, z: tableZ - 1.15 },
      facingYaw: 0,
    },
    // South side of long conference table (facing -Z)
    {
      seatIndex: 3,
      position: { x: tableX - 1.35, z: tableZ + 1.15 },
      facingYaw: Math.PI,
    },
    {
      seatIndex: 4,
      position: { x: tableX, z: tableZ + 1.15 },
      facingYaw: Math.PI,
    },
    {
      seatIndex: 5,
      position: { x: tableX + 1.35, z: tableZ + 1.15 },
      facingYaw: Math.PI,
    },
  ];

  const breakSpots: TowerZoneAnchor[] = [
    {
      kind: "coffee",
      floorId: "1F",
      position: { x: -4.6, z: -1.4 },
      facingYaw: Math.PI,
    },
    {
      kind: "vinyl",
      floorId: "1F",
      position: { x: -2.4, z: -2.6 },
      facingYaw: Math.PI,
    },
    {
      kind: "arcade",
      floorId: "1F",
      position: { x: -5.2, z: 2.0 },
      facingYaw: -Math.PI / 2,
    },
    {
      kind: "lounge",
      floorId: "1F",
      position: { x: -3.3, z: 3.15 },
      facingYaw: Math.PI,
    },
    {
      kind: "coffee",
      floorId: "1F",
      position: { x: -3.5, z: -1.3 },
      facingYaw: Math.PI,
    },
  ];

  const colliders: TowerColliderRect[] = [
    // Long conference table
    {
      minX: tableX - 2.05,
      maxX: tableX + 2.05,
      minZ: tableZ - 0.65,
      maxZ: tableZ + 0.65,
    },
    // Coffee bar counter
    { minX: -5.9, maxX: -3.1, minZ: -3.7, maxZ: -2.1 },
    // Lounge sofa & low coffee table
    { minX: -4.4, maxX: -2.2, minZ: 1.0, maxZ: 2.8 },
    // Arcade cabinet
    { minX: -6.1, maxX: -5.45, minZ: 1.4, maxZ: 2.6 },
  ];

  const transitAnchor: TowerPoint2D =
    scale === "tower" ? { x: 6.15, z: ELEVATOR_Z } : { x: STAIRS_X, z: 1.35 };

  return {
    id: "1F",
    label: "1F",
    kind: "lobby",
    levelIndex,
    yBase,
    height: FLOOR_HEIGHT,
    width: FOOTPRINT_WIDTH,
    depth: FOOTPRINT_DEPTH,
    deskSlots: [],
    conferenceSeats,
    breakSpots,
    transitAnchor,
    colliders,
  };
}

function buildBasementFloor(yBase: number): TowerFloorPlan {
  const breakSpots: TowerZoneAnchor[] = [
    {
      kind: "basement",
      floorId: "B1",
      position: { x: -1.8, z: 1.5 },
      facingYaw: Math.PI,
    },
    {
      kind: "basement",
      floorId: "B1",
      position: { x: 2.2, z: 1.5 },
      facingYaw: Math.PI,
    },
  ];
  const colliders: TowerColliderRect[] = [
    // Back-wall compute racks (5 racks + front bezels & LED strips)
    { minX: -5.4, maxX: 3.75, minZ: -3.8, maxZ: -2.45 },
    // Left-wall forward compute/energy cabinets
    { minX: -6.35, maxX: -5.1, minZ: -0.65, maxZ: 2.75 },
    // Central forward-shifted telemetry console
    { minX: -0.85, maxX: 1.65, minZ: 0.65, maxZ: 1.85 },
  ];
  return {
    id: "B1",
    label: "B1",
    kind: "basement",
    levelIndex: 0,
    yBase,
    height: BASEMENT_HEIGHT,
    width: FOOTPRINT_WIDTH,
    depth: FOOTPRINT_DEPTH,
    deskSlots: [],
    conferenceSeats: [],
    breakSpots,
    transitAnchor: { x: 6.15, z: ELEVATOR_Z },
    colliders,
  };
}

function buildRooftopFloor(yBase: number, levelIndex: number): TowerFloorPlan {
  const breakSpots: TowerZoneAnchor[] = [
    {
      kind: "rooftop",
      floorId: "RT",
      position: { x: -2.8, z: 0.5 },
      facingYaw: 0,
    },
    {
      kind: "rooftop",
      floorId: "RT",
      position: { x: 0.6, z: 0.8 },
      facingYaw: Math.PI / 6,
    },
    {
      kind: "rooftop",
      floorId: "RT",
      position: { x: 2.8, z: -0.9 },
      facingYaw: -Math.PI / 4,
    },
  ];
  const colliders: TowerColliderRect[] = [
    // Planter boxes
    { minX: -5.6, maxX: -4.2, minZ: -3.4, maxZ: -1.6 },
    { minX: -0.9, maxX: 1.1, minZ: -3.2, maxZ: -2.0 },
  ];
  return {
    id: "RT",
    label: "RT",
    kind: "rooftop",
    levelIndex,
    yBase,
    height: ROOFTOP_HEIGHT,
    width: FOOTPRINT_WIDTH,
    depth: FOOTPRINT_DEPTH,
    deskSlots: [],
    conferenceSeats: [],
    breakSpots,
    transitAnchor: { x: 6.15, z: ELEVATOR_Z },
    colliders,
  };
}

/**
 * Finds the highest-priority active group-chat meeting so participating agents
 * gather around the 1F long conference table with open laptops.
 */
export function detectActiveMeetingGroup(
  agents: readonly TowerAgentRecord[],
  handoffEdges: readonly LiveStudioHandoffEdge[],
): TowerMeetingGroup | null {
  const agentById = new Map<string, TowerAgentRecord>();
  for (const agent of agents) {
    agentById.set(agent.actorId, agent);
  }

  const participantsByRoom = new Map<
    string,
    { roomName: string | null; ids: Set<string> }
  >();

  // 1. Agents actively sharing the same unarchived group chat room_id.
  for (const agent of agents) {
    if (!agent.roomId || !agent.isGroupRoom) continue;
    if (!ACTIVE_MEETING_STATES.has(agent.state)) continue;
    const entry = participantsByRoom.get(agent.roomId) ?? {
      roomName: agent.roomName?.trim() || null,
      ids: new Set<string>(),
    };
    entry.ids.add(agent.actorId);
    participantsByRoom.set(agent.roomId, entry);
  }

  // 2. Agents connected by handoff_edges on an active group room.
  for (const edge of handoffEdges) {
    if (!edge.room_id) continue;
    const from = agentById.get(edge.from_actor_id);
    const to = agentById.get(edge.to_actor_id);
    if (!from || !to) continue;
    const isGroup = from.isGroupRoom || to.isGroupRoom;
    if (!isGroup) continue;
    const roomName =
      (from.roomId === edge.room_id ? from.roomName?.trim() || null : null) ??
      (to.roomId === edge.room_id ? to.roomName?.trim() || null : null) ??
      null;
    const entry = participantsByRoom.get(edge.room_id) ?? {
      roomName,
      ids: new Set<string>(),
    };
    entry.ids.add(from.actorId);
    entry.ids.add(to.actorId);
    participantsByRoom.set(edge.room_id, entry);
  }

  // Pick the group room with the most active participants (stable tie-break by roomId).
  let best: { roomId: string; roomName: string | null; ids: string[] } | null =
    null;
  for (const [roomId, bucket] of participantsByRoom) {
    if (bucket.ids.size < 2) continue;
    const ids = [...bucket.ids].sort();
    if (
      !best ||
      ids.length > best.ids.length ||
      (ids.length === best.ids.length && roomId < best.roomId)
    ) {
      best = { roomId, roomName: bucket.roomName, ids };
    }
  }

  if (!best) return null;

  const participantIds = best.ids.slice(0, 6);
  const participantNames = participantIds.map(
    (id) => agentById.get(id)?.displayName ?? id,
  );

  return {
    roomId: best.roomId,
    roomName: best.roomName,
    participantIds,
    participantNames,
  };
}

/**
 * Builds the complete deterministic spatial layout for either Studio Loft or
 * Multi-Story Cutaway Tower, assigning desks via stable FNV-1a hashing and
 * routing active group-chat collaborators to the 1F conference table.
 */
export function buildTowerSpatialPlan(
  agents: readonly TowerAgentRecord[],
  handoffEdges: readonly LiveStudioHandoffEdge[],
  scalePreference: TowerScalePreference,
): TowerSpatialPlan {
  const scale = resolveTowerScale(scalePreference, agents.length);
  const floors: TowerFloorPlan[] = [];
  let cursorY = 0;

  if (scale === "tower") {
    floors.push(buildBasementFloor(cursorY));
    cursorY += BASEMENT_HEIGHT;
  }

  floors.push(buildLobbyFloor(scale, cursorY, floors.length));
  cursorY += FLOOR_HEIGHT;

  // Office floors: Loft has a single cozy 2F work gallery;
  // Tower has at least 2F and 3F (auto-growing at 8 agents per floor).
  const minOfficeFloors = scale === "tower" ? 2 : 1;
  const requiredOfficeFloors = Math.max(
    minOfficeFloors,
    Math.ceil(Math.max(agents.length, 1) / TOWER_AGENTS_PER_FLOOR),
  );
  const officeFloorCount = scale === "loft" ? 1 : requiredOfficeFloors;

  const allDeskSlots: TowerDeskSlot[] = [];
  for (let i = 0; i < officeFloorCount; i += 1) {
    const floorNumber = i + 2;
    const floorId = `${floorNumber}F`;
    const { deskSlots, colliders: baseColliders } = buildOfficeDeskSlots(
      floorId,
      i === 0,
    );
    const colliders: TowerColliderRect[] =
      scale === "loft" && floorId === "2F"
        ? [
            ...baseColliders,
            // Open mezzanine stairwell cutout on 2F so 2D A* routes around it cleanly
            {
              minX: STAIRWELL_MIN_X,
              maxX: STAIRWELL_MAX_X,
              minZ: STAIRWELL_MIN_Z,
              maxZ: STAIRWELL_MAX_Z,
            },
          ]
        : [...baseColliders];
    const transitAnchor: TowerPoint2D =
      scale === "tower"
        ? { x: 6.15, z: ELEVATOR_Z }
        : { x: STAIRS_X, z: -3.25 };
    floors.push({
      id: floorId,
      label: floorId,
      kind: "office",
      levelIndex: floors.length,
      yBase: cursorY,
      height: FLOOR_HEIGHT,
      width: FOOTPRINT_WIDTH,
      depth: FOOTPRINT_DEPTH,
      deskSlots,
      conferenceSeats: [],
      breakSpots: [
        {
          kind: "lounge",
          floorId,
          position: { x: 4.8, z: 0.1 },
          facingYaw: -Math.PI / 2,
        },
      ],
      transitAnchor,
      colliders,
    });
    allDeskSlots.push(...deskSlots);
    cursorY += FLOOR_HEIGHT;
  }

  if (scale === "tower") {
    floors.push(buildRooftopFloor(cursorY, floors.length));
    cursorY += ROOFTOP_HEIGHT;
  }

  const floorById = new Map<string, TowerFloorPlan>();
  for (const floor of floors) {
    floorById.set(floor.id, floor);
  }

  // Deterministic desk assignment:
  // 1. Another Me always takes 2F hero slot (index 0).
  // 2. Remaining agents claim slots by stable FNV-1a hash with linear probing,
  //    sorted by actorId so order of API array never shuffles existing desks.
  const occupiedSlots = new Set<number>();
  const assignedSlotByActor = new Map<string, TowerDeskSlot>();

  const anotherMe = agents.find((agent) => agent.isAnotherMe);
  if (anotherMe && allDeskSlots[0]) {
    occupiedSlots.add(0);
    assignedSlotByActor.set(anotherMe.actorId, allDeskSlots[0]);
  }

  const others = agents
    .filter((agent) => agent.actorId !== anotherMe?.actorId)
    .sort((a, b) => a.actorId.localeCompare(b.actorId));

  for (const agent of others) {
    if (allDeskSlots.length === 0) break;
    const startIdx = fnv1a32(agent.actorId) % allDeskSlots.length;
    let chosenIdx = -1;
    for (let probe = 0; probe < allDeskSlots.length; probe += 1) {
      const idx = (startIdx + probe) % allDeskSlots.length;
      if (!occupiedSlots.has(idx)) {
        chosenIdx = idx;
        break;
      }
    }
    if (chosenIdx === -1) {
      // Overflow fallback if user manually forces Loft with >8 agents:
      // distribute cleanly across desks without crashing.
      chosenIdx = startIdx;
    } else {
      occupiedSlots.add(chosenIdx);
    }
    assignedSlotByActor.set(agent.actorId, allDeskSlots[chosenIdx]!);
  }

  // Group-chat meeting routing on 1F conference table
  const activeMeeting = detectActiveMeetingGroup(agents, handoffEdges);
  const lobbyFloor = floorById.get("1F");
  const rooftopFloor = floorById.get("RT");
  const meetingSeatByActor = new Map<string, TowerConferenceSeat>();
  if (activeMeeting && lobbyFloor) {
    activeMeeting.participantIds.forEach((actorId, index) => {
      const seat = lobbyFloor.conferenceSeats[index];
      if (seat) {
        meetingSeatByActor.set(actorId, seat);
      }
    });
  }

  const placements = new Map<string, TowerAgentPlacement>();
  let idleBreakCursor = 0;

  for (const agent of agents) {
    const slot = assignedSlotByActor.get(agent.actorId) ?? allDeskSlots[0];
    if (!slot) continue;

    // Default active spot is home desk.
    let activeFloorId = slot.floorId;
    let activeZone: TowerZoneKind = "desk";
    let activePosition = slot.seatPosition;
    let activeFacingYaw = slot.facingYaw;
    let meetingSeatIndex: number | null = null;

    // Priority 1: `needs_you` or `error` or `waiting_quota` stays right at desk
    // so beacons and status lamps are unmistakably visible.
    const mustStayAtDesk =
      agent.state === "needs_you" ||
      agent.state === "error" ||
      agent.state === "waiting_quota";

    // Priority 2: Active group-chat meeting draws participants to 1F long table.
    const meetingSeat = meetingSeatByActor.get(agent.actorId);
    if (!mustStayAtDesk && meetingSeat && lobbyFloor) {
      activeFloorId = lobbyFloor.id;
      activeZone = "conference";
      activePosition = meetingSeat.position;
      activeFacingYaw = meetingSeat.facingYaw;
      meetingSeatIndex = meetingSeat.seatIndex;
    } else if (agent.state === "idle") {
      // Mix of relaxed seated agents and coffee/arcade/lounge/rooftop break strolls.
      const breakHash = fnv1a32(`${agent.actorId}:break`);
      const takesBreak = breakHash % 3 !== 0;
      if (takesBreak && lobbyFloor) {
        const useRooftop =
          scale === "tower" && rooftopFloor && breakHash % 4 === 0;
        const pool = useRooftop
          ? rooftopFloor.breakSpots
          : lobbyFloor.breakSpots;
        const spot = pool[idleBreakCursor % pool.length];
        idleBreakCursor += 1;
        if (spot) {
          activeFloorId = spot.floorId;
          activeZone = spot.kind;
          activePosition = spot.position;
          activeFacingYaw = spot.facingYaw;
        }
      }
    }

    placements.set(agent.actorId, {
      actorId: agent.actorId,
      homeFloorId: slot.floorId,
      homeDeskId: slot.id,
      homePosition: slot.seatPosition,
      homeFacingYaw: slot.facingYaw,
      activeFloorId,
      activeZone,
      activePosition,
      activeFacingYaw,
      meetingSeatIndex,
    });
  }

  return {
    scale,
    floors,
    floorById,
    placements,
    activeMeeting,
    totalHeight: cursorY,
    footprintWidth: FOOTPRINT_WIDTH,
    footprintDepth: FOOTPRINT_DEPTH,
    elevatorX: ELEVATOR_X,
    elevatorZ: ELEVATOR_Z,
  };
}

// ---------------------------------------------------------------------------
// 2D Grid A* Pathfinding & Cross-Floor Routing (Zero Three.js dependency)
// ---------------------------------------------------------------------------

const GRID_STEP = 0.6;
const AGENT_PADDING = 0.24;

function pointToCell(p: TowerPoint2D): readonly [number, number] {
  const gx = Math.round((p.x + HALF_W) / GRID_STEP);
  const gz = Math.round((p.z + HALF_D) / GRID_STEP);
  return [gx, gz];
}

function cellToPoint(gx: number, gz: number): TowerPoint2D {
  return {
    x: -HALF_W + gx * GRID_STEP,
    z: -HALF_D + gz * GRID_STEP,
  };
}

function isBlocked(
  p: TowerPoint2D,
  colliders: readonly TowerColliderRect[],
): boolean {
  if (
    p.x < -HALF_W + 0.5 ||
    p.x > HALF_W - 0.5 ||
    p.z < -HALF_D + 0.5 ||
    p.z > HALF_D - 0.5
  ) {
    return true;
  }
  for (const rect of colliders) {
    if (
      p.x >= rect.minX - AGENT_PADDING &&
      p.x <= rect.maxX + AGENT_PADDING &&
      p.z >= rect.minZ - AGENT_PADDING &&
      p.z <= rect.maxZ + AGENT_PADDING
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Lightweight 2D Grid A* pathfinder on a single floor that steers around desk
 * and furniture colliders, returning simplified 2D waypoints.
 */
export function findFloorPath2D(
  start: TowerPoint2D,
  goal: TowerPoint2D,
  colliders: readonly TowerColliderRect[],
): TowerPoint2D[] {
  const maxGx = Math.floor(FOOTPRINT_WIDTH / GRID_STEP);
  const maxGz = Math.floor(FOOTPRINT_DEPTH / GRID_STEP);
  const [sx, sz] = pointToCell(start);
  const [gx, gz] = pointToCell(goal);

  const clampX = (v: number) => Math.max(1, Math.min(maxGx - 1, v));
  const clampZ = (v: number) => Math.max(1, Math.min(maxGz - 1, v));
  const startCell: readonly [number, number] = [clampX(sx), clampZ(sz)];
  const goalCell: readonly [number, number] = [clampX(gx), clampZ(gz)];

  if (startCell[0] === goalCell[0] && startCell[1] === goalCell[1]) {
    return [start, goal];
  }

  const key = (x: number, z: number) => `${x},${z}`;
  const startKey = key(startCell[0], startCell[1]);
  const goalKey = key(goalCell[0], goalCell[1]);

  const gScore = new Map<string, number>([[startKey, 0]]);
  const fScore = new Map<string, number>([
    [
      startKey,
      Math.hypot(goalCell[0] - startCell[0], goalCell[1] - startCell[1]),
    ],
  ]);
  const cameFrom = new Map<string, readonly [number, number]>();
  const open = new Map<string, readonly [number, number]>([
    [startKey, startCell],
  ]);
  const closed = new Set<string>();

  const neighbors: readonly (readonly [number, number, number])[] = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, 1.414],
    [1, -1, 1.414],
    [-1, 1, 1.414],
    [-1, -1, 1.414],
  ];

  let iterations = 0;
  const maxIterations = 600;

  while (open.size > 0 && iterations < maxIterations) {
    iterations += 1;
    let currentKey = "";
    let currentCell: readonly [number, number] = startCell;
    let bestF = Number.POSITIVE_INFINITY;
    for (const [k, cell] of open) {
      const f = fScore.get(k) ?? Number.POSITIVE_INFINITY;
      if (f < bestF) {
        bestF = f;
        currentKey = k;
        currentCell = cell;
      }
    }

    if (currentKey === goalKey) {
      const raw: TowerPoint2D[] = [goal];
      let walkKey = currentKey;
      while (cameFrom.has(walkKey)) {
        const prev = cameFrom.get(walkKey)!;
        walkKey = key(prev[0], prev[1]);
        if (walkKey !== startKey) {
          raw.push(cellToPoint(prev[0], prev[1]));
        }
      }
      raw.push(start);
      raw.reverse();
      return simplifyCollinearWaypoints(raw);
    }

    open.delete(currentKey);
    closed.add(currentKey);

    const curG = gScore.get(currentKey) ?? Number.POSITIVE_INFINITY;
    for (const [dx, dz, stepCost] of neighbors) {
      const nx = currentCell[0] + dx;
      const nz = currentCell[1] + dz;
      if (nx < 1 || nx >= maxGx || nz < 1 || nz >= maxGz) continue;
      const nKey = key(nx, nz);
      if (closed.has(nKey)) continue;

      if (nKey !== goalKey) {
        const pt = cellToPoint(nx, nz);
        if (isBlocked(pt, colliders)) continue;
      }

      const tentativeG = curG + stepCost;
      if (tentativeG < (gScore.get(nKey) ?? Number.POSITIVE_INFINITY)) {
        cameFrom.set(nKey, currentCell);
        gScore.set(nKey, tentativeG);
        fScore.set(
          nKey,
          tentativeG + Math.hypot(goalCell[0] - nx, goalCell[1] - nz),
        );
        open.set(nKey, [nx, nz]);
      }
    }
  }

  // Fallback direct path if start/goal was tightly wedged
  return [start, goal];
}

function simplifyCollinearWaypoints(
  points: readonly TowerPoint2D[],
): TowerPoint2D[] {
  if (points.length <= 2) return [...points];
  const out: TowerPoint2D[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = out[out.length - 1]!;
    const curr = points[i]!;
    const next = points[i + 1]!;
    const v1x = curr.x - prev.x;
    const v1z = curr.z - prev.z;
    const v2x = next.x - curr.x;
    const v2z = next.z - curr.z;
    const cross = Math.abs(v1x * v2z - v1z * v2x);
    if (cross > 0.04) {
      out.push(curr);
    }
  }
  out.push(points[points.length - 1]!);
  return out;
}

/**
 * Computes a complete multi-floor route between any two points in the building:
 * - Same floor: 2D A* walk avoiding furniture colliders.
 * - Cross-floor in Loft: walk to mezzanine stairs -> glide stairs -> walk to goal.
 * - Cross-floor in Tower: walk to elevator landing -> enter glass cab -> glide
 *   vertically -> step out -> walk to goal.
 */
export function buildCrossFloorRoute(
  plan: TowerSpatialPlan,
  fromFloorId: string,
  fromPos: TowerPoint2D,
  toFloorId: string,
  toPos: TowerPoint2D,
): TowerRouteStep[] {
  const fromFloor = plan.floorById.get(fromFloorId);
  const toFloor = plan.floorById.get(toFloorId);
  if (!fromFloor || !toFloor) return [];

  const steps: TowerRouteStep[] = [];

  if (fromFloor.id === toFloor.id) {
    const path = findFloorPath2D(fromPos, toPos, fromFloor.colliders);
    for (let i = 0; i < path.length - 1; i += 1) {
      const a = path[i]!;
      const b = path[i + 1]!;
      steps.push({
        floorId: fromFloor.id,
        kind: "walk",
        from: { x: a.x, y: fromFloor.yBase, z: a.z },
        to: { x: b.x, y: fromFloor.yBase, z: b.z },
      });
    }
    return steps;
  }

  // 1. Walk to transit landing on origin floor
  const toLanding = findFloorPath2D(
    fromPos,
    fromFloor.transitAnchor,
    fromFloor.colliders,
  );
  for (let i = 0; i < toLanding.length - 1; i += 1) {
    const a = toLanding[i]!;
    const b = toLanding[i + 1]!;
    steps.push({
      floorId: fromFloor.id,
      kind: "walk",
      from: { x: a.x, y: fromFloor.yBase, z: a.z },
      to: { x: b.x, y: fromFloor.yBase, z: b.z },
    });
  }

  // 2. Vertical transition: stairs (loft) or glass elevator (tower)
  if (plan.scale === "tower") {
    // Enter glass cab
    steps.push({
      floorId: fromFloor.id,
      kind: "walk",
      from: {
        x: fromFloor.transitAnchor.x,
        y: fromFloor.yBase,
        z: fromFloor.transitAnchor.z,
      },
      to: { x: plan.elevatorX, y: fromFloor.yBase, z: plan.elevatorZ },
    });
    // Vertical elevator ride
    steps.push({
      floorId: toFloor.id,
      kind: "elevator",
      from: { x: plan.elevatorX, y: fromFloor.yBase, z: plan.elevatorZ },
      to: { x: plan.elevatorX, y: toFloor.yBase, z: plan.elevatorZ },
    });
    // Step out onto destination landing
    steps.push({
      floorId: toFloor.id,
      kind: "walk",
      from: { x: plan.elevatorX, y: toFloor.yBase, z: plan.elevatorZ },
      to: {
        x: toFloor.transitAnchor.x,
        y: toFloor.yBase,
        z: toFloor.transitAnchor.z,
      },
    });
  } else {
    const ascending = toFloor.yBase > fromFloor.yBase;
    const stairStartZ = ascending ? STAIRS_FOOT_Z : STAIRS_TOP_Z;
    const stairEndZ = ascending ? STAIRS_TOP_Z : STAIRS_FOOT_Z;
    steps.push(
      {
        floorId: fromFloor.id,
        kind: "walk",
        from: {
          x: fromFloor.transitAnchor.x,
          y: fromFloor.yBase,
          z: fromFloor.transitAnchor.z,
        },
        to: { x: STAIRS_X, y: fromFloor.yBase, z: stairStartZ },
      },
      {
        floorId: toFloor.id,
        kind: "stairs",
        from: { x: STAIRS_X, y: fromFloor.yBase, z: stairStartZ },
        to: { x: STAIRS_X, y: toFloor.yBase, z: stairEndZ },
      },
      {
        floorId: toFloor.id,
        kind: "walk",
        from: { x: STAIRS_X, y: toFloor.yBase, z: stairEndZ },
        to: {
          x: toFloor.transitAnchor.x,
          y: toFloor.yBase,
          z: toFloor.transitAnchor.z,
        },
      },
    );
  }

  // 3. Walk from destination landing to goal
  const fromLanding = findFloorPath2D(
    toFloor.transitAnchor,
    toPos,
    toFloor.colliders,
  );
  for (let i = 0; i < fromLanding.length - 1; i += 1) {
    const a = fromLanding[i]!;
    const b = fromLanding[i + 1]!;
    steps.push({
      floorId: toFloor.id,
      kind: "walk",
      from: { x: a.x, y: toFloor.yBase, z: a.z },
      to: { x: b.x, y: toFloor.yBase, z: b.z },
    });
  }

  return steps;
}
