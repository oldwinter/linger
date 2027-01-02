import * as T from "three";
import { describe, expect, it } from "vitest";

import { Lighting } from "./lighting";

describe("Lighting constant point-light visibility (zero closeup shader recompiles)", () => {
  it("keeps all 3 point lights visible across overview, desk closeup, and cabinet closeup while zeroing intensities in overview", () => {
    const scene = new T.Scene();
    const sun = new T.DirectionalLight("#ffffff", 2);
    scene.add(sun, sun.target);

    const lighting = new Lighting(scene, sun);
    const pointLights: T.PointLight[] = [];
    scene.traverse((obj) => {
      if (obj instanceof T.PointLight) pointLights.push(obj);
    });
    expect(pointLights).toHaveLength(3);

    const allVisible = () =>
      pointLights.every((light) => {
        let node: T.Object3D | null = light;
        while (node) {
          if (!node.visible) return false;
          node = node.parent;
        }
        return true;
      });

    // Initial state: all 3 point lights visible with 0 intensity (NUM_POINT_LIGHTS=3).
    expect(allVisible()).toBe(true);
    expect(pointLights.every((l) => l.intensity === 0)).toBe(true);

    // Overview framing: still visible with 0 intensity -> zero visual drift.
    lighting.aim(24);
    expect(allVisible()).toBe(true);
    expect(pointLights.every((l) => l.intensity === 0)).toBe(true);

    // Desk closeup: gold & rim turn on, bounce stays visible at 0 intensity.
    lighting.aim(24, { kind: "desk", center: new T.Vector3(1, 2, 3) });
    expect(allVisible()).toBe(true);
    expect(pointLights[0]!.intensity).toBeGreaterThan(0);
    expect(pointLights[1]!.intensity).toBeGreaterThan(0);
    expect(pointLights[2]!.intensity).toBe(0);

    // Cabinet closeup: all 3 point lights active and visible.
    lighting.aim(24, { kind: "cabinet", center: new T.Vector3(-2, 1, 2) });
    expect(allVisible()).toBe(true);
    expect(pointLights.every((l) => l.intensity > 0)).toBe(true);

    // Return to overview: stays visible, intensities return cleanly to 0.
    lighting.aim(24);
    expect(allVisible()).toBe(true);
    expect(pointLights.every((l) => l.intensity === 0)).toBe(true);
  });
});
