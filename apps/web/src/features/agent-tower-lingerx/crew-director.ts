import * as T from "three";
import { disposeTree } from "./geometry";
import { Models, standIn } from "./models";
import type { Plan, Slot } from "./plan";
import type { Action } from "./pose";
import { elevation, statusColor, type buildTower } from "./tower-builder";
import type { Screens } from "./screens";
import type { Perk } from "./fx";

type Tower = ReturnType<typeof buildTower>;
type Body = Awaited<ReturnType<Models["instance"]>>;
const v = (x: number, y: number, z: number) => new T.Vector3(x, y, z);

// A* over the inter-desk aisles, perimeter paths and lift landing.
export function pathToLift(slot: Slot, plan: Plan) {
  const y = elevation(slot.floor),
    w = plan.width / 2;
  const nodes: T.Vector3[] = [],
    edges: number[][] = [];
  function add(x: number, z: number) {
    nodes.push(v(x, y, z));
    edges.push([]);
    return nodes.length - 1;
  }
  function join(a: number, b: number) {
    edges[a]!.push(b);
    edges[b]!.push(a);
  }
  const start = add(slot.x, slot.z),
    aisle = add(slot.x, slot.z - 0.94);
  join(start, aisle);
  const end = add(w + 1.27, 0);
  for (const x of [-w + 0.35, w - 0.35]) {
    const side = add(x, slot.z - 0.94),
      corner = add(x, plan.depth / 2 - 0.41),
      landing = add(w + 0.08, plan.depth / 2 - 0.41),
      door = add(w + 0.08, 0);
    join(aisle, side);
    join(side, corner);
    join(corner, landing);
    join(landing, door);
    join(door, end);
    if (x > 0) join(side, door);
  }
  const queue = [start],
    dist = new Map([[start, 0]]),
    prev = new Map<number, number>();
  const score = (id: number) =>
    dist.get(id)! + nodes[id]!.distanceTo(nodes[end]!);
  while (queue.length) {
    queue.sort((a, b) => score(a) - score(b));
    const id = queue.shift()!;
    if (id === end) break;
    for (const next of edges[id]!) {
      const cost = dist.get(id)! + nodes[next]!.distanceTo(nodes[id]!);
      if (cost >= (dist.get(next) ?? Infinity)) continue;
      dist.set(next, cost);
      prev.set(next, id);
      queue.push(next);
    }
  }
  const path = [nodes[end]!];
  for (let n = end; prev.has(n); ) {
    n = prev.get(n)!;
    path.unshift(nodes[n]!);
  }
  return path;
}
function route(slot: Slot, plan: Plan, index: number) {
  const target = index % 5;
  const floor = target === 3 ? plan.roof : 1,
    w = plan.width / 2,
    d = plan.depth / 2;
  const path = pathToLift(slot, plan);
  if (target === 4) {
    const peer = plan.slots.find(
      (s) => s.floor === slot.floor && s.state === "working" && s.z === slot.z,
    );
    if (peer)
      return {
        points: [
          path[0]!,
          path[1]!,
          v(peer.x + 0.6, elevation(peer.floor), peer.z - 0.88),
        ],
        action: "stand" as const,
      };
  }
  const y = elevation(floor);
  const goal = [
    [-w * 0.55, -d + 3.45],
    [w * 0.28, -d + 2.72],
    [0, d - 2],
    [0, 1.39],
    [-w * 0.34, -d + 3.36],
  ][target]!;
  path.push(v(w + 1.27, y, 0), v(goal[0]!, y, 0), v(goal[0]!, y, goal[1]!));
  return {
    points: path,
    action: (["sip", "play", "sofa", "stand", "sip"] as const)[target]!,
  };
}
interface Person {
  group: T.Group;
  fallback: T.Group;
  body?: Body;
  outfit: string;
  slot: Slot;
  ring: T.Mesh;
  phase: number;
  elapsed: number;
  path?: ReturnType<typeof route>;
  step: number;
  back: boolean;
  pause: number;
  channel: number;
  badge: T.Group;
}
export class Crew {
  readonly people = new Map<string, Person>();
  private closed = false;
  private journey = 0;
  private passenger?: Person;
  constructor(
    private root: T.Group,
    private models: Models,
    private tower: Tower,
    private screens: Screens,
    private plan: Plan,
    private modelChanged: () => void,
  ) {
    plan.slots.forEach((s, index) => {
      const group = new T.Group(),
        fallback = standIn(),
        badge = new T.Group();
      group.add(fallback, badge);
      root.add(group);
      group.position.set(s.x, elevation(s.floor), s.z);
      const ring = new T.Mesh(
        new T.RingGeometry(0.78, 0.86, 48),
        new T.MeshBasicMaterial({
          color: "#64ffe4",
          transparent: true,
          opacity: 0.78,
          depthWrite: false,
          side: T.DoubleSide,
        }),
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.06;
      group.add(ring);
      const mark = new T.Mesh(
        new T.OctahedronGeometry(0.125),
        new T.MeshStandardMaterial({
          color: ["#ffc151", "#88d4ff", "#d1a1fe", "#5de6c5", "#ff9276"][
            ["cursor", "dsh", "hermes", "pi"].indexOf(s.engine ?? "") + 1
          ],
          metalness: 0.55,
          roughness: 0.25,
        }),
      );
      mark.position.set(-0.54, 1.1, 0.48);
      badge.add(mark);
      const person: Person = {
        group,
        fallback,
        badge,
        ring,
        outfit: "",
        slot: s,
        phase: 0,
        elapsed: -index * 0.91,
        step: 0,
        back: false,
        pause: 0,
        channel: 0,
      };
      this.people.set(s.key, person);
    });
    this.update(plan);
  }
  update(plan: Plan) {
    this.plan = plan;
    for (const slot of plan.slots) {
      const person = this.people.get(slot.key)!;
      person.slot = slot;
      person.ring.visible = slot.siblings.length > 1;
      const desk = this.tower.desks.get(slot.key)!;
      desk.lamp.material.color.set(statusColor(slot.state));
      person.channel =
        slot.state === "needs_you"
          ? 4
          : slot.state === "error"
            ? 10
            : slot.state === "working"
              ? desk.index % 4
              : 5 + (desk.index % 6);
      this.screens.channel(desk.monitor, person.channel);
      this.screens.channel(desk.back, person.channel);
      if (person.outfit === slot.outfit) continue;
      person.outfit = slot.outfit;
      void this.models
        .instance(slot.outfit)
        .then((body) => {
          if (!body) return;
          if (this.closed || person.outfit !== slot.outfit) {
            disposeTree(body.pivot, true);
            return;
          }
          if (person.body) disposeTree(person.body.pivot, true);
          person.body = body;
          person.fallback.visible = false;
          person.group.add(body.pivot);
          this.modelChanged();
        })
        .catch(() => {
          if (!this.closed && person.outfit === slot.outfit) {
            if (person.body) disposeTree(person.body.pivot, true);
            person.body = undefined;
            person.fallback.visible = true;
            this.modelChanged();
          }
        });
    }
  }
  tick(
    time: number,
    dt: number,
    focus: number | null,
    selected: string | null,
    perk: Perk | null,
    target: string | null,
    reduce: boolean,
  ) {
    let i = 0;
    let moving = false;
    for (const p of this.people.values()) {
      const { group, slot: s } = p,
        desk = this.tower.desks.get(s.key)!;
      const treat = target && target !== s.key ? null : perk;
      const t = reduce ? 0 : time + i++ * 0.72;
      const away =
        !reduce &&
        s.state === "idle" &&
        !focus &&
        selected !== s.key &&
        treat !== "boss" &&
        treat !== "whip";
      p.elapsed = away ? p.elapsed + dt : 0;
      let action: Action = s.state;
      const chair = desk.chair;
      if (!p.path && away && p.elapsed > 8 && !this.passenger) {
        p.path = route(s, this.plan, this.journey++);
        p.step = 1;
        p.pause = 0.85;
        p.back = false;
        this.passenger = p;
      }
      if (reduce && p.path) {
        group.position.set(s.x, elevation(s.floor), s.z);
        p.path = undefined;
        this.passenger = undefined;
        moving = true;
      }
      if (p.path) {
        const path = p.path.points;
        if (!away && !p.back) {
          p.back = true;
          p.step = Math.max(0, p.step - 1);
          p.pause = 0;
        }
        const next = path[p.step];
        if (!next) {
          if (p.back) {
            p.path = undefined;
            p.elapsed = 0;
            this.passenger = undefined;
          } else {
            p.back = true;
            p.step = path.length - 2;
            p.pause = 5.5;
          }
        } else if (p.pause <= 0) {
          const distance = group.position.distanceTo(next),
            vertical = Math.abs(group.position.y - next.y) > 0.001;
          const delta = Math.min(
            distance,
            (vertical ? 4.6 : treat === "boss" ? 4 : 1.64) * dt,
          );
          if (!vertical && distance > 0.01) {
            group.rotation.y = Math.atan2(
              next.x - group.position.x,
              next.z - group.position.z,
            );
            action = "walk";
            p.phase = (p.phase + delta / (p.body?.stride ?? 1)) % 1;
          } else action = "stand";
          if (delta > 0) moving = true;
          group.position.lerp(next, distance ? delta / distance : 1);
          if (group.position.x > this.plan.width / 2)
            this.tower.lift.position.y = group.position.y;
          if (distance <= delta + 0.001) p.step += p.back ? -1 : 1;
        } else {
          action = p.back ? p.path.action : "stand";
          group.rotation.y = p.back && action === "play" ? Math.PI : 0;
          p.pause -= dt;
        }
      } else {
        group.rotation.y = T.MathUtils.lerp(
          group.rotation.y,
          s.state === "conference" ? Math.sign(-s.x) * 0.47 : 0.08,
          reduce ? 1 : Math.min(1, dt * 7),
        );
        if (treat === "coffee") action = "sip";
        if (treat === "confetti") action = "done";
        if (treat === "whip" || treat === "boss") action = "working";
      }
      const seatOut = !!p.path || action === "done" || action === "sip";
      chair.rotation.y = T.MathUtils.lerp(
        chair.rotation.y,
        seatOut ? 1.18 : 0,
        reduce ? 1 : Math.min(1, dt * 7),
      );
      chair.position.x = s.x + chair.rotation.y * 0.53;
      group.visible =
        focus === null || group.position.y <= elevation(focus) + 0.1;
      if (!group.visible) continue;
      const beat = treat === "vinyl" ? Math.abs(Math.sin(t * 6)) * 0.16 : 0;
      p.badge.visible =
        !!s.lead || ["cursor", "dsh", "pi", "hermes"].includes(s.engine ?? "");
      p.badge.position.y = beat;
      p.body?.animate(action, t, p.phase, dt);
      if (p.body) p.body.pivot.position.y += beat;
      p.fallback.rotation.z = Math.sin(t * 2) * 0.043;
      desk.lamp.scale.setScalar(
        s.state === "needs_you"
          ? 1.32 + Math.sin(t * 4) * 0.38
          : s.state === "waiting_quota"
            ? 0.66
            : 1,
      );
    }
    return moving;
  }
  dispose() {
    this.closed = true;
    for (const p of this.people.values())
      if (p.body) disposeTree(p.body.pivot, true);
    this.people.clear();
  }
}
