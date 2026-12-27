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
) {
  const suite = plan.suites.find((r) => r.id === focus.room);
  const all = focus.floor === null;
  const portrait = aspect < 0.83;
  let w = suite?.width ?? plan.width + 3,
    d = plan.depth + 1;
  const height = all ? elevation(plan.roof) + 8.6 : 4.8;
  const center = new T.Vector3(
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
  private size = 0;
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
  distance = 0;
  focus = overview;
  perspective = false;
  get current() {
    return this.perspective ? this.cinema : this.ortho;
  }
  get focused() {
    return !!this.detail && this.crop > 0.97;
  }
  reset(focus: Focus) {
    this.focus = focus;
    this.zoom = 1;
    this.desiredPitch = focus.floor === null ? 0.19 : 0.285;
    this.desiredYaw = focus.room ? 0.13 : 0.19;
  }
  orbit(dx: number, dy: number) {
    if (this.detail) {
      this.detail.yaw = T.MathUtils.clamp(
        this.detail.yaw - dx * 0.003,
        -0.2,
        0.2,
      );
      this.detail.pitch = T.MathUtils.clamp(
        this.detail.pitch + dy * 0.003,
        0.11,
        0.4,
      );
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
  }
  dolly(delta: number) {
    if (this.detail) {
      this.detail.zoom = T.MathUtils.clamp(
        this.detail.zoom * Math.exp(-delta * 0.001),
        0.8,
        1.13,
      );
      return;
    }
    this.zoom = T.MathUtils.clamp(
      this.zoom * Math.exp(-delta * 0.001),
      0.72,
      3.6,
    );
  }
  update(
    plan: Plan,
    aspect: number,
    dt: number,
    reduce: boolean,
    detail?: Detail,
  ) {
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
    }
    this.yaw += ((this.detail?.yaw ?? this.desiredYaw) - this.yaw) * k;
    this.pitch += ((this.detail?.pitch ?? this.desiredPitch) - this.pitch) * k;
    const { center, size, fov } = detail
      ? detailFraming(detail, aspect, this.perspective)
      : framing(
          plan,
          this.focus,
          aspect,
          this.yaw,
          this.pitch,
          this.perspective,
        );
    this.size += (size / (this.detail?.zoom ?? this.zoom) - this.size) * k;
    this.center.lerp(center, k);
    this.crop += ((detail ? 1 : 0) - this.crop) * k;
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
