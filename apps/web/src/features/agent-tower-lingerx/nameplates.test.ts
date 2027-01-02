import { expect, it } from "vitest";
import {
  createNameplateScratch,
  placeNameplates,
  type Bounds,
  type ProjectedSeat,
} from "./nameplates";

const seat: ProjectedSeat = {
  key: "launch",
  x: 184,
  head: 300,
  feet: 350,
  width: 68,
  height: 24,
  priority: 0,
};

function apart(a: Bounds, b: Bounds) {
  return (
    a.left >= b.left + b.width + 4 ||
    b.left >= a.left + a.width + 4 ||
    a.top >= b.top + b.height + 4 ||
    b.top >= a.top + a.height + 4
  );
}

it("leaves the face clear and moves away when a card covers the desk edge", () => {
  const card = { left: 12, top: 362, width: 275, height: 300 };
  const free = placeNameplates([seat], [], 375, 756).get("launch")!;
  expect(free.top).toBe(350);
  const above = placeNameplates([seat], [card], 375, 756).get("launch")!;
  expect(apart(above, card)).toBe(true);
  expect(above.top + above.height).toBeLessThan(275);
});

it("packs four projected Agents around the directory without touching nearby faces or labels", () => {
  const agents = [57, 132, 207, 282].map((x, i) => ({
    ...seat,
    key: String(i),
    x,
    width: i % 2 ? 84 : 68,
  }));
  const nav = { left: 306, top: 170, width: 61, height: 370 };
  const labels = placeNameplates(agents, [nav], 375, 756);
  expect(labels.size).toBeGreaterThanOrEqual(2);
  const occupied = [
    nav,
    ...agents.map(({ x }) => ({
      left: x - 23,
      top: 277,
      width: 46,
      height: 46,
    })),
  ];
  for (const label of labels.values()) {
    expect(label.left).toBeGreaterThanOrEqual(6);
    expect(occupied.every((obstacle) => apart(label, obstacle))).toBe(true);
    occupied.push(label);
  }
});

it("gives the focused seat priority and keeps even a compacted seat reachable", () => {
  const seats: ProjectedSeat[] = [
    { ...seat, priority: 2 },
    { ...seat, key: "design", priority: -1 },
  ];
  const idle = placeNameplates(seats, [], 375, 756);
  expect([...idle.keys()]).toEqual(["launch"]);
  seats[1]!.focused = true;
  const tab = placeNameplates(seats, [], 375, 756);
  expect(tab.get("design")).toEqual(idle.get("launch"));
  expect(apart(tab.get("design")!, tab.get("launch")!)).toBe(true);
  const blocked = { left: 90, top: 0, width: 285, height: 756 };
  const fallback = placeNameplates(seats, [blocked], 375, 756);
  expect(apart(fallback.get("design")!, blocked)).toBe(true);
});

it("reuses the scratch Map, pooled Bounds, and pooled face descriptors across steady-state frames", () => {
  const scratch = createNameplateScratch();
  const first = placeNameplates([seat], [], 375, 756, scratch);
  const firstBounds = first.get("launch");
  const firstFace = scratch.facePool[0];
  const firstLeft = firstBounds?.left;
  expect(firstBounds).toBeDefined();
  expect(firstFace).toBeDefined();
  const second = placeNameplates([{ ...seat, x: 210 }], [], 375, 756, scratch);
  expect(second).toBe(first);
  expect(second.get("launch")).toBe(firstBounds);
  expect(scratch.facePool[0]).toBe(firstFace);
  expect(second.get("launch")?.left).not.toBe(firstLeft);
});

it("keeps 3D agent nameplates strictly clear of projected room plaque bounds (B3)", () => {
  const upperPlaque: Bounds = { left: 110, top: 230, width: 150, height: 24 };
  const lowerPlaque: Bounds = { left: 110, top: 344, width: 150, height: 24 };
  const labels = placeNameplates(
    [
      { ...seat, key: "codex-2", x: 184, head: 296, feet: 344, width: 76 },
      { ...seat, key: "claude", x: 110, head: 296, feet: 344, width: 68 },
      { ...seat, key: "nova", x: 258, head: 296, feet: 344, width: 64 },
    ],
    [upperPlaque, lowerPlaque],
    600,
    600,
  );
  expect(labels.size).toBeGreaterThanOrEqual(2);
  for (const box of labels.values()) {
    expect(apart(box, upperPlaque)).toBe(true);
    expect(apart(box, lowerPlaque)).toBe(true);
  }
});
