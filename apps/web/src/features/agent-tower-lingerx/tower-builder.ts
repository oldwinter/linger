import * as THREE from "three";

import {
  createProceduralSurfaceTexture,
  makeBakedBox,
  makeBakedCylinder,
  mergeBakedGeometries,
  type WarmLightPool,
} from "./geometry";
import { ELEVATOR_X, ELEVATOR_Z, STAIRS_X, STAIRS_Z } from "./plan";
import { mapPlaneGeometryToChannel, type ScreenChannel } from "./screens";
import type {
  ResolvedTowerTheme,
  TowerAgentRecord,
  TowerFloorPlan,
  TowerSpatialPlan,
} from "./types";

export interface TowerThemePalette {
  readonly bgHex: string;
  readonly wallPrimaryHex: string;
  readonly wallSecondaryHex: string;
  readonly wallTrimHex: string;
  readonly wallKind: "brick" | "plaster";
  readonly floorPrimaryHex: string;
  readonly floorSecondaryHex: string;
  readonly lobbyFloorHex: string;
  readonly basementFloorHex: string;
  readonly slabEdgeHex: string;
  readonly deskTopHex: string;
  readonly deskLegHex: string;
  readonly sofaHex: string;
  readonly brassHex: string;
  readonly ambientSkyHex: string;
  readonly ambientGroundHex: string;
  readonly ambientIntensity: number;
  readonly dirLightHex: string;
  readonly dirLightIntensity: number;
  readonly lampPoolColor: THREE.Color;
  readonly lampPoolIntensity: number;
  readonly vertexAmbientFloor: number;
  readonly showSkyline: boolean;
}

export function getTowerThemePalette(
  theme: ResolvedTowerTheme,
  nightQuotaWait: boolean,
): TowerThemePalette {
  if (theme === "midnight") {
    return {
      bgHex: "#111726",
      wallPrimaryHex: "#3E4A63",
      wallSecondaryHex: "#313B52",
      wallTrimHex: "#556380",
      wallKind: "brick",
      floorPrimaryHex: "#825F44",
      floorSecondaryHex: "#705038",
      lobbyFloorHex: "#4B5569",
      basementFloorHex: "#2F3B4F",
      slabEdgeHex: "#283142",
      deskTopHex: "#A67C56",
      deskLegHex: "#363E4F",
      sofaHex: "#B5624E",
      brassHex: "#F0BE62",
      ambientSkyHex: "#9BB5E8",
      ambientGroundHex: "#694D38",
      ambientIntensity: nightQuotaWait ? 0.92 : 1.18,
      dirLightHex: "#FFE0B0",
      dirLightIntensity: nightQuotaWait ? 0.88 : 1.12,
      lampPoolColor: new THREE.Color("#FFC46B"),
      lampPoolIntensity: nightQuotaWait ? 1.45 : 1.32,
      vertexAmbientFloor: nightQuotaWait ? 0.76 : 0.86,
      showSkyline: true,
    };
  }

  if (theme === "oak") {
    return {
      bgHex: nightQuotaWait ? "#2A2724" : "#F3EFE8",
      wallPrimaryHex: "#EFE9DE",
      wallSecondaryHex: "#E4DDD0",
      wallTrimHex: "#D2C7B5",
      wallKind: "plaster",
      floorPrimaryHex: "#DFC49E",
      floorSecondaryHex: "#D3B68D",
      lobbyFloorHex: "#E8E1D5",
      basementFloorHex: "#47505E",
      slabEdgeHex: "#CFC5B6",
      deskTopHex: "#F4EDE2",
      deskLegHex: "#9E8D78",
      sofaHex: "#7B927D",
      brassHex: "#D6A85A",
      ambientSkyHex: nightQuotaWait ? "#F4C98E" : "#FFFBF2",
      ambientGroundHex: "#C9B9A6",
      ambientIntensity: nightQuotaWait ? 0.72 : 1.02,
      dirLightHex: nightQuotaWait ? "#FFC980" : "#FFF3DE",
      dirLightIntensity: nightQuotaWait ? 0.62 : 0.88,
      lampPoolColor: new THREE.Color("#FFCC7A"),
      lampPoolIntensity: nightQuotaWait ? 0.85 : 0.44,
      vertexAmbientFloor: nightQuotaWait ? 0.64 : 0.86,
      showSkyline: false,
    };
  }

  // Default "loft": warm industrial red brick x honey oak floors
  return {
    bgHex: nightQuotaWait ? "#25201E" : "#EFE8DC",
    wallPrimaryHex: "#A85B47",
    wallSecondaryHex: "#934D3C",
    wallTrimHex: "#D7C5B0",
    wallKind: "brick",
    floorPrimaryHex: "#C98F54",
    floorSecondaryHex: "#B87E45",
    lobbyFloorHex: "#CFC3B2",
    basementFloorHex: "#3C4452",
    slabEdgeHex: "#7D6B5D",
    deskTopHex: "#D9A874",
    deskLegHex: "#3A3735",
    sofaHex: "#4E7466",
    brassHex: "#E0AE56",
    ambientSkyHex: nightQuotaWait ? "#F5C682" : "#FFF8EE",
    ambientGroundHex: "#A88B72",
    ambientIntensity: nightQuotaWait ? 0.7 : 0.96,
    dirLightHex: nightQuotaWait ? "#FFC678" : "#FFEDD2",
    dirLightIntensity: nightQuotaWait ? 0.6 : 0.85,
    lampPoolColor: new THREE.Color("#FFC46B"),
    lampPoolIntensity: nightQuotaWait ? 0.88 : 0.54,
    vertexAmbientFloor: nightQuotaWait ? 0.62 : 0.82,
    showSkyline: false,
  };
}

export interface BuiltFloorGroup {
  readonly floor: TowerFloorPlan;
  readonly group: THREE.Group;
  readonly baseY: number;
  readonly fadeMaterials: THREE.Material[];
}

export interface ElevatorRig {
  readonly cabGroup: THREE.Group;
  readonly interiorGlowMesh: THREE.Mesh;
  readonly leftDoor: THREE.Mesh;
  readonly rightDoor: THREE.Mesh;
  readonly minY: number;
  readonly maxY: number;
}

export interface BeaconInstanceSlot {
  readonly deskId: string;
  readonly floorId: string;
  readonly instanceIndex: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface BuiltTowerScene {
  readonly root: THREE.Group;
  readonly floorGroups: readonly BuiltFloorGroup[];
  readonly floorGroupById: ReadonlyMap<string, BuiltFloorGroup>;
  readonly interactiveHitMeshes: readonly THREE.Object3D[];
  readonly elevatorRig: ElevatorRig | null;
  readonly beaconInstancedMesh: THREE.InstancedMesh | null;
  readonly beaconSlotByDeskId: ReadonlyMap<string, BeaconInstanceSlot>;
  readonly handoffArcsGroup: THREE.Group;
  readonly dispose: () => void;
}

/**
 * Constructs the full architectural cutaway Studio Loft or Multi-Story Tower:
 * - Merged per-material static walls, slabs, desks, coffee bar, lounge, B1 racks
 * - CPU vertex-baked warm lamp pools (zero dynamic PointLights)
 * - InstancedMesh for swivel chairs, needs_you amber beacons, conference laptops, trees
 * - Shared procedural screen atlas UV-mapped across every monitor & arcade screen
 * - Per-floor groups enabling smooth single-floor lift & upper-floor fade focus
 */
export function buildTowerScene(input: {
  readonly plan: TowerSpatialPlan;
  readonly agents: readonly TowerAgentRecord[];
  readonly theme: ResolvedTowerTheme;
  readonly nightQuotaWait: boolean;
  readonly screenTexture: THREE.CanvasTexture;
  readonly basementOnline: boolean;
}): BuiltTowerScene {
  const { plan, agents, theme, nightQuotaWait, screenTexture, basementOnline } =
    input;
  const palette = getTowerThemePalette(theme, nightQuotaWait);
  const root = new THREE.Group();
  root.name = "agent-tower-root";

  const disposables: (THREE.BufferGeometry | THREE.Material | THREE.Texture)[] =
    [];
  const track = <
    T extends THREE.BufferGeometry | THREE.Material | THREE.Texture,
  >(
    item: T,
  ): T => {
    disposables.push(item);
    return item;
  };

  // Offline procedural surface textures (0 network requests)
  const woodTex = track(
    createProceduralSurfaceTexture(
      "wood",
      palette.floorPrimaryHex,
      palette.floorSecondaryHex,
    ),
  );
  const wallTex = track(
    createProceduralSurfaceTexture(
      palette.wallKind,
      palette.wallPrimaryHex,
      palette.wallSecondaryHex,
    ),
  );
  const terrazzoTex = track(
    createProceduralSurfaceTexture(
      "terrazzo",
      palette.lobbyFloorHex,
      palette.wallTrimHex,
    ),
  );

  // Lookup agent state by home desk ID to map each monitor's live screen channel
  const agentByDeskId = new Map<string, TowerAgentRecord>();
  for (const agent of agents) {
    const placement = plan.placements.get(agent.actorId);
    if (placement) {
      agentByDeskId.set(placement.homeDeskId, agent);
    }
  }

  const floorGroups: BuiltFloorGroup[] = [];
  const floorGroupById = new Map<string, BuiltFloorGroup>();
  const interactiveHitMeshes: THREE.Object3D[] = [];
  const beaconSlots: BeaconInstanceSlot[] = [];

  const chairGeo = track(buildSwivelChairGeometry());
  const laptopGeo = track(buildLaptopGeometry());
  const trunkGeo = track(new THREE.CylinderGeometry(0.1, 0.14, 0.72, 8));
  trunkGeo.translate(0, 0.36, 0);
  const crownGeo = track(new THREE.DodecahedronGeometry(0.56, 1));
  crownGeo.translate(0, 1.02, 0);

  const screenMat = track(
    new THREE.MeshBasicMaterial({
      map: screenTexture,
      toneMapped: false,
    }),
  );

  // Build each floor inside its own liftable group
  for (const floor of plan.floors) {
    const fadeMaterials: THREE.Material[] = [];
    const makeFloorMat = (
      params: THREE.MeshStandardMaterialParameters,
    ): THREE.MeshStandardMaterial => {
      const mat = track(
        new THREE.MeshStandardMaterial({
          ...params,
          transparent: true,
          opacity: 1,
        }),
      );
      fadeMaterials.push(mat);
      return mat;
    };

    const floorGroup = new THREE.Group();
    floorGroup.name = `floor:${floor.id}`;
    floorGroup.position.y = floor.yBase;
    root.add(floorGroup);

    const pools = buildWarmLightPoolsForFloor(floor, palette);
    const localY = 0;

    // Static geometry buckets merged per material for minimal DrawCalls
    const floorParts: THREE.BufferGeometry[] = [];
    const wallParts: THREE.BufferGeometry[] = [];
    const propParts: THREE.BufferGeometry[] = [];
    const emissiveParts: THREE.BufferGeometry[] = [];
    const screenParts: THREE.BufferGeometry[] = [];
    const floorChairMatrices: THREE.Matrix4[] = [];
    const floorLaptopMatrices: THREE.Matrix4[] = [];
    const floorTreePositions: {
      x: number;
      y: number;
      z: number;
      scale: number;
    }[] = [];

    const w = floor.width;
    const d = floor.depth;
    const h = floor.height;
    const halfW = w / 2;
    const halfD = d / 2;

    // 1. Floor slab + cutaway architectural rim
    const slabColor =
      floor.kind === "basement"
        ? palette.basementFloorHex
        : floor.kind === "lobby"
          ? palette.lobbyFloorHex
          : floor.kind === "rooftop"
            ? "#84A472"
            : "#FFFFFF";
    floorParts.push(
      makeBakedBox(w, 0.22, d, 0, -0.11, 0, slabColor, pools, {
        floorY: localY,
        ambientFloor: palette.vertexAmbientFloor,
      }),
    );
    // Cutaway slab trim edge along front (+Z) and right (+X)
    propParts.push(
      makeBakedBox(
        w + 0.12,
        0.26,
        0.14,
        0,
        -0.11,
        halfD + 0.04,
        palette.slabEdgeHex,
        pools,
        {
          floorY: localY,
          ambientFloor: palette.vertexAmbientFloor,
        },
      ),
      makeBakedBox(
        0.14,
        0.26,
        d + 0.12,
        halfW + 0.04,
        -0.11,
        0,
        palette.slabEdgeHex,
        pools,
        {
          floorY: localY,
          ambientFloor: palette.vertexAmbientFloor,
        },
      ),
    );

    // 2. Cutaway Back (-Z) and Left (-X) architectural walls (open front & right!)
    if (floor.kind !== "rooftop") {
      const wallTint = floor.kind === "basement" ? "#3B4252" : "#FFFFFF";
      // Back wall (-Z)
      wallParts.push(
        makeBakedBox(w, h, 0.28, 0, h / 2, -halfD + 0.14, wallTint, pools, {
          floorY: localY,
          ambientFloor: palette.vertexAmbientFloor,
        }),
      );
      // Left wall (-X)
      wallParts.push(
        makeBakedBox(0.28, h, d, -halfW + 0.14, h / 2, 0, wallTint, pools, {
          floorY: localY,
          ambientFloor: palette.vertexAmbientFloor,
        }),
      );
      // Baseboard & crown architectural trim
      propParts.push(
        makeBakedBox(
          w - 0.1,
          0.14,
          0.08,
          0,
          0.07,
          -halfD + 0.3,
          palette.wallTrimHex,
          pools,
          {
            floorY: localY,
            ambientFloor: palette.vertexAmbientFloor,
          },
        ),
        makeBakedBox(
          0.08,
          0.14,
          d - 0.1,
          -halfW + 0.3,
          0.07,
          0,
          palette.wallTrimHex,
          pools,
          {
            floorY: localY,
            ambientFloor: palette.vertexAmbientFloor,
          },
        ),
      );
      // Warm architectural window frames on left wall for office & lobby floors
      if (floor.kind === "office" || floor.kind === "lobby") {
        for (const wz of [-2.0, 1.4]) {
          propParts.push(
            makeBakedBox(
              0.1,
              1.55,
              1.85,
              -halfW + 0.28,
              1.75,
              wz,
              palette.wallTrimHex,
              pools,
              {
                floorY: localY,
                ambientFloor: palette.vertexAmbientFloor,
              },
            ),
          );
          emissiveParts.push(
            makeBakedBox(
              0.06,
              1.35,
              1.65,
              -halfW + 0.31,
              1.75,
              wz,
              theme === "midnight" ? "#4F6B9E" : "#FFF4DF",
              pools,
              { floorY: localY, ambientFloor: 1 },
            ),
          );
        }
      }
      // Subtle floor number architectural plaque on front-left corner pillar
      propParts.push(
        makeBakedBox(
          0.32,
          h,
          0.32,
          -halfW + 0.16,
          h / 2,
          halfD - 0.16,
          palette.wallTrimHex,
          pools,
          {
            floorY: localY,
            ambientFloor: palette.vertexAmbientFloor,
          },
        ),
      );
    }

    // 3. Floor-specific furnishings & interactive zones
    if (floor.kind === "office") {
      populateOfficeFloor({
        floor,
        palette,
        pools,
        agentByDeskId,
        propParts,
        emissiveParts,
        screenParts,
        chairMatrices: floorChairMatrices,
        beaconSlots,
      });
    } else if (floor.kind === "lobby") {
      populateLobbyFloor({
        floor,
        plan,
        palette,
        pools,
        propParts,
        emissiveParts,
        screenParts,
        chairMatrices: floorChairMatrices,
        laptopMatrices: floorLaptopMatrices,
        treePositions: floorTreePositions,
        floorGroup,
        interactiveHitMeshes,
        track,
      });
    } else if (floor.kind === "basement") {
      populateBasementFloor({
        floor,
        palette,
        pools,
        basementOnline,
        propParts,
        emissiveParts,
        screenParts,
        floorGroup,
        interactiveHitMeshes,
        track,
      });
    } else if (floor.kind === "rooftop") {
      populateRooftopFloor({
        floor,
        palette,
        pools,
        propParts,
        emissiveParts,
        treePositions: floorTreePositions,
      });
    }

    // Loft-mode open wooden mezzanine staircase connecting 1F -> 2F
    if (plan.scale === "loft" && floor.id === "1F") {
      buildMezzanineStaircase(floor, palette, pools, propParts);
    }

    // Merge static buckets into minimal draw calls per floor
    const floorMerged = mergeBakedGeometries(floorParts);
    if (floorMerged) {
      track(floorMerged);
      const useWood = floor.kind === "office";
      const useTerrazzo = floor.kind === "lobby" || floor.kind === "basement";
      const mat = makeFloorMat({
        vertexColors: true,
        map: useWood ? woodTex : useTerrazzo ? terrazzoTex : undefined,
        roughness: floor.kind === "rooftop" ? 0.9 : 0.72,
        metalness: 0.04,
      });
      floorGroup.add(new THREE.Mesh(floorMerged, mat));
    }

    const wallMerged = mergeBakedGeometries(wallParts);
    if (wallMerged) {
      track(wallMerged);
      const mat = makeFloorMat({
        vertexColors: true,
        map: floor.kind === "basement" ? undefined : wallTex,
        roughness: 0.85,
        metalness: 0.03,
      });
      floorGroup.add(new THREE.Mesh(wallMerged, mat));
    }

    const propMerged = mergeBakedGeometries(propParts);
    if (propMerged) {
      track(propMerged);
      const mat = makeFloorMat({
        vertexColors: true,
        roughness: 0.58,
        metalness: 0.14,
      });
      floorGroup.add(new THREE.Mesh(propMerged, mat));
    }

    const emissiveMerged = mergeBakedGeometries(emissiveParts);
    if (emissiveMerged) {
      track(emissiveMerged);
      const mat = track(
        new THREE.MeshBasicMaterial({
          vertexColors: true,
          transparent: true,
          opacity: 0.96,
        }),
      );
      fadeMaterials.push(mat);
      floorGroup.add(new THREE.Mesh(emissiveMerged, mat));
    }

    const screenMerged = mergeBakedGeometries(screenParts);
    if (screenMerged) {
      track(screenMerged);
      // Clone basic screen material per floor so single-floor lift fades upper screens smoothly
      const floorScreenMat = track(
        new THREE.MeshBasicMaterial({
          map: screenTexture,
          transparent: true,
          opacity: 1,
          toneMapped: false,
        }),
      );
      fadeMaterials.push(floorScreenMat);
      floorGroup.add(new THREE.Mesh(screenMerged, floorScreenMat));
    }

    // Per-floor InstancedMeshes so chairs, laptops, and rooftop/courtyard trees
    // lift and fade seamlessly with their owning floor group!
    if (floorChairMatrices.length > 0) {
      const chairMat = makeFloorMat({
        color: theme === "midnight" ? "#4B5568" : "#565B63",
        roughness: 0.62,
        metalness: 0.18,
      });
      const chairMesh = new THREE.InstancedMesh(
        chairGeo,
        chairMat,
        floorChairMatrices.length,
      );
      floorChairMatrices.forEach((m, i) => chairMesh.setMatrixAt(i, m));
      chairMesh.instanceMatrix.needsUpdate = true;
      floorGroup.add(chairMesh);
    }

    if (floorLaptopMatrices.length > 0) {
      const laptopMat = makeFloorMat({
        color: "#CBD5E1",
        roughness: 0.35,
        metalness: 0.55,
      });
      const laptopMesh = new THREE.InstancedMesh(
        laptopGeo,
        laptopMat,
        floorLaptopMatrices.length,
      );
      floorLaptopMatrices.forEach((m, i) => laptopMesh.setMatrixAt(i, m));
      laptopMesh.instanceMatrix.needsUpdate = true;
      floorGroup.add(laptopMesh);
    }

    if (floorTreePositions.length > 0) {
      const trunkMat = makeFloorMat({ color: "#7B553A", roughness: 0.85 });
      const crownMat = makeFloorMat({
        color: theme === "midnight" ? "#45755B" : "#5D8B58",
        roughness: 0.75,
      });
      const trunks = new THREE.InstancedMesh(
        trunkGeo,
        trunkMat,
        floorTreePositions.length,
      );
      const crowns = new THREE.InstancedMesh(
        crownGeo,
        crownMat,
        floorTreePositions.length,
      );
      const dummy = new THREE.Object3D();
      floorTreePositions.forEach((tp, idx) => {
        dummy.position.set(tp.x, tp.y, tp.z);
        dummy.scale.setScalar(tp.scale);
        dummy.rotation.y = idx * 1.1;
        dummy.updateMatrix();
        trunks.setMatrixAt(idx, dummy.matrix);
        crowns.setMatrixAt(idx, dummy.matrix);
      });
      trunks.instanceMatrix.needsUpdate = true;
      crowns.instanceMatrix.needsUpdate = true;
      floorGroup.add(trunks, crowns);
    }

    const builtFloor: BuiltFloorGroup = {
      floor,
      group: floorGroup,
      baseY: floor.yBase,
      fadeMaterials,
    };
    floorGroups.push(builtFloor);
    floorGroupById.set(floor.id, builtFloor);
  }

  // 4. InstancedMesh: Warm-Amber `needs_you` Desk Beacons
  let beaconInstancedMesh: THREE.InstancedMesh | null = null;
  const beaconSlotByDeskId = new Map<string, BeaconInstanceSlot>();
  if (beaconSlots.length > 0) {
    const beaconGeo = track(new THREE.SphereGeometry(0.14, 12, 12));
    const beaconMat = track(
      new THREE.MeshBasicMaterial({
        color: "#FBBF24",
      }),
    );
    beaconInstancedMesh = new THREE.InstancedMesh(
      beaconGeo,
      beaconMat,
      beaconSlots.length,
    );
    const dummy = new THREE.Object3D();
    beaconSlots.forEach((slot, idx) => {
      beaconSlotByDeskId.set(slot.deskId, slot);
      // Hidden (zero scale) unless the assigned agent is in `needs_you`
      dummy.position.set(slot.x, slot.y, slot.z);
      dummy.scale.set(0.001, 0.001, 0.001);
      dummy.updateMatrix();
      beaconInstancedMesh!.setMatrixAt(idx, dummy.matrix);
    });
    beaconInstancedMesh.instanceMatrix.needsUpdate = true;
    root.add(beaconInstancedMesh);
  }

  // 8. Right-side Transparent Glass Scenic Elevator Shaft & Cab (Tower mode)
  let elevatorRig: ElevatorRig | null = null;
  if (plan.scale === "tower") {
    elevatorRig = buildGlassElevatorShaft(plan, palette, root, track);
  }

  // 9. NYC Glowing City Skyline Silhouette Backdrop (Midnight theme)
  if (palette.showSkyline) {
    buildMidnightSkylineBackdrop(plan, root, track);
  }

  // 10. Handoff Arcs Group (populated dynamically by CrewDirector)
  const handoffArcsGroup = new THREE.Group();
  handoffArcsGroup.name = "handoff-arcs";
  root.add(handoffArcsGroup);

  // Keep reference to screenMat used via per-floor clones
  void screenMat;

  return {
    root,
    floorGroups,
    floorGroupById,
    interactiveHitMeshes,
    elevatorRig,
    beaconInstancedMesh,
    beaconSlotByDeskId,
    handoffArcsGroup,
    dispose() {
      for (const item of disposables) {
        item.dispose();
      }
    },
  };
}

function buildWarmLightPoolsForFloor(
  floor: TowerFloorPlan,
  palette: TowerThemePalette,
): WarmLightPool[] {
  const pools: WarmLightPool[] = [];
  if (floor.kind === "office") {
    for (const slot of floor.deskSlots) {
      pools.push({
        x: slot.deskPosition.x + (slot.isHero ? -0.55 : 0.45),
        y: 1.45,
        z: slot.deskPosition.z - 0.15,
        radius: slot.isHero ? 4.4 : 3.4,
        intensity: slot.isHero
          ? palette.lampPoolIntensity * 1.25
          : palette.lampPoolIntensity * 0.85,
        color: palette.lampPoolColor,
      });
    }
  } else if (floor.kind === "lobby") {
    // Coffee bar warm sconce + conference table pendant + lounge lamp
    pools.push(
      {
        x: -4.4,
        y: 2.3,
        z: -2.6,
        radius: 5.0,
        intensity: palette.lampPoolIntensity * 1.15,
        color: palette.lampPoolColor,
      },
      {
        x: 1.0,
        y: 2.6,
        z: 0.6,
        radius: 5.5,
        intensity: palette.lampPoolIntensity * 1.0,
        color: palette.lampPoolColor,
      },
      {
        x: -3.4,
        y: 1.7,
        z: 2.0,
        radius: 3.8,
        intensity: palette.lampPoolIntensity * 0.8,
        color: palette.lampPoolColor,
      },
    );
  } else if (floor.kind === "basement") {
    // Server rack emerald & warm telemetry light pools
    pools.push(
      {
        x: -3.2,
        y: 1.6,
        z: -2.2,
        radius: 4.5,
        intensity: 0.65,
        color: new THREE.Color("#4ADE80"),
      },
      {
        x: 0.2,
        y: 1.6,
        z: -1.6,
        radius: 4.5,
        intensity: 0.72,
        color: new THREE.Color("#60A5FA"),
      },
      {
        x: 2.8,
        y: 1.6,
        z: -2.2,
        radius: 4.0,
        intensity: 0.6,
        color: new THREE.Color("#FBBF24"),
      },
    );
  } else if (floor.kind === "rooftop") {
    pools.push({
      x: 0,
      y: 2.2,
      z: 0,
      radius: 7.2,
      intensity: palette.lampPoolIntensity * 0.75,
      color: palette.lampPoolColor,
    });
  }
  return pools;
}

function screenChannelForAgent(
  agent: TowerAgentRecord | undefined,
  slotIndex: number,
): ScreenChannel {
  if (!agent) return slotIndex % 2 === 0 ? "idle_coffee" : "chart";
  switch (agent.state) {
    case "needs_you":
      return "needs_you";
    case "error":
      return "error";
    case "working":
      return slotIndex % 3 === 0
        ? "work"
        : slotIndex % 3 === 1
          ? "terminal"
          : "chart";
    case "look_around":
      return "chart";
    case "done":
      return "terminal";
    case "waiting_quota":
    case "idle":
      return "idle_coffee";
  }
}

function populateOfficeFloor(args: {
  readonly floor: TowerFloorPlan;
  readonly palette: TowerThemePalette;
  readonly pools: readonly WarmLightPool[];
  readonly agentByDeskId: ReadonlyMap<string, TowerAgentRecord>;
  readonly propParts: THREE.BufferGeometry[];
  readonly emissiveParts: THREE.BufferGeometry[];
  readonly screenParts: THREE.BufferGeometry[];
  readonly chairMatrices: THREE.Matrix4[];
  readonly beaconSlots: BeaconInstanceSlot[];
}) {
  const {
    floor,
    palette,
    pools,
    agentByDeskId,
    propParts,
    emissiveParts,
    screenParts,
    chairMatrices,
    beaconSlots,
  } = args;

  const dummy = new THREE.Object3D();

  for (const slot of floor.deskSlots) {
    const dx = slot.deskPosition.x;
    const dz = slot.deskPosition.z;
    const deskW = slot.isHero ? 2.0 : 1.68;
    const deskD = slot.isHero ? 0.96 : 0.82;
    const topY = 0.76;

    // Desktop surface + sturdy architectural legs
    propParts.push(
      makeBakedBox(
        deskW,
        0.08,
        deskD,
        dx,
        topY,
        dz,
        slot.isHero ? "#DDA96B" : palette.deskTopHex,
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
      makeBakedBox(
        0.08,
        topY,
        0.08,
        dx - deskW / 2 + 0.1,
        topY / 2,
        dz - deskD / 2 + 0.1,
        palette.deskLegHex,
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
      makeBakedBox(
        0.08,
        topY,
        0.08,
        dx + deskW / 2 - 0.1,
        topY / 2,
        dz - deskD / 2 + 0.1,
        palette.deskLegHex,
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
      makeBakedBox(
        0.08,
        topY,
        0.08,
        dx - deskW / 2 + 0.1,
        topY / 2,
        dz + deskD / 2 - 0.1,
        palette.deskLegHex,
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
      makeBakedBox(
        0.08,
        topY,
        0.08,
        dx + deskW / 2 - 0.1,
        topY / 2,
        dz + deskD / 2 - 0.1,
        palette.deskLegHex,
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
    );

    // Hero desk L-return & potted mini plant for Another Me
    if (slot.isHero) {
      propParts.push(
        makeBakedBox(
          0.62,
          0.08,
          0.85,
          dx - deskW / 2 - 0.25,
          topY,
          dz + 0.22,
          "#DDA96B",
          pools,
          { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
        ),
        makeBakedCylinder(
          0.12,
          0.1,
          0.18,
          8,
          dx - deskW / 2 - 0.25,
          topY + 0.13,
          dz + 0.42,
          "#C46D4E",
          pools,
          { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
        ),
        makeBakedBox(
          0.24,
          0.24,
          0.24,
          dx - deskW / 2 - 0.25,
          topY + 0.3,
          dz + 0.42,
          "#5D8B58",
          pools,
          { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
        ),
      );
    }

    // Monitor stand, frame & atlas-mapped live glowing screen
    const assignedAgent = agentByDeskId.get(slot.id);
    const channel = screenChannelForAgent(assignedAgent, slot.slotIndex);
    const monitorW = slot.isHero ? 1.18 : 0.88;
    const monitorH = slot.isHero ? 0.56 : 0.48;
    const monitorZ = dz - 0.16;

    propParts.push(
      makeBakedBox(
        0.1,
        0.2,
        0.08,
        dx,
        topY + 0.14,
        monitorZ - 0.02,
        "#2D333D",
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
      makeBakedBox(
        monitorW + 0.08,
        monitorH + 0.08,
        0.05,
        dx,
        topY + 0.44,
        monitorZ,
        "#222730",
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
      // Compact keyboard
      makeBakedBox(
        0.54,
        0.03,
        0.2,
        dx,
        topY + 0.055,
        dz + 0.18,
        "#333A45",
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
    );

    // Screen plane facing +Z (toward seated agent and cutaway viewer)
    const screenPlane = new THREE.PlaneGeometry(monitorW, monitorH);
    mapPlaneGeometryToChannel(screenPlane, channel);
    screenPlane.translate(dx, topY + 0.44, monitorZ + 0.032);
    screenParts.push(screenPlane);

    // Warm brass desk lamp
    const lampX = dx + deskW / 2 - 0.24;
    const lampZ = dz - 0.18;
    propParts.push(
      makeBakedCylinder(
        0.08,
        0.1,
        0.05,
        8,
        lampX,
        topY + 0.06,
        lampZ,
        palette.brassHex,
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
      makeBakedCylinder(
        0.02,
        0.02,
        0.42,
        6,
        lampX,
        topY + 0.26,
        lampZ,
        palette.brassHex,
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
      makeBakedCylinder(
        0.06,
        0.14,
        0.14,
        10,
        lampX,
        topY + 0.48,
        lampZ,
        palette.brassHex,
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
    );
    emissiveParts.push(
      makeBakedBox(
        0.14,
        0.06,
        0.14,
        lampX,
        topY + 0.42,
        lampZ,
        "#FFE4A3",
        pools,
        {
          floorY: 0,
          ambientFloor: 1,
        },
      ),
    );

    // Register swivel chair instance (floor-local Y = 0)
    dummy.position.set(slot.seatPosition.x, 0, slot.seatPosition.z);
    dummy.rotation.set(0, slot.facingYaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    chairMatrices.push(dummy.matrix.clone());

    // Register `needs_you` beacon slot right above desk lamp
    beaconSlots.push({
      deskId: slot.id,
      floorId: floor.id,
      instanceIndex: beaconSlots.length,
      x: lampX,
      y: floor.yBase + topY + 0.72,
      z: lampZ,
    });
  }

  // Cozy wall bookshelf along back wall
  propParts.push(
    makeBakedBox(
      2.4,
      1.8,
      0.36,
      -0.2,
      0.9,
      -floor.depth / 2 + 0.48,
      "#6E4F38",
      pools,
      {
        floorY: 0,
        ambientFloor: palette.vertexAmbientFloor,
      },
    ),
  );
  const bookColors = ["#D97757", "#4E7466", "#E2B25C", "#5B7CFA", "#C25E4A"];
  for (let i = 0; i < 10; i += 1) {
    propParts.push(
      makeBakedBox(
        0.16,
        0.34,
        0.24,
        -1.15 + i * 0.22,
        1.25 + (i % 2) * 0.42,
        -floor.depth / 2 + 0.52,
        bookColors[i % bookColors.length]!,
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
    );
  }
}

function populateLobbyFloor(args: {
  readonly floor: TowerFloorPlan;
  readonly plan: TowerSpatialPlan;
  readonly palette: TowerThemePalette;
  readonly pools: readonly WarmLightPool[];
  readonly propParts: THREE.BufferGeometry[];
  readonly emissiveParts: THREE.BufferGeometry[];
  readonly screenParts: THREE.BufferGeometry[];
  readonly chairMatrices: THREE.Matrix4[];
  readonly laptopMatrices: THREE.Matrix4[];
  readonly treePositions: { x: number; y: number; z: number; scale: number }[];
  readonly floorGroup: THREE.Group;
  readonly interactiveHitMeshes: THREE.Object3D[];
  readonly track: <
    T extends THREE.BufferGeometry | THREE.Material | THREE.Texture,
  >(
    item: T,
  ) => T;
}) {
  const {
    floor,
    plan,
    palette,
    pools,
    propParts,
    emissiveParts,
    screenParts,
    chairMatrices,
    laptopMatrices,
    treePositions,
    floorGroup,
    interactiveHitMeshes,
    track,
  } = args;

  const dummy = new THREE.Object3D();

  // A. Coffee Bar Counter (left-rear)
  propParts.push(
    makeBakedBox(2.7, 0.95, 1.1, -4.5, 0.475, -2.9, "#7D5438", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(2.8, 0.1, 1.2, -4.5, 0.98, -2.9, "#EFE7DA", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    // Espresso machine + cups
    makeBakedBox(0.56, 0.46, 0.42, -5.1, 1.25, -3.05, "#3A3F4B", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedCylinder(
      0.06,
      0.05,
      0.12,
      8,
      -4.35,
      1.09,
      -2.85,
      "#FAF4EA",
      pools,
      { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
    ),
    makeBakedCylinder(
      0.06,
      0.05,
      0.12,
      8,
      -4.15,
      1.09,
      -2.95,
      "#D97757",
      pools,
      { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
    ),
  );
  // Warm hanging coffee pendant lamps
  for (const px of [-5.0, -3.9]) {
    propParts.push(
      makeBakedCylinder(0.02, 0.02, 0.7, 6, px, 2.85, -2.9, "#2E323A", pools, {
        floorY: 0,
        ambientFloor: palette.vertexAmbientFloor,
      }),
      makeBakedCylinder(
        0.08,
        0.22,
        0.2,
        10,
        px,
        2.45,
        -2.9,
        palette.brassHex,
        pools,
        { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
      ),
    );
    emissiveParts.push(
      makeBakedBox(0.18, 0.07, 0.18, px, 2.34, -2.9, "#FFE3A0", pools, {
        floorY: 0,
        ambientFloor: 1,
      }),
    );
  }

  // B. Vinyl Listening Corner (beside coffee bar)
  propParts.push(
    makeBakedBox(1.15, 0.72, 0.62, -2.2, 0.36, -3.3, "#9C6B43", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(0.52, 0.1, 0.42, -2.2, 0.78, -3.3, "#2A2E37", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedCylinder(
      0.16,
      0.16,
      0.03,
      14,
      -2.2,
      0.84,
      -3.3,
      "#14161B",
      pools,
      { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
    ),
  );

  // C. Retro Arcade Cabinet (left-front) with animated `idle_game` screen
  propParts.push(
    makeBakedBox(0.75, 1.75, 0.85, -5.8, 0.875, 2.0, "#313B5E", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(0.79, 0.24, 0.9, -5.8, 1.78, 2.0, "#E07A5F", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
  );
  const arcadeScreen = new THREE.PlaneGeometry(0.58, 0.46);
  mapPlaneGeometryToChannel(arcadeScreen, "idle_game");
  arcadeScreen.rotateY(Math.PI / 2);
  arcadeScreen.translate(-5.41, 1.24, 2.0);
  screenParts.push(arcadeScreen);

  // D. Cozy Lounge Sofa + Low Coffee Table + Warm Rug (front-left)
  propParts.push(
    // Woven warm rug
    makeBakedBox(2.9, 0.03, 2.2, -3.4, 0.02, 1.9, "#D8B998", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    // Sofa base & back
    makeBakedBox(2.1, 0.44, 0.82, -3.3, 0.24, 1.45, palette.sofaHex, pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(2.1, 0.46, 0.22, -3.3, 0.62, 1.12, palette.sofaHex, pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    // Low oak coffee table
    makeBakedBox(1.15, 0.3, 0.56, -3.3, 0.18, 2.45, palette.deskTopHex, pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
  );

  // E. 6-Seat Long Conference Table (center-right) + Presentation Board + Instanced Laptops
  const tableX = 1.0;
  const tableZ = 0.6;
  propParts.push(
    makeBakedBox(3.9, 0.1, 1.25, tableX, 0.76, tableZ, "#C99663", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(
      0.14,
      0.74,
      0.85,
      tableX - 1.45,
      0.37,
      tableZ,
      palette.deskLegHex,
      pools,
      { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
    ),
    makeBakedBox(
      0.14,
      0.74,
      0.85,
      tableX + 1.45,
      0.37,
      tableZ,
      palette.deskLegHex,
      pools,
      { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
    ),
    // Wall presentation display behind conference area
    makeBakedBox(
      2.35,
      1.32,
      0.09,
      tableX,
      1.92,
      -floor.depth / 2 + 0.36,
      "#232832",
      pools,
      { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
    ),
  );
  const meetingScreen = new THREE.PlaneGeometry(2.18, 1.16);
  mapPlaneGeometryToChannel(meetingScreen, "meeting");
  meetingScreen.translate(tableX, 1.92, -floor.depth / 2 + 0.42);
  screenParts.push(meetingScreen);

  // Conference chairs + open laptops (floor-local Y)
  for (const seat of floor.conferenceSeats) {
    dummy.position.set(seat.position.x, 0, seat.position.z);
    dummy.rotation.set(0, seat.facingYaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    chairMatrices.push(dummy.matrix.clone());

    const laptopZ = seat.seatIndex < 3 ? tableZ - 0.34 : tableZ + 0.34;
    dummy.position.set(seat.position.x, 0.81, laptopZ);
    dummy.rotation.set(0, seat.facingYaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    laptopMatrices.push(dummy.matrix.clone());
  }

  // Clickable hit-box for 1F Conference Room
  const confHitGeo = track(new THREE.BoxGeometry(4.2, 1.4, 2.5));
  const confHitMat = track(new THREE.MeshBasicMaterial({ visible: false }));
  const confHit = new THREE.Mesh(confHitGeo, confHitMat);
  confHit.position.set(tableX, 0.7, tableZ);
  confHit.userData = { interactiveKind: "conference" };
  floorGroup.add(confHit);
  interactiveHitMeshes.push(confHit);

  // F. Outdoor Ground Courtyard Terrace (Loft mode)
  if (plan.scale === "loft") {
    propParts.push(
      makeBakedBox(
        3.0,
        0.16,
        floor.depth,
        floor.width / 2 + 1.55,
        -0.14,
        0,
        "#B79B74",
        pools,
        {
          floorY: 0,
          ambientFloor: palette.vertexAmbientFloor,
        },
      ),
    );
    treePositions.push(
      { x: floor.width / 2 + 1.6, y: -0.05, z: -2.8, scale: 1.05 },
      { x: floor.width / 2 + 1.8, y: -0.05, z: 2.3, scale: 0.9 },
    );
  }
}

function populateBasementFloor(args: {
  readonly floor: TowerFloorPlan;
  readonly palette: TowerThemePalette;
  readonly pools: readonly WarmLightPool[];
  readonly basementOnline: boolean;
  readonly propParts: THREE.BufferGeometry[];
  readonly emissiveParts: THREE.BufferGeometry[];
  readonly screenParts: THREE.BufferGeometry[];
  readonly floorGroup: THREE.Group;
  readonly interactiveHitMeshes: THREE.Object3D[];
  readonly track: <
    T extends THREE.BufferGeometry | THREE.Material | THREE.Texture,
  >(
    item: T,
  ) => T;
}) {
  const {
    palette,
    pools,
    basementOnline,
    propParts,
    emissiveParts,
    screenParts,
    floorGroup,
    interactiveHitMeshes,
    track,
  } = args;

  // 5 Server / Local Compute Racks along back wall with glowing LED strips
  const rackXs = [-4.6, -2.7, -0.8, 1.1, 3.0];
  const ledColors = basementOnline
    ? ["#34D399", "#60A5FA", "#FBBF24", "#34D399", "#60A5FA"]
    : ["#64748B", "#64748B", "#64748B", "#64748B", "#64748B"];

  rackXs.forEach((rx, idx) => {
    propParts.push(
      makeBakedBox(1.35, 2.35, 1.0, rx, 1.18, -3.1, "#202736", pools, {
        floorY: 0,
        ambientFloor: palette.vertexAmbientFloor,
      }),
    );
    for (let row = 0; row < 4; row += 1) {
      emissiveParts.push(
        makeBakedBox(
          0.95,
          0.07,
          0.06,
          rx,
          0.55 + row * 0.48,
          -2.58,
          ledColors[(idx + row) % ledColors.length]!,
          pools,
          { floorY: 0, ambientFloor: 1 },
        ),
      );
    }
  });

  // Overhead warm copper cooling pipes
  propParts.push(
    makeBakedCylinder(0.09, 0.09, 9.6, 8, -0.8, 2.68, -2.5, "#C87F4B", pools, {
      rz: Math.PI / 2,
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedCylinder(0.07, 0.07, 9.6, 8, -0.8, 2.42, -2.2, "#B37444", pools, {
      rz: Math.PI / 2,
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
  );

  // Central Energy / Compute Telemetry Console with live `chart` screen
  propParts.push(
    makeBakedBox(2.2, 0.96, 1.0, 0, 0.48, 0.25, "#283142", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(1.45, 0.82, 0.08, 0, 1.42, -0.05, "#1B2230", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
  );
  const consoleScreen = new THREE.PlaneGeometry(1.32, 0.68);
  mapPlaneGeometryToChannel(consoleScreen, "chart");
  consoleScreen.translate(0, 1.42, 0.01);
  screenParts.push(consoleScreen);

  // Clickable hit-box for B1 Energy / Compute Room
  const b1HitGeo = track(new THREE.BoxGeometry(9.8, 2.4, 5.2));
  const b1HitMat = track(new THREE.MeshBasicMaterial({ visible: false }));
  const b1Hit = new THREE.Mesh(b1HitGeo, b1HitMat);
  b1Hit.position.set(-0.6, 1.2, -1.0);
  b1Hit.userData = { interactiveKind: "basement" };
  floorGroup.add(b1Hit);
  interactiveHitMeshes.push(b1Hit);
}

function populateRooftopFloor(args: {
  readonly floor: TowerFloorPlan;
  readonly palette: TowerThemePalette;
  readonly pools: readonly WarmLightPool[];
  readonly propParts: THREE.BufferGeometry[];
  readonly emissiveParts: THREE.BufferGeometry[];
  readonly treePositions: { x: number; y: number; z: number; scale: number }[];
}) {
  const { floor, palette, pools, propParts, emissiveParts, treePositions } =
    args;
  const halfW = floor.width / 2;
  const halfD = floor.depth / 2;

  // Low rooftop parapet along back & left edges
  propParts.push(
    makeBakedBox(
      floor.width,
      0.58,
      0.22,
      0,
      0.29,
      -halfD + 0.11,
      palette.wallTrimHex,
      pools,
      { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
    ),
    makeBakedBox(
      0.22,
      0.58,
      floor.depth,
      -halfW + 0.11,
      0.29,
      0,
      palette.wallTrimHex,
      pools,
      { floorY: 0, ambientFloor: palette.vertexAmbientFloor },
    ),
    // Wooden deck patio
    makeBakedBox(7.2, 0.08, 5.2, 0.2, 0.04, 0.4, "#B58456", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    // Pergola beams & posts
    makeBakedBox(0.16, 2.1, 0.16, -2.9, 1.05, -2.0, "#7C5538", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(0.16, 2.1, 0.16, 2.9, 1.05, -2.0, "#7C5538", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(0.16, 2.1, 0.16, -2.9, 1.05, 1.6, "#7C5538", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(0.16, 2.1, 0.16, 2.9, 1.05, 1.6, "#7C5538", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(6.2, 0.14, 0.16, 0, 2.12, -2.0, "#7C5538", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(6.2, 0.14, 0.16, 0, 2.12, 1.6, "#7C5538", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    // Garden benches
    makeBakedBox(1.8, 0.42, 0.52, -1.6, 0.24, -1.1, "#9B6D47", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
    makeBakedBox(1.8, 0.42, 0.52, 1.5, 0.24, 0.9, "#9B6D47", pools, {
      floorY: 0,
      ambientFloor: palette.vertexAmbientFloor,
    }),
  );

  // Warm pergola string-light globes
  for (let i = 0; i < 6; i += 1) {
    const gx = -2.4 + i * 0.96;
    emissiveParts.push(
      makeBakedBox(0.14, 0.14, 0.14, gx, 1.98, -0.2, "#FFE3A0", pools, {
        floorY: 0,
        ambientFloor: 1,
      }),
    );
  }

  // Rooftop planter beds + instanced trees
  const planters: readonly [number, number][] = [
    [-5.0, -2.8],
    [-4.8, 2.2],
    [0.2, -2.8],
    [3.8, 2.4],
  ];
  for (const [px, pz] of planters) {
    propParts.push(
      makeBakedBox(1.1, 0.42, 1.1, px, 0.21, pz, "#8E6345", pools, {
        floorY: 0,
        ambientFloor: palette.vertexAmbientFloor,
      }),
    );
    treePositions.push({ x: px, y: 0.35, z: pz, scale: 0.82 });
  }
}

function buildMezzanineStaircase(
  floor: TowerFloorPlan,
  palette: TowerThemePalette,
  pools: readonly WarmLightPool[],
  propParts: THREE.BufferGeometry[],
) {
  const steps = 10;
  for (let i = 0; i < steps; i += 1) {
    const frac = (i + 0.5) / steps;
    const sy = frac * floor.height;
    const sz = STAIRS_Z + 2.2 - frac * 2.8;
    propParts.push(
      makeBakedBox(
        1.15,
        0.12,
        0.32,
        STAIRS_X,
        sy,
        sz,
        palette.deskTopHex,
        pools,
        {
          floorY: 0,
          ambientFloor: palette.vertexAmbientFloor,
        },
      ),
    );
  }
  // Staircase handrail post
  propParts.push(
    makeBakedBox(
      0.08,
      floor.height,
      0.08,
      STAIRS_X - 0.56,
      floor.height / 2,
      STAIRS_Z + 0.8,
      palette.brassHex,
      pools,
      {
        floorY: 0,
        ambientFloor: palette.vertexAmbientFloor,
      },
    ),
  );
}

function buildGlassElevatorShaft(
  plan: TowerSpatialPlan,
  palette: TowerThemePalette,
  root: THREE.Group,
  track: <T extends THREE.BufferGeometry | THREE.Material | THREE.Texture>(
    item: T,
  ) => T,
): ElevatorRig {
  const shaftGroup = new THREE.Group();
  shaftGroup.name = "scenic-elevator-shaft";
  root.add(shaftGroup);

  const shaftH = plan.totalHeight;
  const ex = ELEVATOR_X;
  const ez = ELEVATOR_Z;

  const frameMat = track(
    new THREE.MeshStandardMaterial({
      color: palette.brassHex,
      roughness: 0.35,
      metalness: 0.65,
    }),
  );
  const glassMat = track(
    new THREE.MeshPhysicalMaterial({
      color: "#BCE3FF",
      transparent: true,
      opacity: 0.2,
      roughness: 0.12,
      metalness: 0.1,
      depthWrite: false,
    }),
  );

  // 4 slender vertical brass corner mullions
  const postGeo = track(new THREE.BoxGeometry(0.09, shaftH, 0.09));
  for (const [ox, oz] of [
    [-0.78, -0.78],
    [0.78, -0.78],
    [-0.78, 0.78],
    [0.78, 0.78],
  ] as const) {
    const post = new THREE.Mesh(postGeo, frameMat);
    post.position.set(ex + ox, shaftH / 2, ez + oz);
    shaftGroup.add(post);
  }

  // Transparent glass shaft enclosure
  const shaftGlassGeo = track(new THREE.BoxGeometry(1.52, shaftH, 1.52));
  const shaftGlass = new THREE.Mesh(shaftGlassGeo, glassMat);
  shaftGlass.position.set(ex, shaftH / 2, ez);
  shaftGroup.add(shaftGlass);

  // Animated scenic glass elevator cab
  const cabGroup = new THREE.Group();
  const lobbyY = plan.floorById.get("1F")?.yBase ?? 0;
  cabGroup.position.set(ex, lobbyY, ez);
  shaftGroup.add(cabGroup);

  const cabFloorGeo = track(new THREE.BoxGeometry(1.36, 0.1, 1.36));
  const cabTopGeo = track(new THREE.BoxGeometry(1.38, 0.14, 1.38));
  const cabFloor = new THREE.Mesh(cabFloorGeo, frameMat);
  cabFloor.position.y = 0.05;
  const cabTop = new THREE.Mesh(cabTopGeo, frameMat);
  cabTop.position.y = 2.15;
  cabGroup.add(cabFloor, cabTop);

  // Warm interior ceiling glow panel (brightens while carrying an agent!)
  const glowGeo = track(new THREE.BoxGeometry(1.08, 0.08, 1.08));
  const glowMat = track(
    new THREE.MeshBasicMaterial({
      color: "#FFE6A8",
      transparent: true,
      opacity: 0.55,
    }),
  );
  const interiorGlowMesh = new THREE.Mesh(glowGeo, glowMat);
  interiorGlowMesh.position.y = 2.04;
  cabGroup.add(interiorGlowMesh);

  // Sliding glass cab doors on left (-X) side facing floor landings
  const doorGeo = track(new THREE.BoxGeometry(0.05, 1.9, 0.6));
  const doorMat = track(
    new THREE.MeshStandardMaterial({
      color: "#D8EEFF",
      transparent: true,
      opacity: 0.42,
      roughness: 0.15,
    }),
  );
  const leftDoor = new THREE.Mesh(doorGeo, doorMat);
  leftDoor.position.set(-0.67, 1.05, -0.32);
  const rightDoor = new THREE.Mesh(doorGeo, doorMat);
  rightDoor.position.set(-0.67, 1.05, 0.32);
  cabGroup.add(leftDoor, rightDoor);

  const minY = plan.floors[0]?.yBase ?? 0;
  const maxY = plan.floors[plan.floors.length - 1]?.yBase ?? lobbyY;

  return {
    cabGroup,
    interiorGlowMesh,
    leftDoor,
    rightDoor,
    minY,
    maxY,
  };
}

function buildMidnightSkylineBackdrop(
  plan: TowerSpatialPlan,
  root: THREE.Group,
  track: <T extends THREE.BufferGeometry | THREE.Material | THREE.Texture>(
    item: T,
  ) => T,
) {
  const skylineGroup = new THREE.Group();
  skylineGroup.name = "midnight-skyline";
  root.add(skylineGroup);

  const buildingMat = track(new THREE.MeshBasicMaterial({ color: "#171E2E" }));
  const windowMat = track(new THREE.MeshBasicMaterial({ color: "#F6C978" }));

  const bParts: THREE.BufferGeometry[] = [];
  const wParts: THREE.BufferGeometry[] = [];

  const silhouettes: readonly [number, number, number, number, number][] = [
    [-14, -12, 3.6, 14, 2.4],
    [-9.5, -13, 3.2, 18, 2.4],
    [-4.8, -14, 4.0, 12, 2.6],
    [0.5, -14, 3.8, 20, 2.6],
    [5.8, -13, 3.4, 15, 2.4],
    [11, -12, 4.2, 17, 2.6],
    [-15, -6, 2.6, 13, 3.6],
    [-15, 0, 2.6, 11, 3.8],
  ];

  for (const [bx, bz, bw, bh, bd] of silhouettes) {
    const g = new THREE.BoxGeometry(bw, bh, bd);
    g.translate(bx, bh / 2 - 1, bz);
    bParts.push(g);

    // Subtle warm apartment windows scattered on skyline towers
    const rows = Math.floor(bh / 1.9);
    for (let r = 1; r < rows; r += 1) {
      if ((r + Math.abs(Math.round(bx))) % 2 === 0) continue;
      const wg = new THREE.BoxGeometry(0.45, 0.36, 0.08);
      wg.translate(
        bx + ((r % 3) - 1) * (bw * 0.24),
        r * 1.85,
        bz + bd / 2 + 0.05,
      );
      wParts.push(wg);
    }
  }

  const mergedBuildings = mergeBakedGeometries(bParts);
  if (mergedBuildings) {
    track(mergedBuildings);
    skylineGroup.add(new THREE.Mesh(mergedBuildings, buildingMat));
  }
  const mergedWindows = mergeBakedGeometries(wParts);
  if (mergedWindows) {
    track(mergedWindows);
    skylineGroup.add(new THREE.Mesh(mergedWindows, windowMat));
  }
  void plan;
}

function buildSwivelChairGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const base = new THREE.CylinderGeometry(0.24, 0.26, 0.05, 8);
  base.translate(0, 0.04, 0);
  const stem = new THREE.CylinderGeometry(0.045, 0.045, 0.34, 6);
  stem.translate(0, 0.22, 0);
  const seat = new THREE.BoxGeometry(0.46, 0.08, 0.44);
  seat.translate(0, 0.42, 0);
  const back = new THREE.BoxGeometry(0.44, 0.44, 0.08);
  back.translate(0, 0.66, -0.19);
  parts.push(base, stem, seat, back);
  return mergeBakedGeometries(parts)!;
}

function buildLaptopGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const base = new THREE.BoxGeometry(0.36, 0.025, 0.24);
  base.translate(0, 0.012, 0);
  const lid = new THREE.BoxGeometry(0.36, 0.22, 0.02);
  lid.rotateX(-0.22);
  lid.translate(0, 0.12, -0.11);
  parts.push(base, lid);
  return mergeBakedGeometries(parts)!;
}
