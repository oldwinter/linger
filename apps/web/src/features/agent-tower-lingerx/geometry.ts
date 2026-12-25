import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

export interface WarmLightPool {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly intensity: number;
  readonly color: THREE.Color;
}

/**
 * Ensures geometry is non-indexed and holds position, normal, uv, and vertex
 * color attributes so `mergeGeometries` can coalesce static architectural parts
 * cleanly without attribute mismatches.
 */
export function normalizeGeometryForMerge(
  source: THREE.BufferGeometry,
): THREE.BufferGeometry {
  const geom = source.index ? source.toNonIndexed() : source.clone();
  if (!geom.getAttribute("normal")) {
    geom.computeVertexNormals();
  }
  const pos = geom.getAttribute("position");
  if (!geom.getAttribute("uv")) {
    const uvs = new Float32Array(pos.count * 2);
    geom.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  }
  if (!geom.getAttribute("color")) {
    const colors = new Float32Array(pos.count * 3);
    colors.fill(1);
    geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  }
  // Remove tangent or extra attributes that could block merging
  for (const key of Object.keys(geom.attributes)) {
    if (
      key !== "position" &&
      key !== "normal" &&
      key !== "uv" &&
      key !== "color"
    ) {
      geom.deleteAttribute(key);
    }
  }
  return geom;
}

/**
 * Bakes spatial-falloff warm lamp pools + soft architectural vertical ambient
 * occlusion directly into vertex colors on CPU (0 dynamic PointLights).
 */
export function bakeWarmLightToGeometry(
  geometry: THREE.BufferGeometry,
  baseColorHex: string,
  lightPools: readonly WarmLightPool[],
  options?: {
    readonly floorY?: number;
    readonly floorHeight?: number;
    readonly ambientFloor?: number;
    readonly aoStrength?: number;
  },
): THREE.BufferGeometry {
  const geom = normalizeGeometryForMerge(geometry);
  const pos = geom.getAttribute("position");
  const norm = geom.getAttribute("normal");
  const colorAttr = geom.getAttribute("color");
  const base = new THREE.Color(baseColorHex);
  const floorY = options?.floorY ?? 0;
  const floorHeight = options?.floorHeight ?? 3.4;
  const ambientFloor = options?.ambientFloor ?? 0.78;
  const aoStrength = options?.aoStrength ?? 0.14;

  const vx = new THREE.Vector3();
  const vn = new THREE.Vector3();
  const ld = new THREE.Vector3();

  for (let i = 0; i < pos.count; i += 1) {
    vx.fromBufferAttribute(pos, i);
    vn.fromBufferAttribute(norm, i);

    // Subtle vertical architectural AO near floor/wall crevices
    const relY = Math.max(0, Math.min(1, (vx.y - floorY) / floorHeight));
    const verticalAo = 1 - aoStrength * (1 - Math.min(1, relY * 2.2));
    // Gentle directional warmth on top faces
    const skyLift = 0.94 + Math.max(0, vn.y) * 0.12;
    let r = base.r * ambientFloor * verticalAo * skyLift;
    let g = base.g * ambientFloor * verticalAo * skyLift;
    let b = base.b * ambientFloor * verticalAo * skyLift;

    for (const pool of lightPools) {
      ld.set(pool.x - vx.x, pool.y - vx.y, pool.z - vx.z);
      const distSq = ld.lengthSq();
      const maxSq = pool.radius * pool.radius;
      if (distSq >= maxSq) continue;
      const dist = Math.sqrt(distSq);
      const falloff = Math.pow(1 - dist / pool.radius, 1.75);
      // Soft half-Lambert wrap so warm lamp pools hug walls, desks, and floors
      const ndl =
        dist > 0.001 ? Math.max(0.28, (vn.dot(ld) / dist) * 0.5 + 0.5) : 1;
      const weight = falloff * pool.intensity * ndl;
      r += base.r * pool.color.r * weight;
      g += base.g * pool.color.g * weight;
      b += base.b * pool.color.b * weight;
    }

    colorAttr.setXYZ(
      i,
      Math.min(1.22, r),
      Math.min(1.18, g),
      Math.min(1.14, b),
    );
  }
  colorAttr.needsUpdate = true;
  return geom;
}

/**
 * Merges a batch of pre-transformed, vertex-baked BufferGeometries into one
 * draw call and disposes intermediate source buffers cleanly.
 */
export function mergeBakedGeometries(
  parts: readonly THREE.BufferGeometry[],
): THREE.BufferGeometry | null {
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0]!;
  const merged = mergeGeometries(parts as THREE.BufferGeometry[], false);
  for (const part of parts) {
    part.dispose();
  }
  return merged;
}

/** Creates a box geometry already translated/rotated to world position. */
export function makeBakedBox(
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  colorHex: string,
  pools: readonly WarmLightPool[],
  options?: {
    readonly ry?: number;
    readonly floorY?: number;
    readonly ambientFloor?: number;
  },
): THREE.BufferGeometry {
  const raw = new THREE.BoxGeometry(w, h, d);
  if (options?.ry) {
    raw.rotateY(options.ry);
  }
  raw.translate(x, y, z);
  const baked = bakeWarmLightToGeometry(raw, colorHex, pools, {
    floorY: options?.floorY,
    ambientFloor: options?.ambientFloor,
  });
  raw.dispose();
  return baked;
}

/** Creates a cylinder geometry already translated to world position. */
export function makeBakedCylinder(
  radiusTop: number,
  radiusBottom: number,
  height: number,
  radialSegments: number,
  x: number,
  y: number,
  z: number,
  colorHex: string,
  pools: readonly WarmLightPool[],
  options?: {
    readonly rx?: number;
    readonly rz?: number;
    readonly floorY?: number;
    readonly ambientFloor?: number;
  },
): THREE.BufferGeometry {
  const raw = new THREE.CylinderGeometry(
    radiusTop,
    radiusBottom,
    height,
    radialSegments,
  );
  if (options?.rx) raw.rotateX(options.rx);
  if (options?.rz) raw.rotateZ(options.rz);
  raw.translate(x, y, z);
  const baked = bakeWarmLightToGeometry(raw, colorHex, pools, {
    floorY: options?.floorY,
    ambientFloor: options?.ambientFloor,
  });
  raw.dispose();
  return baked;
}

/**
 * Generates an offline procedural subtle surface texture (wood planks or brick
 * courses) via Canvas2D for tactile architectural warmth with zero network IO.
 */
export function createProceduralSurfaceTexture(
  kind: "wood" | "brick" | "plaster" | "terrazzo",
  primaryHex: string,
  secondaryHex: string,
): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = primaryHex;
    ctx.fillRect(0, 0, 256, 256);

    if (kind === "wood") {
      // Warm staggered timber floorboards
      const plankH = 32;
      for (let row = 0; row < 8; row += 1) {
        const y = row * plankH;
        ctx.fillStyle = row % 2 === 0 ? primaryHex : secondaryHex;
        ctx.globalAlpha = 0.45;
        ctx.fillRect(0, y, 256, plankH - 1);
        ctx.globalAlpha = 0.28;
        ctx.fillStyle = "#3E2A1A";
        ctx.fillRect(0, y + plankH - 2, 256, 2);
        const seamX = ((row * 97) % 200) + 28;
        ctx.fillRect(seamX, y, 2, plankH);
      }
      ctx.globalAlpha = 1;
    } else if (kind === "brick") {
      // Architectural warm brick courses with subtle mortar
      const brickH = 24;
      const brickW = 64;
      for (let row = 0; row < 11; row += 1) {
        const y = row * brickH;
        const offset = (row % 2) * (brickW / 2);
        for (let col = -1; col <= 4; col += 1) {
          const x = col * brickW + offset;
          ctx.fillStyle = (row + col) % 3 === 0 ? secondaryHex : primaryHex;
          ctx.fillRect(x + 2, y + 2, brickW - 4, brickH - 4);
        }
      }
    } else if (kind === "plaster") {
      ctx.fillStyle = secondaryHex;
      ctx.globalAlpha = 0.14;
      for (let i = 0; i < 180; i += 1) {
        const px = (i * 53) % 256;
        const py = (i * 97) % 256;
        ctx.fillRect(px, py, 14, 3);
      }
      ctx.globalAlpha = 1;
    } else {
      // Subtle terrazzo speckles for lobby / B1
      for (let i = 0; i < 160; i += 1) {
        const px = (i * 71) % 256;
        const py = (i * 113) % 256;
        const sz = 2 + (i % 4);
        ctx.fillStyle = i % 2 === 0 ? secondaryHex : "#FFFFFF";
        ctx.globalAlpha = 0.16;
        ctx.fillRect(px, py, sz, sz);
      }
      ctx.globalAlpha = 1;
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 3);
  return tex;
}
