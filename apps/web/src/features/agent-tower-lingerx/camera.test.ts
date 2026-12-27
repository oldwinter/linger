import * as T from "three";
import { expect, it } from "vitest";
import { Camera, framing, overview } from "./camera";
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
