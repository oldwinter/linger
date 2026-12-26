// @vitest-environment jsdom

import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import type { LiveStudioHandoffEdge } from "@/features/live-studio/types";

import { CrewDirector } from "./crew-director";
import { buildTowerSpatialPlan } from "./plan";
import { createScreenAtlas } from "./screens";
import { buildTowerScene } from "./tower-builder";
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

describe("CrewDirector 3D choreography and projection (crew-director.ts)", () => {
  it("rebuilds and disposes an existing actor's figurine when species, runtimeType, or isAnotherMe changes", () => {
    const atlas = createScreenAtlas();
    const initial = makeAgent({
      actorId: "actor-nova",
      displayName: "Nova",
      runtimeType: "claude",
      species: "cat",
      isAnotherMe: false,
    });
    const plan = buildTowerSpatialPlan([initial], [], "loft");
    const built = buildTowerScene({
      plan,
      agents: [initial],
      theme: "loft",
      nightQuotaWait: false,
      screenTexture: atlas.texture,
      basementOnline: true,
    });

    const director = new CrewDirector();
    director.attachToScene(built, plan, [initial], [], true);

    const originalHitMesh = director.getHitMeshes()[0]!;
    const originalGeoDispose = vi.spyOn(
      (originalHitMesh as THREE.Mesh).geometry,
      "dispose",
    );

    // Update Nova's runtimeType + species
    const morphed: TowerAgentRecord = {
      ...initial,
      runtimeType: "codex",
      engineVisual: TOWER_ENGINE_VISUALS.codex,
      species: "fox",
    };
    director.syncAgents(plan, [morphed], [], false);

    const nextHitMesh = director.getHitMeshes()[0]!;
    expect(nextHitMesh).not.toBe(originalHitMesh);
    expect(originalGeoDispose).toHaveBeenCalledTimes(1);

    director.dispose();
    built.dispose();
    atlas.dispose();
  });

  it("hides upper-floor handoff arcs during single-floor focus and restores them in panorama", () => {
    const atlas = createScreenAtlas();
    const agents = Array.from({ length: 10 }, (_, i) =>
      makeAgent({
        actorId: `actor-${i}`,
        displayName: `Agent ${i}`,
        isAnotherMe: i === 0,
        state: "working",
      }),
    );
    const plan = buildTowerSpatialPlan(agents, [], "tower");
    // Find one agent on 2F and one on 3F
    const on2F = agents.find(
      (a) => plan.placements.get(a.actorId)?.activeFloorId === "2F",
    )!;
    const on3F = agents.find(
      (a) => plan.placements.get(a.actorId)?.activeFloorId === "3F",
    )!;
    expect(on2F).toBeDefined();
    expect(on3F).toBeDefined();

    const edge: LiveStudioHandoffEdge = {
      from_actor_id: on2F.actorId,
      to_actor_id: on3F.actorId,
      kind: "recent_handoff",
      room_id: "room-1",
    };
    const built = buildTowerScene({
      plan,
      agents,
      theme: "midnight",
      nightQuotaWait: false,
      screenTexture: atlas.texture,
      basementOnline: true,
    });
    const director = new CrewDirector();
    director.attachToScene(built, plan, agents, [edge], true);

    expect(built.handoffArcsGroup.children).toHaveLength(1);
    const arcMesh = built.handoffArcsGroup.children[0]!;

    // Focusing on 2F (below 3F endpoint) hides the arc so it never floats in midair
    const level2F = plan.floorById.get("2F")!.levelIndex;
    director.update(0.016, {
      selectedActorId: null,
      focusFloorLevel: level2F,
      reducedMotion: true,
    });
    expect(arcMesh.visible).toBe(false);

    // Returning to panorama restores the arc
    director.update(0.016, {
      selectedActorId: null,
      focusFloorLevel: null,
      reducedMotion: true,
    });
    expect(arcMesh.visible).toBe(true);

    director.dispose();
    built.dispose();
    atlas.dispose();
  });

  it("hides non-focused floor badges during single-floor focus and clamps stacked badge Y inside viewportHeight", () => {
    const atlas = createScreenAtlas();
    const agents = Array.from({ length: 12 }, (_, i) =>
      makeAgent({
        actorId: `actor-${i}`,
        displayName: `Helper ${i}`,
        isAnotherMe: i === 0,
        state: i < 2 ? "working" : i === 2 ? "needs_you" : "idle",
        roomId: i < 2 ? "room-sync" : null,
        isGroupRoom: i < 2,
      }),
    );
    const plan = buildTowerSpatialPlan(agents, [], "tower");
    const built = buildTowerScene({
      plan,
      agents,
      theme: "loft",
      nightQuotaWait: false,
      screenTexture: atlas.texture,
      basementOnline: true,
    });
    const director = new CrewDirector();
    director.attachToScene(built, plan, agents, [], true);

    const camera = new THREE.OrthographicCamera(-12, 12, 10, -10, 0.1, 120);
    camera.position.set(22, 18, 24);
    camera.lookAt(0, 6, 0);
    camera.updateMatrixWorld();
    camera.updateProjectionMatrix();

    // 1. Panorama on tight viewport: every projected badge stays cleanly clamped
    const vpW = 390;
    const vpH = 460;
    const panoBadges = director.projectAgentBadges(camera, vpW, vpH, null);
    expect(panoBadges.length).toBeGreaterThan(0);
    for (const badge of panoBadges) {
      expect(badge.x).toBeGreaterThanOrEqual(0);
      expect(badge.x).toBeLessThanOrEqual(vpW);
      expect(badge.y).toBeGreaterThanOrEqual(0);
      expect(badge.y).toBeLessThanOrEqual(vpH);
    }

    // 2. Single-floor focus on 2F: ONLY 2F badges are emitted (0 dimmed 1F/B1/3F ghosts!)
    const level2F = plan.floorById.get("2F")!.levelIndex;
    director.update(0.016, {
      selectedActorId: null,
      focusFloorLevel: level2F,
      reducedMotion: true,
    });
    const f2Badges = director.projectAgentBadges(camera, 1200, 640, level2F);
    expect(f2Badges.length).toBeGreaterThan(0);
    for (const badge of f2Badges) {
      expect(badge.floorId).toBe("2F");
      expect(badge.dimmed).toBe(false);
    }

    director.dispose();
    built.dispose();
    atlas.dispose();
  });

  it("separates bottom-clamped nameplates via a reverse pass without colliding with labels directly above them", () => {
    const atlas = createScreenAtlas();
    const agents = Array.from({ length: 4 }, (_, i) =>
      makeAgent({
        actorId: `actor-bot-${i}`,
        displayName: `Bot ${i}`,
        state: "working",
      }),
    );
    const plan = buildTowerSpatialPlan(agents, [], "loft");
    const built = buildTowerScene({
      plan,
      agents,
      theme: "loft",
      nightQuotaWait: false,
      screenTexture: atlas.texture,
      basementOnline: true,
    });
    const director = new CrewDirector();
    director.attachToScene(built, plan, agents, [], true);

    // Position camera so 2F agents project very close to the bottom edge of a compact 460px viewport
    const camera = new THREE.OrthographicCamera(-14, 14, 14, -14, 0.1, 120);
    camera.position.set(18, 16, 22);
    camera.lookAt(0, 14, 0);
    camera.updateMatrixWorld();
    camera.updateProjectionMatrix();

    const badges = director.projectAgentBadges(camera, 360, 460, null);
    const visible = badges.filter((b) => b.visible);
    for (let i = 0; i < visible.length; i += 1) {
      const a = visible[i]!;
      expect(a.y).toBeGreaterThanOrEqual(64);
      expect(a.y).toBeLessThanOrEqual(404);
      for (let j = i + 1; j < visible.length; j += 1) {
        const b = visible[j]!;
        if (Math.abs(a.x - b.x) < 136) {
          expect(Math.abs(a.y - b.y)).toBeGreaterThanOrEqual(27.5);
        }
      }
    }

    director.dispose();
    built.dispose();
    atlas.dispose();
  });
});
