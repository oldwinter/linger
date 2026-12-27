import { readFileSync } from "node:fs";
import * as T from "three";
import {
  GLTFLoader,
  type GLTF,
} from "three/examples/jsm/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { describe, it, expect, vi } from "vitest";
import { Camera, type Detail } from "../../camera";
import { disposeTree } from "../../geometry";
import { plan } from "../../plan";
import { figureUrl } from "../figures";
import { loadFigure } from "../figure-model";
import { fitDesk, Mount } from "./display";

describe("Pocket figure catalog", () => {
  it("rejects paths, unrecognized IDs and user supplied URLs before any load", async () => {
    const load = vi.spyOn(GLTFLoader.prototype, "loadAsync");
    for (const id of [
      "",
      "note_00",
      "beat_28",
      "Band_01",
      "band_01.glb",
      "__proto__",
      "../beat_12",
      "https://example.test/beat_12",
      "figure:beat_12:abcdef",
    ]) {
      expect(figureUrl(id)).toBeUndefined();
      await expect(loadFigure(id)).rejects.toThrow("Unknown figure");
    }
    expect(load).not.toHaveBeenCalled();
  });
  it("decodes all sculptures with their original proportions and keeps them within the desk clearance", async () => {
    const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    const urls = new Set<string>();
    for (const family of ["band", "beat", "note"])
      for (let n = 1; n <= 27; n++) {
        const id = family + "_" + String(n).padStart(2, "0");
        const url = figureUrl(id);
        expect(url).toBeTruthy();
        urls.add(url!);
        const bytes = readFileSync(
          new URL("../figures/" + id + ".glb", import.meta.url),
        );
        const { scene } = await loader.parseAsync(
          Uint8Array.from(bytes).buffer,
          "",
        );
        expect(scene.getObjectByName(id)).toBeDefined();
        const bounds = new T.Box3().setFromObject(scene, true);
        expect(bounds.max.y - bounds.min.y).toBeCloseTo(1.6, 5);
        fitDesk(scene);
        bounds.setFromObject(scene, true);
        expect(bounds.min.y).toBeCloseTo(0, 6);
        expect(bounds.max.y).toBeLessThanOrEqual(0.320001);
        expect(bounds.min.z + 0.951).toBeGreaterThan(0.77);
        expect(bounds.max.z + 0.951).toBeLessThan(1.29);
        expect(bounds.min.x - 0.535).toBeGreaterThan(-0.91 + 0.14);
        expect(bounds.max.x - 0.535).toBeLessThan(-0.35);
        const nearest = bounds.clampPoint(
          new T.Vector3(-0.285, 0.576, 0.019),
          new T.Vector3(),
        );
        expect(
          nearest.distanceTo(new T.Vector3(-0.285, 0.576, 0.019)),
        ).toBeGreaterThan(0.139 * 1.7);
        disposeTree(scene);
      }
    expect(urls.size).toBe(81);
  });
  it("disposes a stale arrival, loads only the last pending choice and releases it on removal", async () => {
    const first = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial());
    const last = first.clone();
    last.geometry = first.geometry.clone();
    last.material = first.material.clone();
    const drop = vi.spyOn(first.geometry, "dispose"),
      release = vi.spyOn(last.material, "dispose");
    let finish!: (value: GLTF) => void;
    const pending = new Promise<GLTF>((resolve) => {
      finish = resolve;
    });
    const load = vi
      .spyOn(GLTFLoader.prototype, "loadAsync")
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ scene: new T.Group().add(last) } as GLTF);
    const root = new T.Group(),
      wake = vi.fn(),
      mount = new Mount(root, fitDesk, wake);
    mount.show("band_01");
    mount.show("beat_12");
    mount.show("note_01");
    finish({ scene: new T.Group().add(first) } as GLTF);
    await vi.waitFor(() => expect(mount.ready).toBe(true));
    expect(drop).toHaveBeenCalledOnce();
    expect(root.children).toHaveLength(1);
    expect(root.children[0]?.children[0]).toBe(last);
    expect(load).toHaveBeenCalledTimes(2);
    expect(wake).toHaveBeenCalledOnce();
    mount.show();
    expect(release).toHaveBeenCalledOnce();
    expect(root.children).toHaveLength(0);
  });
});

it("cuts through a front row and keeps the whole desk or the crank in both lenses on wide and narrow stages", () => {
  const building = plan(
    { people: [], rooms: [], signals: [], home: "Studio" },
    "auto",
  );
  for (const perspective of [false, true])
    for (const aspect of [0.49, 1, 16 / 9, 2.15]) {
      const camera = new Camera();
      camera.perspective = perspective;
      const center = new T.Vector3(3, 7, 1);
      for (const kind of ["desk", "cabinet"] as const) {
        const detail: Detail = { kind, center };
        camera.update(building, aspect, 0.1, true, detail);
        const edges =
          kind === "desk"
            ? [
                [-1.14, -0.6, 0.82],
                [1.27, 0.14, 0.7],
                [0, 0.86, -0.46],
              ]
            : [
                [1.622, -0.17, 0.31],
                [-1.57, -0.33, 0.46],
                [-1.4, 0.4, -0.66],
              ];
        for (const edge of edges) {
          const p = new T.Vector3()
            .fromArray(edge)
            .add(center)
            .project(camera.current);
          expect(
            Math.max(Math.abs(p.x), Math.abs(p.y), Math.abs(p.z)),
          ).toBeLessThan(1);
        }
        expect(
          center
            .clone()
            .add(new T.Vector3(0, 0, 2.1))
            .project(camera.current).z,
        ).toBeLessThan(-1);
      }
      camera.update(building, aspect, 0.1, true);
      expect(camera.current.near).toBeCloseTo(0.05);
    }
});
