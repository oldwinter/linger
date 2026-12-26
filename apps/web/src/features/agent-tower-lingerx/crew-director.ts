import * as THREE from "three";

import type { LiveStudioHandoffEdge } from "@/features/live-studio/types";

import { buildCrossFloorRoute, fnv1a32 } from "./plan";
import {
  createDesignerToyFigure,
  disposeDesignerToyFigure,
  poseDesignerToyFigure,
  type CastFigureRig,
} from "./procedural-cast";
import type { BuiltTowerScene } from "./tower-builder";
import type {
  ProjectedAgentBadge,
  TowerAgentRecord,
  TowerPoint3D,
  TowerRouteStep,
  TowerSpatialPlan,
} from "./types";

interface ActiveAgentActor {
  agent: TowerAgentRecord;
  rig: CastFigureRig;
  readonly phaseOffset: number;
  floorId: string;
  position: THREE.Vector3;
  yaw: number;
  targetYaw: number;
  route: TowerRouteStep[];
  routeStepIndex: number;
  routeStepProgress: number;
  inElevator: boolean;
  holdingCoffee: boolean;
  isSeated: boolean;
  doneUntilSec: number;
}

interface HandoffArcEntry {
  readonly mesh: THREE.Mesh;
  readonly fromFloorLevel: number;
  readonly toFloorLevel: number;
}

const WALK_SPEED_UNITS_PER_SEC = 2.6;
const ELEVATOR_SPEED_UNITS_PER_SEC = 4.2;
const STAIR_SPEED_UNITS_PER_SEC = 2.2;
const DONE_CELEBRATION_SEC = 15;

/**
 * Reconciles real-time backend agent states into animated designer-toy figures,
 * driving Grid A* floor walks, mezzanine stairs, glass elevator cab rides,
 * warm-gold handoff arcs, `needs_you` desk beacons, and 2D badge projection.
 */
export class CrewDirector {
  readonly #actors = new Map<string, ActiveAgentActor>();
  readonly #crewGroup = new THREE.Group();
  readonly #beaconDummy = new THREE.Object3D();
  readonly #projectionPos = new THREE.Vector3();
  readonly #needsYouDeskIds = new Set<string>();
  #plan: TowerSpatialPlan | null = null;
  #builtScene: BuiltTowerScene | null = null;
  #handoffEdges: readonly LiveStudioHandoffEdge[] = [];
  #handoffArcEntries: HandoffArcEntry[] = [];
  #handoffDisposables: (THREE.BufferGeometry | THREE.Material)[] = [];
  #handoffArcSignature: string | null = null;
  #elapsedSec = 0;

  constructor() {
    this.#crewGroup.name = "agent-tower-crew";
  }

  attachToScene(
    builtScene: BuiltTowerScene,
    plan: TowerSpatialPlan,
    agents: readonly TowerAgentRecord[],
    handoffEdges: readonly LiveStudioHandoffEdge[],
    snapImmediate = true,
  ): void {
    if (this.#builtScene !== builtScene) {
      this.#handoffArcSignature = null;
    }
    this.#builtScene = builtScene;
    builtScene.root.add(this.#crewGroup);
    this.syncAgents(plan, agents, handoffEdges, snapImmediate);
  }

  getHitMeshes(): THREE.Object3D[] {
    const meshes: THREE.Object3D[] = [];
    for (const actor of this.#actors.values()) {
      meshes.push(actor.rig.hitMesh);
    }
    return meshes;
  }

  syncAgents(
    plan: TowerSpatialPlan,
    agents: readonly TowerAgentRecord[],
    handoffEdges: readonly LiveStudioHandoffEdge[],
    snapImmediate = false,
  ): void {
    this.#plan = plan;
    this.#handoffEdges = handoffEdges;
    const incomingIds = new Set(agents.map((a) => a.actorId));

    // Remove departed agents cleanly
    for (const [actorId, actor] of this.#actors) {
      if (!incomingIds.has(actorId)) {
        this.#crewGroup.remove(actor.rig.root);
        disposeDesignerToyFigure(actor.rig);
        this.#actors.delete(actorId);
      }
    }

    for (const agent of agents) {
      const placement = plan.placements.get(agent.actorId);
      if (!placement) continue;
      const targetFloor = plan.floorById.get(placement.activeFloorId);
      if (!targetFloor) continue;

      const existing = this.#actors.get(agent.actorId);
      if (!existing) {
        const rig = createDesignerToyFigure(agent);
        this.#crewGroup.add(rig.root);
        const startPos = new THREE.Vector3(
          placement.activePosition.x,
          targetFloor.yBase,
          placement.activePosition.z,
        );
        rig.root.position.copy(startPos);
        rig.root.rotation.y = placement.activeFacingYaw;
        this.#actors.set(agent.actorId, {
          agent,
          rig,
          phaseOffset: (fnv1a32(agent.actorId) % 100) * 0.06,
          floorId: placement.activeFloorId,
          position: startPos,
          yaw: placement.activeFacingYaw,
          targetYaw: placement.activeFacingYaw,
          route: [],
          routeStepIndex: 0,
          routeStepProgress: 0,
          inElevator: false,
          holdingCoffee: placement.activeZone === "coffee",
          isSeated:
            placement.activeZone === "desk" ||
            placement.activeZone === "conference",
          doneUntilSec:
            agent.state === "done"
              ? this.#elapsedSec + DONE_CELEBRATION_SEC
              : 0,
        });
        continue;
      }

      const prevState = existing.agent.state;
      const appearanceChanged =
        existing.agent.runtimeType !== agent.runtimeType ||
        existing.agent.species !== agent.species ||
        existing.agent.isAnotherMe !== agent.isAnotherMe;
      existing.agent = agent;
      if (appearanceChanged) {
        this.#crewGroup.remove(existing.rig.root);
        disposeDesignerToyFigure(existing.rig);
        const nextRig = createDesignerToyFigure(agent);
        nextRig.root.position.copy(existing.position);
        nextRig.root.rotation.y = existing.yaw;
        this.#crewGroup.add(nextRig.root);
        existing.rig = nextRig;
      }
      if (agent.state === "done" && prevState !== "done") {
        existing.doneUntilSec = this.#elapsedSec + DONE_CELEBRATION_SEC;
      }

      existing.targetYaw = placement.activeFacingYaw;
      existing.holdingCoffee = placement.activeZone === "coffee";
      existing.isSeated =
        placement.activeZone === "desk" ||
        placement.activeZone === "conference";

      // A fresh snapshot may arrive halfway up the stairs or in the elevator.
      // Keep progress when the destination has not changed.
      const goal = existing.route.at(-1);
      if (
        !snapImmediate &&
        goal?.floorId === placement.activeFloorId &&
        goal.to.x === placement.activePosition.x &&
        goal.to.z === placement.activePosition.z
      )
        continue;

      const distToGoal = Math.hypot(
        existing.position.x - placement.activePosition.x,
        existing.position.z - placement.activePosition.z,
      );
      const needsMove =
        existing.floorId !== placement.activeFloorId || distToGoal > 0.25;

      if (snapImmediate || !needsMove) {
        existing.floorId = placement.activeFloorId;
        existing.position.set(
          placement.activePosition.x,
          targetFloor.yBase,
          placement.activePosition.z,
        );
        existing.yaw = placement.activeFacingYaw;
        existing.route = [];
        existing.routeStepIndex = 0;
        existing.routeStepProgress = 0;
        existing.inElevator = false;
      } else {
        const steps = buildCrossFloorRoute(
          plan,
          existing.floorId,
          { x: existing.position.x, z: existing.position.z },
          placement.activeFloorId,
          placement.activePosition,
        );
        existing.route = steps;
        existing.routeStepIndex = 0;
        existing.routeStepProgress = 0;
      }
    }

    this.#rebuildHandoffArcs();
  }

  update(
    dtSec: number,
    options: {
      readonly selectedActorId: string | null;
      readonly focusFloorLevel: number | null;
      readonly reducedMotion: boolean;
    },
  ): void {
    this.#elapsedSec += dtSec;
    const plan = this.#plan;
    const built = this.#builtScene;
    if (!plan || !built) return;

    let arrived = false;
    let elevatorBusy = false;
    let elevatorTargetY: number | null = null;
    let elevatorDoorOpen = false;

    for (const actor of this.#actors.values()) {
      let isWalking = false;

      if (actor.route.length > 0 && actor.routeStepIndex < actor.route.length) {
        const step = actor.route[actor.routeStepIndex]!;
        const len = Math.max(
          0.05,
          Math.hypot(
            step.to.x - step.from.x,
            step.to.y - step.from.y,
            step.to.z - step.from.z,
          ),
        );
        const speed =
          step.kind === "elevator"
            ? ELEVATOR_SPEED_UNITS_PER_SEC
            : step.kind === "stairs"
              ? STAIR_SPEED_UNITS_PER_SEC
              : WALK_SPEED_UNITS_PER_SEC;
        actor.routeStepProgress += (dtSec * speed) / len;

        if (step.kind === "elevator") {
          actor.inElevator = true;
          elevatorBusy = true;
          const clamped = Math.min(1, actor.routeStepProgress);
          const smooth = clamped * clamped * (3 - 2 * clamped);
          const y = THREE.MathUtils.lerp(step.from.y, step.to.y, smooth);
          actor.position.set(step.from.x, y, step.from.z);
          elevatorTargetY = y;
          if (clamped > 0.9) elevatorDoorOpen = true;
        } else {
          actor.inElevator = false;
          isWalking = true;
          const clamped = Math.min(1, actor.routeStepProgress);
          actor.position.set(
            THREE.MathUtils.lerp(step.from.x, step.to.x, clamped),
            THREE.MathUtils.lerp(step.from.y, step.to.y, clamped),
            THREE.MathUtils.lerp(step.from.z, step.to.z, clamped),
          );
          const dx = step.to.x - step.from.x;
          const dz = step.to.z - step.from.z;
          if (Math.hypot(dx, dz) > 0.01) {
            actor.yaw = Math.atan2(dx, dz);
          }
        }

        if (actor.routeStepProgress >= 1) {
          actor.floorId = step.floorId;
          actor.routeStepIndex += 1;
          actor.routeStepProgress = 0;
          if (actor.routeStepIndex >= actor.route.length) {
            arrived = true;
            actor.route = [];
            actor.inElevator = false;
            actor.yaw = actor.targetYaw;
          }
        }
      }

      // Sync actor Y offset with single-floor lift focus so figures on lifted
      // upper floors ride smoothly up & hide with their floor slab!
      const floorGroup = built.floorGroupById.get(actor.floorId);
      const liftDeltaY = floorGroup
        ? floorGroup.group.position.y - floorGroup.baseY
        : 0;
      const hiddenByFocus =
        options.focusFloorLevel !== null &&
        floorGroup !== undefined &&
        floorGroup.floor.levelIndex > options.focusFloorLevel;

      actor.rig.root.visible = !hiddenByFocus;
      actor.rig.root.position.set(
        actor.position.x,
        actor.position.y + liftDeltaY,
        actor.position.z,
      );
      actor.rig.root.rotation.y = actor.yaw;

      const effectiveState =
        actor.agent.state === "done" &&
        actor.doneUntilSec > 0 &&
        this.#elapsedSec > actor.doneUntilSec
          ? "idle"
          : actor.agent.state;

      poseDesignerToyFigure(actor.rig, {
        state: effectiveState,
        isWalking,
        isSeated: !isWalking && !actor.inElevator && actor.isSeated,
        holdingCoffee: actor.holdingCoffee,
        elapsedSec: this.#elapsedSec,
        phaseOffset: actor.phaseOffset,
        reducedMotion: options.reducedMotion,
        selected: options.selectedActorId === actor.agent.actorId,
      });
    }

    if (arrived && this.#handoffEdges.length) this.#rebuildHandoffArcs();

    // Animate scenic glass elevator cab & interior light
    if (built.elevatorRig) {
      const cab = built.elevatorRig;
      if (elevatorTargetY !== null) {
        cab.cabGroup.position.y = elevatorTargetY;
      } else if (!options.reducedMotion) {
        // Gentle subtle scenic standby glide between 1F and 2F
        const lobbyY = plan.floorById.get("1F")?.yBase ?? cab.minY;
        const f2Y = plan.floorById.get("2F")?.yBase ?? lobbyY;
        const wave = 0.5 + 0.5 * Math.sin(this.#elapsedSec * 0.28);
        cab.cabGroup.position.y = THREE.MathUtils.lerp(lobbyY, f2Y, wave);
      }
      const glowMat = cab.interiorGlowMesh.material as THREE.MeshBasicMaterial;
      glowMat.opacity = elevatorBusy ? 0.95 : 0.45;
      const doorShift = elevatorDoorOpen ? 0.24 : 0;
      cab.leftDoor.position.z = -0.32 - doorShift;
      cab.rightDoor.position.z = 0.32 + doorShift;
    }

    // Hide any handoff arc with an endpoint above the focused floor so arcs
    // never float in midair during single-floor lift.
    for (const entry of this.#handoffArcEntries) {
      const hiddenByFocus =
        options.focusFloorLevel !== null &&
        (entry.fromFloorLevel > options.focusFloorLevel ||
          entry.toFloorLevel > options.focusFloorLevel);
      entry.mesh.visible = !hiddenByFocus;
    }

    // Animate warm-amber `needs_you` desk beacons via InstancedMesh
    // (zero per-frame Object3D allocation, O(actors + slots)).
    if (built.beaconInstancedMesh) {
      const dummy = this.#beaconDummy;
      const pulse = options.reducedMotion
        ? 1.0
        : 0.88 + 0.24 * Math.sin(this.#elapsedSec * 4.4);
      this.#needsYouDeskIds.clear();
      for (const actor of this.#actors.values()) {
        if (actor.agent.state !== "needs_you") continue;
        const placement = plan.placements.get(actor.agent.actorId);
        if (placement) {
          this.#needsYouDeskIds.add(placement.homeDeskId);
        }
      }
      for (const slot of built.beaconSlotByDeskId.values()) {
        const floorGroup = built.floorGroupById.get(slot.floorId);
        const hiddenByFocus =
          options.focusFloorLevel !== null &&
          floorGroup !== undefined &&
          floorGroup.floor.levelIndex > options.focusFloorLevel;
        const isNeedsYou = this.#needsYouDeskIds.has(slot.deskId);
        dummy.position.set(slot.x, slot.y, slot.z);
        if (isNeedsYou && !hiddenByFocus) {
          dummy.scale.setScalar(pulse);
        } else {
          dummy.scale.setScalar(0.0001);
        }
        dummy.updateMatrix();
        built.beaconInstancedMesh.setMatrixAt(slot.instanceIndex, dummy.matrix);
      }
      built.beaconInstancedMesh.instanceMatrix.needsUpdate = true;
    }
  }

  /**
   * Projects 3D head/anchor points of visible agents into viewport pixel
   * coordinates with single-floor filtering, anti-overlap relaxation, and
   * strict viewport clamping so floating HTML name badges never clip or bury
   * the 3D figurines.
   */
  projectAgentBadges(
    camera: THREE.Camera,
    viewportWidth: number,
    viewportHeight: number,
    focusFloorLevel: number | null,
  ): ProjectedAgentBadge[] {
    if (!this.#builtScene || viewportWidth <= 0 || viewportHeight <= 0) {
      return [];
    }
    const raw: {
      actorId: string;
      floorId: string;
      x: number;
      y: number;
      visible: boolean;
      dimmed: boolean;
    }[] = [];

    const padX = Math.min(64, Math.max(24, viewportWidth * 0.14));
    const rightPad = Math.min(92, Math.max(24, viewportWidth * 0.18));
    const topPad = 64;
    const bottomPad = 56;
    const minX = padX;
    const maxX = Math.max(minX, viewportWidth - rightPad);
    const minY = topPad;
    const maxY = Math.max(minY, viewportHeight - bottomPad);

    const worldPos = this.#projectionPos;
    for (const actor of this.#actors.values()) {
      const floorGroup = this.#builtScene.floorGroupById.get(actor.floorId);
      // During single-floor focus, completely hide non-focused floor badges
      // so lower-floor ghosts never bleed through the focused floor.
      if (
        focusFloorLevel !== null &&
        floorGroup !== undefined &&
        floorGroup.floor.levelIndex !== focusFloorLevel
      ) {
        continue;
      }
      if (!actor.rig.root.visible) continue;

      worldPos.set(
        actor.rig.root.position.x,
        actor.rig.root.position.y + 2.02,
        actor.rig.root.position.z,
      );
      worldPos.project(camera);
      const sx = (worldPos.x * 0.5 + 0.5) * viewportWidth;
      const sy = (-worldPos.y * 0.5 + 0.5) * viewportHeight;
      const inBounds =
        worldPos.z >= -1 &&
        worldPos.z <= 1 &&
        sx >= 16 &&
        sx <= viewportWidth - 16 &&
        sy >= 16 &&
        sy <= viewportHeight - 16;

      raw.push({
        actorId: actor.agent.actorId,
        floorId: actor.floorId,
        x: THREE.MathUtils.clamp(sx, minX, maxX),
        y: THREE.MathUtils.clamp(sy, minY, maxY),
        visible: inBounds,
        dimmed: false,
      });
    }

    // Forward top-to-bottom anti-overlap relaxation with bottom clamp
    raw.sort((a, b) => a.y - b.y || a.x - b.x);
    const minDx = focusFloorLevel === null ? 136 : 152;
    const minDy = 28;
    for (let i = 0; i < raw.length; i += 1) {
      const curr = raw[i]!;
      if (!curr.visible) continue;
      for (let j = 0; j < i; j += 1) {
        const prev = raw[j]!;
        if (!prev.visible) continue;
        if (
          Math.abs(curr.x - prev.x) < minDx &&
          Math.abs(curr.y - prev.y) < minDy
        ) {
          curr.y = Math.min(maxY, prev.y + minDy);
        }
      }
      curr.x = THREE.MathUtils.clamp(curr.x, minX, maxX);
      curr.y = THREE.MathUtils.clamp(curr.y, minY, maxY);
    }

    // Reverse bottom-to-top separation pass so bottom-clamped badges push
    // upward cleanly without overlapping labels sitting directly above them
    raw.sort((a, b) => a.y - b.y || a.x - b.x);
    for (let i = raw.length - 1; i >= 0; i -= 1) {
      const curr = raw[i]!;
      if (!curr.visible) continue;
      for (let j = raw.length - 1; j > i; j -= 1) {
        const lower = raw[j]!;
        if (!lower.visible) continue;
        if (
          Math.abs(curr.x - lower.x) < minDx &&
          Math.abs(curr.y - lower.y) < minDy
        ) {
          curr.y = Math.max(minY, lower.y - minDy);
        }
      }
      curr.y = THREE.MathUtils.clamp(curr.y, minY, maxY);
    }

    return raw;
  }

  #computeHandoffArcSignature(): string {
    const parts: string[] = [];
    for (const edge of this.#handoffEdges) {
      const from = this.#actors.get(edge.from_actor_id);
      const to = this.#actors.get(edge.to_actor_id);
      if (!from || !to) continue;
      parts.push(
        `${edge.from_actor_id}>${edge.to_actor_id}:${edge.kind}:${from.floorId}:${Math.round(from.position.x * 100)},${Math.round(from.position.y * 100)},${Math.round(from.position.z * 100)}->${to.floorId}:${Math.round(to.position.x * 100)},${Math.round(to.position.y * 100)},${Math.round(to.position.z * 100)}`,
      );
    }
    return parts.join("|");
  }

  #rebuildHandoffArcs(): void {
    const built = this.#builtScene;
    if (!built) return;
    const nextSignature = this.#computeHandoffArcSignature();
    if (
      this.#handoffArcSignature !== null &&
      nextSignature === this.#handoffArcSignature &&
      built.handoffArcsGroup.children.length === this.#handoffArcEntries.length
    ) {
      return;
    }
    this.#handoffArcSignature = nextSignature;

    while (built.handoffArcsGroup.children.length > 0) {
      built.handoffArcsGroup.remove(built.handoffArcsGroup.children[0]!);
    }
    for (const item of this.#handoffDisposables) {
      item.dispose();
    }
    this.#handoffDisposables = [];
    this.#handoffArcEntries = [];

    for (const edge of this.#handoffEdges) {
      const from = this.#actors.get(edge.from_actor_id);
      const to = this.#actors.get(edge.to_actor_id);
      if (!from || !to) continue;

      const start = new THREE.Vector3(
        from.position.x,
        from.position.y + 1.15,
        from.position.z,
      );
      const end = new THREE.Vector3(
        to.position.x,
        to.position.y + 1.15,
        to.position.z,
      );
      const mid = start.clone().lerp(end, 0.5);
      mid.y += 1.25;

      const curve = new THREE.QuadraticBezierCurve3(start, mid, end);
      const tubeGeo = new THREE.TubeGeometry(curve, 18, 0.032, 6, false);
      const tubeMat = new THREE.MeshBasicMaterial({
        color: edge.kind === "recent_handoff" ? "#F5B841" : "#93C5FD",
        transparent: true,
        opacity: 0.72,
      });
      this.#handoffDisposables.push(tubeGeo, tubeMat);
      const mesh = new THREE.Mesh(tubeGeo, tubeMat);
      built.handoffArcsGroup.add(mesh);

      const fromLevel =
        built.floorGroupById.get(from.floorId)?.floor.levelIndex ?? 0;
      const toLevel =
        built.floorGroupById.get(to.floorId)?.floor.levelIndex ?? 0;
      this.#handoffArcEntries.push({
        mesh,
        fromFloorLevel: fromLevel,
        toFloorLevel: toLevel,
      });
    }
  }

  dispose(): void {
    for (const actor of this.#actors.values()) {
      this.#crewGroup.remove(actor.rig.root);
      disposeDesignerToyFigure(actor.rig);
    }
    this.#actors.clear();
    for (const item of this.#handoffDisposables) {
      item.dispose();
    }
    this.#handoffDisposables = [];
    this.#handoffArcEntries = [];
    this.#handoffArcSignature = null;
    this.#builtScene = null;
    this.#plan = null;
  }
}

export type { TowerPoint3D };
