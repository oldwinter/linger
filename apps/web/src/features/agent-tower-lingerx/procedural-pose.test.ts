// @vitest-environment jsdom
import * as T from "three";
import { describe, expect, it } from "vitest";
import { computeFigureBounds } from "./pocket/figure-model";
import {
  alignFigureToPivot,
  applyProceduralPose,
  createProceduralPoseState,
  DEFAULT_CHAIR_SEAT_Y,
  DEFAULT_SEATED_FIGURE_HEIGHT,
  DEFAULT_STANDING_FIGURE_HEIGHT,
  type ProceduralAction,
} from "./procedural-pose";

function makeSculpture(minY = -0.15, height = 1.6) {
  const geo = new T.BoxGeometry(0.7, height, 0.6);
  geo.translate(0.12, minY + height / 2, -0.08);
  const mesh = new T.Mesh(geo, new T.MeshStandardMaterial());
  const root = new T.Group();
  root.add(mesh);
  const bounds = computeFigureBounds(root);
  const pivot = new T.Group();
  alignFigureToPivot(root, bounds);
  pivot.add(root);
  return { pivot, root, bounds };
}

describe("procedural-pose toy-physics animator", () => {
  it("keeps exact flush ground contact on chair seat (seated) and floor (standing)", () => {
    for (const minY of [-0.24, 0, 0.18]) {
      const { pivot, bounds } = makeSculpture(minY, 1.6);
      const state = createProceduralPoseState();

      // Seated idle -> exact bottom at DEFAULT_CHAIR_SEAT_Y (0.80)
      applyProceduralPose({ pivot, bounds }, state, {
        action: "idle",
        time: 0,
        dt: 0.016,
        walkPhase: 0,
        reduce: true,
      });
      pivot.updateMatrixWorld(true);
      const seatedBox = new T.Box3().setFromObject(pivot, true);
      expect(seatedBox.min.y).toBeCloseTo(DEFAULT_CHAIR_SEAT_Y, 5);
      expect(seatedBox.max.y - seatedBox.min.y).toBeCloseTo(
        DEFAULT_SEATED_FIGURE_HEIGHT,
        4,
      );

      // Standing walk -> exact bottom at floor y = 0
      applyProceduralPose({ pivot, bounds }, state, {
        action: "stand",
        time: 0,
        dt: 0.016,
        walkPhase: 0,
        reduce: true,
      });
      pivot.updateMatrixWorld(true);
      const standingBox = new T.Box3().setFromObject(pivot, true);
      expect(standingBox.min.y).toBeCloseTo(0, 5);
      expect(standingBox.max.y - standingBox.min.y).toBeCloseTo(
        DEFAULT_STANDING_FIGURE_HEIGHT,
        4,
      );
    }
  });

  it("preserves volume during idle squash-and-stretch breathing while staying planted on seat", () => {
    const { pivot, bounds } = makeSculpture(0, 1.6);
    const state = createProceduralPoseState();
    const baseScale = DEFAULT_SEATED_FIGURE_HEIGHT / bounds.height;
    const expectedVolume = baseScale ** 3;

    let minSy = Infinity;
    let maxSy = -Infinity;
    for (let i = 0; i < 60; i++) {
      const time = i * 0.1;
      applyProceduralPose({ pivot, bounds }, state, {
        action: "idle",
        time,
        dt: 0.016,
        walkPhase: 0,
        reduce: false,
      });
      const volume = pivot.scale.x * pivot.scale.y * pivot.scale.z;
      expect(volume).toBeCloseTo(expectedVolume, 5);
      const ratioY = pivot.scale.y / baseScale;
      minSy = Math.min(minSy, ratioY);
      maxSy = Math.max(maxSy, ratioY);
      // Pivot base stays mathematically planted flush on chair seat throughout breathing.
      expect(pivot.position.y).toBeCloseTo(DEFAULT_CHAIR_SEAT_Y, 6);
    }

    // Breathing stays within +/- 2.5% band.
    expect(maxSy).toBeGreaterThan(1.02);
    expect(maxSy).toBeLessThanOrEqual(1.026);
    expect(minSy).toBeLessThan(0.98);
    expect(minSy).toBeGreaterThanOrEqual(0.974);
  });

  it("drives expressive distinct motion for all 7 core states", () => {
    // 1. working: forward tilt + rhythmic bounce
    {
      const { pivot, bounds } = makeSculpture();
      const state = createProceduralPoseState();
      applyProceduralPose({ pivot, bounds }, state, {
        action: "working",
        time: 0.21,
        dt: 0.016,
        walkPhase: 0,
        reduce: false,
      });
      expect(pivot.rotation.x).toBeGreaterThan(0.08);
      expect(pivot.position.y).toBeGreaterThan(DEFAULT_CHAIR_SEAT_Y);
    }

    // 2. needs_you: camera-facing hop + head/body tilt toward viewer
    {
      const { pivot, bounds } = makeSculpture();
      const state = createProceduralPoseState();
      for (let i = 0; i < 20; i++) {
        applyProceduralPose({ pivot, bounds }, state, {
          action: "needs_you",
          time: 0.25 + i * 0.016,
          dt: 0.05,
          walkPhase: 0,
          reduce: false,
          cameraYaw: 0.8,
          groupYaw: 0.08,
        });
      }
      expect(pivot.position.y).toBeGreaterThan(DEFAULT_CHAIR_SEAT_Y);
      expect(pivot.rotation.y).toBeGreaterThan(0.3);
    }

    // 3. done: one-shot 360-degree celebratory spin that settles after completion
    {
      const { pivot, bounds } = makeSculpture();
      const state = createProceduralPoseState();
      let maxRotY = 0;
      let peakHop = 0;
      for (let i = 0; i < 30; i++) {
        applyProceduralPose({ pivot, bounds }, state, {
          action: "done",
          time: i * 0.04,
          dt: 0.04,
          walkPhase: 0,
          reduce: false,
        });
        maxRotY = Math.max(maxRotY, pivot.rotation.y);
        peakHop = Math.max(peakHop, pivot.position.y);
      }
      expect(maxRotY).toBeGreaterThan(Math.PI * 1.8);
      expect(peakHop).toBeGreaterThan(0.2);

      // Settled after spin completes.
      applyProceduralPose({ pivot, bounds }, state, {
        action: "done",
        time: 3,
        dt: 0.5,
        walkPhase: 0,
        reduce: false,
      });
      expect(Math.abs(pivot.rotation.y)).toBeLessThan(0.1);
    }

    // 4. error: restrained horizontal shiver pulse
    {
      const { pivot, bounds } = makeSculpture();
      const state = createProceduralPoseState();
      let maxAbsX = 0;
      for (let i = 0; i < 40; i++) {
        applyProceduralPose({ pivot, bounds }, state, {
          action: "error",
          time: 0.2 + i * 0.02,
          dt: 0.02,
          walkPhase: 0,
          reduce: false,
        });
        maxAbsX = Math.max(maxAbsX, Math.abs(pivot.position.x));
      }
      expect(maxAbsX).toBeGreaterThan(0.015);
      expect(maxAbsX).toBeLessThanOrEqual(0.035);
    }

    // 5. waiting_quota: sleepy droop + compressed squash + slow sway
    {
      const { pivot, bounds } = makeSculpture();
      const state = createProceduralPoseState();
      const baseScale = DEFAULT_SEATED_FIGURE_HEIGHT / bounds.height;
      applyProceduralPose({ pivot, bounds }, state, {
        action: "waiting_quota",
        time: 1.1,
        dt: 0.016,
        walkPhase: 0,
        reduce: false,
      });
      expect(pivot.rotation.x).toBeGreaterThan(0.12);
      expect(pivot.scale.y / baseScale).toBeLessThan(0.97);
    }

    // 6. walk: parabolic chess-piece hop-waddle arc touching y=0 at footsteps
    {
      const { pivot, bounds } = makeSculpture();
      const state = createProceduralPoseState();
      applyProceduralPose({ pivot, bounds }, state, {
        action: "walk",
        time: 0,
        dt: 0.016,
        walkPhase: 0,
        reduce: false,
      });
      expect(pivot.position.y).toBeCloseTo(0, 5);

      applyProceduralPose({ pivot, bounds }, state, {
        action: "walk",
        time: 0.2,
        dt: 0.016,
        walkPhase: 0.25,
        reduce: false,
      });
      expect(pivot.position.y).toBeGreaterThan(0.18);
      expect(Math.abs(pivot.rotation.z)).toBeGreaterThan(0.1);
    }
  });

  it("enforces deterministic static upright grounded pose when reduce=true across all states", () => {
    const actions: ProceduralAction[] = [
      "idle",
      "working",
      "needs_you",
      "done",
      "error",
      "waiting_quota",
      "walk",
      "conference",
      "sip",
      "stand",
    ];
    for (const action of actions) {
      const { pivot, bounds } = makeSculpture();
      const state = createProceduralPoseState();
      for (const time of [0, 0.5, 1.7, 5.2]) {
        applyProceduralPose({ pivot, bounds }, state, {
          action,
          time,
          dt: 0.016,
          walkPhase: 0.25,
          reduce: true,
          cameraYaw: 1.2,
          groupYaw: 0,
          beat: 0.15,
        });
        expect(pivot.position.x).toBe(0);
        expect(pivot.rotation.x).toBe(0);
        expect(pivot.rotation.y).toBe(0);
        expect(pivot.rotation.z).toBe(0);
        expect(pivot.scale.x).toBeCloseTo(pivot.scale.y, 6);
        expect(pivot.scale.z).toBeCloseTo(pivot.scale.y, 6);
      }
    }
  });

  it("performs zero per-frame allocations in applyProceduralPose", () => {
    const { pivot, bounds } = makeSculpture();
    const state = createProceduralPoseState();
    const target = { pivot, bounds };
    const input = {
      action: "working" as ProceduralAction,
      time: 0,
      dt: 0.016,
      walkPhase: 0.2,
      reduce: false,
      cameraYaw: 0.5,
      groupYaw: 0.08,
      beat: 0,
    };

    // Spy on Object3D/Vector3/Euler/Quaternion prototype methods that allocate.
    const originalCloneVec = T.Vector3.prototype.clone;
    const originalCloneQuat = T.Quaternion.prototype.clone;
    let cloneCalls = 0;
    T.Vector3.prototype.clone = function (this: T.Vector3) {
      cloneCalls++;
      return originalCloneVec.call(this);
    };
    T.Quaternion.prototype.clone = function (this: T.Quaternion) {
      cloneCalls++;
      return originalCloneQuat.call(this);
    };
    try {
      for (let i = 0; i < 120; i++) {
        input.time = i * 0.016;
        applyProceduralPose(target, state, input);
      }
      expect(cloneCalls).toBe(0);
    } finally {
      T.Vector3.prototype.clone = originalCloneVec;
      T.Quaternion.prototype.clone = originalCloneQuat;
    }
  });
});
