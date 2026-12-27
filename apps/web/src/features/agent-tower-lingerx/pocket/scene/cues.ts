import * as T from "three";
import type { Crew } from "../../crew-director";
import { homeId, type Plan, type Slot } from "../../plan";
import type { SceneInput } from "../../stage-controller";
import { elevation } from "../../tower-builder";

type Seat = Slot & { task?: string; completedAt?: string };
type Snapshot = Plan & { snapshotAt?: string };
// Mirrors Studio's DoneTTL. Never compare a server instant with local time.
const completionWindow = 15_000;

function timestamp(value?: string) {
  if (!value || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(value))
    return;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

// A completion snapshot can drop the task but keep the work item. Only match
// that projection when it identifies exactly one seat in both snapshots.
function previousSeat(s: Seat, before: Seat[], after: Seat[]) {
  const same = (p: Seat) =>
    p.id === s.id && p.room === s.room && p.target === s.target;
  const exact = before.find(
    (p) =>
      same(p) &&
      (s.task
        ? p.task === s.task
        : s.decision
          ? p.decision === s.decision
          : !s.work && !p.work && !p.task && !p.decision),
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
  private latest?: number;
  private baseline = -Infinity;
  private completed = new Map<string, number>();
  private fallbacks = new Set<T.Group>();
  clear() {
    this.bows.clear();
    this.pair = undefined;
    if (this.latest !== undefined) this.baseline = this.latest;
  }
  // A completion can first be masked by running activity, then appear
  // within the same snapshot. Only initial or muted snapshots set a baseline.
  private advance(previous: Snapshot | undefined, next: Snapshot, now: number) {
    const before = timestamp(previous?.snapshotAt);
    const current = timestamp(next.snapshotAt);
    if (this.latest === undefined && before !== undefined) {
      this.latest = before;
      this.baseline = before;
    }
    if (current === undefined) {
      if (this.latest !== undefined || "snapshotAt" in next) return false;
    } else {
      if (this.latest !== undefined && current < this.latest) return false;
      if (before === undefined) this.baseline = current;
      this.latest = current;
    }
    const oldest = (current ?? now) - completionWindow;
    for (const [key, time] of this.completed)
      if (time < oldest) this.completed.delete(key);
    return current === undefined || before !== undefined;
  }
  private fresh(old: Seat, seat: Seat, now: number) {
    const time = timestamp(seat.completedAt);
    if (this.latest !== undefined) {
      if (
        time === undefined ||
        time <= this.baseline ||
        time > this.latest ||
        this.latest - time > completionWindow
      )
        return false;
      if (
        !seat.work &&
        !seat.task &&
        !seat.decision &&
        (old.state !== "working" || (seat.room === homeId && !seat.target))
      )
        return false;
    } else {
      // Older projections have no clock. Require an explicit active task
      // and a matching job, never a transition from mere Room membership.
      if (
        seat.completedAt !== undefined ||
        !old.task ||
        old.state !== "working"
      )
        return false;
    }
    const job =
      time === undefined
        ? { task: old.task }
        : seat.work
          ? { work: seat.work }
          : { task: seat.task, decision: seat.decision };
    const key = JSON.stringify([seat.id, seat.target ?? seat.room, job]);
    const last = this.completed.get(key);
    if (last !== undefined && (time === undefined || time <= last))
      return false;
    this.completed.set(key, time ?? now);
    return true;
  }
  observe(previous: SceneInput | undefined, next: SceneInput, now: number) {
    const active = this.advance(previous?.plan, next.plan, now);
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
      const seats: Seat[] = next.plan.slots;
      for (const s of seats) {
        if (s.state !== "done") continue;
        const old = previousSeat(s, previous.plan.slots, seats);
        if (!old) continue;
        const start =
          old.state === "done" && old.completedAt === s.completedAt
            ? this.bows.get(old.key)
            : active && this.fresh(old, s, now)
              ? now
              : undefined;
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
