// Body-space IK and rotation deltas adapted from oil-oil/oil-orca-office (MIT).
import * as T from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { State } from "./plan";

export type Action = State | "sip" | "play" | "stand" | "walk" | "sofa";
const v = (x = 0, y = 0, z = 0) => new T.Vector3(x, y, z);
const up = v(0, 1, 0),
  right = v(1, 0, 0),
  forward = v(0, 0, 1);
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
export function rig(pivot: T.Group, source: GLTF) {
  const bones: T.Bone[] = [];
  pivot.traverse((o) => {
    if (o instanceof T.Bone) bones.push(o);
  });
  const byName = new Map(bones.map((b) => [b.name, b]));
  const bone = (name: string) => byName.get(name)!;
  const hip = bone("Hips"),
    origin = hip.position.clone();
  const rest = bones.map((b) => b.quaternion.clone());
  const clip = source.animations[0]!;
  const tracks = clip.tracks.flatMap((track) => {
    const [name, prop] = track.name.split(".");
    const from = source.scene.getObjectByName(name!),
      to = byName.get(name!);
    if (!to || !from || prop !== "quaternion") return [];
    const key = track.clone(),
      q = new T.Quaternion();
    for (let i = 0; i < key.values.length; i += 4)
      rotationDelta(
        to.quaternion,
        from.quaternion,
        q.fromArray(key.values, i),
      ).toArray(key.values, i);
    return [
      {
        to,
        sample: new T.QuaternionLinearInterpolant(key.times, key.values, 4),
      },
    ];
  });
  const restore = () => {
    hip.position.copy(origin);
    bones.forEach((b, i) => b.quaternion.copy(rest[i]!));
  };
  const walk = (phase: number) => {
    for (const { to, sample } of tracks)
      to.quaternion.fromArray(sample.evaluate(phase * clip.duration));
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
  function pose(action: Action) {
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
  for (const action of [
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
  ] as const)
    pose(action);
  restore();
  const current = rest.map((q) => q.clone()),
    base = origin.clone();
  let first = true;
  return {
    stride,
    animate(action: Action, t: number, phase: number, dt: number) {
      const p = pose(action),
        alpha = first ? 1 : 1 - Math.exp(-dt * 8);
      first = false;
      hip.position.copy(base.lerp(p.hip, alpha));
      bones.forEach((b, i) =>
        b.quaternion.copy(current[i]!.slerp(p.q[i]!, alpha)),
      );
      pivot.position.y = baseline;
      if (action === "walk") {
        walk(phase);
        const frame = phase * 24,
          i = Math.floor(frame);
        pivot.position.y -= T.MathUtils.lerp(
          soles[i]!,
          soles[(i + 1) % 24]!,
          frame - i,
        );
        return;
      }
      bone("Head")
        .rotateOnAxis(up, Math.sin(t * 1.37) * 0.095)
        .rotateOnAxis(right, Math.sin(t * 2.1) * 0.055);
      bone("Spine").rotateOnAxis(forward, Math.sin(t * 1.67) * 0.037);
      if (action === "working" || action === "play")
        for (const side of ["Left", "Right"])
          bone(side + "ForeArm").rotateOnAxis(
            right,
            0.19 * Math.sin(t * 15 + (side === "Left" ? 0 : 3)),
          );
      if (action === "needs_you" || action === "done")
        bone("RightForeArm").rotateOnAxis(forward, 0.49 * Math.sin(t * 6));
      if (action === "conference")
        bone("LeftArm").rotateOnAxis(right, 0.27 * Math.sin(t * 4));
    },
  };
}
