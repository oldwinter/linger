import * as T from "three";
import { clamp, sample } from "./score.js";
const V = T.Vector3;
// Curved sweep in the instrument's own frame. Each wire is anchored at both saddles.
const nibRadius = 0.0109,
  nibZ = 0.00535,
  wireRadius = 0.00325,
  wireZ = -0.00359531;
const radius = 0.183,
  axleX = -0.102,
  axleY = 0.164;
const firstX = -0.050659447,
  spacing = 0.033720404,
  length = 0.843008;
const notes = [4.935, 5.2925, 6.3475, 7.055, 7.77, 8.46, 9.1675, 10.2625];
const tongue = [
  [-0.141, -1.684],
  [-0.083, -1.51],
  [-0.051667, -1.2866],
  [-0.018333, -1.0885],
  [0.015, -0.865],
  [0.048333, -0.5866],
  [0.101, -0.267],
  [0.121, -0.232],
  [0.17, -0.276],
];
const reverseTongue = [
  [-0.14, -0.276],
  [-0.094, -0.33],
  [-0.0425, -0.5866],
  [-0.009167, -0.865],
  [0.024167, -1.0885],
  [0.0575, -1.2866],
  [0.108, -1.655],
  [0.135, -1.716],
  [0.19, -1.684],
];
const smooth = (x, a, b) => T.MathUtils.smoothstep(x, a, b);
function tension(model, plate) {
  // Replace only the GLB's single-span tube indices. Keep tails, pins and tuning leads.
  const goldMesh = model.getObjectByName("gold"),
    g = goldMesh.geometry;
  const parts = goldMesh.userData.parts;
  let start = 0;
  const wires = [],
    keep = new Uint8Array(g.attributes.position.count).fill(1);
  for (const [label, count] of parts) {
    if (label === "active string") {
      keep.fill(0, start, start + count);
      wires.push(start);
    }
    start += count;
  }
  if (wires.length !== 4)
    throw Error("Expected four strings on the locked instrument");
  g.setIndex(Array.from(g.index.array).filter((i) => keep[i]));
  const wire = new T.MeshStandardMaterial({
    color: 0xe4ae5d,
    metalness: 0.68,
    roughness: 0.448,
  });
  const along = 64,
    around = 16,
    points = [],
    normals = [],
    tri = [];
  for (let k = 0; k < 4; k++) {
    for (let j = 0; j <= along; j++) {
      const y = -0.21876408 - 0.00001435 * k + (length * j) / along;
      for (let a = 0; a < around; a++) {
        const theta = (2 * Math.PI * a) / around,
          c = Math.cos(theta),
          s = Math.sin(theta);
        const i = points.length / 3,
          next = i + 1 - (a === around - 1 ? around : 0);
        points.push(
          firstX + k * spacing + 0.000426 * (y - 0.20274) + wireRadius * c,
          y,
          wireZ + wireRadius * s,
        );
        normals.push(c, 0, s);
        if (j < along)
          tri.push(i, i + around, next, next, i + around, next + around);
      }
    }
  }
  const geo = new T.BufferGeometry();
  const pos = new T.Float32BufferAttribute(points, 3),
    norm = new T.Float32BufferAttribute(normals, 3);
  pos.setUsage(T.DynamicDrawUsage);
  norm.setUsage(T.DynamicDrawUsage);
  geo.setAttribute("position", pos);
  geo.setAttribute("normal", norm);
  geo.setIndex(tri);
  const strings = new T.Mesh(geo, wire);
  strings.castShadow = strings.receiveShadow = true;
  plate.add(strings);
  let quiet = false;
  return (angle, dir, time, solo) => {
    const cx = axleX + radius * Math.cos(angle),
      cy = axleY + radius * Math.sin(angle);
    const restPose = !solo && (time > 0.23 || time < -0.1);
    if (quiet && restPose) return;
    quiet = restPose;
    for (let k = 0; k < 4; k++) {
      const rest = firstX + k * spacing + 0.000426 * (cy - 0.20274);
      const slip = (cx - rest) * dir;
      const y0 = -0.21876408 - 0.00001435 * k;
      const release = dir > 0 ? tongue[k + 2][0] : reverseTongue[5 - k][0];
      const dt = time - release;
      // Contact in the normal section of a rounded nib and a tensioned wire.
      // While loaded, the wire rides around the crown. A damped residual is
      // keyed to phase, with stationary endpoints even when wound backwards.
      const R = nibRadius + wireRadius,
        gap = nibZ - wireZ;
      const reach = Math.sqrt(R * R - gap * gap);
      const push =
        clamp(slip + reach, 0, 0.0114) * (1 - smooth(slip, 0.001, 0.0148));
      const phase = Math.max(0, dt - 0.014);
      const ring = solo
        ? 0
        : 0.0057 *
          Math.sin(71 * phase) *
          Math.exp(-phase * 19) *
          (1 - smooth(phase, 0.109, 0.154));
      const dx = dir * (push - ring);
      const contactY = axleY - Math.sqrt(radius * radius - (rest - axleX) ** 2);
      const v =
        (cy + (contactY - cy) * smooth(slip, 0.008, 0.02) - y0) / length;
      // Enforce clearance against the actual polyline, including both spans
      // either side of the contact. A point sample misses the nearest segment.
      const weight = (q) => (q < v ? q / v : (1 - q) / (1 - v));
      let depth = 0;
      if (Math.abs(slip) < R + Math.abs(dx)) {
        const mid = Math.floor(((cy - y0) * along) / length);
        for (let j = mid - 2; j <= mid + 2; j++) {
          const w = weight(j / along),
            dw = weight((j + 1) / along) - w;
          const y = y0 + (length * j) / along - cy,
            dy = length / along;
          const x = rest + 0.000426 * y + dx * w - cx,
            xs = 0.000426 * dy + dx * dw;
          for (let step = 0; step < 3; step++) {
            const z = gap + depth * w,
              zs = depth * dw;
            const f = clamp(
              -(x * xs + y * dy + z * zs) / (xs * xs + dy * dy + zs * zs),
            );
            const target = R * R - (x + f * xs) ** 2 - (y + f * dy) ** 2;
            if (target <= (z + f * zs) ** 2) break;
            depth = (Math.sqrt(target) - gap) / (w + f * dw);
          }
        }
      }
      const dz = -depth;
      for (let j = 0; j <= along; j++) {
        const q = j / along,
          side = q < v ? 1 / v : -1 / (1 - v),
          w = q < v ? q * side : (q - 1) * side;
        const off = (k * (along + 1) + j) * around;
        for (let a = 0; a < around; a++) {
          const i = off + a,
            n = i * 3;
          pos.setXYZ(
            i,
            points[n] + dx * w,
            points[n + 1],
            points[n + 2] + dz * w,
          );
          norm.setY(
            i,
            (-side * (dx * normals[n] + dz * normals[n + 2])) / length,
          );
        }
      }
    }
    pos.needsUpdate = norm.needsUpdate = true;
  };
}
export function sweepPick(pick, t, tap) {
  let angle = -1.684,
    dir = 1,
    dt = 1;
  for (let k = 0; k < notes.length; k++) {
    const u = t - notes[k],
      sign = k % 2 ? -1 : 1;
    if (u < -(sign > 0 ? 0.141 : 0.14)) break;
    dir = sign;
    dt = u;
    angle = sample(u, sign > 0 ? tongue : reverseTongue)[0];
  }
  if (tap) {
    const opposite = -1.96 - angle;
    dir = opposite >= angle ? 1 : -1;
    angle += (opposite - angle) * tap;
  }
  pick.rotation.z = angle;
  pick.userData.wires(angle, dir, dt, tap);
  return angle;
}

// A buffed crown picks up a vertical stripbox across the lacquered
// instrument. Lighting is a function of world reflection only. The face
// stays planar at the axle and rolls gently towards the outside bevel.
function plectrumBrass() {
  const mat = new T.MeshStandardMaterial({
    color: 0xf3c477,
    metalness: 0.765,
    roughness: 0.346,
  });
  mat.onBeforeCompile = (s) => {
    const vary = "varying vec3 localBlade, transverse;\n";
    s.vertexShader =
      vary +
      s.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
   localBlade=position;
   transverse=normalize(normalMatrix*vec3(0.,1.,0.));`,
      );
    s.fragmentShader =
      vary +
      s.fragmentShader
        .replace(
          "#include <normal_fragment_maps>",
          `#include <normal_fragment_maps>
    float face=smoothstep(.0088,.011,localBlade.z);
    float width=mix(.0108,.029,smoothstep(.113,.152,localBlade.x));
    float crown=clamp(localBlade.y/width,-1.,1.);
    normal=normalize(normal+transverse*0.147*crown*face*smoothstep(.017,.056,localBlade.x));`,
        )
        .replace(
          "#include <opaque_fragment>",
          `
    vec3 wo=normalize(vViewPosition);
    vec3 reflected=inverseTransformDirection(reflect(-wo,normal),viewMatrix);
    vec3 aim=normalize(vec3(.152,-.144,.978));
    vec3 u=normalize(cross(vec3(0.,1.,0.),aim));
    vec3 v=cross(aim,u);
    vec2 d=vec2(dot(reflected,u),dot(reflected,v))/vec2(0.219,.388);
    float box=exp(-dot(d,d))*smoothstep(.48,.85,dot(aim,reflected));
    vec3 F0=mix(vec3(.04),diffuseColor.rgb,metalnessFactor);
    vec3 F=F0+(1.-F0)*pow(1.-clamp(dot(wo,normal),0.,1.),5.);
    outgoingLight+=F*vec3(1.,.974,.91)*box*1.47;
    #include <opaque_fragment>`,
        );
  };
  return mat;
}

// The brass spindle stands proud of the top. The trailing tongue sweeps the strings.
export function plectrum(
  model,
  { group, disc, box, gold, dark, trim, smoothBevel },
) {
  const plate = group(model, 0.044, 0.79, -0.062);
  plate.rotation.z = -0.401;
  const bearing = group(plate, -0.102, 0.164, 0);
  disc(bearing, 0.035, 0.126, 0.007, dark, 0, 0, -0.055, "z");
  disc(bearing, 0.03, 0.016, 0.005, gold, 0, 0, 0.008, "z");
  const pick = group(bearing, 0, 0, 0.021);
  const path = new T.Shape();
  path.moveTo(-0.012, -0.014);
  path.lineTo(0.113, -0.01);
  path.bezierCurveTo(0.136, -0.01, 0.141, -0.031, 0.16, -0.031);
  path.quadraticCurveTo(0.184, -0.026, 0.203, -0.006);
  path.quadraticCurveTo(0.208, 0, 0.203, 0.006);
  path.quadraticCurveTo(0.184, 0.026, 0.16, 0.031);
  path.bezierCurveTo(0.141, 0.031, 0.136, 0.01, 0.113, 0.01);
  path.lineTo(-0.012, 0.014);
  path.closePath();
  // A bevelled through-hole, recessed dark seat and a rounded bronze nib.
  const bore = new T.Path();
  bore.absarc(0.18, 0, 0.0105, 0, 2 * Math.PI, true);
  path.holes.push(bore);
  const brass = plectrumBrass();
  const blade = new T.Mesh(
    new T.ExtrudeGeometry(path, {
      depth: 0.008,
      bevelEnabled: true,
      curveSegments: 22,
      bevelSegments: 5,
      bevelSize: 0.0024,
      bevelThickness: 0.003,
    }),
    brass,
  );
  smoothBevel(blade.geometry);
  // Keep the two planed faces coplanar. Bevel smoothing must stop before
  // long triangulation edges pull a reflection diagonally across the plate.
  const face = blade.geometry.attributes;
  for (let i = 0; i < face.position.count; i++) {
    const z = face.position.getZ(i);
    if (z > 0.010999 || z < -0.002999)
      face.normal.setXYZ(i, 0, 0, z > 0 ? 1 : -1);
  }
  blade.position.z = -0.004;
  blade.castShadow = blade.receiveShadow = true;
  pick.add(blade);
  disc(pick, 0.0138, 0.0058, 0.0017, dark, 0.18, 0, -0.0093, "z", 0.00001);
  // The nib is socketed from below. Trim its hidden crown inside the
  // recess so polished metal cannot poke through the dark bore.
  const socketAngle = Math.acos((0.0105 - nibZ) / nibRadius);
  const nib = new T.Mesh(
    new T.SphereGeometry(
      nibRadius,
      32,
      18,
      0,
      2 * Math.PI,
      socketAngle,
      Math.PI - socketAngle,
    ),
    trim,
  );
  nib.rotation.x = Math.PI / 2;
  nib.position.set(radius, 0, nibZ - 0.021);
  nib.castShadow = nib.receiveShadow = true;
  pick.add(nib);
  pick.userData.wires = tension(model, plate);
  disc(bearing, 0.022, 0.014, 0.004, gold, 0, 0, 0.033, "z");
  box(bearing, 0.023, 0.005, 0.001, 0.0004, dark, 0, 0, 0.04).rotation.z = 0.38;
  return pick;
}
// Only the vertex occlusion under the original bead eyes needs re-lighting.
// Use the surrounding ivory's colour in the two small ellipses, and replace the
// broad bead footprint with a short moving penumbra beneath each eyelid.
export function eyelids(meshes, blinks) {
  const face = meshes.find((o) => o.material.name === "ivory");
  const eye = meshes.find((o) => o.material.name === "eye"),
    glint = meshes.find((o) => o.material.name === "glint");
  const color = face.geometry.attributes.color,
    v = face.geometry.attributes.position;
  const patch = [],
    closed = { value: 0 },
    eyes = [
      [-0.088, 0.398],
      [0.133, 0.433],
    ];
  for (let i = 0; i < 4034; i++) {
    if (v.getZ(i) < 0.28) continue;
    let r = Math.min(
      ...eyes.map(([x, y]) =>
        Math.hypot(v.getX(i) - x, (v.getY(i) - y) * 0.77),
      ),
    );
    if (r > 0.098) continue;
    let amount = 1 - T.MathUtils.smoothstep(r, 0.061, 0.096);
    const from = [color.getX(i), color.getY(i), color.getZ(i)];
    patch.push({
      i,
      from,
      diff: from.map((f) => amount * Math.max(0, 0.981 - f)),
    });
  }
  face.material.onBeforeCompile = (s) => {
    s.uniforms.closure = closed;
    s.vertexShader =
      "varying vec3 ivory;\n" +
      s.vertexShader.replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\nivory=position;",
      );
    s.fragmentShader =
      "varying vec3 ivory; uniform float closure;\n" +
      s.fragmentShader.replace(
        "#include <color_fragment>",
        `#include <color_fragment>
   vec2 lid=ivory.xy-(ivory.x<.02?vec2(-.088,.398):vec2(.133,.433));
   float q=lid.x/.036;
   float dy=lid.y-(.006-.015*q*q)*closure+.005;
   float shade=exp(-.75*q*q-dy*dy/.00020);
   diffuseColor.rgb*=1.-.204*shade*closure*smoothstep(.32,.352,ivory.z);`,
      );
  };
  const eyeP = eye.geometry.attributes.position,
    raw = eyeP.array.slice(),
    shine = glint.geometry.attributes.position,
    saved = shine.array.slice();
  const gloss = eye.material.roughness;
  let previous = -1;
  blinks.push((b) => {
    // The short plateau lets both 30 fps and 60 fps capture a closed expression.
    const k = T.MathUtils.smoothstep(b, 0.01, 0.91);
    if (k === previous) return;
    previous = closed.value = k;
    for (let { i, from, diff } of patch)
      color.setXYZ(
        i,
        from[0] + diff[0] * k,
        from[1] + diff[1] * k,
        from[2] + diff[2] * k,
      );
    color.needsUpdate = true;
    const fold = (pos, base, shine) => {
      for (let j = 0; j < pos.count; j++) {
        const x = base[j * 3],
          y = base[j * 3 + 1],
          z = base[j * 3 + 2],
          [cx, cy] = eyes[+(x > 0.02)];
        let u = (x - cx) / 0.036;
        let line = cy + 0.006 - 0.015 * u * u;
        let closeZ =
          0.388 + (x - cx) * (x < 0.02 ? 0.272 : -0.272) + (z - 0.391) * 0.37;
        pos.setXYZ(
          j,
          x,
          y + k * (line + (y - cy) * 0.138 - y),
          z +
            k * (closeZ - z) -
            (shine ? 0.061 * T.MathUtils.smoothstep(k, 0.04, 0.72) : 0),
        );
      }
      pos.needsUpdate = true;
    };
    fold(eyeP, raw, false);
    fold(shine, saved, true);
    glint.visible = k < 0.72;
    eye.material.roughness = gloss + (0.79 - gloss) * k;
    eye.geometry.computeVertexNormals();
  });
}
// Deform only the short ankle area. The sole and its surface normal stay fixed in pad space.
export function softHinge(body, model, meshes, index, group) {
  const center = new V([-0.005, 0.18, 0.04][index], 0.19, 0.095);
  const pivot = group(body, ...center.toArray());
  pivot.add(model);
  model.position.copy(center).negate();
  const blends = [];
  for (let m of meshes) {
    const g = m.geometry,
      a = g.attributes.position,
      n = g.attributes.normal;
    const ankle = ["cloud", "ivory", "cream"].includes(m.material.name);
    for (let i = 0; i < a.count; i++) {
      const rest = new V().fromBufferAttribute(a, i);
      if (rest.y >= 0.265) continue;
      const foot = ankle && i >= 4034 && i < 5058;
      const u = T.MathUtils.clamp((rest.y - 0.068) / 0.197, 0, 1);
      blends.push({
        a,
        n,
        i,
        rest,
        normal: new V().fromBufferAttribute(n, i),
        w: foot ? 1 : 1 - u * u * (3 - 2 * u),
      });
    }
  }
  const rot = new T.Quaternion(),
    v = new V();
  return (pitch, roll) => {
    pivot.rotation.set(pitch, 0, roll);
    rot.copy(pivot.quaternion).invert();
    for (let { a, n, i, rest, normal, w } of blends) {
      v.copy(rest)
        .sub(center)
        .applyQuaternion(rot)
        .add(center)
        .lerp(rest, 1 - w);
      a.setXYZ(i, v.x, v.y, v.z);
      v.copy(normal)
        .applyQuaternion(rot)
        .lerp(normal, 1 - w)
        .normalize();
      n.setXYZ(i, v.x, v.y, v.z);
    }
    for (let m of meshes) {
      if (!m.geometry.boundingBox || m.geometry.boundingBox.min.y < 0.265) {
        m.geometry.attributes.position.needsUpdate = true;
        m.geometry.attributes.normal.needsUpdate = true;
      }
    }
  };
}
export function finish(m, i) {
  let mat = m.material,
    name = mat.name;
  if (i === 0 && ["gold", "key", "bronze"].includes(name)) {
    // Change only the rosette and binding, never the tuning pins or frets.
    const color = m.geometry.attributes.color;
    const finish = {
      rosette: 0.62,
      "ivory rosette": 0.82,
      "inner binding": 0.73,
      "rosette hairline": 0.62,
    };
    let k = 0;
    for (const [part, n] of m.userData.parts) {
      const g = finish[part];
      if (g)
        for (let j = k; j < k + n; j++)
          color.setXYZ(
            j,
            color.getX(j) * g,
            color.getY(j) * g,
            color.getZ(j) * g,
          );
      k += n;
    }
  }
  if (name === "gold") {
    mat.roughness = i === 0 ? 0.43 : 0.32;
    mat.metalness = i === 0 ? 0.72 : 0.83;
  }
  if (i === 1 && name === "gold") {
    mat.color.setHex(0xecc176);
    mat.metalness = 0.73;
    mat.roughness = 0.305;
  }
  if (i === 0 && (name === "key" || name === "bronze")) mat.roughness = 0.52;
  if (i === 0 && ["key", "gold", "bronze"].includes(name)) {
    mat.onBeforeCompile = (s) => {
      s.fragmentShader = s.fragmentShader.replace(
        "#include <opaque_fragment>",
        `
    float peak=max(outgoingLight.r,max(outgoingLight.g,outgoingLight.b));
    if(peak>.61)outgoingLight*=(.61+.27*(1.-exp(-3.7*(peak-.61))))/peak;
    #include <opaque_fragment>`,
      );
    };
  }
  if (name === "ink" || name === "suede" || name === "enamel") {
    mat.roughness = name === "suede" ? 0.53 : 0.39;
    {
      mat.onBeforeCompile = (s) => {
        s.fragmentShader = s.fragmentShader.replace(
          "#include <opaque_fragment>",
          `
     vec3 viewDirection=normalize(vViewPosition);
     vec3 nw=inverseTransformDirection(normal,viewMatrix);
     float fres=pow(clamp(1.-dot(normal,viewDirection),0.,1.),3.4);
     float card=smoothstep(.1,.77,dot(nw,normalize(vec3(-.76,.7,-.4))));
     outgoingLight+=vec3(.057,.133,.196)*card*fres;
     #include <opaque_fragment>`,
        );
      };
    }
  }
}
