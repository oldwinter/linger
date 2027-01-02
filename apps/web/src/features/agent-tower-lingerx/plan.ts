import type { StudioAgentState } from "../live-studio/types";
import type { Outfit } from "./wardrobe";

export type Layout = "auto" | "loft" | "tower";
export type State = StudioAgentState | "conference";
export interface Person {
  id: string;
  name: string;
  outfit: Outfit;
  avatarKey?: string;
  figure?: string;
  lead?: boolean;
  direct?: string;
  engine?: string;
}
export interface Room {
  id: string;
  title: string;
  members: string[];
  state: StudioAgentState;
}
export interface Signal {
  actor: string;
  room?: string;
  state: StudioAgentState;
  decision?: string;
  task?: string;
  work?: string;
  active?: boolean;
  completedAt?: string;
}
export interface HandoffLink {
  fromActor: string;
  toActor: string;
  room?: string;
  kind: "recent_handoff" | "protocol";
  occurredAt?: string;
}
export interface Input {
  people: Person[];
  rooms: Room[];
  signals: Signal[];
  handoffs?: HandoffLink[];
  home: string;
  snapshotAt?: string;
  multiDecisionWorkIds?: ReadonlySet<string>;
  unverifiedDecisionIds?: ReadonlySet<string>;
}
export type Slot = Person & {
  key: string;
  room: string;
  target?: string;
  label: string;
  state: State;
  decision?: string;
  task?: string;
  work?: string;
  completedAt?: string;
  siblings: string[];
  floor: number;
  x: number;
  z: number;
};
export interface Suite {
  id: string;
  title: string;
  slots: Slot[];
  state: State;
  floor: number;
  x: number;
  width: number;
}
export interface Plan {
  suites: Suite[];
  slots: Slot[];
  handoffs?: HandoffLink[];
  width: number;
  depth: number;
  roof: number;
  structureSignature: string;
  snapshotAt?: string;
  multiDecisionWorkIds?: ReadonlySet<string>;
  unverifiedDecisionIds?: ReadonlySet<string>;
}
export const rise = 4.65;
export const homeId = "@studio";
const rank: Record<State, number> = {
  needs_you: 8,
  error: 7,
  working: 6,
  waiting_quota: 5,
  done: 4,
  conference: 3,
  look_around: 2,
  idle: 1,
};
function stateRank(state: State): number {
  return Object.hasOwn(rank, state) ? rank[state] : 0;
}
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function priority(a: Signal, b: Signal) {
  return (
    stateRank(b.state) - stateRank(a.state) ||
    Number(!!b.active) - Number(!!a.active) ||
    compare(a.room ?? "", b.room ?? "") ||
    compare(a.task ?? a.decision ?? "", b.task ?? b.decision ?? "") ||
    compare(a.decision ?? "", b.decision ?? "") ||
    compare(a.work ?? "", b.work ?? "")
  );
}

// A membership and a snapshot describe the same seat. Distinct simultaneous
// task or decision identities within that seat still need their own bodies.
function instances(signals: Signal[]): Signal[] {
  const cards = new Map<string, Signal>();
  const tasks = new Map<string, Signal>();
  const works = new Map<string, Signal>();
  let general: Signal | undefined;
  for (const s of signals.sort(priority)) {
    if (s.decision) {
      // Studio can supply work while only the inbox names the task.
      const card = cards.get(s.decision);
      if (!card) cards.set(s.decision, { ...s });
      else {
        card.task ??= s.task;
        card.work ??= s.work;
      }
    } else if (s.task) {
      const task = tasks.get(s.task);
      if (!task) tasks.set(s.task, { ...s });
      else task.work ??= s.work;
    } else if (s.work) {
      if (!works.has(s.work)) works.set(s.work, s);
    } else general ??= s;
  }

  // One task may have many cards. A work-only card can identify a task
  // only when the reverse link is unique.
  const workByTask = new Map<string, string>();
  const taskByWork = new Map<string, string | undefined>();
  for (const { task, work } of [...tasks.values(), ...cards.values()]) {
    if (!task || !work) continue;
    if (!workByTask.has(task)) workByTask.set(task, work);
    if (!taskByWork.has(work)) taskByWork.set(work, task);
    else if (taskByWork.get(work) !== task) taskByWork.set(work, undefined);
  }
  const result = [...cards.values()];
  const activeTasks = new Set<string>();
  for (const card of result) {
    card.task ??= card.work && taskByWork.get(card.work);
    card.work ??= card.task && workByTask.get(card.task);
    if (card.task) {
      tasks.delete(card.task);
      if (card.active) activeTasks.add(card.task);
    }
    if (card.work) works.delete(card.work);
  }
  // Studio reports one of the pending decisions. Highlight the task as a
  // whole so a different representative cannot renumber its siblings.
  for (const card of result)
    if (card.task && activeTasks.has(card.task)) card.active = true;
  for (const [task, job] of tasks) {
    const status =
      job.work && taskByWork.get(job.work) === task && works.get(job.work);
    result.push(
      status && stateRank(status.state) > stateRank(job.state)
        ? { ...status, task }
        : job,
    );
    if (job.work) works.delete(job.work);
  }
  result.push(...works.values());
  if (!result.length) return general ? [general] : [];
  if (
    general &&
    result.length === 1 &&
    stateRank(general.state) > stateRank(result[0]!.state)
  ) {
    result[0] = {
      ...result[0]!,
      state: general.state,
      completedAt: undefined,
    };
  }
  return result.sort(priority);
}

export function plan(input: Input, layout: Layout): Plan {
  const rooms = [...input.rooms].sort((a, b) => compare(a.id, b.id));
  const grouped = new Map<string, Map<string, Signal[]>>();
  const ids = new Set(rooms.map((r) => r.id));
  function add(s: Signal) {
    const key = s.room && ids.has(s.room) ? s.room : homeId;
    const list = grouped.get(s.actor) ?? new Map<string, Signal[]>();
    const signals = list.get(key) ?? [];
    signals.push(s);
    list.set(key, signals);
    grouped.set(s.actor, list);
  }
  for (const r of rooms)
    for (const actor of r.members)
      add({
        actor,
        room: r.id,
        state: r.state === "working" ? "look_around" : "idle",
      });
  for (const s of input.signals)
    if (s.room || !grouped.has(s.actor) || s.state !== "idle") add(s);
  const seats = new Map<string, Slot[]>();
  for (const person of [...input.people].sort(
    (a, b) => Number(!!b.lead) - Number(!!a.lead) || compare(a.id, b.id),
  )) {
    if (!grouped.has(person.id)) add({ actor: person.id, state: "idle" });
    const all = Array.from(grouped.get(person.id)!, ([room, signals]) => {
      const seats = instances(signals);
      return seats.map((signal) => ({
        signal,
        room,
        shared: seats.length > 1,
      }));
    })
      .flat()
      .sort((a, b) => priority(a.signal, b.signal));
    const keys = all.map(({ room, signal, shared }) =>
      JSON.stringify([
        person.id,
        room,
        shared
          ? signal.task || signal.decision
            ? [signal.task, signal.decision]
            : [null, null, signal.work]
          : "",
      ]),
    );
    all.forEach(({ signal, room }, index) => {
      const list = seats.get(room) ?? [];
      list.push({
        ...person,
        key: keys[index]!,
        room,
        label: person.name + (keys.length > 1 ? "'" + (index + 1) : ""),
        state:
          signal.state === "look_around" && room !== homeId
            ? "conference"
            : signal.state,
        target: signal.room ?? person.direct,
        decision: signal.decision,
        task: signal.task,
        work: signal.work,
        completedAt: signal.completedAt,
        siblings: keys,
        x: 0,
        z: 0,
        floor: 0,
      });
      seats.set(room, list);
    });
  }
  if (!rooms.length || seats.has(homeId))
    rooms.unshift({
      id: homeId,
      title: input.home,
      members: [],
      state: "idle",
    });
  const wings =
    layout === "loft"
      ? Math.min(rooms.length, 4)
      : layout === "tower"
        ? 1
        : Math.min(rooms.length, 2);
  const widest = Math.max(1, ...Array.from(seats.values(), (s) => s.length));
  const cols = Math.min(5, Math.max(3, Math.ceil(Math.sqrt(widest * 2))));
  const width = Math.max(14, wings * (cols * 2.75 + 1.6));
  const rows = Math.ceil(widest / cols);
  const depth = 8.4 + (rows - 1) * 2.9;
  const suites = rooms.map((r, index) => {
    const floor = 2 + Math.floor(index / wings);
    const span = width / Math.min(wings, rooms.length - (floor - 2) * wings);
    const x = -width / 2 + span * ((index % wings) + 0.5);
    const slots = (seats.get(r.id) ?? []).sort(
      (a, b) => Number(!!b.lead) - Number(!!a.lead) || compare(a.key, b.key),
    );
    let state: State = r.state;
    slots.forEach((slot, i) => {
      const count = Math.min(cols, slots.length - Math.floor(i / cols) * cols);
      slot.floor = floor;
      slot.x =
        x + ((i % cols) - (count - 1) / 2) * Math.min(3.3, (span - 1) / count);
      slot.z = -depth / 2 + 2.05 + Math.floor(i / cols) * 2.9;
      if (stateRank(slot.state) > stateRank(state)) state = slot.state;
    });
    return { id: r.id, title: r.title, state, slots, x, width: span, floor };
  });
  const roof = 2 + Math.ceil(rooms.length / wings);
  return {
    suites,
    slots: suites.flatMap((r) => r.slots),
    ...(input.handoffs?.length ? { handoffs: input.handoffs } : {}),
    width,
    depth,
    roof,
    // Live inputs explicitly carry an empty clock before their first poll.
    // A legacy projection lacks the field altogether.
    ...("snapshotAt" in input ? { snapshotAt: input.snapshotAt } : {}),
    multiDecisionWorkIds: input.multiDecisionWorkIds,
    unverifiedDecisionIds: input.unverifiedDecisionIds,
    structureSignature: JSON.stringify([
      width,
      depth,
      roof,
      suites.map((r) => [
        r.id,
        r.floor,
        Math.round(r.x * 100),
        Math.round(r.width * 100),
        r.slots.length >= 5 ? 1 : 0,
      ]),
    ]),
  };
}
