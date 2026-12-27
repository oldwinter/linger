import * as T from "three";
import { expect, it, vi } from "vitest";
import { Camera } from "../../camera";
import { plan } from "../../plan";
import { Backdrop } from "./backdrop";

it("keeps the whole rear wall soft on portrait screens, caches it and releases both passes on exit", () => {
  const view = new Camera();
  view.perspective = true;
  const building = plan(
    { people: [], rooms: [], signals: [], home: "Studio" },
    "auto",
  );
  const center = new T.Vector3();
  view.update(building, 375 / 812, 1, true, { kind: "desk", center });
  const camera = view.current,
    room = new T.Scene(),
    sky = new T.Color("#bad8ea");
  room.background = sky;
  room.fog = new T.Fog("#253253", 15, 25);
  const projection = camera.projectionMatrix.clone();
  const disposed = vi.fn();
  const targets = new Set<T.WebGLRenderTarget>();
  const render = vi.fn(() => {
    if (!(room.background instanceof T.Texture)) return;
    // Top right corner of the picture frame used to project through the split.
    expect(new T.Vector3(1.8, 2.1, -2.24).project(camera).z).toBeGreaterThan(1);
    expect(new T.Vector3(-0.1, -1.52, -0.35).project(camera).z).toBeLessThan(1);
  });
  const renderer = {
    domElement: { width: 375, height: 812 },
    setRenderTarget(target: T.WebGLRenderTarget | null) {
      if (!target || targets.has(target)) return;
      targets.add(target);
      target.addEventListener("dispose", disposed);
    },
    render,
  } as unknown as T.WebGLRenderer;
  const backdrop = new Backdrop();
  for (let round = 1; round <= 2; round++) {
    render.mockClear();
    backdrop.render(renderer, room, camera, view.distance, false);
    backdrop.render(renderer, room, camera, view.distance, false);
    expect(render).toHaveBeenCalledTimes(4);
    expect(room.background).toBe(sky);
    expect(camera.projectionMatrix.equals(projection)).toBe(true);
    backdrop.dispose();
    backdrop.dispose();
    expect(disposed).toHaveBeenCalledTimes(2 * round);
  }
});
