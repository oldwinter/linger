import * as T from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { Batch, disposeTree, plane, surface, texture } from "./geometry";
import {
  gardenTree,
  strings,
  themes,
  type Theme,
  type Palette,
} from "./environment";
import { rise, type Plan, type Suite, type State, type Slot } from "./plan";
import { applyScreenChannelUv, channelForState, Screens } from "./screens";
import { Cabinet } from "./pocket/scene/cabinet";

const ivory = "#fff1d9",
  ink = "#243247",
  warm = "#ffe1a1";
export const statusColor = (s: State) =>
  s === "needs_you"
    ? "#ffac38"
    : s === "error"
      ? "#ff5c64"
      : s === "working" || s === "conference"
        ? "#49edbc"
        : ivory;
export const elevation = (floor: number) => (floor - 1) * rise;
export function label(text: string, accent: string) {
  return texture(768, 100, (c) => {
    c.fillStyle = "#172942";
    c.fillRect(0, 0, 768, 100);
    c.fillStyle = accent;
    c.fillRect(0, 95, 768, 5);
    c.beginPath();
    c.arc(44, 49, 13, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = "#fff5dc";
    c.font = "bold 55px system-ui";
    c.textBaseline = "middle";
    c.fillText(Array.from(text).slice(0, 29).join(""), 84, 48, 655);
  });
}
function plant(b: Batch, x: number, z: number, p: Palette, y = 0, s = 1) {
  b.tube(x, y + 0.29 * s, z, 0.36 * s, 0.58 * s, ivory, "matte", 0.28 * s);
  b.tube(x, y + 0.59 * s, z, 0.33 * s, 0.03, "#674739");
  for (let i = 0; i < 8; i++) {
    const dx = Math.sin(2.4 * i) * s,
      dz = Math.cos(2.4 * i) * s;
    const h = y + s * (0.78 + i * 0.103);
    b.rod(
      [x, y + 0.55 * s, z],
      [x + dx * 0.37, h, z + dz * 0.37],
      0.025 * s,
      p.green,
    );
    b.ball(
      x + dx * 0.37,
      h,
      z + dz * 0.37,
      0.19 * s,
      0.34 * s,
      0.19 * s,
      i % 2 ? p.green : "#85b75b",
    );
  }
}
function pendant(b: Batch, x: number, z: number, p: Palette, h = 3.25) {
  b.tube(x, (h + rise) / 2, z, 0.021, rise - h, ink);
  b.tube(x, h, z, 0.12, 0.34, p.metal, "brass", 0.54);
  b.tube(x, h - 0.17, z, 0.47, 0.04, warm, "light");
  b.ball(x, h - 0.19, z, 0.14, 0.15, 0.14, "#fff4c7", "light");
  b.glow(x, h - 1, z, 2.2);
}
function sofa(b: Batch, x: number, z: number, p: Palette) {
  b.box(x, 0.45, z, 3.8, 0.74, 1.4, p.cloth, 0.22);
  b.box(x, 1, z - 0.56, 3.76, 1, 0.38, p.cloth, 0.17);
  for (const dx of [-1.66, 1.66])
    b.box(x + dx, 0.88, z, 0.48, 0.67, 1.45, p.cloth, 0.2);
  for (const dx of [-0.78, 0.78]) {
    b.box(x + dx, 0.81, z + 0.09, 1.45, 0.28, 1.05, p.cloth, 0.13);
    b.box(
      x + dx * 1.4,
      1.16,
      z - 0.21,
      0.56,
      0.59,
      0.22,
      dx < 0 ? "#ffc474" : ivory,
      0.1,
      "matte",
      dx * 0.22,
    );
  }
}
export interface DeskChairHandle {
  readonly position: T.Vector3;
  readonly rotation: { y: number };
  sync: () => void;
}

export interface DeskEntry {
  readonly cup: T.Group;
  readonly chair: DeskChairHandle;
  readonly setLamp: (color: string, scale: number) => void;
  readonly setChannel: (channel: number) => void;
  index: number;
}

function buildMergedBatchGeometry(paint: (b: Batch) => void): T.BufferGeometry {
  const temp = new T.Group();
  const batch = new Batch(temp);
  paint(batch);
  batch.finish();
  const geos: T.BufferGeometry[] = [];
  temp.traverse((node) => {
    if (node instanceof T.Mesh && node.geometry) {
      geos.push(node.geometry);
    }
  });
  const merged = geos.length === 1 ? geos[0]! : mergeGeometries(geos);
  if (geos.length > 1) {
    for (const g of geos) g.dispose();
  }
  temp.traverse((node) => {
    if (node instanceof T.Mesh) {
      const mats = Array.isArray(node.material)
        ? node.material
        : [node.material];
      for (const m of mats) m.dispose();
    }
  });
  return merged;
}

function buildChairGeometry(p: Palette): T.BufferGeometry {
  return buildMergedBatchGeometry((b) => {
    b.tube(0, 0.38, 0, 0.11, 0.62, ink);
    for (let i = 0; i < 5; i++)
      b.rod(
        [0, 0.19, 0],
        [0.54 * Math.cos(i * 1.257), 0.1, 0.54 * Math.sin(i * 1.257)],
        0.053,
        ink,
      );
    b.box(0, 0.68, 0, 1.19, 0.24, 1.08, p.cloth, 0.11);
    b.box(0, 1.08, -0.49, 1.23, 1.18, 0.22, p.cloth, 0.1);
  });
}

function buildCupGeometry(): T.BufferGeometry {
  return buildMergedBatchGeometry((b) => {
    b.tube(-0.53, 1.18, 0.82, 0.107, 0.22, ivory);
    b.tube(-0.53, 1.3, 0.82, 0.088, 0.015, "#704333");
  });
}

function deskFurniture(b: Batch, s: Slot, p: Palette) {
  const { x, z } = s;
  const color = s.lead ? p.metal : p.oak;
  b.box(x, 1, z + 0.86, 2.32, 0.14, 0.86, color, 0.068);
  for (const a of [-1, 1])
    b.box(x + a * 0.99, 0.49, z + 0.86, 0.1, 0.98, 0.65, p.trim, 0.028);
  b.box(x, 1.09, z + 0.63, 0.83, 0.05, 0.28, ink, 0.023);
  for (let i = 0; i < 9; i++)
    b.box(x - 0.34 + i * 0.084, 1.125, z + 0.63, 0.058, 0.015, 0.19, "#afbfda");
  const mx = x + 0.87,
    mz = z + 0.94;
  b.box(mx, 1.22, mz, 0.09, 0.31, 0.08, p.trim);
  b.box(mx, 1.48, mz, 0.84, 0.57, 0.1, ink, 0.048, "matte", -0.31);
  b.tube(x - 0.91, 1.15, z + 0.93, 0.14, 0.15, p.trim);
  b.rod(
    [x - 0.91, 1.14, z + 0.93],
    [x - 1.04, 1.64, z + 0.97],
    0.034,
    p.metal,
    "brass",
  );
  b.rod(
    [x - 1.04, 1.64, z + 0.97],
    [x - 0.82, 1.83, z + 0.97],
    0.034,
    p.metal,
    "brass",
  );
  b.tube(x - 0.82, 1.78, z + 0.97, 0.09, 0.22, p.metal, "brass", 0.22);
  b.glow(x - 0.8, 1.35, z + 0.94, 1.32);
}
function meeting(b: Batch, s: Suite, d: number, p: Palette, war: boolean) {
  const { x, width: w } = s,
    z = d - 1.85;
  const rug = (b.maps.rug ??= surface("rug", p.cloth));
  plane(b.parent, x, 0.023, z, w * 0.56, 2.79, rug, true);
  if (war) {
    b.box(x, 0.83, z, w * 0.47, 0.18, 1.09, p.oak, 0.089);
    b.box(x, 0.73, z, w * 0.46, 0.04, 1.02, warm, 0, "light");
    for (const a of [-1, 1]) {
      b.box(x + a * w * 0.18, 0.39, z, 0.15, 0.77, 0.84, p.trim);
      pendant(b, x + a * w * 0.13, z, p, 3.66);
      for (let i = -1; i <= 1; i++) {
        const xx = x + i * w * 0.15;
        b.box(xx, 0.49, z + a * 0.99, 0.79, 0.74, 0.6, p.cloth, 0.11);
        b.box(xx, 0.94, z + a * 0.27, 0.61, 0.04, 0.36, ink);
        b.box(xx, 1.13, z + a * 0.12, 0.61, 0.39, 0.03, "#82ced6");
      }
    }
  } else {
    b.tube(x, 0.39, z, 0.15, 0.78, p.metal, "brass");
    b.tube(x, 0.8, z, 0.91, 0.14, p.oak);
    for (const a of [-1, 1]) {
      b.tube(x + a * 1.26, 0.37, z, 0.38, 0.72, p.cloth);
      b.tube(x + a * 1.26, 0.74, z, 0.4, 0.12, ivory);
    }
    plant(b, x, z, p, 0.86, 0.4);
    pendant(b, x - 1.75, z, p, 3.67);
  }
}
function suite(b: Batch, s: Suite, d: number, p: Palette, first: boolean) {
  const { x, width: w } = s;
  const war = s.slots.length >= 5;
  const left = x - w / 2,
    right = x + w / 2;
  // Each suite owns its right mullions. The floor already encloses both outer edges.
  if (!first)
    b.box(left, 2.07, -0.38, 0.06, 4.14, d * 2 - 0.76, "#9be2fc", 0, "glass");
  for (const z of [-d + 0.15, 0, d - 0.8]) {
    if (first) b.box(left, 2.17, z, 0.12, 4.35, 0.13, p.metal, 0, "brass");
    b.box(right, 2.17, z, 0.12, 4.35, 0.13, p.metal, 0, "brass");
  }
  b.box(x, 4.26, d - 0.77, w, 0.11, 0.11, p.metal, 0, "brass");
  b.box(x, 4.12, -d + 0.21, w, 0.072, 0.08, warm, 0, "light");
  for (const side of [-1, 1]) {
    const xx = x + side * w * 0.405;
    b.box(xx, 1.49, d - 0.79, w * 0.18, 3, 0.035, "#bceeff", 0, "glass");
    b.box(
      x + side * w * 0.315,
      1.51,
      d - 0.79,
      0.06,
      3,
      0.06,
      p.metal,
      0,
      "brass",
    );
    plant(b, x + side * (w / 2 - 0.87), d - 1.67, p, 0, 0.95);
    for (let j = 0; j < 5; j++)
      b.box(
        x + side * (w / 2 - 0.25 - j * 0.2),
        2.28,
        -d + 0.21,
        0.107,
        4.4,
        0.15,
        p.oak,
      );
  }
  const art = war
    ? (b.maps.board ??= texture(512, 256, (c) => {
        c.fillStyle = "#fffced";
        c.fillRect(0, 0, 512, 256);
        for (let i = 0; i < 15; i++) {
          c.fillStyle = ["#f1ab56", "#6baebe", "#b4c95c"][i % 3]!;
          c.fillRect(42 + (i % 5) * 88, 25 + Math.floor(i / 5) * 74, 64, 54);
        }
      }))
    : (b.maps.art ??= surface("art", "#eab07f"));
  b.box(x, 2.69, -d + 0.21, 3.7, 1.99, 0.1, p.trim, 0.04);
  plane(b.parent, x, 2.69, -d + 0.27, 3.55, 1.83, art);
  meeting(b, s, d, p, war);
  const plaque = plane(
    b.parent,
    x,
    4.34,
    d + 0.36,
    Math.min(5.43, w * 0.67),
    0.66,
    label(s.title, statusColor(s.state)),
    false,
    true,
  );
  plaque.name = s.id;
  plaque.userData.signature = s.title + ":" + s.state;
  return plaque;
}
function commons(b: Batch, w: number, d: number, p: Palette, screens: Screens) {
  const z = -d + 1.28;
  for (let i = 0; i < 3; i++)
    b.box(-w * 0.56, 1.35 + i * 0.84, z - 0.75, w * 0.79, 0.1, 0.5, p.oak);
  for (let i = 0; i < 21; i++) {
    const x = -w * 0.9 + (i % 7) * w * 0.107;
    b.tube(
      x,
      1.61 + Math.floor(i / 7) * 0.84,
      z - 0.74,
      0.14,
      0.43,
      [p.cloth, p.metal, ivory, "#b4543b"][i % 4]!,
    );
  }
  b.box(-w * 0.55, 0.6, z + 1, w * 0.79, 1.2, 1.11, p.cloth, 0.1);
  b.box(-w * 0.55, 1.26, z + 1, w * 0.82, 0.14, 1.22, p.oak, 0.06);
  for (let i = 0; i < 27; i++)
    b.box(-w * 0.93 + i * w * 0.029, 0.62, z + 1.57, 0.08, 1.1, 0.055, p.oak);
  b.box(-w * 0.64, 1.71, z + 0.91, 1.52, 0.77, 0.75, "#be5038", 0.12);
  b.box(-w * 0.64, 1.59, z + 1.29, 1.36, 0.44, 0.1, ink);
  for (let i = 0; i < 3; i++) {
    const x = -w * 0.84 + i * w * 0.29;
    pendant(b, x, z + 1, p);
    b.tube(x, 0.46, z + 2.5, 0.08, 0.88, p.trim);
    b.tube(x, 0.92, z + 2.5, 0.39, 0.16, p.cloth);
    b.tube(x, 1.48, z + 0.94, 0.12, 0.3, ivory);
  }
  for (const dx of [0.28, 0.61]) {
    const x = w * dx;
    b.box(x, 1.36, z, 1.73, 2.72, 1.35, dx > 0.5 ? "#dd534f" : "#374f92", 0.13);
    b.box(x, 1.99, z + 0.67, 1.55, 1.36, 0.08, ink);
    screens.add(b.parent, x, 1.99, z + 0.72, 1.39, 1.14, 11);
    b.box(x, 1.2, z + 0.89, 1.69, 0.24, 0.58, p.metal, 0.07);
    b.ball(x - 0.44, 1.43, z + 0.9, 0.12, 0.15, 0.12, "#d73526");
    b.box(x, 2.88, z, 1.79, 0.36, 1.46, warm, 0.08, "light");
  }
  sofa(b, 0, d - 2.48, p);
  b.box(w * 0.62, 0.62, d - 1.26, 3.49, 1.23, 1.3, p.cloth, 0.12);
  b.box(w * 0.62, 1.29, d - 1.26, 3.65, 0.14, 1.39, ivory, 0.06);
  plant(b, w * 0.72, d - 1.32, p, 1.36, 0.67);
  for (const side of [-1, 1]) {
    b.box(
      side * 2.4,
      1.72,
      d - 0.12,
      1.9,
      3.43,
      0.07,
      "#b1ddff",
      0,
      "glass",
      side * 0.59,
    );
    b.box(side * 1.64, 1.52, d + 0.41, 0.065, 0.77, 0.07, p.metal, 0, "brass");
  }
}
function terrace(b: Batch, w: number, d: number, p: Palette) {
  for (const x of [-w + 0.54, w - 0.54]) {
    b.box(x, 0.61, 0, 0.08, 1.22, 2 * d, "#bde9fe", 0, "glass");
    b.box(x, 1.24, 0, 0.09, 0.09, 2 * d, p.metal);
    for (let i = 0; i < 4; i++)
      gardenTree(
        b,
        x - Math.sign(x) * 0.88,
        -d + 1.1 + (i * (2 * d - 2.2)) / 3,
        2.14 + (i % 2) * 0.8,
        p,
      );
  }
  for (const x of [-3.43, 3.43])
    for (const z of [-2.69, 1.24]) b.box(x, 1.57, z, 0.19, 3.14, 0.19, p.oak);
  for (let i = 0; i < 13; i++)
    b.box(-3.64 + i * 0.61, 3.19, -0.67, 0.29, 0.19, 4.6, p.oak);
  strings(b, -3.43, 3.43, 1.24, 3.08);
  sofa(b, 0, -1.65, p);
  b.tube(0, 0.47, 0.22, 1.08, 0.7, p.oak);
  for (let i = 0; i < 14; i++)
    plant(b, -w + 1.2 + (i * (w * 2 - 2.4)) / 13, -d + 0.52, p, 0, 0.72);
}
function vault(b: Batch, w: number, p: Palette, simple: boolean) {
  const lampGeo = new T.BoxGeometry(simple ? 0.4 : 0.17, 2.73, 0.06);
  const lampMat = new T.MeshBasicMaterial({ toneMapped: false });
  const lampMesh = new T.InstancedMesh(lampGeo, lampMat, 10);
  const dummy = new T.Object3D();
  for (let i = 0; i < 10; i++) {
    const x = ((i - 4.5) * (w * 2 - 2)) / 10;
    b.box(x, 1.64, -0.3, 1.2, 3.28, 1.25, p.trim, 0.1);
    b.box(x, 1.64, 0.38, 1.12, 3.18, 0.05, "#9ddaff", 0, "glass");
    dummy.position.set(x - 0.29, 1.68, 0.43);
    dummy.updateMatrix();
    lampMesh.setMatrixAt(i, dummy.matrix);
    for (let k = 0; k < 9; k++)
      b.box(
        x + 0.16,
        0.38 + k * 0.318,
        0.43,
        0.53,
        0.08,
        0.07,
        i % 3 ? "#62bffc" : warm,
        0,
        "light",
      );
    if (i % 2) b.glow(x, 1, 0.8, 1.74);
  }
  lampMesh.instanceMatrix.needsUpdate = true;
  b.parent.add(lampMesh);
  const lamps = [lampMesh];
  // Precision rack-aligned compute telemetry console grounded along the server
  // aisle, replacing the former floating oversized ring.
  b.box(0, 0.52, 0.78, 1.48, 1.04, 0.24, p.trim, 0.05);
  b.box(0, 0.58, 0.905, 1.24, 0.68, 0.02, ink, 0.015);
  b.box(0, 0.14, 0.89, 1.24, 0.06, 0.04, p.metal, 0, "brass");
  for (let i = 0; i < 6; i++) {
    b.box(
      -0.42 + i * 0.168,
      0.32,
      0.92,
      0.11,
      0.045,
      0.02,
      i % 2 === 0 ? "#52ffdd" : "#62bffc",
      0,
      "light",
    );
  }
  const dial = new T.Mesh(
    new T.TorusGeometry(0.2, 0.022, 8, 36),
    new T.MeshBasicMaterial({ color: "#52ffdd", toneMapped: false }),
  );
  dial.position.set(0, 0.64, 0.93);
  b.parent.add(dial);
  const hand = new T.Mesh(
    new T.BoxGeometry(0.024, 0.16, 0.018).translate(0, 0.08, 0),
    new T.MeshBasicMaterial({ color: ivory, toneMapped: false }),
  );
  dial.add(hand);
  return { lamps, dial };
}

export function buildTower(
  parent: T.Group,
  plan: Plan,
  theme: Theme,
  simple: boolean,
  screens: Screens,
  invalidate: () => void = () => {},
) {
  const p = themes[theme],
    w = plan.width / 2,
    d = plan.depth / 2;
  const floors: T.Group[] = [],
    signs = new Map<string, ReturnType<typeof suite>>(),
    desks = new Map<string, DeskEntry>();
  const floorDeskLayers = new Map<
    number,
    {
      layer: T.Group;
      signature: string;
      entries: DeskEntry[];
      backMonitors?: T.Mesh;
      syncCups: () => void;
    }
  >();
  let backScreensVisible = false;
  let energy: ReturnType<typeof vault> | undefined;
  const maps = {};
  const oak = surface("oak", p.oak);
  oak.wrapS = oak.wrapT = T.RepeatWrapping;
  oak.repeat.set(w / 4, d / 3);
  const wall = surface(
    theme === "loft" || theme === "midnight" ? "brick" : "plaster",
    p.wall,
  );
  wall.wrapS = T.RepeatWrapping;
  wall.repeat.x = w / 4;
  for (let floor = 0; floor <= plan.roof; floor++) {
    const group = new T.Group();
    parent.add(group);
    group.position.y = elevation(floor);
    floors.push(group);
    const b = new Batch(group, maps);
    b.box(0, -0.18, 0, w * 2 + 0.49, 0.35, d * 2 + 0.53, p.trim, 0.1);
    b.box(0, -0.075, d + 0.265, w * 2 + 0.24, 0.064, 0.04, p.metal, 0, "light");
    plane(group, 0, 0.01, 0, w * 2, 2 * d, oak, true);
    if (floor === plan.roof) terrace(b, w, d, p);
    else {
      b.box(0, 2.23, -d, w * 2, 0.01 + rise, 0.19, p.trim);
      plane(group, 0, 2.17, -d + 0.108, w * 2, 4.38, wall);
      for (const side of [-1, 1]) {
        b.box(side * w, 2.18, 0, 0.08, 4.35, d * 2, "#a4daff", 0, "glass");
        for (const z of [-d, d])
          b.box(side * w, 2.17, z, 0.21, 4.38, 0.21, p.trim);
      }
      b.box(w + 1.27, -0.19, 0, 2.37, 0.4, 2.85, p.trim, 0.07);
      b.box(w + 1.27, 2.12, 0, 2.3, 4.33, 2.73, "#83d4ff", 0, "glass");
      for (const x of [w + 0.18, w + 2.38])
        for (const z of [-1.32, 1.32])
          b.box(
            x,
            2.18,
            z,
            0.083,
            4.46,
            0.08,
            z > 0 ? "#abe6ff" : p.trim,
            0,
            z > 0 ? "light" : "matte",
          );
      if (floor === 0) energy = vault(b, w, p, simple);
      if (floor === 1) commons(b, w, d, p, screens);
      const floorSuites = plan.suites.filter((s) => s.floor === floor);
      for (const [index, room] of floorSuites.entries()) {
        signs.set(room.id, suite(b, room, d, p, index === 0));
      }
      if (floor >= 2) {
        const layer = new T.Group();
        group.add(layer);
        floorDeskLayers.set(floor, {
          layer,
          signature: "",
          entries: [],
          syncCups: () => {},
        });
      }
    }
    b.finish();
  }
  function syncDesks(nextPlan: Plan): boolean {
    let geometryChanged = false;
    let deskIndex = 0;
    const nextDesks = new Map<string, DeskEntry>();
    const scratchDummy = new T.Object3D();
    const scratchColor = new T.Color();
    for (const [floor, state] of floorDeskLayers) {
      const floorSlots: Slot[] = [];
      for (const s of nextPlan.suites) {
        if (s.floor === floor) floorSlots.push(...s.slots);
      }
      const sig = JSON.stringify(
        floorSlots.map((s) => [
          Math.round(s.x * 100),
          Math.round(s.z * 100),
          s.lead ? 1 : 0,
        ]),
      );
      if (
        sig === state.signature &&
        state.entries.length === floorSlots.length
      ) {
        floorSlots.forEach((slot, i) => {
          const entry = state.entries[i]!;
          entry.index = deskIndex++;
          nextDesks.set(slot.key, entry);
        });
        continue;
      }
      geometryChanged = true;
      for (const child of [...state.layer.children]) {
        disposeTree(child);
      }
      state.backMonitors = undefined;
      state.syncCups = () => {};

      const count = floorSlots.length;
      if (count === 0) {
        state.entries = [];
        state.signature = sig;
        continue;
      }

      // Keep desk-layer glow textures local to this layer so rebuilding one
      // floor's desks never disposes shared textures used by other floors.
      const deskBatch = new Batch(state.layer);
      const lampMesh = new T.InstancedMesh(
        new T.SphereGeometry(0.139, 12, 9),
        new T.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }),
        count,
      );
      const chairMesh = new T.InstancedMesh(
        buildChairGeometry(p),
        new T.MeshStandardMaterial({
          vertexColors: true,
          roughness: 0.62,
          metalness: 0.14,
        }),
        count,
      );
      chairMesh.castShadow = true;
      chairMesh.receiveShadow = true;
      const cupMesh = new T.InstancedMesh(
        buildCupGeometry(),
        new T.MeshLambertMaterial({ vertexColors: true }),
        count,
      );
      cupMesh.castShadow = true;
      cupMesh.receiveShadow = true;

      const frontGeos: T.BufferGeometry[] = [];
      const backGeos: T.BufferGeometry[] = [];
      const cupAnchors: {
        cup: T.Group;
        x: number;
        z: number;
        lastVis: boolean;
      }[] = [];
      const slotDeskIndices: number[] = [];

      for (let i = 0; i < count; i++) {
        const slot = floorSlots[i]!;
        const dIndex = deskIndex++;
        slotDeskIndices.push(dIndex);
        deskFurniture(deskBatch, slot, p);

        const initialChannel = channelForState(slot.state, dIndex);
        const mx = slot.x + 0.87,
          mz = slot.z + 0.94;
        const fg = new T.PlaneGeometry(0.76, 0.49);
        fg.rotateY(-0.31);
        fg.translate(mx - 0.023, 1.48, mz + 0.059);
        applyScreenChannelUv(fg.getAttribute("uv"), 0, initialChannel);
        frontGeos.push(fg);

        const bg = new T.PlaneGeometry(0.76, 0.49);
        bg.rotateY(Math.PI - 0.31);
        bg.translate(mx + 0.023, 1.48, mz - 0.059);
        applyScreenChannelUv(bg.getAttribute("uv"), 0, initialChannel);
        backGeos.push(bg);

        scratchDummy.position.set(slot.x - 0.82, 1.66, slot.z + 0.97);
        scratchDummy.rotation.set(0, 0, 0);
        scratchDummy.scale.setScalar(1);
        scratchDummy.updateMatrix();
        lampMesh.setMatrixAt(i, scratchDummy.matrix);
        lampMesh.setColorAt(i, scratchColor.set(statusColor(slot.state)));

        scratchDummy.position.set(slot.x, 0, slot.z);
        scratchDummy.rotation.set(0, 0, 0);
        scratchDummy.scale.setScalar(1);
        scratchDummy.updateMatrix();
        chairMesh.setMatrixAt(i, scratchDummy.matrix);
        cupMesh.setMatrixAt(i, scratchDummy.matrix);

        const cup = new T.Group();
        cup.position.set(slot.x, 0, slot.z);
        state.layer.add(cup);
        cupAnchors.push({ cup, x: slot.x, z: slot.z, lastVis: true });
      }
      lampMesh.instanceMatrix.needsUpdate = true;
      if (lampMesh.instanceColor) lampMesh.instanceColor.needsUpdate = true;
      chairMesh.instanceMatrix.needsUpdate = true;
      cupMesh.instanceMatrix.needsUpdate = true;
      state.layer.add(lampMesh, chairMesh, cupMesh);

      const frontGeo =
        frontGeos.length === 1 ? frontGeos[0]! : mergeGeometries(frontGeos);
      const backGeo =
        backGeos.length === 1 ? backGeos[0]! : mergeGeometries(backGeos);
      if (frontGeos.length > 1) for (const g of frontGeos) g.dispose();
      if (backGeos.length > 1) for (const g of backGeos) g.dispose();
      const monitorMat = new T.MeshBasicMaterial({
        map: screens.atlas,
        side: T.DoubleSide,
        toneMapped: false,
      });
      const frontMonitors = new T.Mesh(frontGeo, monitorMat);
      frontMonitors.receiveShadow = true;
      const backMonitors = new T.Mesh(backGeo, monitorMat.clone());
      backMonitors.receiveShadow = true;
      backMonitors.visible = backScreensVisible;
      state.layer.add(frontMonitors, backMonitors);
      state.backMonitors = backMonitors;

      const frontUv = frontGeo.getAttribute("uv");
      const backUv = backGeo.getAttribute("uv");
      const entries: DeskEntry[] = [];

      for (let i = 0; i < count; i++) {
        const slot = floorSlots[i]!;
        const anchor = cupAnchors[i]!;
        const chairPos = new T.Vector3(slot.x, 0, slot.z);
        const chairRot = { y: 0 };
        let lastChairX = slot.x;
        let lastChairY = 0;
        let lastLampColor = statusColor(slot.state);
        let lastLampScale = 1;
        let lastChannel = channelForState(slot.state, slotDeskIndices[i]!);

        const entry: DeskEntry = {
          cup: anchor.cup,
          chair: {
            position: chairPos,
            rotation: chairRot,
            sync() {
              if (
                Math.abs(chairPos.x - lastChairX) < 0.0005 &&
                Math.abs(chairRot.y - lastChairY) < 0.0005
              ) {
                return;
              }
              lastChairX = chairPos.x;
              lastChairY = chairRot.y;
              scratchDummy.position.set(chairPos.x, 0, chairPos.z);
              scratchDummy.rotation.set(0, chairRot.y, 0);
              scratchDummy.scale.setScalar(1);
              scratchDummy.updateMatrix();
              chairMesh.setMatrixAt(i, scratchDummy.matrix);
              chairMesh.instanceMatrix.needsUpdate = true;
            },
          },
          setLamp(color: string, scale: number) {
            if (color !== lastLampColor) {
              lastLampColor = color;
              lampMesh.setColorAt(i, scratchColor.set(color));
              if (lampMesh.instanceColor)
                lampMesh.instanceColor.needsUpdate = true;
            }
            if (Math.abs(scale - lastLampScale) > 0.002) {
              lastLampScale = scale;
              scratchDummy.position.set(slot.x - 0.82, 1.66, slot.z + 0.97);
              scratchDummy.rotation.set(0, 0, 0);
              scratchDummy.scale.setScalar(scale);
              scratchDummy.updateMatrix();
              lampMesh.setMatrixAt(i, scratchDummy.matrix);
              lampMesh.instanceMatrix.needsUpdate = true;
            }
          },
          setChannel(channel: number) {
            if (channel === lastChannel) return;
            lastChannel = channel;
            applyScreenChannelUv(frontUv, i * 4, channel);
            applyScreenChannelUv(backUv, i * 4, channel);
          },
          index: slotDeskIndices[i]!,
        };
        entries.push(entry);
        nextDesks.set(slot.key, entry);
      }

      state.syncCups = () => {
        let dirty = false;
        for (let i = 0; i < cupAnchors.length; i++) {
          const a = cupAnchors[i]!;
          if (a.cup.visible === a.lastVis) continue;
          a.lastVis = a.cup.visible;
          scratchDummy.position.set(a.x, 0, a.z);
          scratchDummy.rotation.set(0, 0, 0);
          scratchDummy.scale.setScalar(a.lastVis ? 1 : 0);
          scratchDummy.updateMatrix();
          cupMesh.setMatrixAt(i, scratchDummy.matrix);
          dirty = true;
        }
        if (dirty) cupMesh.instanceMatrix.needsUpdate = true;
      };

      deskBatch.finish();
      state.entries = entries;
      state.signature = sig;
    }
    desks.clear();
    for (const [key, entry] of nextDesks) desks.set(key, entry);
    return geometryChanged;
  }
  function setBackScreensVisible(visible: boolean) {
    if (visible === backScreensVisible) return;
    backScreensVisible = visible;
    for (const state of floorDeskLayers.values()) {
      if (state.backMonitors) state.backMonitors.visible = visible;
    }
  }
  function syncCups() {
    for (const state of floorDeskLayers.values()) {
      state.syncCups();
    }
  }
  syncDesks(plan);
  const lift = new T.Group();
  parent.add(lift);
  lift.position.x = w + 1.27;
  const cabin = new Batch(lift);
  cabin.box(0, 0.04, 0, 2.22, 0.12, 2.54, warm, 0, "light");
  cabin.box(0, 2.97, 0, 2.22, 0.12, 2.54, warm, 0, "light");
  cabin.box(0, 1.5, 0, 2.15, 2.9, 2.5, "#90e9ff", 0, "glass");
  cabin.finish();
  const cabinet = new Cabinet(floors[1]!, w, d, p, invalidate);
  // Each floor batch emits a single transparent glass mesh. Keep it out of
  // the close-up sightline, especially the angled doors in the cafe.
  const glazing = floors.flatMap((f) =>
    f.children.filter(
      (o) =>
        o instanceof T.Mesh &&
        o.material instanceof T.MeshStandardMaterial &&
        o.material.transparent,
    ),
  );
  return {
    floors,
    signs,
    desks,
    syncDesks,
    setBackScreensVisible,
    syncCups,
    lift,
    energy,
    cabinet,
    glazing,
  };
}
