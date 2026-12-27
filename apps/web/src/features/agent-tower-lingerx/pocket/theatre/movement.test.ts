// @vitest-environment jsdom
import { Vector2 } from "three";
import { describe, expect, it } from "vitest";
import { Stroke } from "./crank";
import { festivalCues } from "./festival";
import { fromTurns, turns, stroke, plucks } from "./score.js";

function point(angle: number) {
  return new Vector2(Math.cos(angle), Math.sin(angle));
}
function event(x: number, ms: number, type = "pointermove") {
  const e = new PointerEvent(type, { clientX: x, pointerId: 1 });
  Object.defineProperty(e, "timeStamp", { value: ms });
  return e;
}
function grip() {
  return new Stroke(event(0, 0, "pointerdown"), point(0), true, false);
}
describe("Pocket Ensemble mechanism", () => {
  it("maps the original attack times to measured crank detents with a reversible dwell", () => {
    expect(turns(0)).toBe(0);
    expect(turns(12)).toBe(12);
    expect(stroke.map(turns)).toEqual([3.75, 4.25, 4.75, 5.25]);
    expect(plucks.map(turns)).toEqual([5.75, 6.25]);
    for (let i = 1; i < 12 * 24; i++) {
      const phase = i / 24;
      expect(turns(fromTurns(phase))).toBeCloseTo(phase, 7);
    }
  });
  it("accepts a sparse first chord on release in either direction without inventing inertia", () => {
    for (const sign of [-1, 1]) {
      const arc = grip();
      expect(
        arc.track(
          event(11, 110, "pointerup"),
          point((sign * 31 * Math.PI) / 48),
        ),
      ).toBeCloseTo((sign * 31) / 96);
      expect(arc.velocity).toBe(0);
    }
  });
  it("rejects a chord through the axle and reanchors after crossing the hub", () => {
    const arc = grip();
    expect(arc.track(event(7, 10), point(Math.PI))).toBe(0);
    expect(arc.track(event(11, 40), new Vector2())).toBe(0);
    expect(arc.track(event(18, 60), point(0.6))).toBe(0);
    expect(arc.track(event(23, 90), point(0.9))).toBeCloseTo(
      0.3 / (Math.PI * 2),
    );
  });
  it("distinguishes a deliberate one pixel pull from hand tremor", () => {
    const slow = grip();
    expect(slow.track(event(1, 80, "pointerup"), point(0.1))).toBeGreaterThan(
      0,
    );
    const tremor = grip();
    for (const x of [1, 0, 1, 0])
      expect(tremor.track(event(x, 30), point(x))).toBe(0);
    expect(tremor.track(event(1, 90, "pointerup"), point(0.1))).toBe(0);
  });
  it("lights four pearls in order and sweeps the garland in opposite directions on the two plucks", () => {
    stroke.forEach((at, i) => {
      const { pearls } = festivalCues(at + 0.02, false);
      expect(pearls[i]).toBeCloseTo(1);
      expect(pearls.filter((v) => v > 0)).toHaveLength(i + 1);
    });
    const first = festivalCues(plucks[0]! + 0.09, false),
      second = festivalCues(plucks[1]! + 0.09, false);
    expect(first.chase(0.2)).toBeGreaterThan(first.chase(0.8));
    expect(second.chase(0.8)).toBeGreaterThan(second.chase(0.2));
  });
  it("rewinds the curtain call to the same state and holds all festival cues still in reduced motion", () => {
    const values = (t: number, reduced: boolean) => {
      const { bow, pearls, lights, chorus, chase } = festivalCues(t, reduced, {
        actor: 0,
        value: 0.63,
      });
      return { bow, pearls, lights, chorus, sweep: chase(0.5) };
    };
    const before = values(4.58, false);
    expect(values(10.35, false).bow).toBe(1);
    expect(values(12, false)).toEqual(values(0, false));
    expect(values(4.58, false)).toEqual(before);
    for (const time of [2.11, 3.56, 5.12, 7.39, 10.35])
      expect(values(time, true)).toEqual(values(0, true));
  });
});
