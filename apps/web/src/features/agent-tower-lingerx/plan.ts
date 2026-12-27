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
}
export interface Input {
  people: Person[];
  rooms: Room[];
  signals: Signal[];
  home: string;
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
  width: number;
  depth: number;
  roof: number;
  structureSignature: string;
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
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function priority(a: Signal, b: Signal) {
  return (
    rank[b.state] - rank[a.state] ||
    Number(!!b.active) - Number(!!a.active) ||
    compare(a.room ?? "", b.room ?? "") ||
    compare(a.task ?? a.decision ?? "", b.task ?? b.decision ?? "")
  );
}

// A membership and a snapshot describe the same seat. Distinct simultaneous
// task or decision identities within that seat still need their own bodies.
function instances(signals: Signal[]): Signal[] {
  const tasks = new Map<string, Signal>();
  for (const s of signals.filter((s) => s.task).sort(priority)) {
    const old = tasks.get(s.task!);
    if (!old) tasks.set(s.task!, s);
    else if (s.work && !old.work) tasks.set(s.task!, { ...old, work: s.work });
  }
  const jobs = [...tasks.values()];
  // The inbox can identify a task even when the same snapshot or waiting
  // item only names a shared work item. Resolve those copies before seating.
  const cards = new Map<string, Signal>();
  for (const s of signals.filter((s) => s.decision).sort(priority)) {
    const old = cards.get(s.decision!);
    if (!old || (!old.task && (s.task || (!old.work && s.work))))
      cards.set(s.decision!, s);
  }
  const pending = [...cards.values()].sort(
    (a, b) => Number(!!b.task) - Number(!!a.task) || priority(a, b),
  );
  const assigned = new Set<string>();
  const result = jobs.map<Signal>((job) => {
    const card = pending.find(
      (s) =>
        !assigned.has(s.decision!) &&
        (s.task
          ? s.task === job.task
          : s.work &&
            s.work === job.work &&
            jobs.filter((other) => other.work === s.work).length === 1),
    );
    if (!card) return { ...job, decision: undefined };
    assigned.add(card.decision!);
    return { ...job, ...card, work: card.work ?? job.work, task: job.task };
  });
  for (const card of pending)
    if (!assigned.has(card.decision!)) {
      result.push(card);
      assigned.add(card.decision!);
    }
  const first = signals.sort(priority)[0];
  if (!result.length) return first ? [first] : [];
  if (first && rank[first.state] > rank[result[0]!.state] && !first.decision)
    result[0] = {
      ...result[0]!,
      ...first,
      work: first.work ?? result[0]!.work,
    };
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
    const all = Array.from(grouped.get(person.id)!, ([room, signals]) =>
      instances(signals).map((signal) => ({ signal, room })),
    )
      .flat()
      .sort((a, b) => priority(a.signal, b.signal));
    const keys = all.map(({ room, signal }) =>
      JSON.stringify([
        person.id,
        room,
        all.filter((a) => a.room === room).length > 1
          ? [signal.task, signal.decision]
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
      if (rank[slot.state] > rank[state]) state = slot.state;
    });
    return { id: r.id, title: r.title, state, slots, x, width: span, floor };
  });
  const roof = 2 + Math.ceil(rooms.length / wings);
  return {
    suites,
    slots: suites.flatMap((r) => r.slots),
    width,
    depth,
    roof,
    structureSignature: JSON.stringify([
      width,
      depth,
      roof,
      suites.map((r) => [r.id, r.floor, r.slots.map((s) => s.key)]),
    ]),
  };
}
