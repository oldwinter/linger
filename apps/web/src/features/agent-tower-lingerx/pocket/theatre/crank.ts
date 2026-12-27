import { Vector2 } from "three";
import { clamp } from "./score.js";

export interface Grip {
  knob: { x: number; y: number };
  center: { x: number; y: number };
}

export class Stroke {
  readonly id: number;
  readonly origin: Vector2;
  private point: Vector2;
  private axis: boolean;
  distance = 0;
  moving = false;
  velocity = 0;
  at: number;

  constructor(
    event: PointerEvent,
    private previous: Vector2,
    readonly hand: boolean,
    readonly caught: boolean,
  ) {
    this.id = event.pointerId;
    this.at = event.timeStamp;
    this.origin = new Vector2(event.clientX, event.clientY);
    this.point = this.origin.clone();
    this.axis = previous.length() < 0.28;
  }

  // The last event can carry the entire stroke. Reject tremor by measuring net
  // travel, but admit a single steady pixel on a slow release.
  track(event: PointerEvent, cur: Vector2) {
    const next = new Vector2(event.clientX, event.clientY);
    const travel = next.distanceTo(this.point);
    if (travel < 0.001 && (this.moving || event.type !== "pointerup")) return 0;
    this.distance += travel;
    this.point = next;
    if (!this.hand) return 0;
    if (!this.moving) {
      const reach = next.distanceTo(this.origin);
      const steady =
        event.type === "pointerup" &&
        event.timeStamp - this.at >= 68 &&
        this.distance <= reach * 1.05;
      if (reach < (steady ? 1 : 2)) return 0;
      this.moving = true;
    }
    const prev = this.previous;
    this.previous = cur;
    if (this.axis || cur.length() < 0.28) {
      this.axis = cur.length() <= 0.4;
      this.velocity = 0;
      return 0;
    }
    const dv = cur.clone().sub(prev);
    const u = clamp(-prev.dot(dv) / Math.max(1e-10, dv.lengthSq()));
    const nearHub = prev.clone().addScaledVector(dv, u).length() < 0.23;
    const amount = Math.atan2(prev.cross(cur), prev.dot(cur)) / (2 * Math.PI);
    // Large coalesced chords need both a direction and clearance. Never coast
    // through the axis, across an ambiguous chord, or on a wide jump.
    if (nearHub || Math.abs(amount) > 165 / 360) {
      this.velocity = 0;
      return 0;
    }
    const elapsed = Math.max(0.004, (event.timeStamp - this.at) / 1000);
    this.velocity =
      Math.abs(amount) > 0.248
        ? 0
        : 0.26 * this.velocity + 0.74 * clamp(amount / elapsed, -2.35, 2.35);
    this.at = event.timeStamp;
    return amount;
  }
}

export function bindCrank(
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  actions: {
    position: () => Grip;
    grip: (point: Vector2) => Vector2;
    grab: () => boolean;
    advance: (delta: number) => void;
    release: (velocity: number) => void;
    hit: (point: Vector2, event: PointerEvent) => void;
    cancel: () => void;
  },
) {
  let drag: Stroke | undefined;
  function point(e: PointerEvent) {
    const { left, top, width, height } = canvas.getBoundingClientRect();
    return new Vector2(
      ((e.clientX - left) * 2) / width - 1,
      1 - ((e.clientY - top) * 2) / height,
    );
  }
  function near(p: Vector2) {
    const { knob, center } = actions.position();
    const { width, height } = canvas.getBoundingClientRect();
    const size = Math.max(30, Math.min(height, width / 1.5) * 0.061);
    const distance = (v: { x: number; y: number }) =>
      Math.hypot(((p.x - v.x) * width) / 2, ((p.y - v.y) * height) / 2);
    return distance(knob) < size || distance(center) < size * 0.95;
  }
  const options = { signal };
  canvas.addEventListener(
    "pointerdown",
    (e) => {
      if (!e.isPrimary || e.button !== 0 || drag) return;
      canvas.focus({ preventScroll: true });
      const p = point(e),
        hand = near(p);
      const caught = hand && actions.grab();
      canvas.setPointerCapture(e.pointerId);
      drag = new Stroke(e, actions.grip(p), hand, caught);
      if (hand) canvas.style.cursor = "grabbing";
    },
    options,
  );
  function track(entry: PointerEvent) {
    const delta = drag?.track(entry, actions.grip(point(entry)));
    if (delta) actions.advance(delta);
  }
  canvas.addEventListener(
    "pointermove",
    (e) => {
      if (!drag) {
        canvas.style.cursor = near(point(e)) ? "grab" : "pointer";
        return;
      }
      if (drag.id !== e.pointerId) return;
      const events = e.getCoalescedEvents?.();
      if (events?.length) events.forEach(track);
      else track(e);
    },
    options,
  );
  function clear() {
    const id = drag?.id;
    drag = undefined;
    if (id !== undefined && canvas.hasPointerCapture(id))
      canvas.releasePointerCapture(id);
    canvas.style.cursor = "pointer";
  }
  canvas.addEventListener(
    "pointerup",
    (e) => {
      if (drag?.id !== e.pointerId) return;
      const d = drag,
        wasMoving = d.moving;
      track(e);
      clear();
      if (!d.hand) {
        if (d.distance < 5) actions.hit(point(e), e);
        return;
      }
      if (d.distance < 1 && !d.caught) actions.advance(0.125);
      actions.release(wasMoving && e.timeStamp - d.at < 68 ? d.velocity : 0);
    },
    options,
  );
  for (const type of ["pointercancel", "lostpointercapture"] as const)
    canvas.addEventListener(
      type,
      (e) => {
        if (drag?.id === e.pointerId) actions.cancel();
      },
      options,
    );
  return { clear, active: () => !!drag };
}
