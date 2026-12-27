import * as T from "three";
import { describe, expect, it } from "vitest";
import { overview } from "../../camera";
import type { Crew } from "../../crew-director";
import { plan, type Slot } from "../../plan";
import { Resonance } from "../../resonance";
import type { SceneInput } from "../../stage-controller";
import { DeskCues } from "./cues";

type Seat = Slot & { task?: string; completedAt?: string };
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
const stamp = (second: number) =>
  new Date(1_760_000_000_000 + second * 1000).toISOString();
function snapshot(second: number, ...seats: Seat[]) {
  const input = frame(seats);
  return { ...input, plan: { ...input.plan, snapshotAt: stamp(second) } };
}

describe("Studio completion versions", () => {
  it("keeps a missing live clock distinct from a legacy plan without a clock field", () => {
    const live = plan(
      {
        home: "Studio",
        people: [],
        rooms: [],
        signals: [],
        snapshotAt: undefined,
      },
      "tower",
    );
    expect(building).not.toHaveProperty("snapshotAt");
    expect(live).toHaveProperty("snapshotAt", undefined);
    const { cues, tick } = actor();
    const next = frame([done]);
    cues.observe(
      frame([running]),
      { ...next, plan: { ...live, slots: [done] } },
      0,
    );
    expect(tick(340)).toBe(0);
  });
  it("uses the first Studio snapshot as a baseline after membership and running activity", () => {
    const idle = {
      ...running,
      state: "idle" as const,
      task: undefined,
      work: undefined,
    };
    const history = { ...done, work: undefined, completedAt: stamp(9) };
    const { cues, tick } = actor();
    cues.observe(frame([idle]), snapshot(10, history), 0);
    expect(tick(340)).toBe(0);
    const stale = { ...done, completedAt: stamp(9) };
    const second = actor();
    second.cues.observe(frame([running]), snapshot(10, stale), 0);
    expect(second.tick(340)).toBe(0);
    second.cues.observe(snapshot(10, stale), snapshot(11, running), 1200);
    second.cues.observe(snapshot(11, running), snapshot(12, stale), 2400);
    expect(second.tick(2740)).toBe(0);
  });
  it("keeps the original nod phase when metadata advances the same done work", () => {
    const { cues, tick } = actor();
    const first = snapshot(2, { ...done, task: "t1", completedAt: stamp(2) });
    const edited = snapshot(4, {
      ...done,
      key: twin.key,
      label: "Nova'2",
      completedAt: stamp(4),
    });
    cues.observe(snapshot(1, running), first, 0);
    expect(tick(340)).toBeCloseTo(0.32);
    cues.observe(first, edited, 350);
    expect(tick(620)).toBeCloseTo(0.32 * Math.sin((Math.PI * 620) / 680) ** 2);
    expect(tick(690)).toBe(0);
  });
  it("records done edits without replaying them across a task refresh, then permits a real rerun", () => {
    const { cues, tick } = actor();
    const first = snapshot(2, { ...done, completedAt: stamp(2) });
    const edit = { ...done, completedAt: stamp(4) };
    const edited = snapshot(4, edit);
    cues.observe(snapshot(1, running), first, 0);
    expect(tick(340)).toBeCloseTo(0.32);
    cues.observe(first, edited, 1200);
    expect(tick(1540)).toBe(0);
    const again = snapshot(5, running);
    cues.observe(edited, again, 2400);
    cues.observe(again, snapshot(5, edit), 3600);
    expect(tick(3940)).toBe(0);
    const active = snapshot(6, running);
    cues.observe(snapshot(5, edit), active, 4800);
    cues.observe(active, snapshot(7, { ...done, completedAt: stamp(7) }), 6000);
    expect(tick(6340)).toBeCloseTo(0.32);
  });
  it("does not rearm a historical done seat on reentry, resume or a stale working poll", () => {
    for (const flags of [
      {},
      { reduce: true },
      { pocket: { suspended: true } },
    ]) {
      const { cues, tick } = actor();
      const first = snapshot(2, { ...done, completedAt: stamp(2) });
      const muted = { ...first, ...flags };
      cues.observe(undefined, muted, 0);
      cues.observe(muted, first, 50);
      const edited = snapshot(4, { ...done, completedAt: stamp(4) });
      cues.observe(first, edited, 1200);
      expect(tick(1540)).toBe(0);
      const late = snapshot(3, running);
      cues.observe(edited, late, 2400);
      cues.observe(late, snapshot(6, { ...done, completedAt: stamp(6) }), 3600);
      expect(tick(3940)).toBe(0);
    }
  });
  it("does not let an out-of-order done poll hide an observed rerun", () => {
    const { cues, tick } = actor();
    const first = snapshot(2, { ...done, completedAt: stamp(2) });
    const active = snapshot(4, running);
    cues.observe(undefined, first, 0);
    cues.observe(first, active, 1200);
    cues.observe(active, first, 2400);
    cues.observe(first, snapshot(5, { ...done, completedAt: stamp(5) }), 3600);
    expect(tick(3940)).toBeCloseTo(0.32);
  });
  it("plays a completion once across stale running polls but allows a newer completion of the same work", () => {
    const { cues, tick } = actor();
    const start = snapshot(1, running);
    const finished = { ...done, completedAt: stamp(2) };
    const end = snapshot(3, finished);
    cues.observe(undefined, start, 0);
    cues.observe(start, end, 1200);
    expect(tick(1540)).toBeCloseTo(0.32);
    cues.observe(end, start, 2400);
    cues.observe(start, end, 3600);
    expect(tick(3940)).toBe(0);
    const again = snapshot(4, { ...running, task: "t2" });
    cues.observe(end, again, 4800);
    cues.observe(again, snapshot(6, { ...done, completedAt: stamp(5) }), 6000);
    expect(tick(6340)).toBeCloseTo(0.32);
  });
  it("deduplicates independently of labels and seat keys without conflating same-name agents", () => {
    const { cues, tick } = actor();
    const version = { ...done, completedAt: stamp(2) };
    const old = snapshot(3, version);
    const moved = { key: twin.key, label: "Nova'2" };
    const poll = snapshot(
      4,
      { ...running, ...moved },
      { ...running, id: coworker.id, key: coworker.key },
    );
    cues.observe(snapshot(1, running), old, 0);
    expect(tick(340)).toBeCloseTo(0.32);
    cues.observe(old, poll, 1200);
    cues.observe(poll, snapshot(5, { ...version, ...moved }), 2400);
    expect(tick(2740)).toBe(0);
    const other = { ...version, id: coworker.id, key: coworker.key };
    cues.observe(
      snapshot(5, { ...running, id: coworker.id, key: coworker.key }),
      snapshot(6, other),
      3600,
    );
    expect(tick(3940)).toBeCloseTo(0.32);
  });
  it("does not mistake a target change at the shared Studio seat for a completion", () => {
    const { cues, tick } = actor();
    const start = snapshot(1, { ...running, room: "@studio", target: "old" });
    const end = snapshot(3, {
      ...done,
      room: "@studio",
      target: "new",
      completedAt: stamp(2),
    });
    cues.observe(start, end, 0);
    expect(tick(340)).toBe(0);
  });
  it("acknowledges a fresh completion that was initially hidden by a running task", () => {
    const { cues, tick } = actor();
    const first = snapshot(1, running);
    const covered = snapshot(3, running);
    const revealed = snapshot(3, { ...done, completedAt: stamp(2) });
    cues.observe(first, covered, 0);
    cues.observe(covered, revealed, 1200);
    expect(tick(1540)).toBeCloseTo(0.32);
    const old = snapshot(6, { ...done, completedAt: stamp(1.5) });
    cues.observe(revealed, snapshot(5, running), 2400);
    cues.observe(snapshot(5, running), old, 3600);
    expect(tick(3940)).toBe(0);
  });
  it("does not replay completions seen while muted, even after an intervening task refresh", () => {
    for (const muted of [{ reduce: true }, { pocket: { suspended: true } }]) {
      const { cues, tick } = actor();
      const start = snapshot(1, running);
      const end = snapshot(3, { ...done, completedAt: stamp(2) });
      const silent = { ...end, ...muted };
      cues.observe(start, silent, 0);
      expect(tick(340)).toBe(0);
      cues.observe(silent, snapshot(4, running), 1200);
      cues.observe(
        snapshot(4, running),
        snapshot(5, { ...done, completedAt: stamp(2) }),
        2400,
      );
      expect(tick(2740)).toBe(0);
      cues.observe(
        snapshot(6, running),
        snapshot(8, { ...done, completedAt: stamp(7) }),
        3600,
      );
      expect(tick(3940)).toBeCloseTo(0.32);
    }
  });
  it("requires a known active target and fresh time for a completion without a work ID", () => {
    const { cues, tick } = actor();
    const unassigned = {
      ...running,
      task: undefined,
      work: undefined,
      room: "@studio",
      target: "direct",
    };
    const finished = {
      ...unassigned,
      state: "done" as const,
      completedAt: stamp(2),
    };
    cues.observe(snapshot(1, unassigned), snapshot(3, finished), 0);
    expect(tick(340)).toBeCloseTo(0.32);
    cues.observe(snapshot(18, unassigned), snapshot(19, finished), 1200);
    expect(tick(1540)).toBe(0);
  });
  it("rejects missing, invalid, older and future completion clocks on a live plan", () => {
    for (const completedAt of [undefined, "invalid", stamp(2), stamp(7)]) {
      const { cues, tick } = actor();
      cues.observe(
        snapshot(3, running),
        snapshot(6, { ...done, completedAt }),
        0,
      );
      expect(tick(340)).toBe(0);
    }
    const { cues, tick } = actor();
    cues.observe(
      snapshot(4, running),
      snapshot(3, { ...done, completedAt: stamp(2) }),
      0,
    );
    expect(tick(340)).toBe(0);
  });
});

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
