import { PerspectiveCamera, Vector3 } from "three";
import { expect, it } from "vitest";
import { frameCamera } from "./stage.js";
import { plucks } from "./score.js";

const programs = [undefined, "spring", "summer", "autumn", "winter"] as const;

it.each([
  [640, 320],
  [740, 360],
  [512, 456],
])("keeps both front feet above the controls at %i x %i", (width, height) => {
  for (const viewport of [height, height - 44]) {
    const camera = new PerspectiveCamera(18, width / viewport, 18, 1200);
    const controlsTop = viewport - 62;
    for (const season of programs) {
      for (const time of [0, ...plucks, 7.77, 10.35]) {
        frameCamera(camera, viewport, {
          time,
          fixed: 0,
          reduced: false,
          greeting: 0,
          season,
        });
        // Sample the lower rim of the rubber feet in cabinet.js, including
        // the near side of each disc rather than just the centre line.
        let bottom = 0;
        for (const x of [-51, 51]) {
          for (let i = 0; i < 16; i++) {
            const angle = (i * Math.PI) / 8;
            const edge = new Vector3(
              x + 5.3 * Math.cos(angle),
              0,
              21 + 5.3 * Math.sin(angle),
            ).project(camera);
            bottom = Math.max(bottom, ((1 - edge.y) * viewport) / 2);
          }
        }
        expect(controlsTop - bottom).toBeGreaterThan(10);
      }
    }
  }
});

it("retains the moving camera on both desktop plucks and locks it for reduced motion", () => {
  for (const [width, height] of [
    [1280, 800],
    [3840, 2160],
  ] as const) {
    const camera = new PerspectiveCamera(18, width / height, 18, 1200);
    const poses = (reduced: boolean) =>
      plucks.map((time) => {
        const { fixed } = frameCamera(camera, height, {
          time,
          fixed: 0,
          reduced,
          greeting: 0,
        });
        expect(fixed).toBe(reduced ? 1 : 0);
        return camera.matrixWorld.toArray();
      });
    const [first, second] = poses(false);
    expect(first).not.toEqual(second);
    const [still, again] = poses(true);
    expect(still).toEqual(again);
  }
});
