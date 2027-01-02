// Body-space IK and rotation deltas adapted from oil-oil/oil-orca-office (MIT).
import * as T from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { State } from "./plan";

export type Action = State | "sip" | "play" | "stand" | "walk" | "sofa";

const ALL_ACTIONS: readonly Action[] = [
  "idle",
  "working",
  "needs_you",
  "error",
  "done",
  "waiting_quota",
  "conference",
  "look_around",
  "stand",
  "sip",
  "play",
  "sofa",
  "walk",
];

const v = (x = 0, y = 0, z = 0) => new T.Vector3(x, y, z);
const up = v(0, 1, 0),
  right = v(1, 0, 0),
  forward = v(0, 0, 1);

export interface BakedTrack {
  boneIndex: number;
  sample: T.QuaternionLinearInterpolant;
}

export interface BakedRig {
  boneNames: string[];
  hipIndex: number;
  headIndex: number;
  spineIndex: number;
  leftArmIndex: number;
  leftForeArmIndex: number;
  rightForeArmIndex: number;
  origin: T.Vector3;
  rest: T.Quaternion[];
  duration: number;
  tracks: BakedTrack[];
  stride: number;
  soles: number[];
  poses: Map<Action, { q: T.Quaternion[]; hip: T.Vector3 }>;
  baseline: number;
}

const bakedRigCache = new WeakMap<T.Object3D, WeakMap<GLTF, BakedRig>>();
const bakedRigKeyCache = new Map<string, BakedRig>();
const MAX_BAKED_RIG_KEYS = 48;

export function clearRigCache() {
  bakedRigKeyCache.clear();
}

export function rotationDelta(
  to: T.Quaternion,
  from: T.Quaternion,
  sample: T.Quaternion,
) {
  return to
    .clone()
    .multiply(from.clone().invert())
    .multiply(sample)
    .normalize();
}

function aim(bone: T.Bone, tip: T.Bone, target: T.Vector3) {
  const origin = bone.getWorldPosition(v());
  const direction = tip.getWorldPosition(v()).sub(origin).normalize();
  const delta = new T.Quaternion().setFromUnitVectors(
    direction,
    target.clone().sub(origin).normalize(),
  );
  const q = bone.getWorldQuaternion(new T.Quaternion()).premultiply(delta);
  bone.quaternion.copy(
    bone.parent!.getWorldQuaternion(new T.Quaternion()).invert().multiply(q),
  );
}

function solve(
  a: T.Bone,
  b: T.Bone,
  c: T.Bone,
  target: T.Vector3,
  pole: T.Vector3,
) {
  const start = a.getWorldPosition(v()),
    mid = b.getWorldPosition(v());
  const one = start.distanceTo(mid),
    two = mid.distanceTo(c.getWorldPosition(v()));
  const dir = target.clone().sub(start);
  const distance = T.MathUtils.clamp(
    dir.length(),
    Math.abs(one - two) + 0.001,
    (one + two) * 0.998,
  );
  dir.normalize();
  const along = (one * one - two * two + distance * distance) / (2 * distance);
  const offset = pole.addScaledVector(dir, -pole.dot(dir)).normalize();
  const joint = start
    .clone()
    .addScaledVector(dir, along)
    .addScaledVector(offset, Math.sqrt(Math.max(0, one * one - along * along)));
  aim(a, b, joint);
  aim(b, c, start.addScaledVector(dir, distance));
}

function collectBones(pivot: T.Group): T.Bone[] {
  const bones: T.Bone[] = [];
  pivot.traverse((o) => {
    if (o instanceof T.Bone) bones.push(o);
  });
  return bones;
}

export function bakeRig(pivot: T.Group, source: GLTF): BakedRig {
  const bones = collectBones(pivot);
  const byName = new Map(bones.map((b, index) => [b.name, { bone: b, index }]));
  const bone = (name: string) => byName.get(name)!.bone;
  const boneIndex = (name: string) => byName.get(name)?.index ?? -1;
  const hip = bone("Hips");
  const hipIndex = boneIndex("Hips");
  const origin = hip.position.clone();
  const rest = bones.map((b) => b.quaternion.clone());
  const clip = source.animations[0]!;
  const tracks: BakedTrack[] = clip.tracks.flatMap((track) => {
    const [name, prop] = track.name.split(".");
    const from = source.scene.getObjectByName(name!);
    const entry = byName.get(name!);
    if (!entry || !from || prop !== "quaternion") return [];
    const key = track.clone(),
      q = new T.Quaternion();
    for (let i = 0; i < key.values.length; i += 4)
      rotationDelta(
        entry.bone.quaternion,
        from.quaternion,
        q.fromArray(key.values, i),
      ).toArray(key.values, i);
    return [
      {
        boneIndex: entry.index,
        sample: new T.QuaternionLinearInterpolant(key.times, key.values, 4),
      },
    ];
  });
  const restore = () => {
    hip.position.copy(origin);
    bones.forEach((b, i) => b.quaternion.copy(rest[i]!));
  };
  const walk = (phase: number) => {
    const sampleTime = phase * clip.duration;
    for (const { boneIndex: idx, sample } of tracks)
      bones[idx]!.quaternion.fromArray(sample.evaluate(sampleTime));
  };
  let low = Infinity,
    high = -Infinity;
  const foot = bone("LeftFoot"),
    soles: number[] = [];
  const solePoints: { mesh: T.SkinnedMesh; ids: number[] }[] = [];
  const point = v();
  pivot.traverse((mesh) => {
    if (!(mesh instanceof T.SkinnedMesh)) return;
    const ids: number[] = [];
    for (let i = 0; i < mesh.geometry.getAttribute("position").count; i++) {
      if (
        mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld).y < 0.28
      )
        ids.push(i);
    }
    if (ids.length) solePoints.push({ mesh, ids });
  });
  for (let i = 0; i < 24; i++) {
    walk(i / 24);
    pivot.updateMatrixWorld(true);
    const z = foot.getWorldPosition(point).z;
    low = Math.min(low, z);
    high = Math.max(high, z);
    let sole = Infinity;
    for (const { mesh, ids } of solePoints)
      for (const id of ids)
        sole = Math.min(
          sole,
          mesh.getVertexPosition(id, point).applyMatrix4(mesh.matrixWorld).y,
        );
    soles.push(Number.isFinite(sole) ? sole : 0);
  }
  const stride = Math.max(0.42, (high - low) * 2);
  restore();
  const poses = new Map<Action, { q: T.Quaternion[]; hip: T.Vector3 }>();
  const baseline = pivot.position.y;
  function solvePose(action: Action) {
    const cached = poses.get(action);
    if (cached) return cached;
    restore();
    const seated = !(
      ["stand", "done", "sip", "play", "walk"] as Action[]
    ).includes(action);
    if (seated) hip.position.copy(hip.parent!.worldToLocal(v(0, 0.88, 0)));
    bone("Spine").rotateOnWorldAxis(
      right,
      action === "error" ? -0.28 : action === "working" ? 0.14 : 0.02,
    );
    for (const [side, s] of [
      ["Left", 1],
      ["Right", -1],
    ] as const) {
      const arm = bone(side + "Arm"),
        shoulder = arm.getWorldPosition(v());
      const target = shoulder.clone().add(v(s * 0.09, -0.44, 0.17));
      if (action === "working" || action === "play")
        target.set(s * 0.28, 1.14, 0.65);
      if (action === "done" || (action === "needs_you" && s === -1))
        target.copy(shoulder).add(v(s * 0.36, 0.75, 0.12));
      if (action === "conference" && s === 1) target.add(v(0.05, 0.62, 0.46));
      if ((action === "waiting_quota" || action === "sip") && s === 1)
        target.set(0.12, shoulder.y + 0.19, 0.38);
      solve(
        arm,
        bone(side + "ForeArm"),
        bone(side + "Hand"),
        target,
        v(s, -0.6, -0.5),
      );
      if (seated)
        solve(
          bone(side + "UpLeg"),
          bone(side + "Leg"),
          bone(side + "Foot"),
          v(s * 0.26, 0.17, 0.39),
          v(s * 0.16, 0.6, 1),
        );
    }
    const out = {
      q: bones.map((b) => b.quaternion.clone()),
      hip: hip.position.clone(),
    };
    poses.set(action, out);
    return out;
  }
  // Solve before the parent enters world space, independent of floor and yaw.
  for (const action of ALL_ACTIONS) solvePose(action);
  restore();
  return {
    boneNames: bones.map((b) => b.name),
    hipIndex,
    headIndex: boneIndex("Head"),
    spineIndex: boneIndex("Spine"),
    leftArmIndex: boneIndex("LeftArm"),
    leftForeArmIndex: boneIndex("LeftForeArm"),
    rightForeArmIndex: boneIndex("RightForeArm"),
    origin,
    rest,
    duration: clip.duration,
    tracks,
    stride,
    soles,
    poses,
    baseline,
  };
}

export function bindRig(
  pivot: T.Group,
  baked: BakedRig,
): {
  stride: number;
  markDirty?: () => void;
  animate: (action: Action, t: number, phase: number, dt: number) => void;
} {
  const collected = collectBones(pivot);
  let bones = collected;
  if (
    collected.length !== baked.boneNames.length ||
    collected.some((b, i) => b.name !== baked.boneNames[i])
  ) {
    const byName = new Map(collected.map((b) => [b.name, b]));
    bones = baked.boneNames.map((name) => byName.get(name)!);
  }
  const hip = bones[baked.hipIndex]!;
  const head = bones[baked.headIndex]!;
  const spine = bones[baked.spineIndex]!;
  const leftArm = bones[baked.leftArmIndex]!;
  const leftForeArm = bones[baked.leftForeArmIndex]!;
  const rightForeArm = bones[baked.rightForeArmIndex]!;
  const current = baked.rest.map((q) => q.clone());
  const base = baked.origin.clone();
  const { tracks, duration, soles, poses, baseline, stride } = baked;
  const skeletons: { dirty: boolean }[] = [];
  pivot.traverse((node) => {
    if (!(node instanceof T.SkinnedMesh) || !node.skeleton) return;
    const skeleton = node.skeleton;
    const rawUpdate = skeleton.update.bind(skeleton);
    const state = { dirty: true };
    skeletons.push(state);
    skeleton.update = () => {
      if (!state.dirty && skeleton.boneTexture !== null) return;
      state.dirty = false;
      rawUpdate();
    };
  });
  const markDirty = () => {
    for (let i = 0; i < skeletons.length; i++) skeletons[i]!.dirty = true;
  };
  let first = true;
  return {
    stride,
    markDirty,
    animate(action: Action, t: number, phase: number, dt: number) {
      markDirty();
      const p = poses.get(action) ?? poses.get("idle")!;
      const alpha = first ? 1 : 1 - Math.exp(-dt * 8);
      first = false;
      hip.position.copy(base.lerp(p.hip, alpha));
      for (let i = 0; i < bones.length; i++)
        bones[i]!.quaternion.copy(current[i]!.slerp(p.q[i]!, alpha));
      pivot.position.y = baseline;
      if (action === "walk") {
        const sampleTime = phase * duration;
        for (let i = 0; i < tracks.length; i++) {
          const { boneIndex: idx, sample } = tracks[i]!;
          bones[idx]!.quaternion.fromArray(sample.evaluate(sampleTime));
        }
        const frame = phase * 24,
          i = Math.floor(frame);
        pivot.position.y -= T.MathUtils.lerp(
          soles[i]!,
          soles[(i + 1) % 24]!,
          frame - i,
        );
        return;
      }
      head
        .rotateOnAxis(up, Math.sin(t * 1.37) * 0.095)
        .rotateOnAxis(right, Math.sin(t * 2.1) * 0.055);
      spine.rotateOnAxis(forward, Math.sin(t * 1.67) * 0.037);
      if (action === "working" || action === "play") {
        leftForeArm.rotateOnAxis(right, 0.19 * Math.sin(t * 15));
        rightForeArm.rotateOnAxis(right, 0.19 * Math.sin(t * 15 + 3));
      }
      if (action === "needs_you" || action === "done")
        rightForeArm.rotateOnAxis(forward, 0.49 * Math.sin(t * 6));
      if (action === "conference")
        leftArm.rotateOnAxis(right, 0.27 * Math.sin(t * 4));
    },
  };
}

export function rig(
  pivot: T.Group,
  source: GLTF,
  template?: T.Object3D | string,
) {
  let baked: BakedRig | undefined;
  if (typeof template === "string") {
    baked = bakedRigKeyCache.get(template);
    if (!baked) {
      baked = bakeRig(pivot, source);
      if (bakedRigKeyCache.size >= MAX_BAKED_RIG_KEYS) {
        const oldest = bakedRigKeyCache.keys().next().value;
        if (oldest !== undefined) bakedRigKeyCache.delete(oldest);
      }
      bakedRigKeyCache.set(template, baked);
    }
  } else if (template) {
    let bySource = bakedRigCache.get(template);
    baked = bySource?.get(source);
    if (!baked) {
      baked = bakeRig(pivot, source);
      if (!bySource) {
        bySource = new WeakMap();
        bakedRigCache.set(template, bySource);
      }
      bySource.set(source, baked);
    }
  } else {
    baked = bakeRig(pivot, source);
  }
  return bindRig(pivot, baked);
}
