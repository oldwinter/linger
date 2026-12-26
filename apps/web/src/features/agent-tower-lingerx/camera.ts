import * as T from "three";
import type { Plan } from "./plan";
import { elevation } from "./tower-builder";
export interface Focus {
  floor: number | null;
  room: string | null;
}
export const overview: Focus = { floor: null, room: null };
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
  const w = suite?.width ?? plan.width + 3,
    d = plan.depth + 1;
  const height = all ? elevation(plan.roof) + 8.6 : 4.8;
  const center = new T.Vector3(
    suite?.x ?? 1.03,
    all ? (elevation(plan.roof) - 1.2) / 2 : elevation(focus.floor!) + 1.86,
    0,
  );
  const horizontal = w * Math.abs(Math.cos(yaw)) + d * Math.abs(Math.sin(yaw));
  const depth = d * Math.abs(Math.cos(yaw)) + w * Math.abs(Math.sin(yaw));
  const vertical = height * Math.cos(pitch) + depth * Math.sin(pitch);
  const fov = 33;
  const fit = Math.max(
    (horizontal / aspect) * (aspect < 0.83 ? 1.13 : 1.19),
    vertical * (all ? 1.16 : 1.26),
  );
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
  focus = overview;
  perspective = false;
  get current() {
    return this.perspective ? this.cinema : this.ortho;
  }
  reset(focus: Focus) {
    this.focus = focus;
    this.zoom = 1;
    this.desiredPitch = focus.floor === null ? 0.19 : 0.285;
    this.desiredYaw = focus.room ? 0.13 : 0.19;
  }
  orbit(dx: number, dy: number) {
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
    this.zoom = T.MathUtils.clamp(
      this.zoom * Math.exp(-delta * 0.001),
      0.72,
      3.6,
    );
  }
  update(plan: Plan, aspect: number, dt: number, reduce: boolean) {
    const k = !this.size || reduce ? 1 : 1 - Math.exp(-dt * 7);
    this.yaw += (this.desiredYaw - this.yaw) * k;
    this.pitch += (this.desiredPitch - this.pitch) * k;
    const { center, size, fov } = framing(
      plan,
      this.focus,
      aspect,
      this.yaw,
      this.pitch,
      this.perspective,
    );
    this.size += (size / this.zoom - this.size) * k;
    this.center.lerp(center, k);
    const half = this.size / 2;
    Object.assign(this.ortho, {
      top: half,
      bottom: -half,
      left: -half * aspect,
      right: half * aspect,
    });
    this.cinema.aspect = aspect;
    const distance = this.perspective
      ? half / Math.tan(T.MathUtils.degToRad(fov / 2))
      : Math.max(75, this.size);
    const c = this.current;
    c.position
      .setFromSphericalCoords(distance, Math.PI / 2 - this.pitch, this.yaw)
      .add(this.center);
    c.lookAt(this.center);
    c.updateProjectionMatrix();
    c.updateMatrixWorld();
  }
}
