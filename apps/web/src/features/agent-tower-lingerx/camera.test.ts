import * as T from "three";
import { expect, it } from "vitest";
import {
  Camera,
  CLOSEUP_ZOOM_MAX,
  CLOSEUP_ZOOM_MIN,
  framing,
  overview,
  OVERVIEW_ZOOM_MAX,
  OVERVIEW_ZOOM_MIN,
} from "./camera";
import { plan, type Signal } from "./plan";
import { elevation } from "./tower-builder";

function building(desks: number, elsewhere = 99) {
  const cards = (room: string, count: number): Signal[] =>
    Array.from({ length: count }, (_, i) => ({
      actor: "a",
      room,
      state: "needs_you",
      decision: room + i,
    }));
  return plan(
    {
      home: "Studio",
      people: [{ id: "a", name: "Agent", outfit: "codex" }],
      rooms: ["office", "empty", "queue"].map((id) => ({
        id,
        title: id,
        state: "idle",
        members: [],
      })),
      signals: [...cards("office", desks), ...cards("queue", elsewhere)],
    },
    "auto",
  );
}

it.each([false, true])(
  "frames the occupied rows independently of a deeper floor (perspective %s)",
  (perspective) => {
    for (const [width, height] of [
      [375, 756],
      [1223, 820],
    ] as const) {
      for (const count of [1, 13]) {
        const tower = building(count);
        const suite = tower.suites.find((s) => s.id === "office")!;
        const camera = new Camera();
        camera.perspective = perspective;
        camera.reset({ floor: suite.floor, room: suite.id });
        camera.update(tower, width / height, 0.1, true);
        const project = (x: number, y: number, z: number) =>
          new T.Vector3(x, elevation(suite.floor) + y, z).project(
            camera.current,
          );
        for (const { x, z } of suite.slots) {
          const head = project(x, 1.55, z);
          if (count === 1) {
            expect(Math.abs(head.y)).toBeLessThan(0.15);
            expect(Math.abs(head.x)).toBeLessThan(0.15);
            expect(head.y - project(x, 0, z).y).toBeGreaterThan(0.1);
          }
          for (const side of [-1, 1]) {
            const foot = project(x + side * 1.32, 0, z + 1.43);
            // Clear the agent card and the right-hand floor directory.
            const px = ((foot.x + 1) * width) / 2;
            expect(px).toBeGreaterThan(width === 375 ? 0 : 300);
            expect(px).toBeLessThan(width === 375 ? 303 : 1085);
            expect(Math.abs(foot.y)).toBeLessThan(1);
            if (width === 375)
              expect(((1 - foot.y) * height) / 2).toBeLessThan(447);
          }
        }
        for (const side of [-1, 1]) {
          const sign = project(
            suite.x + side * 2.94,
            4.7,
            -tower.depth / 2 + 0.5,
          );
          expect(Math.max(Math.abs(sign.x), Math.abs(sign.y))).toBeLessThan(1);
        }
      }
    }
  },
);

it("keeps the building center for the overview, floor, empty, single-row and fully occupied rooms", () => {
  const deep = building(1, 100);
  for (const room of [null, "empty", "queue", "office"]) {
    const tower = room === "office" ? building(1, 1) : deep;
    const floor = tower.suites.find((s) => s.id === room)?.floor ?? 2;
    for (const focus of [overview, { room, floor }])
      expect(framing(tower, focus, 1, 0.13, 0.285, false).center.z).toBe(0);
  }
});

it("supports bounded damped pan, expanded zoom bounds, zoom-to-cursor, and interruptible framing", () => {
  const tower = building(2, 2);
  const camera = new Camera();
  camera.update(tower, 16 / 9, 0.016, true);
  expect(camera.settled).toBe(true);

  // Expanded overview zoom bounds (0.55..4.5)
  camera.dolly(100_000);
  expect(camera.zoomLevel).toBeCloseTo(OVERVIEW_ZOOM_MIN, 5);
  camera.dolly(-100_000);
  expect(camera.zoomLevel).toBeCloseTo(OVERVIEW_ZOOM_MAX, 5);
  camera.reset(overview);
  camera.update(tower, 16 / 9, 0.016, true);
  expect(camera.zoomLevel).toBe(1);

  // Lateral & vertical pan shifts panOffset smoothly and resets cleanly
  camera.pan(120, -60, 800);
  expect(camera.settled).toBe(false);
  camera.update(tower, 16 / 9, 0.05, false);
  const midPanLen = camera.panPosition.length();
  expect(midPanLen).toBeGreaterThan(0);
  camera.update(tower, 16 / 9, 0.05, true);
  expect(camera.panPosition.length()).toBeGreaterThan(midPanLen);

  // Zoom-to-cursor shifts pan toward the off-center cursor when zooming in
  camera.reset(overview);
  camera.update(tower, 16 / 9, 0.016, true);
  camera.dollyAt(-500, 0.6, 0.4, 0.001);
  camera.update(tower, 16 / 9, 0.016, true);
  expect(camera.zoomLevel).toBeGreaterThan(1);
  expect(camera.panPosition.x).toBeGreaterThan(0);
  expect(camera.panPosition.y).toBeGreaterThan(0);

  // Expanded closeup zoom bounds (0.65..1.8)
  const detail = { kind: "desk" as const, center: new T.Vector3(0, 6, 0) };
  camera.update(tower, 16 / 9, 0.016, true, detail);
  camera.dolly(100_000);
  expect(camera.zoomLevel).toBeCloseTo(CLOSEUP_ZOOM_MIN, 5);
  camera.dolly(-100_000);
  expect(camera.zoomLevel).toBeCloseTo(CLOSEUP_ZOOM_MAX, 5);

  // Interruptible framing yields immediately when user starts orbiting mid-transition
  camera.reset({ floor: 2, room: "office" });
  camera.update(tower, 16 / 9, 0.03, false);
  expect(camera.settled).toBe(false);
  const posBeforeInterrupt = camera.current.position.clone();
  camera.interrupt();
  camera.orbit(20, 0);
  camera.update(tower, 16 / 9, 0.016, true);
  expect(
    camera.current.position.distanceTo(posBeforeInterrupt),
  ).toBeGreaterThan(0);
});
