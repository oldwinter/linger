import * as T from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
const PI = Math.PI,
  tau = 2 * PI,
  V = T.Vector3;
function place(o, p, x = 0, y = 0, z = 0) {
  o.position.set(x, y, z);
  p.add(o);
  return o;
}
const group = (p, ...xyz) => place(new T.Group(), p, ...xyz);
function mesh(p, g, m, ...xyz) {
  let o = place(new T.Mesh(g, m), p, ...xyz);
  o.castShadow = o.receiveShadow = true;
  return o;
}
const satin = (c, r = 0.43, b = 0) =>
  new T.MeshStandardMaterial({ color: c, roughness: r, metalness: b });
/** @param {T.Scene} scene
 * @param {() => Promise<void>} checkpoint
 */
export async function cabinet(scene, checkpoint) {
  const gold = satin(0xd9ad69, 0.32, 0.91),
    trim = satin(0xb7884a, 0.355, 0.92),
    dark = satin(0x36261c, 0.32, 0.64),
    green = satin(0x0e4c47, 0.51, 0.19),
    deep = satin(0x0f302c, 0.61, 0.06),
    rubber = satin(0x251c1a),
    steel = satin(0xcebeab, 0.31, 0.86);
  // Local grain direction on turned metal, with filtering on distant details.
  for (const finish of [gold, trim, steel]) {
    finish.onBeforeCompile = (s) => {
      s.vertexShader =
        "varying vec3 gp;\n" +
        s.vertexShader.replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\ngp=position;",
        );
      s.fragmentShader =
        "varying vec3 gp;\n" +
        s.fragmentShader.replace(
          "#include <roughnessmap_fragment>",
          `#include <roughnessmap_fragment>
    float vline=gp.y*2.45+.02*sin(12.*gp.x)+.024*sin(gp.z*5.);
    float trace=(sin(vline*5.)+.53*sin(vline*9.3)+.31*sin(vline*2.41))*(1.-smoothstep(.36,2.1,fwidth(vline)));
    trace*=.31;
    roughnessFactor+=trace*.028;
    diffuseColor.rgb*=1.+trace*.033;`,
        );
    };
  }
  function wood(c, orientation, rough = 0.36) {
    let m = new T.MeshPhysicalMaterial({
      color: c,
      roughness: rough + 0.04,
      clearcoat: 0.27,
      clearcoatRoughness: 0.275,
    });
    m.customProgramCacheKey = () => orientation;
    m.onBeforeCompile = (s) => {
      s.vertexShader =
        "varying vec3 wp;\n" +
        s.vertexShader.replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\nwp=position;",
        );
      s.fragmentShader =
        `varying vec3 wp;
 float wr(vec2 v){vec3 t=fract(vec3(v.xyx)*vec3(.1031,.103,.0973));t+=dot(t,t.yzx+33.33);return fract((t.x+t.y)*t.z);}
 float wn(vec2 p){vec2 f=fract(p),i=floor(p);f=f*f*(3.-2.*f);return mix(mix(wr(i),wr(i+vec2(1,0)),f.x),mix(wr(i+vec2(0,1)),wr(i+vec2(1,1)),f.x),f.y);}
 ` +
        s.fragmentShader.replace(
          "#include <color_fragment>",
          `#include <color_fragment>
 vec3 w=wp.${orientation};
 float b=w.y+.86*wn(w.xy*vec2(.062,.14))+.46*sin(w.x*.063+w.z*.13)+.22*wn(w.zx*vec2(.32,.12));
 float rad=length(vec2(b+11.,w.z*.73+6.));
 float ring=rad*4.72+2.*wn(w.xy*vec2(.118,.83))+wn(w.zy);
 float veins=wn(vec2(w.x*.22,rad*5.));
 float pith=pow(max(0.,sin(ring)),4.);
 float grain=.73+.42*wn(vec2(w.x*.055,rad*.7))
   +.31*(veins-.5)*(1.-smoothstep(.45,1.75,fwidth(rad*5.)))
   +.18*(wn(vec2(w.x*.55,rad*16.))-.5)*(1.-smoothstep(.35,1.8,fwidth(rad*16.)))
   -.21*mix(pith,.1875,smoothstep(.8,3.4,fwidth(ring)));
 diffuseColor.rgb*=vec3(grain,grain*grain*.4+grain*.6,grain*grain*.65+grain*.35);`,
        );
      s.fragmentShader = s.fragmentShader.replace(
        "#include <roughnessmap_fragment>",
        "#include <roughnessmap_fragment>\n roughnessFactor+=.087*(grain-.85);",
      );
    };
    return m;
  }
  const walnut = wood(0x803f22, "xyz"),
    end = wood(0x9e562e, "zyx"),
    ruby = wood(0x78151b, "yxz", 0.285),
    maple = wood(0xd69a58, "xyz");
  // Share only immutable geometry within one cabinet. Materials, contact
  // uniforms and transforms belong to each moving part.
  const boxes = new Map(),
    discs = new Map();
  function box(p, w, h, d, b, m, ...pos) {
    const key = [w, h, d, b].join("/");
    if (!boxes.has(key)) boxes.set(key, new RoundedBoxGeometry(w, h, d, 3, b));
    return mesh(p, boxes.get(key), m, ...pos);
  }
  function outline(w, h, r, sh = new T.Shape()) {
    let a = w / 2 - r,
      b = h / 2 - r;
    sh.moveTo(a, -h / 2);
    sh.absarc(a, -b, r, -PI / 2, 0, false);
    sh.absarc(a, b, r, 0, PI / 2, false);
    sh.absarc(-a, b, r, PI / 2, PI, false);
    sh.absarc(-a, -b, r, PI, PI * 1.5, false);
    sh.closePath();
    return sh;
  }
  function extrude(s, d, b) {
    const g = new T.ExtrudeGeometry(s, {
      depth: d - 2 * b,
      bevelSegments: 6,
      curveSegments: 38,
      bevelThickness: b,
      bevelSize: b,
      bevelEnabled: b > 0,
    });
    g.translate(0, 0, b - d / 2);
    smoothBevel(g);
    return g;
  }
  const cut = (p, s, d, b, m, ...pos) => mesh(p, extrude(s, d, b), m, ...pos);
  function smoothBevel(g) {
    // Keep the original 1/10000-unit weld tolerance and summation order.
    // Within each depth plane the Y span gives an exact numeric XY key.
    const { position, normal } = g.attributes;
    g.computeBoundingBox();
    const { min, max } = g.boundingBox;
    const stride = Math.round(max.y * 10000) - Math.round(min.y * 10000) + 1;
    const planes = new Map(),
      next = new Int32Array(position.count);
    for (let i = position.count - 1; i >= 0; i--) {
      const z = Math.round(position.getZ(i) * 10000);
      let plane = planes.get(z);
      if (!plane) {
        plane = new Map();
        planes.set(z, plane);
      }
      const key =
        Math.round(position.getX(i) * 10000) * stride +
        Math.round(position.getY(i) * 10000);
      next[i] = plane.get(key) ?? -1;
      plane.set(key, i);
    }
    const source = normal.array.slice();
    const face = new V(),
      adjacent = new V(),
      avg = new V();
    for (const plane of planes.values()) {
      for (const first of plane.values()) {
        for (let i = first; i >= 0; i = next[i]) {
          face.fromArray(source, 3 * i);
          avg.set(0, 0, 0);
          for (let j = first; j >= 0; j = next[j]) {
            adjacent.fromArray(source, 3 * j);
            if (adjacent.dot(face) > 0.82) avg.add(adjacent);
          }
          avg.normalize();
          normal.setXYZ(i, avg.x, avg.y, avg.z);
        }
      }
    }
  }
  function slab(p, w, d, h, r, b, m, y, rim = 0) {
    let s = outline(w - 2 * b, d - 2 * b, r - b);
    if (rim)
      s.holes.push(
        outline(
          w - 2 * rim + 2 * b,
          d - 2 * rim + 2 * b,
          r - rim + b,
          new T.Path(),
        ),
      );
    let o = cut(p, s, h, b, m, 0, y, 0);
    o.rotation.x = -PI / 2;
    return o;
  }
  function lathe(pts) {
    return new T.LatheGeometry(
      pts.map(([a, b]) => new T.Vector2(a, b)),
      64,
    );
  }
  function discGeometry(r, h, b, hole) {
    let pts = [[hole, -h / 2]];
    for (let i = 0; i <= 5; i++) {
      let a = ((PI / 2) * i) / 5;
      pts.push([r - b + b * Math.sin(a), -h / 2 + b - b * Math.cos(a)]);
    }
    pts = pts.concat(
      pts
        .slice()
        .reverse()
        .map(([x, y]) => [x, -y]),
    );
    pts.push([hole, -h / 2]);
    return lathe(pts);
  }
  function disc(p, r, h, b, m, x, y, z, axis = "y", hole = 0.001) {
    const key = [r, h, b, hole].join("/");
    if (!discs.has(key)) discs.set(key, discGeometry(r, h, b, hole));
    const o = mesh(p, discs.get(key), m, x, y, z);
    if (axis === "x") o.rotation.z = -PI / 2;
    if (axis === "z") o.rotation.x = PI / 2;
    return o;
  }
  function screw(p, x, y, z, rad, rot = 0, axis = "z") {
    let h = group(p, x, y, z);
    if (axis === "x") h.rotation.y = PI / 2;
    if (axis === "y") h.rotation.x = -PI / 2;
    disc(h, rad, 0.38, 0.13, gold, 0, 0, 0.07, "z");
    box(h, rad * 1.6, 0.15, 0.025, 0.01, dark, 0, 0, 0.26).rotation.z = rot;
    return h;
  }
  // Real apertures and recesses: the spindle continues to the crank through the right cheek.
  const base = group(scene);
  for (let x of [-51, 51])
    for (let z of [-21, 21]) {
      disc(base, 5.3, 1.5, 0.43, rubber, x, 0.75, z);
      disc(base, 5.7, 1.2, 0.25, trim, x, 1.82, z);
    }
  slab(base, 119, 53, 2, 6, 0.42, deep, 3.1);
  slab(base, 124, 57, 0.85, 7, 0.22, gold, 4.2);
  slab(base, 126, 59, 2.7, 7.2, 0.65, walnut, 5.86);
  box(base, 109, 22.6, 31, 1, walnut, 0, 18.22, -12.8);
  const lining = satin(0x112622, 0.56, 0.12);
  {
    lining.onBeforeCompile = (s) => {
      s.vertexShader =
        "varying vec3 wall;\n" +
        s.vertexShader.replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\nwall=position;",
        );
      s.fragmentShader =
        "varying vec3 wall;\n" +
        s.fragmentShader.replace(
          "#include <color_fragment>",
          `#include <color_fragment>
    float roll=exp(-pow(abs(wall.y+1.)*.165,2.));
    float amber=pow(.5+.5*cos(wall.x*.165),2.);
    diffuseColor.rgb*=.38+1.33*roll;
    diffuseColor.rgb+=vec3(.026,.012,.002)*amber*roll;`,
        );
    };
  }
  box(base, 110, 21, 2, 0.4, lining, 0, 18, 3);
  {
    box(base, 108, 1.88, 5, 0.59, deep, 0, 9.12, 6);
    box(base, 108, 0.44, 4.2, 0.19, trim, 0, 10.1, 5.7);
    for (let x of [-47, -20, 21, 47])
      box(base, 2.5, 17, 3.4, 0.56, deep, x, 18.5, 5.2);
  }
  // Analytic proximity occlusion at grazing angles, centred on the running contact.
  function shade(mat, code, uniforms = {}) {
    const m = mat.clone(),
      compile = mat.onBeforeCompile;
    m.customProgramCacheKey = () => code;
    m.onBeforeCompile = (s) => {
      compile.call(mat, s);
      Object.assign(s.uniforms, uniforms);
      s.vertexShader =
        "varying vec3 worldLoc;\n" +
        s.vertexShader.replace(
          "#include <project_vertex>",
          "#include <project_vertex>\nworldLoc=(modelMatrix*vec4(transformed,1.)).xyz;",
        );
      s.fragmentShader =
        "varying vec3 worldLoc;uniform vec3 seamCentre;\n" +
        s.fragmentShader.replace(
          "#include <opaque_fragment>",
          code + "\n#include <opaque_fragment>",
        );
    };
    return m;
  }
  const trough = shade(
    deep,
    `
  float bed=min(abs(abs(worldLoc.x)-37.),abs(worldLoc.x));
  float baseD=min(abs(abs(worldLoc.x)-21.),abs(abs(worldLoc.x)-51.));
  outgoingLight*=.92-.49*exp(-baseD*baseD*.10)-.31*exp(-bed*bed*.059)*exp(-abs(worldLoc.z-19.)*.29);`,
  );
  box(base, 110, 0.45, 19, 0.18, trough, 0, 7.33, 14);
  for (let sign of [-1, 1]) {
    let s = outline(55.7, 22.1, 1.5);
    if (sign === 1) {
      let hole = new T.Path();
      hole.absarc(-19.2, -2.32, 2.42, 0, tau);
      s.holes.push(hole);
    }
    let cheek = cut(base, s, 9, 0.49, walnut, sign * 57.35, 18.5, 0);
    cheek.rotation.y = PI / 2;
    for (let j = 0; j < 3; j++) {
      box(
        base,
        0.55,
        2.42,
        5.82,
        0.17,
        end,
        sign * 61.86,
        11.8 + j * 6.55,
        24.32,
      );
      box(
        base,
        0.51,
        2.47,
        5.8,
        0.14,
        end,
        sign * 61.86,
        11.8 + j * 6.55,
        -24.34,
      );
    }
  }
  await checkpoint();
  let frame = outline(113.3, 21.85, 2.5);
  frame.holes.push(outline(101.8, 19.2, 6.8, new T.Path()));
  cut(base, frame, 5, 0.54, walnut, 0, 18.5, 26);
  for (let [w, h, rad, d, b, m, z] of [
    [104, 20.6, 7.55, 1.2, 0.24, trim, 28.6],
    [102, 19.4, 6.9, 1.35, 0.17, deep, 28.72],
    [101.1, 18.6, 6.46, 1.45, 0.12, dark, 28.75],
  ]) {
    let f = outline(w, h, rad);
    f.holes.push(outline(w - 1.46, h - 1.46, rad - 0.73, new T.Path()));
    cut(base, f, d, b, m, 0, 18.5, z);
  }
  for (let sign of [-1, 1])
    for (let dy of [-6.05, 6.05])
      screw(base, sign * 54, 18.5 + dy, 28.5, 1.07, dy * 0.16 + sign * 0.43);
  slab(base, 124.9, 58.6, 1.04, 6.7, 0.25, dark, 30.13);
  slab(base, 126, 59.1, 1, 7, 0.25, gold, 30.96);
  slab(base, 125.7, 58.9, 3.46, 7, 0.98, green, 33.03);
  slab(base, 121, 54, 0.25, 5.6, 0.08, trim, 34.76, 0.63);

  await checkpoint();
  // Three friction collars engage each cam at bottom dead centre. A parked
  // wheel is independent of the shaft. It stays tangential to its roller.
  const axleY = 16.18,
    axleZ = 19.2;
  const shaft = group(base, 0, axleY, axleZ);
  const rotor = (p, x, r, w, b, m, hole = 0.001) =>
    disc(p, r, w, b, m, x, 0, 0, "x", hole);
  const spindle = shade(
    gold,
    `
 float dx=abs(worldLoc.x);
 float gap=min(min(abs(dx-37.)-3.9,abs(dx-51.)-2.75),min(abs(dx-21.)-2.6,abs(dx-11.8)-2.8));
 outgoingLight*=(1.-.44*exp(-max(0.,gap)*1.24))*(.77+.19*smoothstep(14.45,17.62,worldLoc.y));`,
  );
  rotor(shaft, 7.05, 1.81, 122.7, 0.21, spindle);
  for (let x of [-51, -20.8, 21, 51]) {
    let post = group(base, x, axleY, axleZ);
    box(post, 4, 2.2, 11, 0.43, trim, 0, -7.55, 0);
    box(post, 3, 7.2, 6.9, 0.73, green, 0, -4.3, 0);
    rotor(post, 0, 5.1, 4, 0.64, green, 1.95);
    rotor(post, 0, 3.65, 4.5, 0.22, trim, 1.87);
    for (let s of [-1, 1]) rotor(post, s * 2.55, 3.07, 0.51, 0.15, gold, 1.84);
  }
  for (let i = 0; i < 2; i++) {
    const pack = group(shaft, i ? 12.65 : -11, 0, 0);
    for (let j = -2; j <= 2; j++)
      rotor(pack, j * 1.29, 4.3 - 0.12 * Math.abs(j), 0.72, 0.11, trim, 1.82);
  }
  const ecc = 1.7,
    R = 5.9,
    r = R / 3;
  function camGeometry() {
    const s = new T.Shape();
    s.absarc(0, 0, R - 0.23, 0, tau);
    const bore = new T.Path();
    bore.absarc(0, -ecc, 1.89, 0, tau);
    s.holes.push(bore);
    for (const a of [-1.23, 0, 1.23]) {
      const h = new T.Path();
      h.absarc(Math.sin(a) * 3.66, Math.cos(a) * 3.66, 1.21, 0, tau);
      s.holes.push(h);
    }
    return extrude(s, 5.4, 0.23);
  }
  const wheelGeometry = camGeometry();
  const cams = [-37, 0, 37].map((x, i) => {
    const c = group(base, x, axleY, axleZ);
    // The continuous shaft runs through the bore even at rest.
    const runs = [
      [[5.16, 11.16]],
      [
        [3.73, 5.73],
        [6.73, 11.73],
      ],
      [
        [0.285, 3.285],
        [6.285, 11.285],
      ],
    ][i];
    const slide = group(shaft, x + 5.05);
    rotor(slide, 0, 3.23, 2.1, 0.21, deep, 1.84);
    rotor(slide, -0.78, 3.33, 0.42, 0.1, gold, 1.84);
    rotor(slide, 0.79, 3.3, 0.34, 0.09, trim, 1.84);
    rotor(c, 4.005, 2.52, 0.15, 0.06, dark, 1.83);
    const ease = (u) => u * u * (3 - 2 * u);
    const wheel = group(c, 0, ecc, 0);
    const seamCentre = { value: new V() };
    const nearRoller = shade(
      maple,
      `float ds=length(worldLoc-seamCentre);outgoingLight*=1.-.68*exp(-ds*ds*.37);`,
      { seamCentre },
    );
    const nearCam = shade(
      steel,
      `float ds=length(worldLoc-seamCentre);outgoingLight*=1.-.71*exp(-ds*ds*.44);`,
      { seamCentre },
    );
    mesh(wheel, wheelGeometry, nearRoller, 0, 0, 0).rotation.y = PI / 2;
    for (let sign of [-1, 1]) {
      rotor(c, 3.12 * sign, 2.96, 0.77, 0.23, trim, 1.81);
      rotor(c, 3.73 * sign, 2.4, 0.4, 0.12, gold, 1.81);
    }
    c.rotation.x = -PI;
    let fork = group(base, x, axleY, axleZ),
      roller = group(fork);
    rotor(roller, 0, r, 3.62, 0.28, nearCam, 0.64);
    rotor(fork, 0, 0.68, 5.42, 0.15, gold);
    for (let sign of [-1, 1]) {
      box(fork, 0.75, 2.86, 2.49, 0.3, trim, sign * 2.27, 0.79, 0);
      rotor(fork, sign * 2.27, 1.2, 0.77, 0.15, trim);
    }
    box(fork, 5.26, 0.48, 2.75, 0.18, trim, 0, 2.32, 0);
    disc(fork, 1.04, 5.1, 0.16, gold, 0, 5.03, 0);
    disc(base, 2.15, 2.8, 0.18, deep, x, 29.82, axleZ, "y", 1.07);
    disc(base, 2.36, 0.62, 0.12, gold, x, 28.93, axleZ, "y", 1.07);
    return (p) => {
      let run = 0,
        engagement = 0;
      for (const [lo, hi] of runs) {
        const u = Math.max(0, Math.min(hi - lo, p - lo)),
          dt = 0.075;
        const x = Math.min(u, hi - lo - u);
        const displacement = x >= dt ? x : ((x * x) / dt) * (2 - x / dt);
        run += u < (hi - lo) / 2 ? displacement : hi - lo - displacement;
        engagement = Math.max(
          engagement,
          ease(Math.max(0, Math.min(1, 1 + Math.min(p - lo, hi - p) / 0.18))),
        );
      }
      const a = -tau * (0.5 + (run % 1));
      c.rotation.x = a;
      slide.position.x = x + 5.13 + 1.92 * (1 - engagement);
      let dz = ecc * Math.sin(a),
        dy = Math.sqrt((R + r) ** 2 - dz * dz),
        h = ecc * Math.cos(a) + dy;
      fork.position.y = axleY + h;
      seamCentre.value.set(
        x,
        axleY + h - (dy * r) / (r + R),
        axleZ + (dz * r) / (r + R),
      );
      roller.rotation.x = -(a * R + (R + r) * Math.asin(dz / (R + r))) / r;
      return {
        h: (h - R - r) / ecc,
        run,
        engagement,
        rollerY: fork.position.y,
      };
    };
  });
  // Crank rose, axle nuts, shaped arm and independently turning rosewood palm grip.
  const origin = group(base, 62, axleY, axleZ);
  rotor(origin, 0, 8.2, 1.23, 0.39, deep, 2);
  rotor(origin, 0.58, 7.43, 0.82, 0.17, trim, 2);
  rotor(origin, 1.12, 6.17, 0.86, 0.21, green, 2);
  rotor(origin, 1.61, 3.8, 0.68, 0.21, gold, 2);
  for (let s of [-1, 1]) screw(origin, 1.65, s * 4.97, 0, 0.72, s * 0.71, "x");
  const arm = group(shaft, 66.4);
  rotor(arm, -1.5, 2.6, 1.9, 0.25, dark);
  const crankR = 10.76;
  let a = new T.Shape();
  a.moveTo(-3.74, 0);
  a.absarc(0, 0, 3.74, PI, tau, false);
  a.bezierCurveTo(3.74, 3.6, 2.44, 5.9, 2.44, crankR);
  a.absarc(0, crankR, 2.44, 0, PI, false);
  a.bezierCurveTo(-2.44, 5.9, -3.74, 3.6, -3.74, 0);
  cut(arm, a, 2.62, 0.48, gold, 0, 0, 0).rotation.y = PI / 2;
  rotor(arm, 1.53, 2.8, 0.81, 0.26, dark);
  screw(arm, 2.06, 0, 0, 1.95, 0.55, "x");
  const grip = group(arm, 0, crankR, 0);
  rotor(grip, 2.6, 1.88, 3, 0.25, steel);
  rotor(grip, 4.12, 2.63, 1.23, 0.23, gold);
  mesh(
    grip,
    lathe([
      [0.001, 4.62],
      [2.32, 4.62],
      [2.76, 4.72],
      [3.2, 5.1],
      [3.43, 5.7],
      [3.54, 6.6],
      [3.87, 7.7],
      [4.54, 9.1],
      [4.84, 10.1],
      [4.97, 11.1],
      [4.88, 12.1],
      [4.53, 13.2],
      [3.87, 14.15],
      [3.1, 14.7],
      [2.05, 15.01],
      [0.001, 15.12],
    ]),
    ruby,
    0,
    0,
    0,
  ).rotation.z = -PI / 2;
  rotor(grip, 6.43, 3.62, 0.45, 0.11, trim);
  rotor(grip, 15.13, 1.84, 0.57, 0.17, gold);
  screw(grip, 15.46, 0, 0, 1.12, 0.86, "x");
  const knob = group(grip, 10.6);
  const axle = group(arm, 10.6);
  function mount(x, z, r, y) {
    let seat = group(base, x, 34.8, z);
    disc(seat, r + 0.95, 0.56, 0.19, dark, 0, 0.25, 0);
    disc(seat, r + 0.64, 0.62, 0.19, deep, 0, 0.78, 0);
    disc(
      seat,
      r + 0.16,
      y - 0.64,
      0.43,
      deep,
      0,
      0.94 + (y - 0.64) / 2,
      0,
      "y",
      r - 3.9,
    );
    disc(seat, r + 0.13, 0.49, 0.15, deep, 0, y + 0.32, 0, "y", r - 3.87);
    let pad = group(seat, 0, y, 0);
    disc(pad, r - 4.1, 7, 0.31, dark, 0, -2.82, 0);
    disc(pad, r - 4.03, 0.46, 0.12, trim, 0, -0.32, 0);
    disc(pad, r - 4.03, 0.16, 0.06, trim, 0, -0.9, 0);
    disc(pad, r - 0.24, 1.39, 0.32, green, 0, 1.36, 0);
    const rim = disc(pad, r - 0.19, 0.48, 0.12, trim, 0, 2.06, 0);
    disc(pad, r - 1, 0.5, 0.18, deep, 0, 2.46, 0);
    disc(pad, r - 1.13, 0.47, 0.17, satin(0x193832, 0.81), 0, 2.87, 0);
    return { pad, rim, stand: group(pad, 0, 3.105, 0) };
  }
  return {
    shaft,
    axle,
    knob,
    mount,
    cams,
    group,
    disc,
    box,
    gold,
    dark,
    trim,
    smoothBevel,
  };
}
