import type * as T from "three";
import type { Action } from "./pose";
import type { FigureBounds } from "./pocket/figure-model";

export type ProceduralAction = Action;

export const DEFAULT_SEATED_FIGURE_HEIGHT = 1.44;
export const DEFAULT_STANDING_FIGURE_HEIGHT = 1.68;
export const DEFAULT_CHAIR_SEAT_Y = 0.8;
const SEATED_Z_OFFSET = 0.02;
const DONE_SPIN_DURATION = 1.15;

export interface ProceduralPoseState {
  prevAction: ProceduralAction;
  doneElapsed: number;
  groundY: number;
  targetHeight: number;
  zOffset: number;
  facingOffsetY: number;
  initialized: boolean;
}

export interface ProceduralPoseTarget {
  readonly pivot: T.Group;
  readonly bounds: FigureBounds;
  readonly seatedHeight?: number;
  readonly standingHeight?: number;
  readonly chairSeatY?: number;
}

export interface ProceduralPoseInput {
  readonly action: ProceduralAction;
  readonly time: number;
  readonly dt: number;
  readonly walkPhase: number;
  readonly reduce: boolean;
  readonly cameraYaw?: number;
  readonly groupYaw?: number;
  readonly beat?: number;
  readonly nod?: number;
}

export function createProceduralPoseState(): ProceduralPoseState {
  return {
    prevAction: "idle",
    doneElapsed: DONE_SPIN_DURATION,
    groundY: DEFAULT_CHAIR_SEAT_Y,
    targetHeight: DEFAULT_SEATED_FIGURE_HEIGHT,
    zOffset: SEATED_Z_OFFSET,
    facingOffsetY: 0,
    initialized: false,
  };
}

/**
 * Mount a cloned Music Mini mesh inside `pivot` so its bottom (`min.y`) rests
 * mathematically flush at local `y = 0` and centered in XZ. Once aligned, any
 * uniform or squash-and-stretch scale applied to `pivot` keeps exact contact
 * with `pivot.position.y` with zero floating and zero clipping.
 */
export function alignFigureToPivot(
  figureRoot: T.Group,
  bounds: FigureBounds,
): void {
  figureRoot.position.set(
    -bounds.center.x,
    bounds.groundOffset,
    -bounds.center.z,
  );
  figureRoot.rotation.set(0, 0, 0);
  figureRoot.scale.setScalar(1);
}

function isStandingAction(action: ProceduralAction): boolean {
  return (
    action === "stand" ||
    action === "done" ||
    action === "sip" ||
    action === "play" ||
    action === "walk"
  );
}

function wrapAngle(angle: number): number {
  let wrapped = (angle + Math.PI) % (Math.PI * 2);
  if (wrapped < 0) wrapped += Math.PI * 2;
  return wrapped - Math.PI;
}

/**
 * Pure, zero-allocation transform-only toy-physics animator for static
 * vertex-color Music Mini sculptures (0 skins, 0 joints, 0 bone matrices).
 */
export function applyProceduralPose(
  target: ProceduralPoseTarget,
  state: ProceduralPoseState,
  input: ProceduralPoseInput,
): void {
  const { pivot, bounds } = target;
  const seatedHeight = target.seatedHeight ?? DEFAULT_SEATED_FIGURE_HEIGHT;
  const standingHeight =
    target.standingHeight ?? DEFAULT_STANDING_FIGURE_HEIGHT;
  const chairSeatY = target.chairSeatY ?? DEFAULT_CHAIR_SEAT_Y;

  const standing = isStandingAction(input.action);
  const desiredGroundY = standing ? 0 : chairSeatY;
  const desiredHeight = standing ? standingHeight : seatedHeight;
  const desiredZ = standing ? 0 : SEATED_Z_OFFSET;

  // Trigger the celebratory 360-degree spin once on entry into `done`.
  if (input.action === "done" && state.prevAction !== "done") {
    state.doneElapsed = 0;
  } else if (input.action === "done") {
    state.doneElapsed += input.reduce
      ? DONE_SPIN_DURATION
      : Math.max(0, input.dt);
  }
  state.prevAction = input.action;

  if (!state.initialized || input.reduce) {
    state.groundY = desiredGroundY;
    state.targetHeight = desiredHeight;
    state.zOffset = desiredZ;
    state.facingOffsetY = 0;
    state.initialized = true;
  } else {
    const blend = 1 - Math.exp(-Math.max(0, input.dt) * 10);
    state.groundY += (desiredGroundY - state.groundY) * blend;
    state.targetHeight += (desiredHeight - state.targetHeight) * blend;
    state.zOffset += (desiredZ - state.zOffset) * blend;
  }

  const baseScale = bounds.height > 0 ? state.targetHeight / bounds.height : 1;

  // Strict prefers-reduced-motion compliance: deterministic upright grounded pose.
  if (input.reduce) {
    pivot.position.set(0, state.groundY, state.zOffset);
    pivot.rotation.set(0, 0, 0);
    pivot.scale.setScalar(baseScale);
    return;
  }

  const t = input.time;
  const beat = input.beat ?? 0;
  const nod = input.nod ?? 0;

  let posX = 0;
  let posY = state.groundY + beat;
  const posZ = state.zOffset;
  let rotX = nod;
  let rotY = 0;
  let rotZ = 0;
  let sy = 1;

  let desiredFacingY = 0;

  switch (input.action) {
    case "working":
    case "play": {
      const pulse = Math.abs(Math.sin(t * 7.5));
      posY += pulse * 0.048;
      sy = 1 + (pulse - 0.5) * 0.044;
      rotX += 0.11 + Math.sin(t * 7.5) * 0.032;
      rotZ += Math.sin(t * 3.75) * 0.038;
      break;
    }

    case "needs_you": {
      const hopPhase = (((t * 1.8) % 1) + 1) % 1;
      const arc = 4 * hopPhase * (1 - hopPhase);
      posY += arc * 0.19;
      sy = 1 + (arc - 0.35) * 0.065;
      rotX += -0.05;
      rotZ += Math.sin(t * 3.6) * 0.085;
      if (input.cameraYaw !== undefined) {
        const delta = wrapAngle(input.cameraYaw - (input.groupYaw ?? 0));
        desiredFacingY = Math.max(-0.95, Math.min(0.95, delta));
      }
      break;
    }

    case "done": {
      const u = Math.min(
        1,
        Math.max(0, state.doneElapsed / DONE_SPIN_DURATION),
      );
      if (u < 1) {
        const eased = 1 - (1 - u) ** 3;
        rotY += Math.PI * 2 * eased;
        const hop = Math.sin(Math.PI * u);
        posY += hop * 0.28;
        sy = 1 + (hop - 0.25) * 0.08;
      } else {
        // Soft settled celebratory breathing after landing.
        sy = 1 + 0.025 * Math.sin(t * 2.1);
        rotZ += Math.sin(t * 1.4) * 0.03;
      }
      break;
    }

    case "error": {
      const burst = Math.max(0, Math.sin(t * 2.2));
      const vib = Math.sin(t * 34) * burst;
      posX += vib * 0.032;
      rotZ += vib * 0.055;
      rotX += -0.055;
      sy = 1 - 0.018 * burst;
      break;
    }

    case "waiting_quota": {
      sy = 0.94 + 0.015 * Math.sin(t * 0.9);
      rotX += 0.14 + Math.sin(t * 0.9) * 0.038;
      rotZ += Math.sin(t * 0.7) * 0.07;
      break;
    }

    case "walk": {
      const phase = ((input.walkPhase % 1) + 1) % 1;
      const stepU = (phase * 2) % 1;
      const arc = 4 * stepU * (1 - stepU);
      posY += arc * 0.22;
      sy = 1 + (arc - 0.35) * 0.07;
      rotZ += Math.sin(phase * Math.PI * 2) * 0.14;
      rotX += 0.085 + Math.sin(phase * Math.PI * 4) * 0.035;
      break;
    }

    case "conference": {
      sy = 1 + 0.025 * Math.sin(t * 2.6);
      rotX += 0.04 + Math.sin(t * 3.2) * 0.03;
      rotY += Math.sin(t * 1.7) * 0.08;
      rotZ += Math.sin(t * 2.1) * 0.035;
      break;
    }

    case "sip": {
      sy = 1 + 0.024 * Math.sin(t * 2.2);
      rotX += -0.04 + Math.sin(t * 1.8) * 0.04;
      rotZ += Math.sin(t * 1.5) * 0.03;
      break;
    }

    case "idle":
    case "look_around":
    case "stand":
    case "sofa": {
      // Volume-preserving squash-and-stretch breathing (+/- 2.5%).
      sy = 1 + 0.025 * Math.sin(t * 2.1);
      rotZ += Math.sin(t * 1.3) * 0.032;
      rotY += Math.sin(t * 0.85) * 0.048;
      break;
    }
  }

  const facingBlend = 1 - Math.exp(-Math.max(0, input.dt) * 8);
  state.facingOffsetY += (desiredFacingY - state.facingOffsetY) * facingBlend;
  rotY += state.facingOffsetY;

  // Volume-preserving inverse XZ scaling: sx * sy * sz === 1.
  const clampedSy = Math.max(0.82, Math.min(1.18, sy));
  const sxz = 1 / Math.sqrt(clampedSy);

  pivot.position.set(posX, posY, posZ);
  pivot.rotation.set(rotX, rotY, rotZ);
  pivot.scale.set(baseScale * sxz, baseScale * clampedSy, baseScale * sxz);
}
