// @vitest-environment jsdom

import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import {
  buildTowerSpatialPlan,
  ELEVATOR_X,
  FOOTPRINT_WIDTH,
  STAIRWELL_MAX_X,
  STAIRWELL_MIN_X,
} from "./plan";
import { createScreenAtlas, getScreenChannelUvRect } from "./screens";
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

function collectInstancedMeshes(root: THREE.Object3D): THREE.InstancedMesh[] {
  const found: THREE.InstancedMesh[] = [];
  root.traverse((obj) => {
    if (obj instanceof THREE.InstancedMesh) {
      found.push(obj);
    }
  });
  return found;
}

describe("3D architectural tower builder (tower-builder.ts)", () => {
  it("explicitly disposes EVERY THREE.InstancedMesh in Loft and Tower scenes", () => {
    const atlas = createScreenAtlas();
    const agents = Array.from({ length: 10 }, (_, idx) =>
      makeAgent({
        actorId: `actor-${idx}`,
        displayName: `Agent ${idx}`,
        isAnotherMe: idx === 0,
        state: idx === 1 ? "needs_you" : "working",
      }),
    );

    for (const scalePref of ["loft", "tower"] as const) {
      const plan = buildTowerSpatialPlan(agents, [], scalePref);
      const built = buildTowerScene({
        plan,
        agents,
        theme: scalePref === "tower" ? "midnight" : "loft",
        nightQuotaWait: false,
        screenTexture: atlas.texture,
        basementOnline: true,
      });

      const sceneInstanced = collectInstancedMeshes(built.root);
      expect(sceneInstanced.length).toBeGreaterThanOrEqual(4);
      expect(built.instancedMeshes).toHaveLength(sceneInstanced.length);

      const spies = sceneInstanced.map((mesh) => vi.spyOn(mesh, "dispose"));
      built.dispose();
      for (const spy of spies) {
        expect(spy).toHaveBeenCalledTimes(1);
      }
    }

    atlas.dispose();
  });

  it("starts floor materials opaque with depthWrite enabled for Early-Z", () => {
    const atlas = createScreenAtlas();
    const agents = [
      makeAgent({
        actorId: "actor-am",
        displayName: "Another Me",
        isAnotherMe: true,
      }),
    ];
    const plan = buildTowerSpatialPlan(agents, [], "tower");
    const built = buildTowerScene({
      plan,
      agents,
      theme: "oak",
      nightQuotaWait: false,
      screenTexture: atlas.texture,
      basementOnline: true,
    });

    for (const fg of built.floorGroups) {
      expect(fg.fadeMaterials.length).toBeGreaterThan(0);
      for (const mat of fg.fadeMaterials) {
        expect(mat.transparent).toBe(false);
        expect(mat.depthWrite).toBe(true);
        expect(mat.opacity).toBe(1);
      }
    }

    built.dispose();
    atlas.dispose();
  });

  it("updates monitor UVs in-place via updateScreenStates without rebuilding geometry", () => {
    const atlas = createScreenAtlas();
    const initialAgent = makeAgent({
      actorId: "actor-am",
      displayName: "Another Me",
      isAnotherMe: true,
      state: "working",
    });
    const plan = buildTowerSpatialPlan([initialAgent], [], "loft");
    const built = buildTowerScene({
      plan,
      agents: [initialAgent],
      theme: "loft",
      nightQuotaWait: false,
      screenTexture: atlas.texture,
      basementOnline: true,
    });

    const f2Group = built.floorGroupById.get("2F")!.group;
    const initialMeshes = [...f2Group.children];

    // Switch Another Me from working -> needs_you and update in-place
    const updatedAgent: TowerAgentRecord = {
      ...initialAgent,
      state: "needs_you",
    };
    built.updateScreenStates([updatedAgent], plan);

    // Zero new meshes created or replaced
    expect(f2Group.children).toEqual(initialMeshes);

    // Verify desk 0 screen vertices now lie inside the `needs_you` atlas UV cell
    const screenMesh = f2Group.children.find(
      (child): child is THREE.Mesh =>
        child instanceof THREE.Mesh &&
        child.material instanceof THREE.MeshBasicMaterial &&
        child.material.map === atlas.texture,
    );
    expect(screenMesh).toBeDefined();
    const uv = screenMesh!.geometry.getAttribute("uv");
    const expectedRect = getScreenChannelUvRect("needs_you");
    for (let i = 0; i < 4; i += 1) {
      expect(uv.getX(i)).toBeGreaterThanOrEqual(expectedRect.u0 - 1e-5);
      expect(uv.getX(i)).toBeLessThanOrEqual(expectedRect.u1 + 1e-5);
      expect(uv.getY(i)).toBeGreaterThanOrEqual(expectedRect.v0 - 1e-5);
      expect(uv.getY(i)).toBeLessThanOrEqual(expectedRect.v1 + 1e-5);
    }

    built.dispose();
    atlas.dispose();
  });

  it("places the Tower glass elevator shaft strictly outside floor slabs and opens a 2F stairwell in Loft", () => {
    // Tower glass shaft sits completely outside the right cutaway slab edge
    expect(ELEVATOR_X - 0.76).toBeGreaterThan(FOOTPRINT_WIDTH / 2 + 0.1);

    // Loft 2F includes a stairwell opening collider aligned with the cutout
    const loftPlan = buildTowerSpatialPlan([], [], "loft");
    const f2 = loftPlan.floorById.get("2F")!;
    expect(
      f2.colliders.some(
        (c) => c.minX === STAIRWELL_MIN_X && c.maxX === STAIRWELL_MAX_X,
      ),
    ).toBe(true);
    // Top stair landing anchor must stay strictly outside all desk colliders
    const anchor = f2.transitAnchor;
    for (const c of f2.colliders) {
      const inside =
        anchor.x >= c.minX &&
        anchor.x <= c.maxX &&
        anchor.z >= c.minZ &&
        anchor.z <= c.maxZ;
      expect(inside).toBe(false);
    }
  });
});
