import * as T from "three";
import { agentAvatarAppearance } from "../rooms/members/agent-avatar";
import { disposeTree } from "./geometry";
import { Models, standIn } from "./models";
import type { Plan, Slot } from "./plan";
import type { Action } from "./pose";
import type { CharacterMode } from "./preferences";
import {
  alignFigureToPivot,
  applyProceduralPose,
  createProceduralPoseState,
  type ProceduralPoseState,
} from "./procedural-pose";
import { type FigureCache, type FigureInstance } from "./pocket/figure-model";
import { figureUrl } from "./pocket/figures";
import { elevation, statusColor, type buildTower } from "./tower-builder";
import type { Screens } from "./screens";
import type { Perk } from "./fx";

type Tower = ReturnType<typeof buildTower>;
type Body = Awaited<ReturnType<Models["instance"]>>;
const v = (x: number, y: number, z: number) => new T.Vector3(x, y, z);

const RING_COLOR_SELECTED = new T.Color("#0ea5e9");
const RING_COLOR_HOVER = new T.Color("#38bdf8");
const RING_COLOR_SIBLING = new T.Color("#64ffe4");
const WHITE = new T.Color("#ffffff");
const TINT_SCRATCH = new T.Color();

export function resolveSlotFigure(
  slot: Pick<Slot, "id" | "avatarKey" | "figure">,
): string {
  if (slot.figure && figureUrl(slot.figure)) return slot.figure;
  const appearance = agentAvatarAppearance(slot.avatarKey ?? slot.id, slot.id);
  return figureUrl(appearance.figure) ? appearance.figure : "note_01";
}

function tintFallback(fallback: T.Group, hex?: string) {
  if (hex) {
    TINT_SCRATCH.set(hex).lerp(WHITE, 0.55);
  } else {
    TINT_SCRATCH.copy(WHITE);
  }
  fallback.traverse((obj) => {
    if (
      obj instanceof T.Mesh &&
      obj.material instanceof T.MeshLambertMaterial
    ) {
      obj.material.color.copy(TINT_SCRATCH);
    }
  });
}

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

export interface LoadingProgress {
  loaded: number;
  total: number;
}

export interface CrewUpdateOptions {
  characterMode?: CharacterMode;
  selected?: string | null;
  focusFloor?: number | null;
}

interface Person {
  group: T.Group;
  fallback: T.Group;
  body?: Body;
  figurePivot?: T.Group;
  figureInstance?: FigureInstance;
  figureId: string;
  figureAbort?: AbortController;
  poseState: ProceduralPoseState;
  renderMode: CharacterMode;
  baseScale: number;
  reveal: number;
  outfit: string;
  settledOutfit: boolean;
  slot: Slot;
  ring: T.Mesh<T.RingGeometry, T.MeshBasicMaterial>;
  phase: number;
  elapsed: number;
  path?: ReturnType<typeof route>;
  step: number;
  back: boolean;
  pause: number;
  channel: number;
  badge: T.Group;
  posedOnce: boolean;
  lastAction?: Action;
  lastPoseTime: number;
  lastPosX: number;
  lastPosY: number;
  lastPosZ: number;
  lastRotY: number;
  lastPivotY: number;
}

export class Crew {
  readonly people = new Map<string, Person>();
  private closed = false;
  private journey = 0;
  private passenger?: Person;
  private characterMode: CharacterMode = "bots";
  private scratchSphere = new T.Sphere(new T.Vector3(), 2.2);
  private scratchActiveSiblings = new Set<string>();
  private lastProgress: LoadingProgress = { loaded: -1, total: -1 };
  private scratchPoseTarget: {
    pivot: T.Group;
    bounds: FigureInstance["bounds"];
  } = {
    pivot: new T.Group(),
    bounds: undefined as unknown as FigureInstance["bounds"],
  };
  private scratchPoseInput: {
    action: Action;
    time: number;
    dt: number;
    walkPhase: number;
    reduce: boolean;
    cameraYaw?: number;
    groupYaw?: number;
    beat?: number;
  } = {
    action: "idle",
    time: 0,
    dt: 0,
    walkPhase: 0,
    reduce: false,
  };

  constructor(
    private root: T.Group,
    private models: Models,
    private tower: Tower,
    private screens: Screens,
    private plan: Plan,
    private modelChanged: () => void,
    private onProgress?: (progress: LoadingProgress) => void,
    private figureCache?: FigureCache,
    initialMode: CharacterMode = "bots",
  ) {
    this.characterMode = initialMode;
    this.update(plan, { characterMode: initialMode });
  }

  private createPerson(s: Slot, index: number): Person {
    const group = new T.Group(),
      fallback = standIn(),
      badge = new T.Group();
    group.add(fallback, badge);
    this.root.add(group);
    group.position.set(s.x, elevation(s.floor), s.z);
    const ring = new T.Mesh(
      new T.RingGeometry(0.84, 1.0, 48),
      new T.MeshBasicMaterial({
        color: "#64ffe4",
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
        toneMapped: false,
        side: T.DoubleSide,
      }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.08;
    ring.visible = false;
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
    return {
      group,
      fallback,
      figureId: "",
      poseState: createProceduralPoseState(),
      renderMode: this.characterMode,
      baseScale: 1,
      reveal: 1,
      badge,
      ring,
      outfit: "",
      settledOutfit: false,
      slot: s,
      phase: 0,
      elapsed: -index * 0.91,
      step: 0,
      back: false,
      pause: 0,
      channel: 0,
      posedOnce: false,
      lastAction: undefined,
      lastPoseTime: -Infinity,
      lastPosX: s.x,
      lastPosY: elevation(s.floor),
      lastPosZ: s.z,
      lastRotY: 0,
      lastPivotY: 0,
    };
  }

  /**
   * Rebind all live crew instances onto a newly themed tower shell without
   * disposing or re-decoding Office Bot GLBs or Music Minis.
   */
  rebindTower(nextTower: Tower) {
    this.tower = nextTower;
    for (const p of this.people.values()) {
      const desk = nextTower.desks.get(p.slot.key);
      if (!desk) continue;
      desk.setLamp(statusColor(p.slot.state), 1);
      desk.setChannel(p.channel);
    }
  }

  private clearPersonFigure(person: Person) {
    person.figureAbort?.abort();
    person.figureAbort = undefined;
    if (person.figureInstance) {
      person.figureInstance.release();
      person.figureInstance = undefined;
    }
    if (person.figurePivot) {
      person.figurePivot.removeFromParent();
      person.figurePivot = undefined;
    }
  }

  private clearPersonBody(person: Person) {
    if (person.body) {
      disposeTree(person.body.pivot, true);
      person.body = undefined;
    }
  }

  private disposePerson(person: Person) {
    if (this.passenger === person) this.passenger = undefined;
    this.clearPersonFigure(person);
    this.clearPersonBody(person);
    disposeTree(person.group);
  }

  progress(): LoadingProgress {
    let loaded = 0;
    const total = this.people.size;
    for (const person of this.people.values()) {
      if (person.settledOutfit) loaded++;
    }
    return { loaded, total };
  }

  private emitProgress() {
    if (!this.onProgress) return;
    const next = this.progress();
    if (
      next.loaded !== this.lastProgress.loaded ||
      next.total !== this.lastProgress.total
    ) {
      this.lastProgress = next;
      this.onProgress(next);
    }
  }

  private cancelWalk(person: Person, slot: Slot) {
    if (this.passenger === person) this.passenger = undefined;
    person.path = undefined;
    person.step = 0;
    person.back = false;
    person.pause = 0;
    person.group.position.set(slot.x, elevation(slot.floor), slot.z);
  }

  /**
   * Incrementally diff seats in place when tasks, decisions, character mode,
   * or figure/outfit assignments change — recycling loaded bodies/figures
   * across transitions with zero full tower rebuilds.
   */
  update(plan: Plan, options?: CrewUpdateOptions): boolean {
    this.plan = plan;
    const nextMode = options?.characterMode ?? this.characterMode;
    const modeChanged = nextMode !== this.characterMode;
    this.characterMode = nextMode;
    let membershipChanged = modeChanged;
    const nextKeys = new Set(plan.slots.map((s) => s.key));
    const outgoing: { key: string; person: Person }[] = [];
    for (const [key, person] of this.people) {
      if (!nextKeys.has(key)) outgoing.push({ key, person });
    }
    const nextPeople = new Map<string, Person>();
    for (const [index, slot] of plan.slots.entries()) {
      let person = this.people.get(slot.key);
      if (!person) {
        // Recycle an outgoing seat belonging to the same actor (preferring
        // the same room and visual appearance) so loaded bodies stay intact.
        const targetFigure = resolveSlotFigure(slot);
        const recycleIdx = outgoing.findIndex(
          (o) =>
            o.person.slot.id === slot.id &&
            o.person.slot.room === slot.room &&
            (nextMode === "minis"
              ? o.person.figureId === targetFigure
              : o.person.outfit === slot.outfit),
        );
        const fallbackIdx =
          recycleIdx >= 0
            ? recycleIdx
            : outgoing.findIndex(
                (o) =>
                  o.person.slot.id === slot.id &&
                  o.person.slot.room === slot.room,
              );
        if (fallbackIdx >= 0) {
          const reused = outgoing.splice(fallbackIdx, 1)[0]!;
          person = reused.person;
          const moved =
            person.slot.x !== slot.x ||
            person.slot.z !== slot.z ||
            person.slot.floor !== slot.floor;
          if (moved || person.path) this.cancelWalk(person, slot);
        } else {
          person = this.createPerson(slot, index);
        }
        membershipChanged = true;
      } else if (
        person.slot.x !== slot.x ||
        person.slot.z !== slot.z ||
        person.slot.floor !== slot.floor
      ) {
        // Cancel any active walk/return path so returning agents never settle
        // at obsolete desk coordinates after a layout shift.
        this.cancelWalk(person, slot);
        membershipChanged = true;
      }
      nextPeople.set(slot.key, person);
    }
    for (const { person } of outgoing) {
      this.disposePerson(person);
      membershipChanged = true;
    }
    this.people.clear();
    for (const [key, person] of nextPeople) this.people.set(key, person);

    for (const slot of plan.slots) {
      const person = this.people.get(slot.key)!;
      person.slot = slot;
      const desk = this.tower.desks.get(slot.key);
      if (desk) {
        desk.setLamp(statusColor(slot.state), 1);
        person.channel =
          slot.state === "needs_you"
            ? 4
            : slot.state === "error"
              ? 10
              : slot.state === "working"
                ? desk.index % 4
                : 5 + (desk.index % 6);
        desk.setChannel(person.channel);
      }

      if (nextMode === "minis" && this.figureCache) {
        const targetFigure = resolveSlotFigure(slot);
        if (person.renderMode === "minis" && person.figureId === targetFigure) {
          continue;
        }
        this.clearPersonBody(person);
        this.clearPersonFigure(person);
        person.renderMode = "minis";
        person.outfit = "";
        person.figureId = targetFigure;
        person.settledOutfit = false;
        person.poseState = createProceduralPoseState();
        const appearance = agentAvatarAppearance(
          slot.avatarKey ?? slot.id,
          slot.id,
        );
        tintFallback(person.fallback, appearance.color);
        person.fallback.visible = true;

        const priority =
          options?.selected === slot.key
            ? 100
            : options?.focusFloor !== undefined &&
                options.focusFloor !== null &&
                slot.floor === options.focusFloor
              ? 60
              : slot.state === "needs_you" || slot.state === "working"
                ? 30
                : 10;
        const controller = new AbortController();
        person.figureAbort = controller;
        void this.figureCache
          .instantiate(targetFigure, { priority, signal: controller.signal })
          .then((instance) => {
            if (
              this.closed ||
              controller.signal.aborted ||
              person.renderMode !== "minis" ||
              person.figureId !== targetFigure ||
              this.people.get(person.slot.key) !== person
            ) {
              instance.release();
              return;
            }
            const pivot = new T.Group();
            alignFigureToPivot(instance.root, instance.bounds);
            pivot.add(instance.root);
            person.figureInstance = instance;
            person.figurePivot = pivot;
            person.reveal = 0;
            person.fallback.visible = false;
            person.settledOutfit = true;
            person.group.add(pivot);
            this.emitProgress();
            this.modelChanged();
          })
          .catch(() => {
            if (
              !this.closed &&
              !controller.signal.aborted &&
              person.renderMode === "minis" &&
              person.figureId === targetFigure
            ) {
              person.fallback.visible = true;
              person.settledOutfit = true;
              this.emitProgress();
              this.modelChanged();
            }
          });
        continue;
      }

      // Office Bots mode (default).
      if (person.renderMode === "bots" && person.outfit === slot.outfit) {
        continue;
      }
      this.clearPersonFigure(person);
      person.renderMode = "bots";
      person.figureId = "";
      person.outfit = slot.outfit;
      person.settledOutfit = false;
      tintFallback(person.fallback);
      if (!person.body) person.fallback.visible = true;
      const targetOutfit = slot.outfit;
      void this.models
        .instance(targetOutfit)
        .then((body) => {
          if (!body) {
            if (
              !this.closed &&
              person.renderMode === "bots" &&
              person.outfit === targetOutfit
            ) {
              person.settledOutfit = true;
              this.emitProgress();
            }
            return;
          }
          if (
            this.closed ||
            person.renderMode !== "bots" ||
            person.outfit !== targetOutfit ||
            !this.people.has(person.slot.key) ||
            this.people.get(person.slot.key) !== person
          ) {
            disposeTree(body.pivot, true);
            return;
          }
          this.clearPersonBody(person);
          person.body = body;
          person.baseScale = body.pivot.scale.x;
          person.reveal = 0;
          person.posedOnce = false;
          person.lastAction = undefined;
          person.lastPoseTime = -Infinity;
          person.fallback.visible = false;
          person.settledOutfit = true;
          person.group.add(body.pivot);
          this.emitProgress();
          this.modelChanged();
        })
        .catch(() => {
          if (
            !this.closed &&
            person.renderMode === "bots" &&
            person.outfit === targetOutfit
          ) {
            this.clearPersonBody(person);
            person.fallback.visible = true;
            person.settledOutfit = true;
            this.emitProgress();
            this.modelChanged();
          }
        });
    }
    this.emitProgress();
    return membershipChanged;
  }

  tick(
    time: number,
    dt: number,
    focus: number | null,
    selected: string | null,
    perk: Perk | null,
    target: string | null,
    reduce: boolean,
    options?: {
      hover?: string | null;
      detail?: boolean;
      onlyKey?: string | null;
      frustum?: T.Frustum;
      floorVisible?: (floor: number) => boolean;
      isBowing?: (key: string) => boolean;
      cameraPosition?: T.Vector3;
    },
  ) {
    let i = 0;
    let moving = false;
    const hover = options?.hover ?? null;
    const detail = options?.detail ?? false;
    const onlyKey = options?.onlyKey;
    const frustum = options?.frustum;
    const floorVisible = options?.floorVisible;
    const cameraPosition = options?.cameraPosition;
    const selectedPerson = selected ? this.people.get(selected) : undefined;
    const hoverPerson = hover ? this.people.get(hover) : undefined;
    const activeSiblings = this.scratchActiveSiblings;
    activeSiblings.clear();
    if (selectedPerson) {
      for (const sibling of selectedPerson.slot.siblings)
        activeSiblings.add(sibling);
    }
    if (hoverPerson) {
      for (const sibling of hoverPerson.slot.siblings)
        activeSiblings.add(sibling);
    }
    const maxFocusY = focus === null ? Infinity : elevation(focus) + 0.1;

    for (const p of this.people.values()) {
      const { group, slot: s } = p,
        pos = group.position,
        desk = this.tower.desks.get(s.key);
      if (!desk) continue;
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
        pos.set(s.x, elevation(s.floor), s.z);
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
            pos.set(s.x, elevation(s.floor), s.z);
          } else {
            p.back = true;
            p.step = path.length - 2;
            p.pause = 5.5;
          }
        } else if (p.pause <= 0) {
          const distance = pos.distanceTo(next),
            vertical = Math.abs(pos.y - next.y) > 0.001;
          const delta = Math.min(
            distance,
            (vertical ? 4.6 : treat === "boss" ? 4 : 1.64) * dt,
          );
          if (!vertical && distance > 0.01) {
            group.rotation.y = Math.atan2(next.x - pos.x, next.z - pos.z);
            action = "walk";
            p.phase = (p.phase + delta / (p.body?.stride ?? 1)) % 1;
          } else action = "stand";
          if (delta > 0) moving = true;
          pos.lerp(next, distance ? delta / distance : 1);
          if (pos.x > this.plan.width / 2) this.tower.lift.position.y = pos.y;
          if (distance <= delta + 0.001) p.step += p.back ? -1 : 1;
        } else {
          action = p.back ? p.path.action : "stand";
          group.rotation.y = p.back && action === "play" ? Math.PI : 0;
          p.pause -= dt;
        }
      } else {
        const targetYaw =
          s.state === "conference" ? Math.sign(-s.x) * 0.47 : 0.08;
        if (Math.abs(group.rotation.y - targetYaw) > 0.002) {
          group.rotation.y = T.MathUtils.lerp(
            group.rotation.y,
            targetYaw,
            reduce ? 1 : Math.min(1, dt * 7),
          );
          if (Math.abs(group.rotation.y - targetYaw) <= 0.002) {
            group.rotation.y = targetYaw;
          } else {
            moving = true;
          }
        }
        if (treat === "coffee") action = "sip";
        if (treat === "confetti") action = "done";
        if (treat === "whip" || treat === "boss") action = "working";
      }
      const seatOut = !!p.path || action === "done" || action === "sip";
      const targetChairYaw = seatOut ? 1.18 : 0;
      if (Math.abs(chair.rotation.y - targetChairYaw) > 0.002) {
        chair.rotation.y = T.MathUtils.lerp(
          chair.rotation.y,
          targetChairYaw,
          reduce ? 1 : Math.min(1, dt * 7),
        );
        if (Math.abs(chair.rotation.y - targetChairYaw) <= 0.002) {
          chair.rotation.y = targetChairYaw;
        } else {
          moving = true;
        }
      }
      chair.position.x = s.x + chair.rotation.y * 0.53;
      chair.sync();

      const onVisibleFloor =
        !floorVisible || p.path !== undefined || floorVisible(s.floor);
      const allowedByDetail =
        onlyKey === undefined || onlyKey === null || s.key === onlyKey;
      const posY = pos.y;
      group.visible = allowedByDetail && onVisibleFloor && posY <= maxFocusY;
      if (!group.visible) {
        p.ring.visible = false;
        continue;
      }

      // Selection, hover, and sibling rings for all agents (including single-seat).
      if (detail) {
        p.ring.visible = false;
      } else {
        const isSelected = s.key === selected;
        const isHovered = s.key === hover && !isSelected;
        const hasSiblings = s.siblings.length > 1;
        const isSiblingOfActive = hasSiblings && activeSiblings.has(s.key);
        if (isSelected) {
          p.ring.visible = true;
          p.ring.material.color.copy(RING_COLOR_SELECTED);
          p.ring.material.opacity = reduce
            ? 0.92
            : 0.8 + 0.14 * Math.sin(t * 3.2);
          p.ring.scale.setScalar(
            reduce ? 1.04 : 1.03 + 0.03 * Math.sin(t * 3.2),
          );
        } else if (isHovered) {
          p.ring.visible = true;
          p.ring.material.color.copy(RING_COLOR_HOVER);
          p.ring.material.opacity = 0.62;
          p.ring.scale.setScalar(0.99);
        } else if (hasSiblings) {
          p.ring.visible = true;
          p.ring.material.color.copy(RING_COLOR_SIBLING);
          p.ring.material.opacity = isSiblingOfActive ? 0.78 : 0.36;
          p.ring.scale.setScalar(1);
        } else {
          p.ring.visible = false;
        }
      }

      // Gate CPU bone skinning & procedural animation outside the active frustum.
      if (frustum && !p.path) {
        this.scratchSphere.center.set(pos.x, posY + 1.2, pos.z);
        if (!frustum.intersectsSphere(this.scratchSphere)) continue;
      }

      const beat = treat === "vinyl" ? Math.abs(Math.sin(t * 6)) * 0.16 : 0;
      p.badge.visible =
        !!s.lead || ["cursor", "dsh", "pi", "hermes"].includes(s.engine ?? "");
      p.badge.position.y = beat;

      if (p.figurePivot && p.figureInstance) {
        this.scratchPoseTarget.pivot = p.figurePivot;
        this.scratchPoseTarget.bounds = p.figureInstance.bounds;
        this.scratchPoseInput.action = action;
        this.scratchPoseInput.time = t;
        this.scratchPoseInput.dt = dt;
        this.scratchPoseInput.walkPhase = p.phase;
        this.scratchPoseInput.reduce = reduce;
        this.scratchPoseInput.cameraYaw = cameraPosition
          ? Math.atan2(cameraPosition.x - pos.x, cameraPosition.z - pos.z)
          : undefined;
        this.scratchPoseInput.groupYaw = group.rotation.y;
        this.scratchPoseInput.beat = beat;
        applyProceduralPose(
          this.scratchPoseTarget,
          p.poseState,
          this.scratchPoseInput,
        );
        if (p.reveal < 1) {
          p.reveal = reduce ? 1 : Math.min(1, p.reveal + dt * 4.5);
          const eased = 1 - (1 - p.reveal) ** 3;
          p.figurePivot.scale.multiplyScalar(0.84 + 0.16 * eased);
          if (p.reveal < 1) moving = true;
        }
      } else {
        // Gentle scale-in reveal when a streamed Office Bot GLTF body arrives.
        let scaleRevealing = false;
        if (p.body && p.reveal < 1) {
          p.reveal = reduce ? 1 : Math.min(1, p.reveal + dt * 4.5);
          const eased = 1 - (1 - p.reveal) ** 3;
          p.body.pivot.scale.setScalar(p.baseScale * (0.84 + 0.16 * eased));
          scaleRevealing = true;
          if (p.reveal < 1) moving = true;
        }
        if (p.body) {
          const movedRoot =
            scaleRevealing ||
            Math.abs(pos.x - p.lastPosX) > 0.0005 ||
            Math.abs(pos.y - p.lastPosY) > 0.0005 ||
            Math.abs(pos.z - p.lastPosZ) > 0.0005 ||
            Math.abs(group.rotation.y - p.lastRotY) > 0.0005 ||
            beat > 0;
          const actionChanged = action !== p.lastAction;
          const isBowing = Boolean(options?.isBowing?.(s.key));
          const highPriority =
            detail ||
            s.key === selected ||
            !!p.path ||
            s.state === "needs_you" ||
            isBowing ||
            actionChanged ||
            !!treat ||
            !p.posedOnce;
          const shouldAnimate = reduce
            ? !p.posedOnce || movedRoot || actionChanged
            : highPriority || t - p.lastPoseTime >= 0.066;
          if (shouldAnimate) {
            const poseDt = reduce
              ? 10
              : p.posedOnce
                ? Math.min(0.1, Math.max(dt, t - p.lastPoseTime))
                : dt;
            p.body.animate(action, t, p.phase, poseDt);
            p.body.pivot.position.y += beat;
            p.posedOnce = true;
            p.lastAction = action;
            p.lastPoseTime = t;
          } else if (movedRoot) {
            p.body.markDirty?.();
          }
          p.lastPosX = pos.x;
          p.lastPosY = pos.y;
          p.lastPosZ = pos.z;
          p.lastRotY = group.rotation.y;
          p.lastPivotY = p.body.pivot.position.y;
        }
      }
      p.fallback.rotation.z = reduce ? 0 : Math.sin(t * 2) * 0.043;
      desk.setLamp(
        statusColor(s.state),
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
    for (const p of this.people.values()) {
      this.clearPersonFigure(p);
      this.clearPersonBody(p);
    }
    this.people.clear();
  }
}
