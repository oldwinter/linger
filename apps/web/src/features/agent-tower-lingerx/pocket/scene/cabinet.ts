import * as T from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import type { Palette } from "../../environment";
import { Batch, plane, randomSeries, texture } from "../../geometry";
import { contactShadows, Mount, releaseMaps } from "./display";

const cover = import.meta.glob<string>("../album/cover*.webp", {
  eager: true,
  import: "default",
  query: "?url",
})["../album/cover.webp"];
const gold = "#e2ae63",
  brass = "#bb8746",
  cream = "#ffefd0",
  ink = "#171b25",
  jade = "#124b43",
  felt = "#113732";

function jacket(root: T.Group) {
  const sleeve = new T.Group();
  root.add(sleeve);
  sleeve.position.set(-0.99, 0.002, -0.531);
  sleeve.rotation.set(-0.161, 0.048, 0, "YXZ");
  const b = new Batch(sleeve);
  b.box(0, 0.409, 0, 0.818, 0.818, 0.016, "#14494a", 0.005);
  b.box(-0.405, 0.409, 0, 0.015, 0.816, 0.022, "#286062", 0.004);
  for (const [w, h, y] of [
    [0.784, 0.784, 0.409],
    [0.766, 0.482, 0.481],
  ] as const) {
    for (const s of [-1, 1]) {
      b.box(0, y + (s * h) / 2, 0.0087, w, 0.003, 0.001, gold, 0, "brass");
      b.box((s * w) / 2, y, 0.0087, 0.003, h, 0.001, gold, 0, "brass");
    }
  }
  for (const s of [-1, 1]) {
    b.box(s * 0.124, 0.754, 0.0087, 0.162, 0.003, 0.001, gold, 0, "brass");
    b.ball(s * 0.028, 0.754, 0.009, 0.004, 0.004, 0.002, gold, "brass");
  }
  b.ball(0, 0.754, 0.009, 0.009, 0.009, 0.002, gold, "brass");
  b.finish();
  return sleeve;
}

function turntable(root: T.Group, p: Palette) {
  const deck = new T.Group();
  deck.position.set(-0.795, 0, 0);
  root.add(deck);
  const b = new Batch(deck);
  b.box(0, 0.085, 0, 1.57, 0.17, 0.96, p.trim, 0.07);
  b.tube(0, 0.237, 0, 0.13, 0.019, "#ff9145");
  b.tube(0, 0.251, 0, 0.037, 0.01, ink);
  b.tube(0, 0.269, 0, 0.014, 0.034, gold, "brass");
  // Pivot, adjustable counterweight, pickup and stylus.
  for (const [y, r, h, color] of [
    [0.18, 0.109, 0.02, ink],
    [0.194, 0.103, 0.008, gold],
    [0.22, 0.089, 0.045, p.trim],
    [0.25, 0.075, 0.014, brass],
    [0.294, 0.051, 0.075, ink],
    [0.334, 0.07, 0.031, gold],
    [0.353, 0.054, 0.009, ink],
    [0.36, 0.026, 0.005, gold],
  ] as const)
    b.tube(0.56, y, -0.187, r, h, color, "brass");
  b.rod([0.56, 0.3, -0.187], [0.596, 0.3, -0.401], 0.017, brass, "brass");
  b.rod([0.58, 0.3, -0.303], [0.594, 0.3, -0.392], 0.059, ink, "brass");
  b.rod([0.58, 0.3, -0.301], [0.582, 0.3, -0.319], 0.061, gold, "brass");
  const path = new T.CatmullRomCurve3(
    [
      [0.56, 0.3, -0.187],
      [0.54, 0.3, -0.082],
      [0.51, 0.298, 0],
      [0.46, 0.297, 0.06],
      [0.35, 0.287, 0.129],
    ].map((pt) => new T.Vector3().fromArray(pt)),
  );
  const arm = new T.Mesh(
    new T.TubeGeometry(path, 20, 0.015, 10),
    new T.MeshStandardMaterial({
      color: "#eed3a2",
      metalness: 0.78,
      roughness: 0.32,
    }),
  );
  arm.castShadow = true;
  deck.add(arm);
  b.box(0.338, 0.281, 0.14, 0.06, 0.03, 0.109, ink, 0.005, "matte", -0.85);
  b.box(0.338, 0.301, 0.14, 0.066, 0.01, 0.108, gold, 0.003, "brass", -0.85);
  b.box(0.329, 0.258, 0.148, 0.046, 0.016, 0.072, cream, 0.004, "matte", -0.85);
  b.rod([0.33, 0.253, 0.15], [0.309, 0.226, 0.169], 0.004, gold, "brass");
  b.finish();
  const record = new T.Mesh(
    new T.CylinderGeometry(0.44, 0.44, 0.055, 80),
    new T.MeshStandardMaterial({
      color: "#26283a",
      roughness: 0.34,
      metalness: 0.48,
    }),
  );
  record.position.y = 0.1975;
  record.castShadow = record.receiveShadow = true;
  deck.add(record);
  const rim = new T.Mesh(
    new T.TorusGeometry(0.44, 0.0055, 8, 96),
    new T.MeshStandardMaterial({
      color: gold,
      metalness: 0.87,
      roughness: 0.29,
    }),
  );
  rim.rotation.x = Math.PI / 2;
  rim.position.y = 0.182;
  deck.add(rim);
  const grooves = texture(512, 512, (c) => {
    c.fillStyle = "#212337";
    c.fillRect(0, 0, 512, 512);
    for (let i = -32; i <= 32; i++) {
      c.strokeStyle =
        "rgba(147,157,183," + 0.38 * Math.exp((-i * i) / 210) + ")";
      const x = Math.cos(i * 0.009 + 0.91) * 256,
        z = Math.sin(i * 0.009 + 0.91) * 256;
      c.beginPath();
      c.moveTo(256 - x, 256 - z);
      c.lineTo(256 + x, 256 + z);
      c.stroke();
    }
    c.strokeStyle = "#8898bb73";
    c.lineWidth = 1.6;
    for (let r = 83; r < 253; r += 5) {
      c.beginPath();
      c.arc(256, 256, r, 0, Math.PI * 2);
      c.stroke();
    }
  });
  const top = new T.Mesh(
    new T.CircleGeometry(0.439, 80),
    new T.MeshStandardMaterial({
      map: grooves,
      metalness: 0.34,
      roughness: 0.38,
    }),
  );
  top.rotation.x = -Math.PI / 2;
  top.position.y = 0.226;
  top.receiveShadow = true;
  deck.add(top);
  return top;
}

function bezel(box: T.Group) {
  const outline = (w: number, h: number, r: number) => {
    const shape = new T.Shape(),
      x = w / 2 - r,
      y = h / 2 - r;
    shape.absarc(x, -y, r, -Math.PI / 2, 0, false);
    shape.absarc(x, y, r, 0, Math.PI / 2, false);
    shape.absarc(-x, y, r, Math.PI / 2, Math.PI, false);
    shape.absarc(-x, -y, r, Math.PI, Math.PI * 1.5, false);
    shape.closePath();
    return shape;
  };
  const border = (
    w: number,
    h: number,
    r: number,
    t: number,
    color: string,
    z: number,
  ) => {
    const shape = outline(w, h, r);
    shape.holes.push(outline(w - t * 2, h - t * 2, r - t));
    const geo = new T.ExtrudeGeometry(shape, {
      depth: 0.005,
      bevelSize: 0.0016,
      bevelThickness: 0.0016,
      bevelSegments: 2,
      curveSegments: 6,
    });
    const rim = new T.Mesh(
      geo,
      new T.MeshStandardMaterial({ color, roughness: 0.34, metalness: 0.79 }),
    );
    rim.position.set(0, 0.177, z);
    rim.castShadow = rim.receiveShadow = true;
    box.add(rim);
  };
  border(1.092, 0.222, 0.076, 0.009, brass, 0.307);
  border(1.072, 0.202, 0.066, 0.012, "#172923", 0.304);
  border(1.044, 0.174, 0.052, 0.003, gold, 0.301);
}

// The open front is real depth. Each cam sits on the same spindle as the crank.
function mechanism(box: T.Group) {
  bezel(box);
  const frame = new Batch(box);
  for (const x of [-0.54, 0.54])
    for (const z of [-0.215, 0.215]) {
      frame.tube(x, 0.013, z, 0.055, 0.026, ink);
      frame.tube(x, 0.025, z, 0.058, 0.012, brass, "brass");
    }
  const grain = texture(256, 128, (c) => {
    const random = randomSeries(27);
    c.fillStyle = "#873e25";
    c.fillRect(0, 0, 256, 128);
    for (let y = 0; y < 138; y++) {
      c.strokeStyle = random() < 0.5 ? "#401b1547" : "#ffbf8437";
      c.beginPath();
      for (let x = 0; x <= 256; x += 4)
        c.lineTo(x, y - 4 + Math.sin(x / 33 + y * 0.1) * 3 + random());
      c.stroke();
    }
  });
  const walnut = new T.MeshStandardMaterial({
    map: grain,
    roughness: 0.43,
    metalness: 0.09,
  });
  const slab = (
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
  ) => {
    const o = new T.Mesh(new RoundedBoxGeometry(w, h, d, 2, 0.013), walnut);
    o.position.set(x, y, z);
    o.castShadow = o.receiveShadow = true;
    box.add(o);
  };
  frame.box(0, 0.035, 0, 1.28, 0.017, 0.585, gold, 0.008, "brass");
  slab(0, 0.059, 0, 1.32, 0.037, 0.616);
  slab(0, 0.18, -0.113, 1.28, 0.22, 0.36);
  frame.box(0, 0.18, 0.075, 1.18, 0.216, 0.025, "#102927");
  for (const s of [-1, 1]) {
    slab(0.591 * s, 0.183, 0, 0.114, 0.23, 0.606);
    for (const y of [0.122, 0.246]) {
      frame.rod([s * 0.59, y, 0.3], [s * 0.59, y, 0.308], 0.011, gold, "brass");
      frame.box(s * 0.59, y, 0.308, 0.014, 0.002, 0.001, ink);
    }
    frame.box(s * 0.214, 0.157, 0.185, 0.036, 0.175, 0.11, jade, 0.012);
  }
  slab(0, 0.291, 0, 1.31, 0.033, 0.618);
  frame.box(0, 0.315, 0, 1.33, 0.015, 0.63, gold, 0.007, "brass");
  frame.box(0, 0.341, 0, 1.323, 0.04, 0.624, jade, 0.018);
  frame.box(0, 0.361, 0, 1.27, 0.003, 0.57, brass, 0.001, "brass");
  frame.box(0, 0.363, 0, 1.255, 0.003, 0.555, felt, 0.001);
  const spindle = new T.Group();
  spindle.position.set(0, 0.174, 0.205);
  spindle.rotation.z = -Math.PI / 2;
  box.add(spindle);
  const b = new Batch(spindle);
  b.tube(0, 0.05, 0, 0.022, 1.18, gold, "brass");
  for (const x of [-0.385, 0, 0.385]) {
    b.tube(0, x, 0, 0.061, 0.056, "#da974b", "brass");
    for (const s of [-1, 1]) {
      b.tube(0, x + s * 0.031, 0, 0.052, 0.008, gold, "brass");
      b.tube(0, x + s * 0.042, 0, 0.032, 0.009, brass, "brass");
    }
    frame.box(x, 0.25, 0.205, 0.039, 0.055, 0.038, cream, 0.01);
    frame.box(x, 0.27, 0.205, 0.052, 0.023, 0.051, brass, 0.008, "brass");
  }
  for (const s of [-1, 1]) {
    for (let i = 0; i < 6; i++)
      b.tube(0, s * (0.085 + i * 0.014), 0, 0.045, 0.006, gold, "brass");
    b.tube(0, s * 0.217, 0, 0.055, 0.041, jade);
    for (const x of [0.193, 0.241, 0.305, 0.465, 0.499, 0.525])
      b.tube(0, s * x, 0, 0.033, 0.006, gold, "brass");
  }
  b.tube(0, 0.661, 0, 0.061, 0.031, felt);
  b.tube(0, 0.682, 0, 0.047, 0.03, gold, "brass");
  b.tube(0, 0.719, 0, 0.022, 0.057, brass, "brass");
  b.rod([0, 0.72, 0], [-0.058, 0.72, 0.081], 0.016, gold, "brass");
  b.tube(-0.058, 0.756, 0.081, 0.027, 0.083, "#922624", "brass");
  b.tube(-0.058, 0.766, 0.081, 0.033, 0.009, gold, "brass");
  b.ball(-0.058, 0.817, 0.081, 0.052, 0.061, 0.052, "#a91f24", "brass");
  b.finish();
  frame.finish();
}

const trio = [
  ["band_01", -0.4, -0.038, 0.46, 0.42],
  ["beat_12", 0, 0.058, 0.348, 0.18],
  ["note_01", 0.4, -0.042, 0.432, 0.05],
] as const;

// The raised lid separates the players from the cafe counter's stripes.
// Keep this relief outside the raycast group and out of the shadow pass.
function distantRelief(parent: T.Group) {
  const relief = new T.Group();
  parent.add(relief);
  const b = new Batch(relief);
  const lid = (y: number, z: number, w: number, h: number, color: string) =>
    b.box(0.74, y, z, w, h, 0.035, color, 0, "dark");
  lid(0.592, -0.272, 1.345, 0.554, "#53261f");
  lid(0.581, -0.249, 1.276, 0.501, gold);
  lid(0.567, -0.226, 1.225, 0.459, "#381f31");
  for (const [, x] of trio)
    b.rod(
      [0.74 + x, 0.56, -0.206],
      [0.74 + x, 0.56, -0.185],
      0.147,
      "#cb7641",
      "dark",
    );
  b.box(-0.99, 0.426, -0.55, 0.749, 0.722, 0.013, gold, 0, "dark");
  b.box(-0.99, 0.423, -0.538, 0.693, 0.668, 0.013, "#122838", 0, "dark");
  b.rod(
    [-0.99, 0.478, -0.528],
    [-0.99, 0.478, -0.512],
    0.224,
    "#df9442",
    "dark",
  );
  b.rod([-0.99, 0.478, -0.508], [-0.99, 0.478, -0.498], 0.175, ink, "dark");
  b.rod(
    [-0.99, 0.478, -0.496],
    [-0.99, 0.478, -0.484],
    0.071,
    "#ffac53",
    "dark",
  );
  b.box(-0.99, 0.207, -0.512, 0.464, 0.034, 0.024, cream, 0, "dark");
  b.rod([-0.238, 0.287, -0.18], [-0.475, 0.295, 0.182], 0.026, gold, "dark");
  b.box(0.74, 0.18, 0.36, 1.06, 0.084, 0.014, ink, 0, "dark");
  for (const x of [-0.355, 0, 0.355])
    b.box(0.74 + x, 0.18, 0.369, 0.24, 0.064, 0.014, gold, 0, "dark");
  b.finish();
  return relief;
}

function trim(batch: Batch, close = false) {
  const finish = close ? "brass" : "matte";
  for (const s of [-1, 1])
    batch.box(s * 0.222, -0.54, 0.73, 0.214, 0.028, 0.044, gold, 0.013, finish);
  batch.box(0, -0.147, 0.656, 3.24, 0.012, 0.012, brass, 0.005, finish);
}

export class Cabinet {
  readonly root = new T.Group();
  readonly wide = new T.Group();
  private distant = new T.Group();
  private relief = distantRelief(this.root);
  private close = new T.Group();
  readonly sleeve = jacket(this.close);
  readonly box = new T.Group();
  private record?: T.Mesh;
  private photo?: T.Mesh;
  private soloists: { mount: Mount; id: string; small: T.Group }[] = [];
  constructor(
    floor: T.Group,
    w: number,
    d: number,
    private p: Palette,
    private invalidate: () => void,
  ) {
    floor.add(this.root);
    this.root.add(this.wide, this.close);
    this.root.position.set(-w * 0.62, 1.12, d - 1.26);
    const oak = new Batch(this.wide);
    oak.box(0, -0.56, 0, 3.4, 1.12, 1.32, p.oak, 0.09);
    oak.box(0, -0.62, 0.657, 3.16, 0.82, 0.052, p.trim, 0.021);
    for (const s of [-1, 1])
      oak.box(s * 0.788, -0.62, 0.69, 1.543, 0.769, 0.062, p.oak, 0.022);
    oak.finish();
    // At floor scale the sub-pixel trim shares the prop batch, keeping the
    // cabinet at three draws including its non-interactive relief.
    this.wide.add(this.distant);
    const far = new Batch(this.distant);
    trim(far);
    far.box(-0.795, 0.085, 0, 1.57, 0.17, 0.96, p.trim, 0.07);
    far.tube(-0.795, 0.197, 0, 0.44, 0.055, ink);
    far.tube(-0.795, 0.236, 0, 0.13, 0.019, "#ff9145");
    far.box(-0.99, 0.41, -0.57, 0.818, 0.818, 0.03, ink);
    far.box(0.74, 0.18, 0.031, 1.32, 0.34, 0.62, "#87472c", 0.04);
    far.box(0.74, 0.33, 0.031, 1.33, 0.063, 0.64, jade, 0.02);
    far.box(0.74, 0.18, 0.35, 1.1, 0.1, 0.018, gold);
    far.ball(1.54, 0.22, 0.28, 0.08, 0.07, 0.07, "#b82826");
    for (const [, x, z] of trio) {
      far.ball(0.74 + x, 0.48, z, 0.124, 0.12, 0.094, cream);
      far.ball(0.74 + x, 0.64, z, 0.063, 0.118, 0.05, ink);
    }
    far.finish();
    this.close.visible = false;
  }
  private detail() {
    const rail = new Batch(this.close);
    trim(rail, true);
    rail.finish();
    this.record = turntable(this.close, this.p);
    this.box.position.set(0.739, 0, 0.031);
    this.close.add(this.box);
    mechanism(this.box);
    const seats = new Batch(this.box);
    const shade = contactShadows(this.box);
    for (const [id, x, z, height, yaw] of trio) {
      const r = id === "note_01" ? 0.183 : 0.17;
      shade(x, 0.365, z, 0.47, 0.435);
      seats.tube(x, 0.373, z, r, 0.016, ink);
      seats.tube(x, 0.391, z, r - 0.006, 0.028, jade);
      seats.tube(x, 0.407, z, r - 0.009, 0.005, gold, "brass");
      seats.tube(x, 0.414, z, r - 0.013, 0.01, felt);
      shade(x, 0.419, z, 0.31, 0.265);
      for (const side of [-1, 1])
        shade(x + side * 0.051, 0.419, z + 0.061, 0.097, 0.076);
      const small = new T.Group();
      this.box.add(small);
      const mini = new Batch(small);
      mini.ball(x, 0.494, z, 0.117, 0.081, 0.09, cream);
      mini.ball(x, 0.637, z, 0.067, 0.108, 0.04, ink);
      mini.finish();
      const mount = new Mount(
        this.box,
        (model) => {
          model.position.set(x, 0.419, z);
          model.rotation.y = yaw;
          model.scale.setScalar(height / 1.6);
        },
        this.invalidate,
      );
      this.soloists.push({ mount, id, small });
    }
    seats.finish();
    const shadow = contactShadows(this.close);
    shadow(-0.795, 0, 0, 1.96, 1.15);
    shadow(-0.795, 0.17, 0, 1.13, 1.13);
    shadow(0.74, 0, 0.03, 1.71, 0.953);
    for (const x of [-0.54, 0.54])
      for (const z of [-0.215, 0.215])
        shadow(0.739 + x, 0, 0.031 + z, 0.24, 0.21);
  }
  update(close: boolean, spin: number) {
    if (!close && this.close.visible) releaseMaps(this.close);
    if (close && !this.record) this.detail();
    if (this.record) this.record.rotation.z = spin;
    this.close.visible = close;
    this.distant.visible = !close;
    this.relief.visible = !close;
    if (close && cover && !this.photo) {
      const art = new T.TextureLoader().load(cover, () => this.invalidate());
      art.colorSpace = T.SRGBColorSpace;
      art.anisotropy = 4;
      this.photo = plane(
        this.sleeve,
        0,
        0.481,
        0.009,
        0.757,
        0.473,
        art,
        false,
        true,
      );
    }
    for (const { mount, id, small } of this.soloists) {
      mount.show(close ? id : undefined);
      small.visible = !mount.ready;
    }
  }
  dispose() {
    for (const { mount } of this.soloists) mount.show();
  }
}
