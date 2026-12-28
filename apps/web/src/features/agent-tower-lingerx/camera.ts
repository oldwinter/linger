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

export function detailFraming(
  detail: Detail,
  aspect: number,
  perspective: boolean,
) {
  const desk = detail.kind === "desk";
  const width = desk ? 3.13 : 3.83;
  const height = desk ? 1.92 : 1.75;
  return {
    center: detail.center,
    size: Math.max(height, width / aspect) * (perspective ? 1.09 : 1),
    fov: 23,
  };
}

export function framing(
  plan: Plan,
  focus: Focus,
  aspect: number,
  yaw: number,
  pitch: number,
  perspective: boolean,
  targetCenter?: T.Vector3,
) {
  const suite = plan.suites.find((r) => r.id === focus.room);
  const all = focus.floor === null;
  const portrait = aspect < 0.83;
  let w = suite?.width ?? plan.width + 3,
    d = plan.depth + 1;
  const height = all ? elevation(plan.roof) + 8.6 : 4.8;
  const center = (targetCenter ?? new T.Vector3()).set(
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
  return { center, size, fov };
}

export class Camera {
  private ortho = new T.OrthographicCamera(-1, 1, 1, -1, 0.05, 1000);
  private cinema = new T.PerspectiveCamera(33, 1, 0.05, 1000);
  private center = new T.Vector3();
  private panOffset = new T.Vector3();
  private desiredPan = new T.Vector3();
  private towerHalfExtents = new T.Vector3(8, 8, 5);
  private scratchRight = new T.Vector3();
  private scratchUp = new T.Vector3();
  private scratchFrameCenter = new T.Vector3();
  private scratchTargetCenter = new T.Vector3();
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
   * Compute orthonormal camera screen-right and screen-up basis vectors from
   * the target (desired) yaw & pitch so burst input calculations stay exact
   * before the next render frame.
   */
  private computeTargetAxes(right: T.Vector3, up: T.Vector3) {
    const yaw = this.detail?.yaw ?? this.desiredYaw;
    const pitch = this.detail?.pitch ?? this.desiredPitch;
    const cosY = Math.cos(yaw),
      sinY = Math.sin(yaw);
    const cosP = Math.cos(pitch),
      sinP = Math.sin(pitch);
    right.set(cosY, 0, -sinY).normalize();
    up.set(-sinY * sinP, cosP, -cosY * sinP).normalize();
  }

  /**
   * Constrain pan offset inside the projected tower envelope so the building
   * stays comfortably reachable in the camera frustum at every zoom level
   * (including zoom 4.5 in both orthographic and perspective modes).
   */
  private clampPan() {
    this.computeTargetAxes(this.scratchRight, this.scratchUp);
    const right = this.scratchRight;
    const up = this.scratchUp;
    const ext = this.towerHalfExtents;

    const projHalfX =
      Math.abs(right.x) * ext.x +
      Math.abs(right.y) * ext.y +
      Math.abs(right.z) * ext.z;
    const projHalfY =
      Math.abs(up.x) * ext.x + Math.abs(up.y) * ext.y + Math.abs(up.z) * ext.z;

    const activeZoom = this.detail?.zoom ?? this.zoom;
    const targetH =
      this.baseSize > 0
        ? this.baseSize / Math.max(OVERVIEW_ZOOM_MIN, activeZoom)
        : this.size || 16;
    const targetW = targetH * Math.max(0.2, this.lastAspect);

    // Keep the camera target center within the tower footprint (leaving at
    // least half of the viewport overlapping the building at high zoom, and
    // tightening smoothly when zoomed out).
    const maxRight = this.detail
      ? 1.35
      : Math.max(0.5, Math.min(projHalfX, projHalfX + targetW * 0.15));
    const maxUp = this.detail
      ? 0.9
      : Math.max(0.5, Math.min(projHalfY, projHalfY + targetH * 0.15));

    const curRight = T.MathUtils.clamp(
      this.desiredPan.dot(right),
      -maxRight,
      maxRight,
    );
    const curUp = T.MathUtils.clamp(this.desiredPan.dot(up), -maxUp, maxUp);
    this.desiredPan
      .copy(right)
      .multiplyScalar(curRight)
      .addScaledVector(up, curUp);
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
    const halfW = focusSuite
      ? focusSuite.width * 0.5 + 0.8
      : plan.width * 0.5 + 1.2;
    const halfH =
      this.focus.floor === null
        ? Math.max(3, (elevation(plan.roof) + 3.2) * 0.5)
        : 2.4;
    const halfD = plan.depth * 0.5 + 0.8;
    this.towerHalfExtents.set(halfW, halfH, halfD);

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
    const { center, size, fov } = detail
      ? detailFraming(detail, aspect, this.perspective)
      : framing(
          plan,
          this.focus,
          aspect,
          this.yaw,
          this.pitch,
          this.perspective,
          this.scratchFrameCenter,
        );
    this.baseSize = size;
    this.clampPan();
    this.panOffset.lerp(this.desiredPan, k);
    const targetSize = size / (this.detail?.zoom ?? this.zoom);
    this.size += (targetSize - this.size) * k;
    this.scratchTargetCenter.copy(center).add(this.panOffset);
    this.center.lerp(this.scratchTargetCenter, k);
    const targetCrop = detail ? 1 : 0;
    this.crop += (targetCrop - this.crop) * k;

    const settled =
      Math.abs(targetYaw - this.yaw) < 1e-4 &&
      Math.abs(targetPitch - this.pitch) < 1e-4 &&
      Math.abs(targetSize - this.size) < 1e-3 &&
      this.center.distanceToSquared(this.scratchTargetCenter) < 1e-5 &&
      this.panOffset.distanceToSquared(this.desiredPan) < 1e-5 &&
      Math.abs(targetCrop - this.crop) < 1e-3 &&
      Math.abs(fov - this.cinema.fov) < 1e-3;
    this.isSettled = settled;
    if (settled) {
      this.framingActive = false;
      this.yaw = targetYaw;
      this.pitch = targetPitch;
      this.size = targetSize;
      this.center.copy(this.scratchTargetCenter);
      this.panOffset.copy(this.desiredPan);
      this.crop = targetCrop;
    }

    const half = this.size / 2;
    Object.assign(this.ortho, {
      top: half,
      bottom: -half,
      left: -half * aspect,
      right: half * aspect,
    });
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
