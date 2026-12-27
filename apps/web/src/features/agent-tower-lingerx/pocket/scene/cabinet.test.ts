import * as T from "three";
import { expect, it, vi } from "vitest";
import { themes } from "../../environment";
import { disposeTree } from "../../geometry";
import { Cabinet } from "./cabinet";

it("backs the distant players without expanding the cabinet hit area", () => {
  const floor = new T.Group();
  const cabinet = new Cabinet(floor, 9.85, 4.2, themes.loft, vi.fn());
  cabinet.update(false, 0);
  floor.updateMatrixWorld();
  const visible: T.Mesh[] = [];
  cabinet.root.traverseVisible((node) => {
    if (node instanceof T.Mesh) visible.push(node);
  });
  const ray = (x: number, y: number) =>
    new T.Raycaster(
      cabinet.root.localToWorld(new T.Vector3(x, y, 2)),
      new T.Vector3(0, 0, -1),
    );
  try {
    expect(visible.length).toBeLessThanOrEqual(3);
    for (const mesh of visible)
      expect(mesh.material).toMatchObject({ map: null });
    // Between players the new lining is visible but cannot steal a click.
    const gap = ray(0.54, 0.64);
    const lining = gap.intersectObjects(visible, false)[0]?.object;
    expect(lining?.castShadow).toBe(false);
    expect(gap.intersectObject(cabinet.wide)).toHaveLength(0);
    for (const [x, y] of [
      [-0.99, 0.48], // sleeve
      [-0.8, 0.09], // turntable
      [0.74, 0.48], // center player
      [1.54, 0.22], // crank
      [0, -0.6], // woodwork
    ] as const) {
      expect(ray(x, y).intersectObject(cabinet.wide).length).toBeGreaterThan(0);
    }
  } finally {
    cabinet.dispose();
    disposeTree(floor);
  }
});
