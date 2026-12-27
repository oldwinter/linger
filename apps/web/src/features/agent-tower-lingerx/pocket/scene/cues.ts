import * as T from "three";
import type { Crew } from "../../crew-director";
import type { Slot } from "../../plan";
import type { SceneInput } from "../../stage-controller";
import { elevation } from "../../tower-builder";

type Seat = Slot & { task?: string };

// A completion snapshot can drop the task but keep the work item. Only match
// that projection when it identifies exactly one seat in both snapshots.
function previousSeat(s: Seat, before: Seat[], after: Seat[]) {
  const same = (p: Seat) => p.id === s.id && p.room === s.room;
  const exact = before.find(
    (p) =>
      same(p) &&
      (s.task
        ? p.task === s.task
        : s.decision
          ? p.decision === s.decision
          : !s.work && !p.work && !p.task && !p.decision && p.key === s.key),
  );
  if (exact)
    return exact.work && s.work && exact.work !== s.work ? undefined : exact;
  if (!s.work) return;
  const matches = (p: Seat) => same(p) && p.work === s.work;
  const previous = before.filter(matches);
  if (previous.length !== 1 || after.filter(matches).length !== 1) return;
  const old = previous[0]!;
  if (old.task && s.task && old.task !== s.task) return;
  if (old.decision && s.decision && old.decision !== s.decision) return;
  return old;
}

function pulse() {
  const ring = new T.Mesh(
    new T.TorusGeometry(1, 0.055, 6, 48),
    new T.MeshBasicMaterial({
      color: "#ffc16a",
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    }),
  );
  ring.visible = false;
  return ring;
}

export class DeskCues {
  readonly rings = [pulse(), pulse()];
  private pair?: { keys: string[]; start: number };
  private bows = new Map<string, number>();
  private fallbacks = new Set<T.Group>();
  clear() {
    this.bows.clear();
    this.pair = undefined;
  }
  observe(previous: SceneInput | undefined, next: SceneInput, now: number) {
    if (
      !previous ||
      next.reduce ||
      next.pocket?.suspended ||
      previous.pocket?.suspended
    ) {
      this.clear();
      return;
    }
    if (previous.plan !== next.plan) {
      const pending = new Map<string, number>();
      for (const s of next.plan.slots) {
        if (s.state !== "done") continue;
        const old = previousSeat(s, previous.plan.slots, next.plan.slots);
        if (!old) continue;
        const start = old.state === "done" ? this.bows.get(old.key) : now;
        if (start !== undefined) pending.set(s.key, start);
      }
      this.bows = pending;
    }
    if (previous.selected === next.selected) return;
    const from = previous.plan.slots.find((s) => s.key === previous.selected);
    const to = next.plan.slots.find((s) => s.key === next.selected);
    this.pair =
      from && to && from.id === to.id && to.siblings.includes(from.key)
        ? { keys: [from.key, to.key], start: now }
        : undefined;
  }
  // The rig restores its sampled pose on every tick before this additive nod.
  tick(now: number, crew: Crew, camera: T.Camera, close: boolean) {
    for (const fallback of this.fallbacks) fallback.rotation.x = 0;
    this.fallbacks.clear();
    for (const [key, start] of this.bows) {
      const person = crew.people.get(key);
      const u = T.MathUtils.clamp((now - start) / 680, 0, 1);
      if (u >= 1) {
        this.bows.delete(key);
        continue;
      }
      if (person?.group.visible) {
        const nod = 0.32 * Math.sin(Math.PI * u) ** 2;
        person.body?.pivot.getObjectByName("Head")?.rotateX(nod);
        person.fallback.rotation.x = nod;
        this.fallbacks.add(person.fallback);
      }
    }
    const pair = this.pair;
    this.rings.forEach((ring, i) => {
      ring.visible = false;
      if (!pair) return;
      const u = (now - pair.start - i * 130) / 860;
      if (u < 0 || u >= 1) return;
      const seat = crew.people.get(pair.keys[i]!)?.slot;
      if (!seat) return;
      ring.visible = true;
      ring.position.set(
        seat.x - 0.82,
        elevation(seat.floor) + 1.66,
        seat.z + 1.06,
      );
      ring.quaternion.copy(camera.quaternion);
      ring.scale.setScalar(0.18 + (close ? 0.18 : 0.51) * (1 - (1 - u) ** 2));
      ring.material.opacity = 0.9 * Math.sin(Math.PI * u);
    });
    if (pair && now - pair.start > 990) this.pair = undefined;
  }
}
