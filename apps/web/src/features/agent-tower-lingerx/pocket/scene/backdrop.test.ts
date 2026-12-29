import * as T from "three";
import { expect, it, vi } from "vitest";
import { Camera } from "../../camera";
import { plan } from "../../plan";
import { Backdrop } from "./backdrop";

function makeRig() {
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
  return { view, camera, room, sky };
}

it("keeps the whole rear wall soft on portrait screens, caches it, and releases targets on exit without reusing disposed blur shaders", () => {
  const { view, camera, room, sky } = makeRig();
  const projection = camera.projectionMatrix.clone();
  const disposedTargets = vi.fn();
  const disposedBlurResources = new Set<object>();
  const targets = new Set<T.WebGLRenderTarget>();
  const blurMeshes: T.Mesh[] = [];

  const render = vi.fn((sceneOrMesh: T.Object3D) => {
    if (sceneOrMesh instanceof T.Mesh) {
      expect(disposedBlurResources.has(sceneOrMesh.geometry)).toBe(false);
      expect(disposedBlurResources.has(sceneOrMesh.material)).toBe(false);
      if (!blurMeshes.includes(sceneOrMesh)) {
        blurMeshes.push(sceneOrMesh);
        sceneOrMesh.geometry.addEventListener("dispose", () => {
          disposedBlurResources.add(sceneOrMesh.geometry);
        });
        (sceneOrMesh.material as T.Material).addEventListener("dispose", () => {
          disposedBlurResources.add(sceneOrMesh.material);
        });
      }
      return;
    }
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
      target.addEventListener("dispose", disposedTargets);
    },
    render,
  } as unknown as T.WebGLRenderer;

  const backdrop = new Backdrop();
  // Repeated closeup enter/exit via release(): render targets freed each exit,
  // while the blur quad geometry & shader material stay alive and reused.
  for (let round = 1; round <= 3; round++) {
    render.mockClear();
    backdrop.render(renderer, room, camera, view.distance, false);
    backdrop.render(renderer, room, camera, view.distance, false);
    expect(render).toHaveBeenCalledTimes(4);
    expect(room.background).toBe(sky);
    expect(camera.projectionMatrix.equals(projection)).toBe(true);
    backdrop.release();
    backdrop.release();
    expect(disposedTargets).toHaveBeenCalledTimes(2 * round);
    expect(disposedBlurResources.size).toBe(0);
  }
  expect(blurMeshes).toHaveLength(1);

  // Full teardown disposes the blur geometry & material once.
  backdrop.dispose();
  expect(disposedBlurResources.size).toBe(2);

  // Re-entry even after full dispose (e.g., WebGL context restore) lazily
  // creates a fresh non-disposed blur quad instead of rendering disposed GPU objects.
  backdrop.render(renderer, room, camera, view.distance, false);
  expect(blurMeshes).toHaveLength(2);
  backdrop.dispose();
});
