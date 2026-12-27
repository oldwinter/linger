import * as T from "three";
import { softHinge, plectrum, sweepPick, finish, eyelids } from "./actors.js";
import { cabinet } from "./cabinet.js";
import { sample, fade, turns, stroke, jam } from "./score.js";
import { createFestival } from "./festival";
const PI = Math.PI,
  tau = PI * 2,
  V = T.Vector3;
const base = [0, 5, 39, 0, 23, 15.6, 122];
const cameraKeys = [
  base,
  [0.12, ...base.slice(1)],
  [1.06, 8, 41.5, 4, 17, 4, 106],
  [1.68, 8, 41.5, 4, 17, 4, 106],
  [2.52, 4, 53, 2, 10, 8, 83],
  [3.3, 0, 57.7, 1, 0.55, 9.2, 72.6],
  [4.69, 0, 57.7, 1, 0.55, 9.2, 72.6],
  [5.52, -5.53, 58.6, -1, -12.6, 10.2, 76],
  [5.59, -5.53, 58.6, -1, -12.6, 10.2, 76],
  [6.7, -1, 44, 0, -6, 11, 116],
  [7.67, 0, 43, 0, -2.5, 12, 113],
  [8.66, 2, 42, 0, 6, 13, 116],
  [9.52, 3, 41, 0, 15, 14, 119],
  [10.79, ...base.slice(1)],
  [12, ...base.slice(1)],
];

function pulseAt(t, time, before, after) {
  return fade(t, time - before, time) * (1 - fade(t, time, time + after));
}

/** @param {T.PerspectiveCamera} cam
 * @param {number} viewport
 * @param {import('./transport').Frame} frame
 */
export function frameCamera(
  cam,
  viewport,
  { time: t, fixed: manual, reduced, season },
) {
  const compact = 1 - fade(viewport, 456, 560);
  const fixed = reduced || cam.aspect < 1.31 ? 1 : Math.max(manual, compact);
  let [x, y, z, yaw, el, height] = sample(t, cameraKeys).map(
    (v, i) => v + (base[i + 1] - v) * fixed,
  );
  // A shallow downward follow, absorbed before the return stroke.
  y +=
    (1 - fixed) *
    (0.38 * pulseAt(t, 4.827, 0.137, 0.245) -
      0.62 * pulseAt(t, 5.121, 0.262, 0.255));
  const aspect = cam.aspect;
  const home =
    fixed + (1 - fixed) * (1 - fade(t, 0.1, 1.02) + fade(t, 5.69, 6.7));
  const short = fade(aspect, 2.1, 2.45);
  height += home * ((aspect > 2 ? 23 : 14) + short * 11);
  y -= home * (4 + short * 3);
  if (season) {
    height *= 1.07 + 0.09 * (1 - home);
    y += 3 * home - 1.8 * (1 - home);
  }
  const d = height / (2 * Math.tan((9 * PI) / 180));
  const vertical = Math.max(
    height,
    aspect < 1.31 ? 178 / aspect : (height * 1.66) / aspect,
    // Reserve two clear bands around the 106-unit silhouette. Use the
    // canvas height in CSS pixels, which excludes the host's review bar.
    (106 * viewport * compact) / Math.max(80, viewport - 148),
  );
  cam.fov = (Math.atan(vertical / (2 * d)) * 360) / PI;
  cam.updateProjectionMatrix();
  yaw *= PI / 180;
  el *= PI / 180;
  cam.position.set(
    x + d * Math.cos(el) * Math.sin(yaw),
    y + d * Math.sin(el),
    z + d * Math.cos(el) * Math.cos(yaw),
  );
  cam.lookAt(x, y, z);
  cam.updateMatrixWorld();
  return { d, fixed };
}

/** @param {ReturnType<import('./studio.js').studio>} room
 * @param {T.Group[]} models
 * @param {number} guest
 * @param {() => Promise<void>} checkpoint
 * @returns {Promise<import('./transport').Stage>}
 */
export async function performanceStage(room, models, guest, checkpoint) {
  const { cam, scene, render } = room;
  // Give the room ownership before the first yield. cast() reparents each
  // figure to its stand, so a close at any point disposes the same tree.
  scene.add(...models);
  await checkpoint();
  const parts = await cabinet(scene, checkpoint);
  const { group, shaft, knob, axle, cams, mount } = parts;
  let festival;
  const tracks = [],
    batons = [],
    blinks = [];
  function contact(p, x, z, a, b, d, y = 0.025) {
    let s = new T.Mesh(
      new T.PlaneGeometry(a * 2, b * 2),
      new T.ShaderMaterial({
        vertexShader:
          "varying vec2 v;void main(){v=uv*2.-1.; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}",
        fragmentShader:
          "varying vec2 v;void main(){gl_FragColor=vec4(.001,.0006,.0004," +
          d.toFixed(3) +
          "*pow(max(0.,1.-dot(v,v)),2.2));}",
        transparent: true,
        depthWrite: false,
      }),
    );
    s.position.set(x, y, z);
    s.rotation.x = -PI / 2;
    p.add(s);
  }
  function rods(m) {
    const geo = m.geometry,
      total = geo.attributes.position.count / 4;
    const pivots = [
      [-0.374, 0.64, -0.054],
      [-0.173, 0.808, 0.077],
      [0.102, 0.896, -0.135],
      [0.346, 0.925, 0.019],
    ];
    const bronze = m.material.name === "bronze";
    // A single joint contains each rubber striker, brass ferrule and the top bronze sleeve.
    // The 146-vertex stem per bronze segment stays fixed in the body.
    for (let i = 0; i < 4; i++) {
      const clone = geo.clone(),
        idx = Array.from(geo.index.array).filter(
          (j) => Math.floor(j / total) === i && (!bronze || j % total < 450),
        );
      clone.setIndex(idx);
      const pivot = batons[i] ?? (batons[i] = group(m.parent, ...pivots[i]));
      const rod = new T.Mesh(clone, m.material);

      rod.castShadow = rod.receiveShadow = true;
      rod.position.copy(pivot.position).multiplyScalar(-1);
      pivot.add(rod);
    }
    if (bronze)
      geo.setIndex(Array.from(geo.index.array).filter((j) => j % total >= 450));
    else {
      m.removeFromParent();
      geo.dispose();
    }
  }
  function cast(i, x, z, size, r, y, az) {
    const model = models[i];
    let { pad, rim, stand } = mount(x, z, r, y);
    contact(stand, i === 1 ? 3 : 0, 0, r - 1, r * 0.76, 0.88);
    for (let j of [0, 1])
      contact(
        stand,
        ([
          [-0.173, 0.159],
          [-0.046, 0.403],
          [-0.119, 0.198],
        ][i][j] *
          size) /
          1.6,
        ([0.244, 0.203, 0.259][i] * size) / 1.6,
        4.3,
        3.8,
        0.92,
      );
    contact(pad.parent, 0, 0, r * 1.48, r * 1.48, 0.93, 0.047);
    let body = group(stand);
    body.scale.setScalar(size / 1.6);
    body.add(model);
    const meshes = [];
    model.traverse((m) => {
      if (m.isMesh) meshes.push(m);
    });
    for (let m of meshes) {
      m.castShadow = m.receiveShadow = true;
      const key = m.material.name;
      finish(m, i);
      if (i === 1 && ["ink", "gold", "bronze"].includes(key)) rods(m);
    }
    if (i === 2) eyelids(meshes, blinks);
    let pick = i === 0 ? plectrum(model, parts) : null;
    let bend = softHinge(body, model, meshes, i, group);
    const glow = rim.material.clone();
    glow.onBeforeCompile = rim.material.onBeforeCompile;
    glow.emissive.setHex(0xffbb52);
    rim.material = glow;
    tracks[i] = { pad, glow, stand, body, az, y, bend, pick };
  }
  function draw(frame) {
    const { time: t, reduced, accent, greeting, season } = frame;
    if (season && !festival) festival = createFestival(room);
    const cues = festival?.pose(season, t, reduced, accent);

    const p = turns(t),
      a = -tau * ((p === 12 ? 0 : p) + 0.25);
    shaft.rotation.x = a;
    const jamOn = fade(t, 6.1, 6.35) * (1 - fade(t, 9.35, 9.81));
    const env = [
      fade(t, 4.666, 4.97) * (1 - fade(t, 5.38, 5.94)),
      fade(t, 3.24, 3.57) * (1 - fade(t, 4.59, 4.91)),
      fade(t, 1.08, 1.41) * (1 - fade(t, 2.52, 3.2)),
    ];
    const camState = cams.map((fn) => fn(p));
    let h = camState.map((o) => o.h),
      amp = reduced ? 0 : 1;
    const pulse = (time, before, after) => pulseAt(t, time, before, after);
    const tap = (i) => (accent?.actor === i ? accent.value : 0);
    // The strikers prime before each transient, compress quickly, dwell, and settle
    // into the next rest. Time is inverted from shaft phase for hand winding.

    const strokes = stroke.map((time) => {
      let u = t - time;
      return sample(u, [
        [-0.156, 0],
        [-0.067, -0.24],
        [-0.043, -0.2],
        [0.017, 1],
        [0.059, 0.95],
        [0.1, 0.77],
        [0.178, -0.121],
        [0.213, -0.081],
        [0.272, 0],
      ])[0];
    });
    const last = [10.2625, 10.075, 9.945];
    const nod = last.map((time) => pulse(time, 0.22, 0.4));

    tracks.forEach(({ pad, stand, glow, az, y, bend, pick }, i) => {
      const invited = i === guest;
      stand.rotation.x =
        amp *
        ((invited ? 0.067 * greeting : 0) +
          (cues?.bow ?? 0) * (invited ? 0.155 : 0.098));
      glow.emissiveIntensity =
        (invited ? 0.84 + 0.7 * greeting : 0) + (cues?.lights[i] ?? 0) + tap(i);

      let g = env[i] + jamOn + nod[i] * 0.6;
      let rise = (1 + h[i]) * 0.5;
      let swing = Math.sin(a + [-0.52, 0, 0.25][i]) * g;
      pad.position.y = y + amp * ([3.5, 1.14, 4.25][i] * rise + tap(i) * 1.36);
      const listen = fade(t, 1.46, 2.11) * (1 - fade(t, 3.7, 4.89));
      const turn = [
        -0.53 * fade(t, 4.54, 5.11) * (1 - fade(t, 5.54, 6.82)),
        0.19 * pulse(2.98, 0.46, 0.49) - 0.29 * pulse(4.95, 0.37, 0.58),
        -0.42 * listen - 0.25 * pulse(5.35, 0.74, 0.74),
      ][i];
      pad.rotation.y = az + amp * ([-0.165, 0.037, 0.096][i] * swing + turn);
      let pitch = 0.096 * nod[i] + 0.07 * tap(i),
        roll = 0.042 * tap(i);
      if (i === 2) {
        const tilt =
          0.155 * pulse(1.59, 0.28, 0.5) -
          0.063 * pulse(2.188, 0.205, 0.25) +
          0.061 * swing;
        pitch += 0.058 * pulse(1.52, 0.15, 0.31) + 0.026 * jamOn * h[i];
        roll += tilt;
      }
      if (i === 1) {
        const nodBeat = strokes.reduce(
          (z, x, j) => z + x * [1, 0.6, 0.67, 0.74][j],
          0,
        );
        roll +=
          0.025 * swing +
          0.039 * pulse(4.9, 0.23, 0.3) +
          0.067 * strokes[0] -
          0.038 * strokes[3];
        pitch += 0.025 * (rise + jamOn) + 0.092 * nodBeat;
      }
      if (i === 0) {
        const lean =
          0.082 * pulse(5.098, 0.19, 0.238) +
          0.069 * pulse(5.4, 0.152, 0.298) +
          0.047 * jamOn * rise;
        pitch += lean;
        roll +=
          (0.056 - 0.035 * env[0]) * swing - 0.034 * pulse(5.18, 0.233, 0.342);
        sweepPick(pick, reduced ? 0 : t, reduced ? 0 : tap(0));
      }
      bend(amp * pitch, amp * roll);
    });
    let blink = 0;
    for (let time of [1.516, 2.59, 5.67, 7.1, 9.985])
      blink = Math.max(blink, pulse(time, 0.063, 0.093));
    blinks.forEach((m) => m(amp * Math.max(blink, tap(2))));
    batons.forEach((b, i) => {
      function hit(t0) {
        const u = (p - turns(t0)) * tau;
        if (u < -0.56 || u > 2.5) return 0;
        return u < 0
          ? -0.22 * fade(u, -0.56, 0)
          : Math.sin(u * 5.25) * Math.exp(-u * 1.75) * fade(u, 2.5, 2.15) -
              0.22 * (1 - fade(u, 0, 0.08));
      }
      let v =
        0.83 *
          jam.reduce((s, t, j) => s + (i === 3 - (j % 4) ? hit(t) : 0), 0) +
        tap(1) * [0.62, 0.55, -0.49, -0.65][i];
      b.rotation.z =
        (0.265 * v + [0.563, -0.105, 0.032, -0.608][i] * strokes[i]) * amp;
      b.rotation.x =
        (0.32 * v + [0.33, 0.884, 1.111, 0.438][i] * strokes[i]) * amp;
    });
    const { d, fixed } = frameCamera(cam, room.viewport.height, frame);
    let [delta, blur] = sample(t, [
      [0, 0, 0.94],
      [0.12, 0, 0.94],
      [0.9, 0, 0.85],
      [1.7, 0, 0.85],
      [3.4, -5.8, 1.48],
      [4.68, -5.8, 1.48],
      [5.04, -11, 0.71],
      [5.82, -11, 0.71],
      [6.62, 0, 0.92],
      [10.8, 0, 0.94],
      [12, 0, 0.94],
    ]);
    const rack = fade(t, 4.69, 4.865) * (1 - fade(t, 5.61, 6.56));
    if (rack > 0) {
      const plate = tracks[0].pick.parent.parent;
      const target = -plate
        .getWorldPosition(new V())
        .applyMatrix4(cam.matrixWorldInverse).z;
      delta += (target - d - delta) * rack;
      blur += (0.58 - blur) * rack;
    }
    render(d + delta * (1 - fixed), blur * (1 - fixed) + 0.94 * fixed);

    const projected = (o) => o.getWorldPosition(new V()).project(cam);
    return { knob: projected(knob), center: projected(axle) };
  }
  cast(0, -39.4, -3, 45.6, 16.5, 3, 0.48);
  cast(1, 0.4, 6, 33.6, 16.7, 1, 0.21);
  cast(2, 39, -4, 42.3, 18, 2, 0.06);
  room.prepare();
  await checkpoint();
  const ray = new T.Raycaster();
  function project(point) {
    ray.setFromCamera(point, cam);
    return ray.ray;
  }
  return {
    draw,
    resize: room.resize,
    dispose: room.dispose,
    hit(point) {
      project(point);
      return tracks.findIndex(
        (track) => ray.intersectObject(track.body, true).length > 0,
      );
    },
    grip(point) {
      // Unproject onto the plane of the palm grip, not the cheek of the box.
      const center = axle.getWorldPosition(new V()),
        r = project(point);
      const hit = r
        .at((center.x - r.origin.x) / Math.min(-0.0001, r.direction.x), new V())
        .sub(center);
      return new T.Vector2(hit.y / 10.76, -hit.z / 10.76);
    },
  };
}
