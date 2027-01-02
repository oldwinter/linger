import * as T from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

const sharedTextures = new WeakSet<T.Texture>();

export function markSharedTexture<Tex extends T.Texture>(tex: Tex): Tex {
  sharedTextures.add(tex);
  return tex;
}

export function disposeTree(root: T.Object3D, shared = false) {
  const resources = new Set<{ dispose: () => void }>();
  root.traverse((node) => {
    if (node instanceof T.InstancedMesh) resources.add(node);
    if (node instanceof T.SkinnedMesh) resources.add(node.skeleton);
    if (node instanceof T.DirectionalLight) resources.add(node.shadow);
    if (
      shared ||
      !(
        node instanceof T.Mesh ||
        node instanceof T.Line ||
        node instanceof T.Sprite ||
        node instanceof T.Points
      )
    )
      return;
    resources.add(node.geometry);
    for (const mat of Array.isArray(node.material)
      ? node.material
      : [node.material]) {
      resources.add(mat);
      for (const texture of Object.values(mat))
        if (texture instanceof T.Texture && !sharedTextures.has(texture))
          resources.add(texture);
    }
  });
  for (const resource of resources) resource.dispose();
  root.removeFromParent();
}
export function texture(
  w: number,
  h: number,
  paint: (c: CanvasRenderingContext2D) => void,
) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext("2d");
  if (!c) throw Error("Canvas unavailable");
  paint(c);
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 2;
  return map;
}
export function plane(
  parent: T.Object3D,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  map: T.Texture,
  flat = false,
  lit = false,
) {
  const params = { map, side: T.DoubleSide };
  const mesh = new T.Mesh(
    new T.PlaneGeometry(w, h),
    lit
      ? new T.MeshBasicMaterial({ ...params, toneMapped: false })
      : new T.MeshStandardMaterial(params),
  );
  if (flat) mesh.rotation.x = -Math.PI / 2;
  mesh.position.set(x, y, z);
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}
export function randomSeries(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}
const MAX_SURFACE_CACHE = 32;
const surfaceCanvasCache = new Map<string, HTMLCanvasElement>();

export function clearSurfaceCache() {
  surfaceCanvasCache.clear();
}

function paintSurfaceCanvas(
  kind: "oak" | "brick" | "rug" | "windows" | "art" | "plaster",
  base: string,
  night: boolean,
): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 512;
  const c = canvas.getContext("2d");
  if (!c) throw Error("Canvas unavailable");
  const random = randomSeries(103);
  c.fillStyle = base;
  c.fillRect(0, 0, 512, 512);
  if (kind === "windows") {
    for (let y = 4; y < 512; y += 32)
      for (let x = 6; x < 512; x += 32) {
        c.fillStyle =
          random() < (night ? 0.38 : 0.09)
            ? random() > 0.4
              ? "#ffcf87"
              : "#fff0cf"
            : night
              ? "#344364"
              : "#94b5cf";
        c.fillRect(x, y, 20, 20);
      }
  } else if (kind === "art") {
    c.fillStyle = "#f9dfaa";
    c.beginPath();
    c.arc(327, 157, 93, 0, Math.PI * 2);
    c.fill();
    for (let i = 0; i < 4; i++) {
      c.fillStyle = ["#df925c", "#a5504f", "#356571", "#163950"][i]!;
      c.beginPath();
      c.moveTo(0, 512);
      for (let x = 0; x <= 512; x += 8)
        c.lineTo(x, 253 + 68 * i + Math.sin(x / 90 + i * 2) * 56);
      c.lineTo(512, 512);
      c.fill();
    }
  } else if (kind === "rug") {
    for (let r = 0; r < 10; r++) {
      c.strokeStyle = r % 2 ? "#facd90" : "#f8efe3";
      c.lineWidth = 5;
      c.strokeRect(8 + r * 7, 8 + r * 7, 496 - 14 * r, 496 - 14 * r);
    }
    c.translate(256, 256);
    c.rotate(0.785);
    c.fillStyle = "#ffd898";
    c.fillRect(-92, -92, 184, 184);
    c.fillStyle = base;
    c.fillRect(-70, -70, 140, 140);
  } else {
    const brick = kind === "brick";
    if (kind !== "plaster")
      for (let y = 0; y < 512; y += 32)
        for (let x = -(y % 64 ? 52 : 0); x < 512; x += brick ? 104 : 208) {
          c.fillStyle = random() > 0.5 ? "#371e1820" : "#ffffea27";
          c.fillRect(x, y, brick ? 102 : 206, 30);
          c.fillStyle = brick ? "#fae4c572" : "#4a302435";
          c.fillRect(x, y, brick ? 104 : 208, 2);
        }
    for (let i = 0; i < 12500; i++) {
      c.fillStyle = random() > 0.5 ? "#ffffff12" : "#100b1916";
      c.fillRect(
        random() * 512,
        random() * 512,
        kind === "oak" ? random() * 46 : 2,
        1,
      );
    }
  }
  return canvas;
}

export function surface(
  kind: "oak" | "brick" | "rug" | "windows" | "art" | "plaster",
  base: string,
  night = false,
) {
  const key = `${kind}:${base}:${night ? 1 : 0}`;
  let canvas = surfaceCanvasCache.get(key);
  if (canvas) {
    surfaceCanvasCache.delete(key);
    surfaceCanvasCache.set(key, canvas);
  } else {
    canvas = paintSurfaceCanvas(kind, base, night);
    if (surfaceCanvasCache.size >= MAX_SURFACE_CACHE) {
      const oldest = surfaceCanvasCache.keys().next().value;
      if (oldest !== undefined) surfaceCanvasCache.delete(oldest);
    }
    surfaceCanvasCache.set(key, canvas);
  }
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 2;
  return map;
}

export type Finish = "matte" | "brass" | "light" | "glass" | "dark";
interface Part {
  geometry: T.BufferGeometry;
  color: T.Color;
}
export class Batch {
  private parts = new Map<Finish, Part[]>();
  private lights: T.Vector3[] = [];
  private glows: { x: number; y: number; z: number; r: number }[] = [];
  constructor(
    readonly parent: T.Object3D,
    readonly maps: {
      glow?: T.Texture;
      rug?: T.Texture;
      art?: T.Texture;
      board?: T.Texture;
    } = {},
  ) {}
  private piece(
    source: T.BufferGeometry,
    x: number,
    y: number,
    z: number,
    color: string,
    finish: Finish,
    angle: number,
  ) {
    const geometry = source.index ? source.toNonIndexed() : source;
    if (geometry !== source) source.dispose();
    geometry.rotateY(angle);
    geometry.translate(x, y, z);
    const list = this.parts.get(finish) ?? [];
    list.push({ geometry, color: new T.Color(color) });
    this.parts.set(finish, list);
  }
  box(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    color: string,
    r = 0,
    finish: Finish = "matte",
    angle = 0,
  ) {
    this.piece(
      r ? new RoundedBoxGeometry(w, h, d, 1, r) : new T.BoxGeometry(w, h, d),
      x,
      y,
      z,
      color,
      finish,
      angle,
    );
  }
  ball(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    color: string,
    finish: Finish = "matte",
  ) {
    this.piece(
      new T.SphereGeometry(1, 12, 9).scale(w, h, d),
      x,
      y,
      z,
      color,
      finish,
      0,
    );
  }
  tube(
    x: number,
    y: number,
    z: number,
    r: number,
    height: number,
    color: string,
    finish: Finish = "matte",
    bottom = r,
  ) {
    this.piece(
      new T.CylinderGeometry(r, bottom, height, 18),
      x,
      y,
      z,
      color,
      finish,
      0,
    );
  }
  rod(
    a: number[],
    b: number[],
    r: number,
    color: string,
    finish: Finish = "matte",
  ) {
    const start = new T.Vector3().fromArray(a),
      end = new T.Vector3().fromArray(b);
    const mid = start.clone().lerp(end, 0.5);
    const geo = new T.CylinderGeometry(r, r, start.distanceTo(end), 8);
    geo.applyQuaternion(
      new T.Quaternion().setFromUnitVectors(
        new T.Vector3(0, 1, 0),
        end.sub(start).normalize(),
      ),
    );
    this.piece(geo, mid.x, mid.y, mid.z, color, finish, 0);
  }
  glow(x: number, y: number, z: number, r = 2) {
    this.lights.push(new T.Vector3(x, y, z));
    this.glows.push({ x, y, z, r });
  }
  finish() {
    if (this.glows.length) {
      const map = (this.maps.glow ??= texture(96, 96, (c) => {
        const g = c.createRadialGradient(48, 48, 0, 48, 48, 48);
        g.addColorStop(0, "#ffe8ae99");
        g.addColorStop(0.5, "#ffab562a");
        g.addColorStop(1, "#ff994400");
        c.fillStyle = g;
        c.fillRect(0, 0, 96, 96);
      }));
      const count = this.glows.length;
      const haloGeo = new T.PlaneGeometry(1, 1);
      const haloMat = new T.ShaderMaterial({
        uniforms: { glowMap: { value: map } },
        vertexShader: `varying vec2 vUv;
void main() {
  vUv = uv;
  vec4 mvCenter = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  float scale = length(instanceMatrix[0].xyz);
  mvCenter.xy += position.xy * scale;
  gl_Position = projectionMatrix * mvCenter;
}`,
        fragmentShader: `uniform sampler2D glowMap;
varying vec2 vUv;
void main() {
  vec4 tex = texture2D(glowMap, vUv);
  gl_FragColor = vec4(tex.rgb, tex.a * 0.58);
}`,
        blending: T.AdditiveBlending,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      });
      const halos = new T.InstancedMesh(haloGeo, haloMat, count);
      halos.frustumCulled = false;

      const poolGeo = new T.PlaneGeometry(1, 1);
      poolGeo.rotateX(-Math.PI / 2);
      const poolMat = new T.MeshBasicMaterial({
        map,
        side: T.DoubleSide,
        transparent: true,
        depthWrite: false,
        blending: T.AdditiveBlending,
        toneMapped: false,
      });
      const pools = new T.InstancedMesh(poolGeo, poolMat, count);
      pools.frustumCulled = false;

      const dummy = new T.Object3D();
      for (let i = 0; i < count; i++) {
        const g = this.glows[i]!;
        dummy.position.set(g.x, g.y + 0.18, g.z);
        dummy.scale.setScalar(g.r * 1.08);
        dummy.updateMatrix();
        halos.setMatrixAt(i, dummy.matrix);

        dummy.position.set(g.x, 0.035, g.z);
        dummy.scale.set(g.r * 2, 1, g.r * 2);
        dummy.updateMatrix();
        pools.setMatrixAt(i, dummy.matrix);
      }
      halos.instanceMatrix.needsUpdate = true;
      pools.instanceMatrix.needsUpdate = true;
      this.parent.add(halos, pools);
      this.glows.length = 0;
    }
    for (const [kind, parts] of this.parts) {
      const p = new T.Vector3();
      for (const { geometry, color } of parts) {
        const pos = geometry.getAttribute("position"),
          attr = new T.BufferAttribute(new Float32Array(pos.count * 3), 3);
        const lamps = kind === "matte" ? this.lights : [];
        for (let i = 0; i < pos.count; i++) {
          p.fromBufferAttribute(pos, i);
          let strength = 0;
          for (const lamp of lamps)
            strength +=
              Math.max(0, 1 - p.distanceToSquared(lamp) / 6.25) * 0.68;
          attr.setXYZ(
            i,
            color.r * (1 + strength),
            color.g * (1 + strength * 0.55),
            color.b * (1 + strength * 0.17),
          );
        }
        geometry.setAttribute("color", attr);
      }
      const geo = mergeGeometries(parts.map((p) => p.geometry));
      for (const part of parts) part.geometry.dispose();
      const material =
        kind === "light"
          ? new T.MeshBasicMaterial({ vertexColors: true, toneMapped: false })
          : kind === "matte" || kind === "dark"
            ? new T.MeshLambertMaterial({ vertexColors: true })
            : new T.MeshStandardMaterial({
                vertexColors: true,
                roughness: kind === "brass" ? 0.28 : 0.78,
                metalness: kind === "brass" ? 0.72 : 0.035,
                ...(kind === "glass"
                  ? {
                      transparent: true,
                      opacity: 0.17,
                      depthWrite: false,
                      roughness: 0.12,
                      side: T.DoubleSide,
                    }
                  : {}),
              });
      const mesh = new T.Mesh(geo, material);
      mesh.castShadow = kind === "matte" || kind === "brass";
      mesh.receiveShadow = kind !== "light";
      this.parent.add(mesh);
    }
    this.parts.clear();
  }
}
