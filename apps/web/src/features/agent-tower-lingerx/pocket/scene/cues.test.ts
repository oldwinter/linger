import * as T from "three";
import { describe, expect, it } from "vitest";
import { overview } from "../../camera";
import type { Crew } from "../../crew-director";
import { plan, type Slot } from "../../plan";
import { Resonance } from "../../resonance";
import type { SceneInput } from "../../stage-controller";
import { DeskCues } from "./cues";

type Seat = Slot & { task?: string };
const building = plan(
  {
    home: "Studio",
    people: [
      { id: "a", name: "Nova", outfit: "codex" },
      { id: "b", name: "Nova", outfit: "codex" },
    ],
    rooms: [
      { id: "one", title: "Team", members: ["a", "b"], state: "idle" },
      { id: "two", title: "Lab", members: ["a"], state: "idle" },
    ],
    signals: [{ actor: "a", room: "one", state: "working", work: "w1" }],
  },
  "tower",
);
const running: Seat = { ...building.slots[0]!, task: "t1" };
const done: Seat = { ...running, task: undefined, state: "done" };
const coworker = building.slots[1]!,
  twin = building.slots[2]!;
function frame(seats: Seat[], selected = seats[0]?.key ?? null): SceneInput {
  return {
    plan: { ...building, slots: seats },
    selected,
    focus: overview,
    reduce: false,
    online: true,
    quota: false,
    perspective: true,
    simple: true,
    theme: "loft",
    day: "morning",
    season: "winter",
  };
}
function actor() {
  const cues = new DeskCues();
  const head = new T.Bone();
  head.name = "Head";
  const pivot = new T.Group().add(head);
  const people = new Map(
    [running, twin, coworker].map((slot) => [
      slot.key,
      { slot, body: { pivot }, group: new T.Group(), fallback: new T.Group() },
    ]),
  );
  const camera = new T.PerspectiveCamera();
  const tick = (now: number) => {
    head.rotation.set(0, 0, 0);
    cues.tick(now, { people } as unknown as Crew, camera, false);
    return head.rotation.x;
  };
  return { cues, tick };
}
describe("Desk acknowledgements", () => {
  it("routes both layers between the inward shoulders in a Room and restores the overview curve", () => {
    const arc = new Resonance(),
      room = new T.OrthographicCamera(-7, 7, 4, -4);
    const a = new T.Vector3(4.925, 0, -2.15),
      b = new T.Vector3(-4.925, 0, -2.15);
    arc.update(a, b);
    const layers = arc.children.map(
      (child) =>
        (child as T.Mesh).geometry.getAttribute(
          "position",
        ) as T.BufferAttribute,
    );
    const original = layers.map((layer) => Array.from(layer.array));
    for (const yaw of [0.13, -0.68, 0.95]) {
      room.position.setFromSphericalCoords(75, Math.PI / 2 - 0.285, yaw);
      room.lookAt(0, 0, 0);
      room.updateMatrixWorld();
      arc.update(a, b, room);
      const left = b.clone().project(room).x;
      const right = a.clone().project(room).x;
      for (const layer of layers) {
        const v = new T.Vector3();
        for (let i = 0; i < layer.count; i++) {
          const x = v.fromBufferAttribute(layer, i).project(room).x;
          expect(x).toBeGreaterThan(left + 0.86 / 7);
          expect(x).toBeLessThan(right - 0.86 / 7);
        }
      }
    }
    arc.update(a, b);
    expect(layers.map((layer) => Array.from(layer.array))).toEqual(original);
  });
  it("bows once when the running task drops out but its unique Room work item becomes done", () => {
    const { cues, tick } = actor();
    cues.observe(frame([running]), frame([done]), 0);
    expect(tick(340)).toBeCloseTo(0.32);
    cues.observe(frame([done]), frame([{ ...done, label: "Nova'2" }]), 350);
    expect(tick(620)).toBeLessThan(0.06);
    expect(tick(710)).toBe(0);
    cues.observe(frame([done]), frame([done]), 820);
    expect(tick(1160)).toBe(0);
  });
  it("never infers completion from a reused seat, an ambiguous work item or a new task", () => {
    const { cues, tick } = actor();
    for (const [old, next] of [
      [[running], [{ ...done, task: "t2" }]],
      [[{ ...running, task: undefined }], [{ ...done, work: "w2" }]],
      [[running, { ...running, key: "also", task: "t2" }], [done]],
      [[running], [done, { ...done, key: "also" }]],
      [[running], [{ ...done, room: "other" }]],
      [[running], [{ ...done, id: "b" }]],
    ] as const) {
      cues.observe(frame([...old]), frame([...next]), 0);
      expect(tick(340)).toBe(0);
    }
  });
  it("does not play or replay on first load, reduced motion, or resumption", () => {
    const { cues, tick } = actor(),
      start = frame([running]),
      end = frame([done]);
    cues.observe(undefined, end, 0);
    expect(tick(340)).toBe(0);
    for (const flags of [{ reduce: true }, { pocket: { suspended: true } }]) {
      cues.observe(start, { ...end, ...flags }, 0);
      expect(tick(340)).toBe(0);
      cues.observe({ ...end, ...flags }, end, 0);
      expect(tick(340)).toBe(0);
    }
    cues.observe(start, frame([{ ...done, task: "t1" }]), 0);
    expect(tick(340)).toBeCloseTo(0.32);
  });
  it("echoes the two physical seats across a label reorder and cancels on a same-name coworker", () => {
    const { cues, tick } = actor(),
      from = frame([running, coworker, twin]);
    const to = frame(
      [
        { ...running, label: twin.label },
        coworker,
        { ...twin, label: running.label },
      ],
      twin.key,
    );
    cues.observe(from, to, 0);
    tick(390);
    expect(cues.rings.every((r) => r.visible)).toBe(true);
    expect(cues.rings[0]!.position.y).not.toBe(cues.rings[1]!.position.y);
    cues.observe(to, { ...to, selected: coworker.key }, 400);
    tick(470);
    expect(cues.rings.some((r) => r.visible)).toBe(false);
    cues.observe(from, to, 500);
    tick(1600);
    expect(cues.rings.some((r) => r.visible)).toBe(false);
    cues.observe(from, { ...to, reduce: true }, 1700);
    tick(2010);
    expect(cues.rings.some((r) => r.visible)).toBe(false);
  });
});
