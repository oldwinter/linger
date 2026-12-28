import * as T from "three";
import type { Plan } from "./plan";
import { elevation } from "./tower-builder";

export interface Focus {
  floor: number | null;
  room: string | null;
}
export const overview: Focus = { floor: null, room: null };
export interface Detail {
  kind: "desk" | "cabinet";
  center: T.Vector3;
}

export const OVERVIEW_ZOOM_MIN = 0.55;
export const OVERVIEW_ZOOM_MAX = 4.5;
export const CLOSEUP_ZOOM_MIN = 0.65;
export const CLOSEUP_ZOOM_MAX = 1.8;

export interface FramingResult {
  center: T.Vector3;
  size: number;
  fov: number;
}

interface Point2D {
  x: number;
  y: number;
}

function cross2D(o: Point2D, a: Point2D, b: Point2D) {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

const comparePoints2D = (a: Point2D, b: Point2D) => a.x - b.x || a.y - b.y;

/**
 * Build the 2D convex hull of `points[0..pointCount-1]` into `hull` and return
 * the hull vertex count, with zero heap allocations.
 */
function buildConvexHull2D(
  points: Point2D[],
  pointCount: number,
  hull: Point2D[],
): number {
  if (pointCount <= 1) {
    if (pointCount === 1) hull[0] = points[0]!;
    return pointCount;
  }
  // In-place insertion sort on `points[0..pointCount-1]` (at most 12 vertices)
  // so we never slice or allocate comparator arrays.
  for (let i = 1; i < pointCount; i++) {
    const key = points[i]!;
    let j = i - 1;
    while (j >= 0 && comparePoints2D(points[j]!, key) > 0) {
      points[j + 1] = points[j]!;
      j--;
    }
    points[j + 1] = key;
  }
  let k = 0;
  for (let i = 0; i < pointCount; i++) {
    const p = points[i]!;
    while (k >= 2 && cross2D(hull[k - 2]!, hull[k - 1]!, p) <= 1e-9) k--;
    hull[k++] = p;
  }
  const lower = k + 1;
  for (let i = pointCount - 2; i >= 0; i--) {
    const p = points[i]!;
    while (k >= lower && cross2D(hull[k - 2]!, hull[k - 1]!, p) <= 1e-9) k--;
    hull[k++] = p;
  }
  return k > 1 ? k - 1 : k;
}

const BOX_EDGES: readonly (readonly [number, number])[] = [
  [0, 1],
  [2, 3],
  [4, 5],
  [6, 7],
  [0, 2],
  [1, 3],
  [4, 6],
  [5, 7],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];

/**
 * Sutherland-Hodgman clip of a 2D convex polygon `input[0..inCount-1]` against
 * a single axis-aligned half-plane, writing into `output` with zero allocations.
 */
function clipPolygonHalfPlane(
  input: Point2D[],
  inCount: number,
  output: Point2D[],
  axis: 0 | 1,
  limit: number,
  keepGreater: boolean,
): number {
  if (inCount === 0) return 0;
  let outCount = 0;
  let prev = input[inCount - 1]!;
  let prevVal = axis === 0 ? prev.x : prev.y;
  let prevIn = keepGreater ? prevVal >= limit : prevVal <= limit;
  for (let i = 0; i < inCount; i++) {
    const curr = input[i]!;
    const currVal = axis === 0 ? curr.x : curr.y;
    const currIn = keepGreater ? currVal >= limit : currVal <= limit;
    if (currIn !== prevIn) {
      const denom = currVal - prevVal;
      const t = Math.abs(denom) > 1e-12 ? (limit - prevVal) / denom : 0;
      const dst = output[outCount++]!;
      dst.x = prev.x + (curr.x - prev.x) * t;
      dst.y = prev.y + (curr.y - prev.y) * t;
    }
    if (currIn) {
      const dst = output[outCount++]!;
      dst.x = curr.x;
      dst.y = curr.y;
    }
    prev = curr;
    prevVal = currVal;
    prevIn = currIn;
  }
  return outCount;
}

/**
 * Return true iff the 2D convex polygon `poly[0..count-1]` intersects the
 * axis-aligned square `[-limit, +limit] x [-limit, +limit]` (including full
 * containment when zoomed into a focused room). Zero heap allocations.
 */
function convexPolygonIntersectsBox(
  poly: Point2D[],
  count: number,
  limit: number,
  bufA: Point2D[],
  bufB: Point2D[],
): boolean {
  if (count === 0) return false;
  for (let i = 0; i < count; i++) {
    const src = poly[i]!;
    const dst = bufA[i]!;
    dst.x = src.x;
    dst.y = src.y;
  }
  let n = clipPolygonHalfPlane(bufA, count, bufB, 0, -limit, true);
  if (n === 0) return false;
  n = clipPolygonHalfPlane(bufB, n, bufA, 0, limit, false);
  if (n === 0) return false;
  n = clipPolygonHalfPlane(bufA, n, bufB, 1, -limit, true);
  if (n === 0) return false;
  n = clipPolygonHalfPlane(bufB, n, bufA, 1, limit, false);
  return n > 0;
}

export function detailFraming(
  detail: Detail,
  aspect: number,
  perspective: boolean,
  out?: FramingResult,
): FramingResult {
  const desk = detail.kind === "desk";
  const width = desk ? 3.13 : 3.83;
  const height = desk ? 1.92 : 1.75;
  const size = Math.max(height, width / aspect) * (perspective ? 1.09 : 1);
  if (out) {
    out.center.copy(detail.center);
    out.size = size;
    out.fov = 23;
    return out;
  }
  return { center: detail.center, size, fov: 23 };
}

export function framing(
  plan: Plan,
  focus: Focus,
  aspect: number,
  yaw: number,
  pitch: number,
  perspective: boolean,
  targetCenter?: T.Vector3,
  out?: FramingResult,
): FramingResult {
  const suite = plan.suites.find((r) => r.id === focus.room);
  const all = focus.floor === null;
  const portrait = aspect < 0.83;
  let w = suite?.width ?? plan.width + 3,
    d = plan.depth + 1;
  const height = all ? elevation(plan.roof) + 8.6 : 4.8;
  const center = (out?.center ?? targetCenter ?? new T.Vector3()).set(
    suite?.x ?? 1.03,
    all ? (elevation(plan.roof) - 1.2) / 2 : elevation(focus.floor!) + 1.86,
    0,
  );
  if (suite?.slots.length && suite.floor === focus.floor) {
    const wall = -plan.depth / 2;
    let front = wall,
      span = 0;
    for (const slot of suite.slots) {
      front = Math.max(front, slot.z);
      span = Math.max(span, Math.abs(slot.x - suite.x));
    }
    // The busiest room sets the slab depth for every floor. Only crop when
    // another single-row room could fit beyond this suite's last desk.
    if (plan.depth / 2 - front > 8.4) {
      const aisle = front + 2.7;
      center.z = (wall + aisle) / 2;
      d = aisle - wall + 1;
      // Fit the plaque and desk edges. Wider rows need extra room for the
      // agent card on the left or the directory on a narrow screen.
      w = Math.max(7, span * 3 + 3.2);
      center.x += (portrait ? span : -span) / 3;
    }
  }
  const horizontal = w * Math.abs(Math.cos(yaw)) + d * Math.abs(Math.sin(yaw));
  const depth = d * Math.abs(Math.cos(yaw)) + w * Math.abs(Math.sin(yaw));
  const vertical = height * Math.cos(pitch) + depth * Math.sin(pitch);
  const fov = 33;
  const fit = Math.max(
    (horizontal / aspect) * (portrait ? 1.13 : 1.19),
    vertical * (all ? 1.16 : 1.26),
  );
  // Use spare portrait height to clear the bottom agent card without
  // pushing the lintel out of view or aiming below the floor.
  if (center.z !== 0 && portrait)
    center.y -= Math.min(1.45, (fit - vertical) * 0.2);
  const nearExtent = (depth * Math.cos(pitch) + height * Math.sin(pitch)) * 0.5;
  const size =
    fit +
    (perspective
      ? 2 * Math.tan(T.MathUtils.degToRad(fov / 2)) * nearExtent
      : 0);
  if (out) {
    out.size = size;
    out.fov = fov;
    return out;
  }
  return { center, size, fov };
}

export class Camera {
  private ortho = new T.OrthographicCamera(-1, 1, 1, -1, 0.05, 1000);
  private cinema = new T.PerspectiveCamera(33, 1, 0.05, 1000);
  private baseCenter = new T.Vector3();
  private center = new T.Vector3();
  private panOffset = new T.Vector3();
  private desiredPan = new T.Vector3();
  private towerBoxMin = new T.Vector3(-8, -4.4, -5);
  private towerBoxMax = new T.Vector3(8, 8.8, 5);
  private lastFrameCenter = new T.Vector3(0, 4, 0);
  private scratchRight = new T.Vector3();
  private scratchUp = new T.Vector3();
  private scratchForward = new T.Vector3();
  private scratchFrame: FramingResult = {
    center: new T.Vector3(),
    size: 0,
    fov: 33,
  };
  private scratchCamX = new Float64Array(8);
  private scratchCamY = new Float64Array(8);
  private scratchCamZ = new Float64Array(8);
  private scratchNdcPoints: Point2D[] = Array.from({ length: 16 }, () => ({
    x: 0,
    y: 0,
  }));
  private scratchHull: Point2D[] = new Array<Point2D>(32);
  private scratchClipA: Point2D[] = Array.from({ length: 32 }, () => ({
    x: 0,
    y: 0,
  }));
  private scratchClipB: Point2D[] = Array.from({ length: 32 }, () => ({
    x: 0,
    y: 0,
  }));
  private baseSize = 0;
  private size = 0;
  private lastAspect = 1;
  private yaw = 0.19;
  private pitch = 0.19;
  private zoom = 1;
  private desiredYaw = 0.19;
  private desiredPitch = 0.19;
  private detail?: {
    kind: Detail["kind"];
    yaw: number;
    pitch: number;
    zoom: number;
  };
  private crop = 0;
  private framingActive = false;
  private isSettled = true;
  distance = 0;
  focus = overview;
  perspective = false;

  get current() {
    return this.perspective ? this.cinema : this.ortho;
  }
  get focused() {
    return !!this.detail && this.crop > 0.97;
  }
  get settled() {
    return this.isSettled;
  }
  get zoomLevel() {
    return this.detail?.zoom ?? this.zoom;
  }
  get viewSize() {
    return this.size;
  }
  get panPosition(): Readonly<T.Vector3> {
    return this.panOffset;
  }

  /**
   * Compute orthonormal camera screen-right, screen-up, and eye-direction
   * (from target toward camera) basis vectors from the target yaw & pitch so
   * burst input calculations stay exact before the next render frame.
   */
  private computeTargetAxes(
    right: T.Vector3,
    up: T.Vector3,
    forward?: T.Vector3,
  ) {
    const yaw = this.detail?.yaw ?? this.desiredYaw;
    const pitch = this.detail?.pitch ?? this.desiredPitch;
    const cosY = Math.cos(yaw),
      sinY = Math.sin(yaw);
    const cosP = Math.cos(pitch),
      sinP = Math.sin(pitch);
    right.set(cosY, 0, -sinY).normalize();
    up.set(-sinY * sinP, cosP, -cosY * sinP).normalize();
    if (forward) {
      forward.set(sinY * cosP, sinP, cosY * cosP).normalize();
    }
  }

  /**
   * Test whether the continuous 2D convex silhouette of the conservative solid
   * building box `[towerBoxMin, towerBoxMax]` (clipped to the near plane in
   * perspective so behind-camera vertices never invert) intersects the central
   * safe NDC viewport `[-0.80, +0.80]^2`.
   *
   * Because this tests full convex polygon intersection (including complete
   * containment when zoomed tightly into a focused room), origin `(0, 0)` is
   * guaranteed feasible and small pans / cursor-anchored zooms remain smooth
   * and unclamped while extreme diagonal pans can never lose the building.
   */
  private isTowerVisibleAtPan(
    cu: number,
    cv: number,
    right: T.Vector3,
    up: T.Vector3,
    forward: T.Vector3,
    halfW: number,
    halfH: number,
    targetDist: number,
    tanHalfFov: number,
    aspect: number,
  ): boolean {
    const fc = this.lastFrameCenter;
    const tx = fc.x + cu * right.x + cv * up.x;
    const ty = fc.y + cu * right.y + cv * up.y;
    const tz = fc.z + cu * right.z + cv * up.z;
    const ex = tx + targetDist * forward.x;
    const ey = ty + targetDist * forward.y;
    const ez = tz + targetDist * forward.z;

    const minX = this.towerBoxMin.x;
    const maxX = this.towerBoxMax.x;
    const minY = this.towerBoxMin.y;
    const maxY = this.towerBoxMax.y;
    const minZ = this.towerBoxMin.z;
    const maxZ = this.towerBoxMax.z;
    const camX = this.scratchCamX;
    const camY = this.scratchCamY;
    const camZ = this.scratchCamZ;

    // Bit encoding: bit 0 = x, bit 1 = y, bit 2 = z (matches BOX_EDGES).
    for (let i = 0; i < 8; i++) {
      const px = (i & 1 ? maxX : minX) - ex;
      const py = (i & 2 ? maxY : minY) - ey;
      const pz = (i & 4 ? maxZ : minZ) - ez;
      camX[i] = px * right.x + py * right.y + pz * right.z;
      camY[i] = px * up.x + py * up.y + pz * up.z;
      camZ[i] = -(px * forward.x + py * forward.y + pz * forward.z);
    }

    const persp = this.perspective;
    const zNear = 0.25;
    const ndcPts = this.scratchNdcPoints;
    let count = 0;
    const invHalfW = 1 / Math.max(1e-6, halfW);
    const invHalfH = 1 / Math.max(1e-6, halfH);

    if (!persp) {
      for (let i = 0; i < 8; i++) {
        const pt = ndcPts[count++]!;
        pt.x = camX[i]! * invHalfW;
        pt.y = camY[i]! * invHalfH;
      }
    } else {
      const invTanH = 1 / tanHalfFov;
      const invTanW = invTanH / aspect;
      for (let i = 0; i < 8; i++) {
        const z = camZ[i]!;
        if (z >= zNear) {
          const pt = ndcPts[count++]!;
          pt.x = (camX[i]! * invTanW) / z;
          pt.y = (camY[i]! * invTanH) / z;
        }
      }
      if (count < 8) {
        for (let e = 0; e < BOX_EDGES.length; e++) {
          const [a, b] = BOX_EDGES[e]!;
          const za = camZ[a]!;
          const zb = camZ[b]!;
          if (za >= zNear !== zb >= zNear) {
            const t = (zNear - za) / (zb - za);
            const ix = camX[a]! + (camX[b]! - camX[a]!) * t;
            const iy = camY[a]! + (camY[b]! - camY[a]!) * t;
            const pt = ndcPts[count++]!;
            pt.x = (ix * invTanW) / zNear;
            pt.y = (iy * invTanH) / zNear;
          }
        }
      }
    }

    if (count === 0) return false;
    const hullCount = buildConvexHull2D(ndcPts, count, this.scratchHull);
    return convexPolygonIntersectsBox(
      this.scratchHull,
      hullCount,
      0.5,
      this.scratchClipA,
      this.scratchClipB,
    );
  }

  /**
   * Constrain pan offset against the continuous projected 2D convex polygon of
   * the actual solid building/room volume in both orthographic and perspective
   * projections across every orbit angle and zoom up to 4.5.
   */
  private clampPan() {
    this.computeTargetAxes(
      this.scratchRight,
      this.scratchUp,
      this.scratchForward,
    );
    const right = this.scratchRight;
    const up = this.scratchUp;
    const forward = this.scratchForward;

    if (this.detail) {
      const curRight = T.MathUtils.clamp(
        this.desiredPan.dot(right),
        -1.35,
        1.35,
      );
      const curUp = T.MathUtils.clamp(this.desiredPan.dot(up), -0.9, 0.9);
      this.desiredPan
        .copy(right)
        .multiplyScalar(curRight)
        .addScaledVector(up, curUp);
      return;
    }

    let cu = this.desiredPan.dot(right);
    let cv = this.desiredPan.dot(up);
    if (Math.abs(cu) <= 1e-9 && Math.abs(cv) <= 1e-9) {
      this.desiredPan.set(0, 0, 0);
      return;
    }

    const aspect = Math.max(0.2, this.lastAspect);
    const targetH =
      this.baseSize > 0
        ? this.baseSize / Math.max(OVERVIEW_ZOOM_MIN, this.zoom)
        : this.size || 16;
    const halfH = targetH * 0.5;
    const halfW = halfH * aspect;
    const tanHalfFov = Math.tan(T.MathUtils.degToRad(33 / 2));
    const targetDist = this.perspective
      ? halfH / tanHalfFov
      : Math.max(75, targetH);

    if (
      !this.isTowerVisibleAtPan(
        cu,
        cv,
        right,
        up,
        forward,
        halfW,
        halfH,
        targetDist,
        tanHalfFov,
        aspect,
      )
    ) {
      let lo = 0;
      let hi = 1;
      for (let iter = 0; iter < 12; iter++) {
        const mid = (lo + hi) * 0.5;
        if (
          this.isTowerVisibleAtPan(
            cu * mid,
            cv * mid,
            right,
            up,
            forward,
            halfW,
            halfH,
            targetDist,
            tanHalfFov,
            aspect,
          )
        ) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      cu *= lo;
      cv *= lo;
    }

    this.desiredPan.copy(right).multiplyScalar(cu).addScaledVector(up, cv);
  }

  reset(focus: Focus) {
    this.focus = focus;
    this.zoom = 1;
    this.desiredPitch = focus.floor === null ? 0.19 : 0.285;
    this.desiredYaw = focus.room ? 0.13 : 0.19;
    this.desiredPan.set(0, 0, 0);
    this.framingActive = true;
    this.isSettled = false;
  }

  /**
   * Immediately yield any in-flight automatic floor/agent framing transition
   * when the user begins orbiting, panning, or zooming.
   */
  interrupt() {
    if (!this.framingActive) return;
    this.framingActive = false;
    if (this.detail) {
      this.detail.yaw = this.yaw;
      this.detail.pitch = this.pitch;
    } else {
      this.desiredYaw = this.yaw;
      this.desiredPitch = this.pitch;
    }
    this.desiredPan.copy(this.panOffset);
  }

  orbit(dx: number, dy: number) {
    this.interrupt();
    this.isSettled = false;
    if (this.detail) {
      this.detail.yaw = T.MathUtils.clamp(
        this.detail.yaw - dx * 0.003,
        -0.25,
        0.25,
      );
      this.detail.pitch = T.MathUtils.clamp(
        this.detail.pitch + dy * 0.003,
        0.09,
        0.44,
      );
      this.clampPan();
      return;
    }
    this.desiredYaw = T.MathUtils.clamp(
      this.desiredYaw - dx * 0.006,
      -1.22,
      1.22,
    );
    this.desiredPitch = T.MathUtils.clamp(
      this.desiredPitch + dy * 0.005,
      0.07,
      1.1,
    );
    this.clampPan();
  }

  pan(dx: number, dy: number, viewportHeight: number) {
    this.interrupt();
    this.isSettled = false;
    const height = Math.max(1, viewportHeight);
    const activeZoom = this.detail?.zoom ?? this.zoom;
    const targetSize =
      this.baseSize > 0
        ? this.baseSize / Math.max(OVERVIEW_ZOOM_MIN, activeZoom)
        : this.size || 16;
    const scale = targetSize / height;
    this.computeTargetAxes(this.scratchRight, this.scratchUp);
    this.desiredPan
      .addScaledVector(this.scratchRight, -dx * scale)
      .addScaledVector(this.scratchUp, dy * scale);
    this.clampPan();
  }

  dolly(delta: number) {
    this.dollyAt(delta, 0, 0);
  }

  dollyAt(delta: number, ndcX: number, ndcY: number, sensitivity = 0.001) {
    this.interrupt();
    this.isSettled = false;
    const factor = Math.exp(-delta * sensitivity);
    const oldZoom = this.detail ? this.detail.zoom : this.zoom;
    const nextZoom = this.detail
      ? T.MathUtils.clamp(oldZoom * factor, CLOSEUP_ZOOM_MIN, CLOSEUP_ZOOM_MAX)
      : T.MathUtils.clamp(
          oldZoom * factor,
          OVERVIEW_ZOOM_MIN,
          OVERVIEW_ZOOM_MAX,
        );
    if (this.detail) this.detail.zoom = nextZoom;
    else this.zoom = nextZoom;

    if (
      nextZoom !== oldZoom &&
      (this.baseSize > 0 || this.size > 0) &&
      (Math.abs(ndcX) > 1e-4 || Math.abs(ndcY) > 1e-4)
    ) {
      // Compute anchor compensation from accumulated target frustum extents
      // (baseSize / zoom) rather than stale damped `this.size`, so rapid wheel
      // bursts telescope cleanly without cursor drift.
      const base = this.baseSize > 0 ? this.baseSize : this.size * oldZoom;
      const halfHBefore = (base / oldZoom) * 0.5;
      const halfHAfter = (base / nextZoom) * 0.5;
      const deltaH = halfHBefore - halfHAfter;
      const deltaW = deltaH * this.lastAspect;
      this.computeTargetAxes(this.scratchRight, this.scratchUp);
      this.desiredPan
        .addScaledVector(this.scratchRight, ndcX * deltaW)
        .addScaledVector(this.scratchUp, ndcY * deltaH);
    }
    this.clampPan();
  }

  update(
    plan: Plan,
    aspect: number,
    dt: number,
    reduce: boolean,
    detail?: Detail,
  ) {
    this.lastAspect = aspect;
    const focusSuite = this.focus.room
      ? plan.suites.find((s) => s.id === this.focus.room)
      : undefined;
    // Tight conservative core of actual solid geometry built by buildTower():
    // - Overview: inset 92% of floor slab footprint, y from ground slab
    //   elevation(0) to roof terrace slab elevation(plan.roof) (zero +4.4 bloat).
    // - Focused floor/room: suite/floor footprint, y from floor slab up through
    //   solid wall/terrace height so framing center (elevation + 1.86) is inside.
    const boxMinX = focusSuite
      ? focusSuite.x - focusSuite.width * 0.44
      : -plan.width * 0.44;
    const boxMaxX = focusSuite
      ? focusSuite.x + focusSuite.width * 0.44
      : plan.width * 0.44;
    const boxMinY =
      this.focus.floor === null ? elevation(0) : elevation(this.focus.floor);
    const boxMaxY =
      this.focus.floor === null
        ? elevation(plan.roof)
        : this.focus.floor < plan.roof
          ? elevation(this.focus.floor) + 4.2
          : elevation(this.focus.floor) + 2.0;
    const halfD = plan.depth * 0.44;
    this.towerBoxMin.set(boxMinX, boxMinY, -halfD);
    this.towerBoxMax.set(boxMaxX, boxMaxY, halfD);

    const k = !this.size || reduce ? 1 : 1 - Math.exp(-dt * 7);
    if (this.detail?.kind !== detail?.kind) {
      const desk = detail?.kind === "desk";
      this.detail = detail
        ? {
            kind: detail.kind,
            yaw: desk ? 0.095 : 0.061,
            pitch: desk ? 0.27 : 0.202,
            zoom: 1,
          }
        : undefined;
      this.desiredPan.set(0, 0, 0);
      if (reduce) this.panOffset.set(0, 0, 0);
      this.framingActive = true;
    }
    const targetYaw = this.detail?.yaw ?? this.desiredYaw;
    const targetPitch = this.detail?.pitch ?? this.desiredPitch;
    this.yaw += (targetYaw - this.yaw) * k;
    this.pitch += (targetPitch - this.pitch) * k;
    const frame = detail
      ? detailFraming(detail, aspect, this.perspective, this.scratchFrame)
      : framing(
          plan,
          this.focus,
          aspect,
          this.yaw,
          this.pitch,
          this.perspective,
          this.scratchFrame.center,
          this.scratchFrame,
        );
    const { center, size, fov } = frame;
    this.lastFrameCenter.copy(center);
    this.baseSize = size;
    this.clampPan();
    // Apply the exact same single damping factor `k` to baseCenter, panOffset,
    // and frustum size so cursor-anchored wheel zoom stays pinned (<1px drift)
    // on every intermediate animated frame as well as settled state.
    this.baseCenter.lerp(center, k);
    this.panOffset.lerp(this.desiredPan, k);
    const targetSize = size / (this.detail?.zoom ?? this.zoom);
    this.size += (targetSize - this.size) * k;
    this.center.copy(this.baseCenter).add(this.panOffset);
    const targetCrop = detail ? 1 : 0;
    this.crop += (targetCrop - this.crop) * k;

    const settled =
      Math.abs(targetYaw - this.yaw) < 1e-4 &&
      Math.abs(targetPitch - this.pitch) < 1e-4 &&
      Math.abs(targetSize - this.size) < 1e-3 &&
      this.baseCenter.distanceToSquared(center) < 1e-5 &&
      this.panOffset.distanceToSquared(this.desiredPan) < 1e-5 &&
      Math.abs(targetCrop - this.crop) < 1e-3 &&
      Math.abs(fov - this.cinema.fov) < 1e-3;
    this.isSettled = settled;
    if (settled) {
      this.framingActive = false;
      this.yaw = targetYaw;
      this.pitch = targetPitch;
      this.size = targetSize;
      this.baseCenter.copy(center);
      this.panOffset.copy(this.desiredPan);
      this.center.copy(center).add(this.desiredPan);
      this.crop = targetCrop;
    }

    const half = this.size / 2;
    this.ortho.top = half;
    this.ortho.bottom = -half;
    this.ortho.left = -half * aspect;
    this.ortho.right = half * aspect;
    this.cinema.aspect = aspect;
    this.cinema.fov += (fov - this.cinema.fov) * k;
    const distance = this.perspective
      ? half / Math.tan(T.MathUtils.degToRad(this.cinema.fov / 2))
      : Math.max(75, this.size);
    this.distance = distance;
    const c = this.current;
    // A camera-relative cutaway removes nearer desks, glazing and the meeting
    // table even in orthographic mode, where the eye is outside the building.
    const depth =
      detail?.kind === "cabinet"
        ? 1.54 + Math.abs(Math.sin(this.yaw)) * 2 + Math.sin(this.pitch) * 1.8
        : 1.27;
    c.near = Math.max(
      0.05,
      distance - depth - (1 - this.crop) * (distance + plan.depth),
    );
    c.far = this.crop > 0.97 ? distance + Math.max(25, plan.depth * 2) : 1000;
    c.position
      .setFromSphericalCoords(distance, Math.PI / 2 - this.pitch, this.yaw)
      .add(this.center);
    c.lookAt(this.center);
    c.updateProjectionMatrix();
    c.updateMatrixWorld();
  }
}
