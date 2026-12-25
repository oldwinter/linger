import { describe, expect, it } from "vitest";

import {
  buildCrossFloorRoute,
  buildTowerSpatialPlan,
  detectActiveMeetingGroup,
  findFloorPath2D,
  fnv1a32,
  LOFT_MAX_AUTO_AGENTS,
  resolveTowerScale,
} from "./plan";
import { TOWER_ENGINE_VISUALS } from "./tower-data-adapter";
import type { TowerAgentRecord } from "./types";

function makeAgent(
  overrides: Partial<TowerAgentRecord> &
    Pick<TowerAgentRecord, "actorId" | "displayName">,
): TowerAgentRecord {
  const state = overrides.state ?? "working";
  return {
    role: "Helper",
    isAnotherMe: false,
    state,
    activityLabel: null,
    everydayActivityLabel: null,
    roomId: null,
    directRoomId: null,
    roomName: null,
    isGroupRoom: false,
    decisionId: null,
    workItemId: null,
    errorStreak: 0,
    compacting: false,
    quotaResetAt: null,
    contextOccupancyPct: null,
    contextWindowTokens: null,
    runtimeType: "claude",
    engineVisual: TOWER_ENGINE_VISUALS.claude,
    species: "cat",
    updatedAt: "2026-12-26T00:00:00Z",
    studioEntry: {
      actor_id: overrides.actorId,
      avatar_key: "figure:band_04:698470",
      compacting: false,
      display_name: overrides.displayName,
      error_streak: 0,
      state,
      updated_at: "2026-12-26T00:00:00Z",
    },
    ...overrides,
  };
}

describe("agent-tower spatial planner (plan.ts)", () => {
  it("switches automatically between Loft (<=8) and Tower (>=9) and honors manual overrides", () => {
    expect(resolveTowerScale("auto", 0)).toBe("loft");
    expect(resolveTowerScale("auto", LOFT_MAX_AUTO_AGENTS)).toBe("loft");
    expect(resolveTowerScale("auto", LOFT_MAX_AUTO_AGENTS + 1)).toBe("tower");
    expect(resolveTowerScale("tower", 3)).toBe("tower");
    expect(resolveTowerScale("loft", 14)).toBe("loft");
  });

  it("assigns Another Me to the prime 2F hero desk and keeps deterministic FNV-1a desks across orderings", () => {
    const a = makeAgent({
      actorId: "actor-another-me",
      displayName: "Another Me",
      isAnotherMe: true,
    });
    const b = makeAgent({ actorId: "actor-beta", displayName: "Beta" });
    const c = makeAgent({ actorId: "actor-gamma", displayName: "Gamma" });
    const d = makeAgent({ actorId: "actor-delta", displayName: "Delta" });

    const planForward = buildTowerSpatialPlan([a, b, c, d], [], "auto");
    const planReversed = buildTowerSpatialPlan([d, c, b, a], [], "auto");

    expect(planForward.scale).toBe("loft");
    expect(planForward.floors.map((f) => f.id)).toEqual(["1F", "2F"]);

    const anotherMePlacement = planForward.placements.get("actor-another-me");
    expect(anotherMePlacement?.homeFloorId).toBe("2F");
    expect(anotherMePlacement?.homeDeskId).toBe("2F-desk-0");

    for (const id of [
      "actor-another-me",
      "actor-beta",
      "actor-gamma",
      "actor-delta",
    ]) {
      expect(planForward.placements.get(id)?.homeDeskId).toBe(
        planReversed.placements.get(id)?.homeDeskId,
      );
    }
    expect(fnv1a32("actor-beta")).toBe(fnv1a32("actor-beta"));
  });

  it("grows multi-story office floors (B1, 1F, 2F..NF, RT) in Tower mode", () => {
    const agents = Array.from({ length: 18 }, (_, i) =>
      makeAgent({
        actorId: `actor-${i}`,
        displayName: `Helper ${i}`,
        isAnotherMe: i === 0,
      }),
    );

    const plan = buildTowerSpatialPlan(agents, [], "auto");
    expect(plan.scale).toBe("tower");
    // 18 agents => 3 office floors (2F, 3F, 4F) + B1 + 1F + RT
    expect(plan.floors.map((f) => f.id)).toEqual([
      "B1",
      "1F",
      "2F",
      "3F",
      "4F",
      "RT",
    ]);
  });

  it("routes active group-chat collaborators and handoff partners to the 1F long conference table", () => {
    const a = makeAgent({
      actorId: "actor-a",
      displayName: "Nova",
      state: "working",
      roomId: "room-design",
      roomName: "Design Sync",
      isGroupRoom: true,
    });
    const b = makeAgent({
      actorId: "actor-b",
      displayName: "Milo",
      state: "working",
      roomId: "room-design",
      roomName: "Design Sync",
      isGroupRoom: true,
    });
    const c = makeAgent({
      actorId: "actor-c",
      displayName: "Sage",
      state: "needs_you",
      roomId: "room-design",
      roomName: "Design Sync",
      isGroupRoom: true,
    });

    const meeting = detectActiveMeetingGroup([a, b, c], []);
    expect(meeting?.roomId).toBe("room-design");
    expect(meeting?.participantIds).toEqual(["actor-a", "actor-b", "actor-c"]);

    const plan = buildTowerSpatialPlan([a, b, c], [], "loft");
    // Working collaborators gather at 1F conference table
    expect(plan.placements.get("actor-a")?.activeFloorId).toBe("1F");
    expect(plan.placements.get("actor-a")?.activeZone).toBe("conference");
    expect(plan.placements.get("actor-b")?.activeFloorId).toBe("1F");
    expect(plan.placements.get("actor-b")?.activeZone).toBe("conference");
    // `needs_you` stays at home desk so its beacon lamp stays prominent
    expect(plan.placements.get("actor-c")?.activeFloorId).toBe("2F");
    expect(plan.placements.get("actor-c")?.activeZone).toBe("desk");
  });

  it("routes 2D Grid A* paths around desk and conference-table colliders", () => {
    const plan = buildTowerSpatialPlan([], [], "loft");
    const lobby = plan.floorById.get("1F")!;
    const path = findFloorPath2D(
      { x: 1.0, z: -2.0 },
      { x: 1.0, z: 2.5 },
      lobby.colliders,
    );

    expect(path.length).toBeGreaterThan(2);
    // Intermediate points must never sit inside the conference table collider
    const tableCollider = lobby.colliders[0]!;
    for (const pt of path.slice(1, -1)) {
      const inside =
        pt.x > tableCollider.minX &&
        pt.x < tableCollider.maxX &&
        pt.z > tableCollider.minZ &&
        pt.z < tableCollider.maxZ;
      expect(inside).toBe(false);
    }
  });

  it("builds mezzanine stair routes in Loft mode and glass elevator routes in Tower mode", () => {
    const loftPlan = buildTowerSpatialPlan([], [], "loft");
    const loftRoute = buildCrossFloorRoute(
      loftPlan,
      "2F",
      { x: -4.4, z: -1.4 },
      "1F",
      { x: 1.0, z: 1.8 },
    );
    expect(loftRoute.some((step) => step.kind === "stairs")).toBe(true);
    expect(loftRoute.some((step) => step.kind === "elevator")).toBe(false);

    const towerPlan = buildTowerSpatialPlan([], [], "tower");
    const towerRoute = buildCrossFloorRoute(
      towerPlan,
      "3F",
      { x: -1.6, z: -1.4 },
      "1F",
      { x: -4.6, z: -1.4 },
    );
    expect(towerRoute.some((step) => step.kind === "elevator")).toBe(true);
    expect(towerRoute.some((step) => step.kind === "stairs")).toBe(false);
  });
});
