// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTowerStageController, type SceneInput } from "./stage-controller";
import * as T from "three";
import {
  GLTFLoader,
  type GLTF,
} from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { Effects } from "./fx";
import {
  clearSurfaceCache,
  disposeTree,
  markSharedTexture,
  surface,
} from "./geometry";
import { clearSharedModelCache, Models, sharedModelCacheSize } from "./models";
import { disposeFigureCache } from "./pocket/figure-model";
import { clearRigCache, rig } from "./pose";
import { Screens } from "./screens";
import { buildTower, elevation } from "./tower-builder";
import { Crew } from "./crew-director";
import { Resonance } from "./resonance";
import { Camera, overview } from "./camera";
import { plan } from "./plan";
import { mountOrClaimTowerStage, releaseTowerStage } from "./use-tower-stage";
import type { StudioStageKeepalivePool } from "@/features/live-studio/studio-stage-keepalive";

type ModelInstanceResult = Awaited<ReturnType<Models["instance"]>>;

const gpu = vi.hoisted(() => ({
  render: vi.fn(),
  compile: vi.fn(),
  compileAsync: vi.fn(),
  shadow: { needsUpdate: false },
  release: vi.fn(),
  loss: vi.fn(),
  environment: vi.fn(),
  renderTarget: null as T.WebGLRenderTarget | null,
}));
vi.mock("three", async (original) => {
  const three = await original<typeof import("three")>();
  return {
    ...three,
    WebGLRenderer: class {
      domElement = document.createElement("canvas");
      shadowMap = gpu.shadow;
      dispose = gpu.release;
      forceContextLoss = gpu.loss;
      render = gpu.render;
      compile = gpu.compile;
      compileAsync = gpu.compileAsync;
      getRenderTarget() {
        return gpu.renderTarget;
      }
      setRenderTarget(target: T.WebGLRenderTarget | null) {
        gpu.renderTarget = target;
      }
      setPixelRatio() {}
      setSize() {}
    },
    PMREMGenerator: class {
      fromScene() {
        gpu.environment();
        return new three.WebGLRenderTarget(8, 8);
      }
      dispose() {}
    },
  };
});
const scene: SceneInput = {
  plan: plan({ people: [], home: "Studio", rooms: [], signals: [] }, "auto"),
  simple: true,
  theme: "loft",
  day: "morning",
  season: "winter",
  focus: overview,
  perspective: false,
  online: false,
  reduce: false,
  selected: null,
  quota: false,
};
describe("Stage lifecycle with real geometry and a recording renderer", () => {
  let host: HTMLDivElement;
  let resize: () => void;
  const events = { select: vi.fn(), fail: vi.fn(), focus: vi.fn() };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    host = document.createElement("div");
    Object.defineProperties(host, {
      clientWidth: { configurable: true, value: 1120 },
      clientHeight: { configurable: true, value: 800 },
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          resize = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const context = new Proxy(
      { createRadialGradient: () => ({ addColorStop: vi.fn() }) },
      { get: (target, key) => Reflect.get(target, key) ?? vi.fn() },
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as CanvasRenderingContext2D,
    );
  });
  afterEach(() => {
    clearSharedModelCache();
    disposeFigureCache();
    clearSurfaceCache();
    clearRigCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  it("does not wake on passive snapshots, or render a frame at zero width", () => {
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene(scene);
      vi.advanceTimersByTime(4200);
      expect(events.fail).not.toHaveBeenCalled();
      expect(gpu.render).toHaveBeenCalled();
      const [root, camera] = gpu.render.mock.calls[0]!;
      gpu.render.mockClear();
      controller.updateScene({
        ...scene,
        plan: { ...scene.plan },
        online: true,
      });
      vi.advanceTimersByTime(1000);
      // Settled idle steps down from 30 fps to 12 fps (~60% lower steady-state GPU work).
      expect(gpu.render.mock.calls.length).toBeGreaterThanOrEqual(11);
      expect(gpu.render.mock.calls.length).toBeLessThanOrEqual(13);
      expect(gpu.render.mock.calls.at(-1)?.[0]).toBe(root);
      expect(gpu.render.mock.calls.at(-1)?.[1]).toBe(camera);
      Object.defineProperty(host, "clientWidth", { value: 0 });
      resize();
      gpu.render.mockClear();
      controller.updateScene({ ...scene, theme: "midnight" });
      vi.advanceTimersByTime(5000);
      expect(gpu.render).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
    expect(gpu.release).toHaveBeenCalledOnce();
    expect(gpu.loss).toHaveBeenCalledOnce();
    expect(host.childElementCount).toBe(0);
  });
  it("refreshes shadows after model arrival and peeling, then parks reduced-motion frames", async () => {
    const office = plan(
      {
        people: [{ id: "n", name: "Nova", outfit: "codex" }],
        home: "Studio",
        rooms: [],
        signals: [],
      },
      "auto",
    );
    const model = { pivot: new T.Group(), animate: vi.fn(), stride: 1 };
    vi.spyOn(Models.prototype, "instance").mockResolvedValue(model);
    const controller = new AgentTowerStageController(host, events);
    try {
      const input = { ...scene, plan: office, reduce: true };
      controller.updateScene(input);
      vi.advanceTimersByTime(32);
      expect(gpu.shadow.needsUpdate).toBe(true);
      gpu.shadow.needsUpdate = false;
      await Promise.resolve();
      vi.advanceTimersByTime(32);
      expect(model.pivot.parent).not.toBeNull();
      expect(gpu.shadow.needsUpdate).toBe(true);
      const parent = model.pivot.parent;
      const root = gpu.render.mock.calls[0]![0] as T.Scene;
      const sign = root.getObjectByName(office.suites[0]!.id) as T.Mesh<
        T.PlaneGeometry,
        T.MeshBasicMaterial
      >;
      const map = sign.material.map;
      gpu.shadow.needsUpdate = false;
      controller.updateScene({
        ...input,
        day: "afternoon",
        plan: { ...office },
      });
      vi.advanceTimersByTime(32);
      expect(model.pivot.parent).toBe(parent);
      expect(sign.material.map).toBe(map);
      expect(gpu.shadow.needsUpdate).toBe(false);
      controller.updateScene({ ...input, focus: { floor: 0, room: null } });
      vi.advanceTimersByTime(32);
      expect(gpu.shadow.needsUpdate).toBe(true);
      expect(sign.parent?.visible).toBe(false);
      expect(parent?.visible).toBe(false);
      gpu.render.mockClear();
      vi.advanceTimersByTime(5000);
      expect(gpu.render).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });
  it("pauses on document hiding and context loss, then rebuilds reflections on restoration", () => {
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene(scene);
      vi.advanceTimersByTime(32);
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      gpu.render.mockClear();
      controller.updateScene({ ...scene, online: true });
      vi.advanceTimersByTime(500);
      expect(gpu.render).not.toHaveBeenCalled();
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      const canvas = host.querySelector("canvas")!;
      expect(
        canvas.dispatchEvent(
          new Event("webglcontextlost", { cancelable: true }),
        ),
      ).toBe(false);
      resize();
      vi.advanceTimersByTime(500);
      expect(gpu.render).not.toHaveBeenCalled();
      canvas.dispatchEvent(new Event("webglcontextrestored"));
      vi.advanceTimersByTime(32);
      expect(gpu.environment).toHaveBeenCalledTimes(2);
      expect(gpu.render).toHaveBeenCalled();
      expect(events.fail).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });
  it("reuses both arc buffers while a sibling walks and leaves stationary tubes alone", () => {
    const arc = new Resonance();
    const a = new T.Vector3(1, 4, 0),
      b = new T.Vector3(2, 9, 2);
    arc.update(a, b);
    const buffers = arc.children.map(
      (child) =>
        (child as T.Mesh).geometry.getAttribute(
          "position",
        ) as T.BufferAttribute,
    );
    const old = buffers.map((buffer) => buffer.getX(buffer.count - 1));
    const versions = buffers.map((buffer) => buffer.version);
    arc.update(a, b);
    expect(buffers.map((buffer) => buffer.version)).toEqual(versions);
    b.x += 2;
    arc.update(a, b);
    buffers.forEach((buffer, i) => {
      expect(
        (arc.children[i] as T.Mesh).geometry.getAttribute("position"),
      ).toBe(buffer);
      expect(buffer.getX(buffer.count - 1)).toBeGreaterThan(old[i]! + 1);
    });
  });
  it("picks the front person along a desk row regardless of insertion order", () => {
    vi.spyOn(Models.prototype, "instance").mockResolvedValue(undefined);
    const office = plan(
      {
        people: ["a", "b"].map((id) => ({ id, name: id, outfit: "codex" })),
        home: "Studio",
        rooms: [],
        signals: [],
      },
      "auto",
    );
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene({ ...scene, plan: office, reduce: true });
      vi.advanceTimersByTime(32);
      const front = office.slots[1]!;
      expect(front.x).toBeGreaterThan(office.slots[0]!.x);
      vi.spyOn(T.Raycaster.prototype, "setFromCamera").mockImplementation(
        function (this: T.Raycaster) {
          this.ray.origin.set(
            front.x + 3,
            elevation(front.floor) + 1.36,
            front.z,
          );
          this.ray.direction.set(-1, 0, 0);
        },
      );
      const canvas = host.querySelector("canvas")!;
      canvas.setPointerCapture = vi.fn();
      canvas.dispatchEvent(new MouseEvent("pointerdown"));
      canvas.dispatchEvent(new MouseEvent("pointerup"));
      expect(events.select).toHaveBeenCalledWith(front.key);
    } finally {
      controller.dispose();
    }
  });
  it("disposes an asynchronously resolved GLTF even if the stage closed before loading", async () => {
    const object = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
    const release = vi.spyOn(object.geometry, "dispose");
    const decoder = vi.spyOn(DRACOLoader.prototype, "dispose");
    let complete!: (asset: GLTF) => void;
    const pending = new Promise<GLTF>((resolve) => {
      complete = resolve;
    });
    vi.spyOn(GLTFLoader.prototype, "loadAsync")
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ scene: new T.Group() } as GLTF);
    const models = new Models();
    const instance = models.instance("codex");
    models.dispose();
    complete({ scene: new T.Group().add(object) } as GLTF);
    await expect(instance).resolves.toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
    expect(decoder).toHaveBeenCalledOnce();
  });
  it("keeps a slow first confetti frame and clears static perks without loading unused textures", () => {
    const load = vi.spyOn(T.TextureLoader.prototype, "load");
    const wake = vi.fn();
    const root = new T.Group(),
      effects = new Effects(root, wake);
    const people = [{ group: new T.Group(), slot: { key: "nova" } }];
    try {
      effects.start("confetti", null);
      vi.advanceTimersByTime(5200);
      effects.tick(0.1, people, false);
      expect(root.children[0]?.visible).toBe(true);
      expect(wake).not.toHaveBeenCalled();
      effects.start("vinyl", null);
      effects.tick(0.1, people, true);
      vi.advanceTimersByTime(5000);
      expect(wake).toHaveBeenCalledOnce();
      expect(effects.current).toBeNull();
      expect(load).not.toHaveBeenCalled();
    } finally {
      effects.dispose();
    }
  });
  it("releases the partial renderer on an environment failure", () => {
    gpu.environment.mockImplementationOnce(() => {
      throw Error("unavailable");
    });
    expect(() => new AgentTowerStageController(host, events)).toThrow(
      "unavailable",
    );
    expect(gpu.release).toHaveBeenCalledOnce();
    expect(gpu.loss).toHaveBeenCalledOnce();
  });

  it("incrementally diffs Crew seats on task/decision transitions without full tower rebuilds", async () => {
    const model = { pivot: new T.Group(), animate: vi.fn(), stride: 1 };
    const instanceSpy = vi
      .spyOn(Models.prototype, "instance")
      .mockResolvedValue(model);
    const makeOffice = (taskId: string, secondTask?: string) =>
      plan(
        {
          people: [{ id: "n", name: "Nova", outfit: "codex" }],
          home: "Studio",
          rooms: [{ id: "r0", title: "Lab", state: "working", members: ["n"] }],
          signals: [
            { actor: "n", room: "r0", state: "working", task: taskId },
            ...(secondTask
              ? [
                  {
                    actor: "n",
                    room: "r0",
                    state: "needs_you" as const,
                    task: secondTask,
                    decision: "dec-" + secondTask,
                  },
                ]
              : []),
          ],
        },
        "auto",
      );
    const first = makeOffice("t1");
    const second = makeOffice("t2");
    const third = makeOffice("t2", "t3");
    expect(first.structureSignature).toBe(second.structureSignature);
    expect(first.structureSignature).toBe(third.structureSignature);

    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene({ ...scene, plan: first, reduce: true });
      vi.advanceTimersByTime(32);
      await Promise.resolve();
      expect(controller.rebuilds).toBe(1);
      expect(instanceSpy).toHaveBeenCalledTimes(1);

      // Replacing task t1 -> t2 recycles the existing seat & model with 0 full rebuilds.
      controller.updateScene({ ...scene, plan: second, reduce: true });
      vi.advanceTimersByTime(32);
      expect(controller.rebuilds).toBe(1);
      expect(instanceSpy).toHaveBeenCalledTimes(1);

      // Adding a second concurrent task adds only the new seat without rebuilding the tower.
      controller.updateScene({ ...scene, plan: third, reduce: true });
      vi.advanceTimersByTime(32);
      await Promise.resolve();
      expect(controller.rebuilds).toBe(1);
      expect(instanceSpy).toHaveBeenCalledTimes(2);
    } finally {
      controller.dispose();
    }
  });

  it("caches surface() procedural canvases and rig() baked poses/stride across instances", () => {
    const fillRectSpy = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      new Proxy(
        { fillRect: fillRectSpy },
        { get: (target, key) => Reflect.get(target, key) ?? vi.fn() },
      ) as unknown as CanvasRenderingContext2D,
    );
    clearSurfaceCache();
    const a = surface("oak", "#d79757", false);
    const callsAfterFirst = fillRectSpy.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(10000);
    const b = surface("oak", "#d79757", false);
    expect(fillRectSpy.mock.calls.length).toBe(callsAfterFirst);
    expect(b.image).toBe(a.image);
    a.dispose();
    b.dispose();

    // Build a minimal valid rigged skeleton + walk clip to test rig() bake caching.
    function makeSkeleton(skinVertexSpy?: ReturnType<typeof vi.fn>) {
      const names = [
        "Hips",
        "Spine",
        "Head",
        "LeftArm",
        "LeftForeArm",
        "LeftHand",
        "RightArm",
        "RightForeArm",
        "RightHand",
        "LeftUpLeg",
        "LeftLeg",
        "LeftFoot",
        "RightUpLeg",
        "RightLeg",
        "RightFoot",
      ];
      const bones = names.map((name, i) => {
        const bone = new T.Bone();
        bone.name = name;
        bone.position.set(0, i === 0 ? 1 : 0.2, 0);
        return bone;
      });
      const root = new T.Group();
      root.add(bones[0]!);
      for (let i = 1; i < bones.length; i++) bones[0]!.add(bones[i]!);
      const geo = new T.BoxGeometry(0.4, 0.4, 0.4);
      const mesh = new T.SkinnedMesh(geo, new T.MeshBasicMaterial());
      if (skinVertexSpy) {
        mesh.getVertexPosition =
          skinVertexSpy as unknown as typeof mesh.getVertexPosition;
      }
      mesh.bind(new T.Skeleton(bones));
      root.add(mesh);
      root.updateMatrixWorld(true);
      return root;
    }

    const walkScene = makeSkeleton();
    const walkClip = new T.AnimationClip("walk", 1, [
      new T.QuaternionKeyframeTrack(
        "LeftUpLeg.quaternion",
        [0, 0.5, 1],
        [0, 0, 0, 1, 0.1, 0, 0, 0.995, 0, 0, 0, 1],
      ),
    ]);
    const walkGltf = {
      scene: walkScene,
      animations: [walkClip],
    } as unknown as GLTF;
    const templateKey = new T.Group();
    const skinSpy1 = vi.fn((_i: number, target: T.Vector3) =>
      target.set(0, 0.1, 0),
    );
    const skinSpy2 = vi.fn((_i: number, target: T.Vector3) =>
      target.set(0, 0.1, 0),
    );
    const rig1 = rig(makeSkeleton(skinSpy1), walkGltf, templateKey);
    expect(skinSpy1).toHaveBeenCalled();
    const rig2 = rig(makeSkeleton(skinSpy2), walkGltf, templateKey);
    expect(skinSpy2).not.toHaveBeenCalled();
    expect(rig2.stride).toBe(rig1.stride);
    rig2.animate("working", 1, 0.2, 0.016);
  });

  it("throttles Screens.draw to 2.5Hz and skips 1024x432 uploads in distant overview", () => {
    const screens = new Screens();
    try {
      expect(screens.draw(0, false)).toBe(true);
      expect(screens.uploads).toBe(1);
      // Skipped while distant overview marks screens inactive
      expect(screens.draw(2.0, false)).toBe(false);
      expect(screens.uploads).toBe(1);
      // Active screens throttle to 2.5 Hz (every 0.4s)
      expect(screens.draw(2.0, true)).toBe(true);
      expect(screens.draw(2.1, true)).toBe(false);
      expect(screens.draw(2.3, true)).toBe(false);
      expect(screens.draw(2.45, true)).toBe(true);
      expect(screens.uploads).toBe(3);
    } finally {
      screens.dispose();
    }
  });

  it("caches hostRect via ResizeObserver and skips hover raycasting while dragging", () => {
    vi.spyOn(Models.prototype, "instance").mockResolvedValue(undefined);
    const office = plan(
      {
        people: [{ id: "a", name: "Atlas", outfit: "codex" }],
        home: "Studio",
        rooms: [],
        signals: [],
      },
      "auto",
    );
    const rectSpy = vi.spyOn(host, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1120,
      height: 800,
      right: 1120,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene({ ...scene, plan: office, reduce: true });
      vi.advanceTimersByTime(32);
      const callsAfterInit = rectSpy.mock.calls.length;
      const canvas = host.querySelector("canvas")!;
      canvas.setPointerCapture = vi.fn();
      for (let i = 0; i < 10; i++) {
        canvas.dispatchEvent(
          new MouseEvent("pointermove", { clientX: 100 + i, clientY: 100 }),
        );
      }
      vi.advanceTimersByTime(32);
      // Cached hostRect prevents getBoundingClientRect() reflow storm on pointermove.
      expect(rectSpy.mock.calls.length).toBe(callsAfterInit);

      // Right-drag pans cleanly without triggering context menu or click select.
      const contextEv = new MouseEvent("contextmenu", { cancelable: true });
      expect(canvas.dispatchEvent(contextEv)).toBe(false);
      canvas.dispatchEvent(
        new MouseEvent("pointerdown", {
          button: 2,
          clientX: 200,
          clientY: 200,
        }),
      );
      canvas.dispatchEvent(
        new MouseEvent("pointermove", {
          button: 2,
          clientX: 260,
          clientY: 230,
        }),
      );
      canvas.dispatchEvent(
        new MouseEvent("pointerup", { button: 2, clientX: 260, clientY: 230 }),
      );
      expect(events.select).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("disposes GPU geometries/materials/textures on every unmount while caching renderer-agnostic GLB bytes", async () => {
    function makeRiggedGltf(onSkin?: ReturnType<typeof vi.fn>) {
      const names = [
        "Hips",
        "Spine",
        "Head",
        "LeftArm",
        "LeftForeArm",
        "LeftHand",
        "RightArm",
        "RightForeArm",
        "RightHand",
        "LeftUpLeg",
        "LeftLeg",
        "LeftFoot",
        "RightUpLeg",
        "RightLeg",
        "RightFoot",
      ];
      const bones = names.map((name, i) => {
        const bone = new T.Bone();
        bone.name = name;
        bone.position.set(0, i === 0 ? 1 : 0.2, 0);
        return bone;
      });
      const root = new T.Group();
      root.add(bones[0]!);
      for (let i = 1; i < bones.length; i++) bones[0]!.add(bones[i]!);
      const geo = new T.BoxGeometry(0.4, 0.4, 0.4);
      const vertexCount = geo.attributes.position!.count;
      const skinIndices = new Uint16Array(vertexCount * 4);
      const skinWeights = new Float32Array(vertexCount * 4);
      for (let i = 0; i < vertexCount; i++) {
        skinWeights[i * 4] = 1;
      }
      geo.setAttribute(
        "skinIndex",
        new T.Uint16BufferAttribute(skinIndices, 4),
      );
      geo.setAttribute(
        "skinWeight",
        new T.Float32BufferAttribute(skinWeights, 4),
      );
      const map = new T.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
      const mat = new T.MeshStandardMaterial({ map });
      const mesh = new T.SkinnedMesh(geo, mat);
      if (onSkin) {
        mesh.getVertexPosition =
          onSkin as unknown as typeof mesh.getVertexPosition;
      }
      mesh.bind(new T.Skeleton(bones));
      root.add(mesh);
      root.updateMatrixWorld(true);
      const walkClip = new T.AnimationClip("walk", 1, [
        new T.QuaternionKeyframeTrack(
          "LeftUpLeg.quaternion",
          [0, 0.5, 1],
          [0, 0, 0, 1, 0.1, 0, 0, 0.995, 0, 0, 0, 1],
        ),
      ]);
      return {
        gltf: { scene: root, animations: [walkClip] } as unknown as GLTF,
        geo,
        mat,
        map,
      };
    }

    const fetchSpy = vi
      .spyOn(T.FileLoader.prototype, "loadAsync")
      .mockImplementation(async () => new ArrayBuffer(16));

    const disposedRenderers: number[] = [];
    const activeGeoListeners: number[] = [];
    const skinSpy = vi.fn((_i: number, target: T.Vector3) =>
      target.set(0, 0.1, 0),
    );
    vi.spyOn(GLTFLoader.prototype, "parseAsync").mockImplementation(
      async () => {
        const { gltf, geo, mat, map } = makeRiggedGltf(skinSpy);
        // Simulate Three.js WebGLRenderer attaching dispose listeners to every
        // GPU BufferGeometry, Material, and Texture it uploads.
        const idx = disposedRenderers.length;
        disposedRenderers.push(0);
        activeGeoListeners.push(3);
        const onDispose = () => {
          disposedRenderers[idx] = (disposedRenderers[idx] ?? 0) + 1;
          activeGeoListeners[idx] = (activeGeoListeners[idx] ?? 0) - 1;
        };
        geo.addEventListener("dispose", onDispose);
        mat.addEventListener("dispose", onDispose);
        map.addEventListener("dispose", onDispose);
        return gltf;
      },
    );

    // Run 3 mount/unmount cycles through the real persistent Models pipeline.
    for (let cycle = 0; cycle < 3; cycle++) {
      const models = new Models({ persistent: true });
      const body = await models.instance("codex");
      expect(body).toBeDefined();
      models.dispose();
    }

    // Every single parsed GPU resource fired its dispose listener on unmount (0 leaked renderers).
    expect(disposedRenderers.length).toBeGreaterThanOrEqual(6);
    expect(activeGeoListeners.every((remaining) => remaining === 0)).toBe(true);
    // Raw GLB bytes were fetched only once per URL (outfit + walk), not per mount!
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sharedModelCacheSize()).toBe(2);

    clearSharedModelCache();
    expect(sharedModelCacheSize()).toBe(0);
  });

  it("cancels active walk and settles relocated agents at their new desk coordinates", async () => {
    const first = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "idle", members: ["a"] }],
        signals: [],
      },
      "auto",
    );
    const second = plan(
      {
        people: [
          { id: "a", name: "Ada", outfit: "codex" },
          { id: "b", name: "Bram", outfit: "claude" },
        ],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "idle", members: ["a", "b"] }],
        signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
      },
      "auto",
    );
    expect(second.slots[0]!.x).not.toBe(first.slots[0]!.x);

    const root = new T.Group();
    const screens = new Screens();
    const tower = buildTower(root, first, "loft", false, screens);
    const models = new Models();
    vi.spyOn(models, "instance").mockImplementation(async () => ({
      pivot: new T.Group(),
      animate: vi.fn(),
      stride: 1,
    }));
    const crew = new Crew(root, models, tower, screens, first, vi.fn());
    try {
      await Promise.resolve();
      const ada = crew.people.get(first.slots[0]!.key)!;
      const oldX = first.slots[0]!.x;
      // Advance > 8s of idle time so Ada begins walking away from her desk.
      for (let i = 0; i < 24; i++) {
        crew.tick(i * 0.5, 0.5, null, null, null, null, false);
      }
      expect(Math.abs(ada.group.position.x - oldX)).toBeGreaterThan(0.1);

      // Layout update relocates Ada's desk and marks her working.
      tower.syncDesks(second);
      crew.update(second);
      crew.tick(15, 0.016, null, null, null, null, false);
      const relocated = crew.people.get(second.slots[0]!.key)!;
      expect(relocated.group.position.x).toBeCloseTo(second.slots[0]!.x, 5);
      expect(relocated.group.position.z).toBeCloseTo(second.slots[0]!.z, 5);
    } finally {
      crew.dispose();
      disposeTree(root);
      screens.dispose();
      models.dispose();
    }
  });

  it("keeps shared screen atlas and surface textures alive across incremental desk rebuilds", () => {
    const shared = new T.DataTexture(new Uint8Array([1, 2, 3, 4]), 1, 1);
    const privateTex = new T.DataTexture(new Uint8Array([1, 2, 3, 4]), 1, 1);
    markSharedTexture(shared);
    const sharedDisposed = vi.fn();
    const privateDisposed = vi.fn();
    shared.addEventListener("dispose", sharedDisposed);
    privateTex.addEventListener("dispose", privateDisposed);
    const group = new T.Group().add(
      new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ map: shared })),
      new T.Mesh(
        new T.BoxGeometry(),
        new T.MeshBasicMaterial({ map: privateTex }),
      ),
    );
    disposeTree(group);
    expect(sharedDisposed).not.toHaveBeenCalled();
    expect(privateDisposed).toHaveBeenCalledOnce();
    shared.dispose();

    vi.spyOn(Models.prototype, "instance").mockResolvedValue(undefined);
    const one = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
      },
      "auto",
    );
    const two = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [
          { actor: "a", room: "r0", state: "working", task: "t1" },
          { actor: "a", room: "r0", state: "working", task: "t2" },
        ],
      },
      "auto",
    );
    const controller = new AgentTowerStageController(host, events);
    const atlasDisposed = vi.fn();
    try {
      controller.updateScene({ ...scene, plan: one, reduce: true });
      vi.advanceTimersByTime(32);
      const root = gpu.render.mock.calls[0]![0] as T.Scene;
      const canvasTextures = new Set<T.CanvasTexture>();
      root.traverse((obj) => {
        const mesh = obj as T.Mesh;
        const mat = mesh.material as T.MeshBasicMaterial | undefined;
        if (
          mat?.map instanceof T.CanvasTexture &&
          mat.map.image?.width === 1024
        ) {
          canvasTextures.add(mat.map);
        }
      });
      expect(canvasTextures.size).toBe(1);
      const atlas = [...canvasTextures][0]!;
      atlas.addEventListener("dispose", atlasDisposed);

      // Incremental desk rebuild must NOT dispose the live shared screen atlas.
      controller.updateScene({ ...scene, plan: two, reduce: true });
      vi.advanceTimersByTime(32);
      expect(controller.rebuilds).toBe(1);
      expect(atlasDisposed).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
    // Full controller teardown disposes the screen atlas cleanly.
    expect(atlasDisposed).toHaveBeenCalledOnce();
  });

  it("handles two-touch pinch zoom without clearing selection and resets drag cleanly on window blur", () => {
    vi.spyOn(Models.prototype, "instance").mockResolvedValue(undefined);
    const office = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [],
        signals: [],
      },
      "auto",
    );
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene({ ...scene, plan: office, reduce: true });
      vi.advanceTimersByTime(32);
      const canvas = host.querySelector("canvas")!;
      canvas.setPointerCapture = vi.fn();
      canvas.releasePointerCapture = vi.fn();
      const touchEvent = (
        type: string,
        pointerId: number,
        clientX: number,
        clientY: number,
      ) =>
        Object.assign(
          new MouseEvent(type, { clientX, clientY, bubbles: true }),
          { pointerId, pointerType: "touch" },
        );

      const camBeforeObj = gpu.render.mock.calls.at(
        -1,
      )?.[1] as T.OrthographicCamera;
      const frustumBefore = camBeforeObj.right - camBeforeObj.left;
      canvas.dispatchEvent(touchEvent("pointerdown", 1, 400, 400));
      canvas.dispatchEvent(touchEvent("pointerdown", 2, 500, 400));
      canvas.dispatchEvent(touchEvent("pointermove", 2, 650, 400));
      canvas.dispatchEvent(touchEvent("pointerup", 2, 650, 400));
      canvas.dispatchEvent(touchEvent("pointerup", 1, 400, 400));
      vi.advanceTimersByTime(32);
      const camAfterObj = gpu.render.mock.calls.at(
        -1,
      )?.[1] as T.OrthographicCamera;
      const frustumAfter = camAfterObj.right - camAfterObj.left;
      expect(frustumAfter).toBeLessThan(frustumBefore);
      // Multitouch pinch lift must not clear selection.
      expect(events.select).not.toHaveBeenCalled();

      // Right-drag interrupted by window blur must reset cleanly so a new pointerId still works.
      canvas.dispatchEvent(
        Object.assign(
          new MouseEvent("pointerdown", {
            button: 2,
            clientX: 200,
            clientY: 200,
          }),
          { pointerId: 7, pointerType: "mouse" },
        ),
      );
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
      const targetSlot = office.slots[0]!;
      vi.spyOn(T.Raycaster.prototype, "setFromCamera").mockImplementation(
        function (this: T.Raycaster) {
          this.ray.origin.set(
            targetSlot.x + 3,
            elevation(targetSlot.floor) + 1.36,
            targetSlot.z,
          );
          this.ray.direction.set(-1, 0, 0);
        },
      );
      canvas.dispatchEvent(
        Object.assign(
          new MouseEvent("pointerdown", {
            button: 0,
            clientX: 300,
            clientY: 300,
          }),
          { pointerId: 8, pointerType: "mouse" },
        ),
      );
      canvas.dispatchEvent(
        Object.assign(
          new MouseEvent("pointerup", {
            button: 0,
            clientX: 300,
            clientY: 300,
          }),
          { pointerId: 8, pointerType: "mouse" },
        ),
      );
      expect(events.select).toHaveBeenCalledWith(targetSlot.key);
    } finally {
      controller.dispose();
    }
  });

  it("wakes settled 12fps idle immediately on hover and approval state updates", () => {
    vi.spyOn(Models.prototype, "instance").mockResolvedValue(undefined);
    const idleOffice = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "idle", members: ["a"] }],
        signals: [],
      },
      "auto",
    );
    const approvalOffice = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "idle", members: ["a"] }],
        signals: [
          {
            actor: "a",
            room: "r0",
            state: "needs_you",
            decision: "dec-1",
            work: "w1",
          },
        ],
      },
      "auto",
    );
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene({ ...scene, plan: idleOffice });
      vi.advanceTimersByTime(4500);
      gpu.render.mockClear();

      controller.highlight(idleOffice.slots[0]!.key);
      vi.advanceTimersByTime(20);
      expect(gpu.render).toHaveBeenCalled();

      vi.advanceTimersByTime(4500);
      gpu.render.mockClear();
      controller.updateScene({ ...scene, plan: approvalOffice });
      vi.advanceTimersByTime(20);
      expect(gpu.render).toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("syncs sibling resonance arcs and resets empty-tower overflow and loading counters", () => {
    vi.spyOn(Models.prototype, "instance").mockResolvedValue(undefined);
    const overflowSpy = vi.fn();
    const loadingSpy = vi.fn();
    const stageEvents = {
      ...events,
      overflow: overflowSpy,
      loading: loadingSpy,
    };
    const one = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
      },
      "auto",
    );
    const two = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [
          { actor: "a", room: "r0", state: "working", task: "t1" },
          { actor: "a", room: "r0", state: "working", task: "t2" },
        ],
      },
      "auto",
    );
    const empty = plan(
      { people: [], home: "Studio", rooms: [], signals: [] },
      "auto",
    );
    const controller = new AgentTowerStageController(host, stageEvents);
    try {
      controller.updateScene({
        ...scene,
        plan: one,
        selected: one.slots[0]!.key,
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      const root = gpu.render.mock.calls[0]![0] as T.Scene;
      const countArcs = () => {
        let count = 0;
        root.traverse((obj) => {
          if (obj instanceof Resonance) count++;
        });
        return count;
      };
      expect(countArcs()).toBe(0);

      // Incrementally adding a sibling task creates the Resonance arc immediately.
      controller.updateScene({
        ...scene,
        plan: two,
        selected: two.slots[0]!.key,
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      expect(controller.rebuilds).toBe(1);
      expect(countArcs()).toBe(1);

      // Incrementally removing the sibling task removes the Resonance arc immediately.
      controller.updateScene({
        ...scene,
        plan: one,
        selected: one.slots[0]!.key,
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      expect(countArcs()).toBe(0);

      // Crowd pins on a narrow host so overflow > 0, then replace with an empty tower
      // and confirm both overflow (0) and loading ({0, 0}) reset cleanly.
      const crowded = plan(
        {
          people: Array.from({ length: 12 }, (_, idx) => ({
            id: `p${idx}`,
            name: `Agent ${idx}`,
            outfit: "codex" as const,
          })),
          home: "Studio",
          rooms: [
            {
              id: "r0",
              title: "Lab",
              state: "idle",
              members: Array.from({ length: 12 }, (_, idx) => `p${idx}`),
            },
          ],
          signals: [],
        },
        "auto",
      );
      Object.defineProperty(host, "clientWidth", { value: 180 });
      resize();
      const pinEls: HTMLButtonElement[] = [];
      for (const s of crowded.slots) {
        const el = document.createElement("button");
        Object.defineProperties(el, {
          offsetWidth: { value: 120 },
          offsetHeight: { value: 36 },
        });
        pinEls.push(el);
        controller.bind(s.key, el);
      }
      controller.updateScene({ ...scene, plan: crowded, reduce: true });
      vi.advanceTimersByTime(32);
      expect(
        overflowSpy.mock.calls.some(([count]) => (count as number) > 0),
      ).toBe(true);

      overflowSpy.mockClear();
      loadingSpy.mockClear();
      for (const s of crowded.slots) controller.bind(s.key, null);
      controller.updateScene({ ...scene, plan: empty, reduce: true });
      vi.advanceTimersByTime(32);
      expect(loadingSpy).toHaveBeenLastCalledWith({ loaded: 0, total: 0 });
      expect(overflowSpy).toHaveBeenLastCalledWith(0);
    } finally {
      controller.dispose();
    }
  });

  it("does not oscillate overflow on transient pin re-binding at 375x812 across 6 steady-state frames", () => {
    vi.spyOn(Models.prototype, "instance").mockResolvedValue(undefined);
    const overflowValues: number[] = [];
    const overflowSpy = vi.fn((count: number) => overflowValues.push(count));
    Object.defineProperties(host, {
      clientWidth: { configurable: true, value: 375 },
      clientHeight: { configurable: true, value: 812 },
    });
    const sixAgents = plan(
      {
        people: Array.from({ length: 6 }, (_, i) => ({
          id: `a${i}`,
          name: `Agent ${i}`,
          outfit: "codex" as const,
        })),
        home: "Studio",
        rooms: [
          {
            id: "r0",
            title: "Lab",
            state: "idle",
            members: Array.from({ length: 6 }, (_, i) => `a${i}`),
          },
        ],
        signals: [],
      },
      "auto",
    );
    const controller = new AgentTowerStageController(host, {
      ...events,
      overflow: overflowSpy,
    });
    try {
      const pins = sixAgents.slots.map((s) => {
        const el = document.createElement("button");
        Object.defineProperties(el, {
          offsetWidth: { value: 96 },
          offsetHeight: { value: 24 },
        });
        controller.bind(s.key, el);
        return { key: s.key, el };
      });
      controller.updateScene({ ...scene, plan: sixAgents, reduce: false });
      vi.advanceTimersByTime(32);
      expect(overflowValues).toEqual([6]);

      // Simulate transient pin ref unbind + rebind during reconciliation across 6 frames:
      // overflow must stay stable at 6 with ZERO [6, 0] oscillation.
      for (let frame = 0; frame < 6; frame++) {
        for (const p of pins) controller.bind(p.key, null);
        for (const p of pins) controller.bind(p.key, p.el);
        vi.advanceTimersByTime(32);
      }
      expect(overflowValues).toEqual([6]);
    } finally {
      controller.dispose();
    }
  });

  it("restores opacity 1 and clickable pointer-events when a nameplate goes blocked -> offscreen -> visible", () => {
    vi.spyOn(Models.prototype, "instance").mockResolvedValue(undefined);
    const office = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
      },
      "auto",
    );
    const controller = new AgentTowerStageController(host, events);
    const pin = document.createElement("button");
    try {
      controller.bind(office.slots[0]!.key, pin);
      let screenPos = { x: 2, y: 2 };
      const projectSpy = vi
        .spyOn(T.Vector3.prototype, "project")
        .mockImplementation(function (this: T.Vector3) {
          this.x = (screenPos.x / 1120) * 2 - 1;
          this.y = 1 - (screenPos.y / 800) * 2;
          this.z = 0;
          return this;
        });

      // Step 1: projected at (2, 2) -> cannot fit inside margin, gets opacity: 0 & pointer-events: none
      controller.updateScene({ ...scene, plan: office, reduce: true });
      vi.advanceTimersByTime(32);
      expect(pin.hidden).toBe(false);
      expect(pin.style.opacity).toBe("0");
      expect(pin.style.pointerEvents).toBe("none");

      // Step 2: projected offscreen at (-35, -35) -> hidden = true
      screenPos = { x: -35, y: -35 };
      controller.updateScene({
        ...scene,
        plan: office,
        reduce: true,
        online: true,
      });
      vi.advanceTimersByTime(32);
      expect(pin.hidden).toBe(true);

      // Step 3: re-enters onscreen at (400, 300) -> visible, opacity === "1", clickable!
      screenPos = { x: 400, y: 300 };
      controller.updateScene({
        ...scene,
        plan: office,
        reduce: true,
        online: false,
      });
      vi.advanceTimersByTime(32);
      expect(pin.hidden).toBe(false);
      expect(pin.style.opacity).toBe("1");
      expect(pin.style.pointerEvents).toBe("auto");
      projectSpy.mockRestore();
    } finally {
      controller.dispose();
    }
  });

  it("keeps real buildTower mesh vertices inside NDC [-1, 1] at zoom 4.5 across (160, 0) and (160, 200) orbits in ortho and perspective", () => {
    const offices = [
      plan(
        {
          people: [{ id: "a", name: "Ada", outfit: "codex" }],
          home: "Studio",
          rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
          signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
        },
        "auto",
      ),
      plan(
        {
          people: [{ id: "a", name: "Ada", outfit: "codex" }],
          home: "Studio",
          rooms: ["office", "empty", "queue"].map((id) => ({
            id,
            title: id,
            state: "idle",
            members: [],
          })),
          signals: [
            ...Array.from({ length: 4 }, (_, i) => ({
              actor: "a",
              room: "office",
              state: "needs_you" as const,
              decision: `o${i}`,
            })),
            ...Array.from({ length: 4 }, (_, i) => ({
              actor: "a",
              room: "queue",
              state: "needs_you" as const,
              decision: `q${i}`,
            })),
          ],
        },
        "auto",
      ),
    ];

    const aspect = 1000 / 700;
    const orbits: [number, number][] = [
      [160, 0],
      [160, 200],
    ];
    const diagonals: [number, number][] = [
      [720, 540],
      [-720, -540],
      [720, -540],
      [-720, 540],
    ];
    const tmp = new T.Vector3();

    for (const office of offices) {
      const root = new T.Group();
      const screens = new Screens();
      buildTower(root, office, "loft", false, screens);
      root.updateMatrixWorld(true);
      const vertices: T.Vector3[] = [];
      root.traverse((obj) => {
        if (!(obj instanceof T.Mesh)) return;
        const pos = obj.geometry.getAttribute("position");
        if (!pos) return;
        const step = Math.max(1, Math.floor(pos.count / 12));
        for (let i = 0; i < pos.count; i += step) {
          tmp.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
          vertices.push(tmp.clone());
        }
      });
      expect(vertices.length).toBeGreaterThan(200);
      try {
        for (const perspective of [false, true]) {
          for (const [ox, oy] of orbits) {
            for (const [dx, dy] of diagonals) {
              const camera = new Camera();
              camera.perspective = perspective;
              camera.update(office, aspect, 0.016, true);
              camera.orbit(ox, oy);
              camera.dolly(-100_000);
              camera.update(office, aspect, 0.016, true);
              for (let i = 0; i < 5; i++) camera.pan(dx, dy, 700);
              camera.update(office, aspect, 0.016, true);
              camera.current.updateMatrixWorld(true);
              let visible = 0;
              for (const v of vertices) {
                tmp.copy(v).project(camera.current);
                if (
                  tmp.x >= -1 &&
                  tmp.x <= 1 &&
                  tmp.y >= -1 &&
                  tmp.y <= 1 &&
                  tmp.z >= -1 &&
                  tmp.z <= 1
                ) {
                  visible++;
                }
              }
              expect(visible).toBeGreaterThan(0);
            }
          }
        }
      } finally {
        disposeTree(root);
        screens.dispose();
      }
    }
  });

  it("switches Office Bots <-> Music Minis (81) and swaps figures with 0 full tower rebuilds", async () => {
    const botModel = { pivot: new T.Group(), animate: vi.fn(), stride: 1 };
    vi.spyOn(Models.prototype, "instance").mockResolvedValue(botModel);
    const loadSpy = vi
      .spyOn(GLTFLoader.prototype, "loadAsync")
      .mockImplementation(async (url) => {
        const id = /(?:band|beat|note)_\d\d/.exec(url)?.[0] ?? "band_01";
        const mesh = new T.Mesh(
          new T.BoxGeometry(0.6, 1.6, 0.5),
          new T.MeshStandardMaterial(),
        );
        mesh.name = id;
        return { scene: new T.Group().add(mesh) } as GLTF;
      });

    const makePlan = (figure: string) =>
      plan(
        {
          people: [
            {
              id: "a",
              name: "Ada",
              outfit: "codex",
              avatarKey: `figure:${figure}:C5AFDC`,
              figure,
            },
          ],
          home: "Studio",
          rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
          signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
        },
        "auto",
      );

    const first = makePlan("band_01");
    const swapped = makePlan("beat_12");
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene({
        ...scene,
        plan: first,
        characterMode: "bots",
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      await Promise.resolve();
      expect(controller.rebuilds).toBe(1);
      expect(loadSpy).not.toHaveBeenCalled();

      // Toggle to Music Minis (81) -> 0 full tower rebuilds, loads band_01 via FigureCache.
      controller.updateScene({
        ...scene,
        plan: first,
        characterMode: "minis",
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      await Promise.resolve();
      await Promise.resolve();
      expect(controller.rebuilds).toBe(1);
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(controller.getTelemetry().characterMode).toBe("minis");

      // Swap agent figure band_01 -> beat_12 -> still 0 full tower rebuilds!
      controller.updateScene({
        ...scene,
        plan: swapped,
        characterMode: "minis",
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      await Promise.resolve();
      await Promise.resolve();
      expect(controller.rebuilds).toBe(1);
      expect(loadSpy).toHaveBeenCalledTimes(2);
      expect(controller.getTelemetry().figureCache?.cached).toBe(2);

      // Toggle back to Office Bots -> still 0 full tower rebuilds!
      controller.updateScene({
        ...scene,
        plan: swapped,
        characterMode: "bots",
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      expect(controller.rebuilds).toBe(1);
      expect(controller.getTelemetry().characterMode).toBe("bots");
    } finally {
      controller.dispose();
    }
  });

  it("mounts <= 12 live 3D desk figurines on focused floor in Bots mode, 0 in overview, and 0 in Minis mode", async () => {
    vi.spyOn(Models.prototype, "instance").mockResolvedValue(undefined);
    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockImplementation(
      async (url) => {
        const id = /(?:band|beat|note)_\d\d/.exec(url)?.[0] ?? "band_01";
        const mesh = new T.Mesh(
          new T.BoxGeometry(0.6, 1.6, 0.5),
          new T.MeshStandardMaterial(),
        );
        mesh.name = id;
        return { scene: new T.Group().add(mesh) } as GLTF;
      },
    );

    const people = Array.from({ length: 15 }, (_, idx) => {
      const fig = `band_${String((idx % 27) + 1).padStart(2, "0")}`;
      return {
        id: `a${idx}`,
        name: `Agent ${idx}`,
        outfit: "codex" as const,
        avatarKey: `figure:${fig}:C5AFDC`,
        figure: fig,
      };
    });
    const office = plan(
      {
        people,
        home: "Studio",
        rooms: [
          {
            id: "r0",
            title: "Main Lab",
            state: "working",
            members: people.map((p) => p.id),
          },
        ],
        signals: [],
      },
      "auto",
    );
    const targetFloor = office.suites[0]!.floor;

    const controller = new AgentTowerStageController(host, events);
    try {
      // Overview -> 0 desk figurines.
      controller.updateScene({
        ...scene,
        plan: office,
        focus: overview,
        characterMode: "bots",
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      expect(controller.getTelemetry().floorDeskFigurines).toBe(0);

      // Focus floor in Office Bots mode -> capped at 12 visible desk figurines.
      controller.updateScene({
        ...scene,
        plan: office,
        focus: { floor: targetFloor, room: "r0" },
        characterMode: "bots",
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      expect(controller.getTelemetry().floorDeskFigurines).toBe(12);

      // Switch to Music Minis mode on the same focused floor -> 0 duplicate desk figurines!
      controller.updateScene({
        ...scene,
        plan: office,
        focus: { floor: targetFloor, room: "r0" },
        characterMode: "minis",
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      expect(controller.getTelemetry().floorDeskFigurines).toBe(0);
    } finally {
      controller.dispose();
    }
  });

  it("retains 0/8 WebGLRenderers across 8 mount/unmount cycles spanning Bots, Minis, and Gallery suspend", async () => {
    vi.spyOn(Models.prototype, "instance").mockResolvedValue(undefined);
    const activeListeners: number[] = [];
    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockImplementation(
      async (url) => {
        const id = /(?:band|beat|note)_\d\d/.exec(url)?.[0] ?? "band_01";
        const geo = new T.BoxGeometry(0.6, 1.6, 0.5);
        const mat = new T.MeshStandardMaterial();
        const idx = activeListeners.length;
        activeListeners.push(2);
        const onDispose = () => {
          activeListeners[idx] = (activeListeners[idx] ?? 0) - 1;
        };
        geo.addEventListener("dispose", onDispose);
        mat.addEventListener("dispose", onDispose);
        const mesh = new T.Mesh(geo, mat);
        mesh.name = id;
        return { scene: new T.Group().add(mesh) } as GLTF;
      },
    );

    const office = plan(
      {
        people: [
          {
            id: "a",
            name: "Ada",
            outfit: "codex",
            avatarKey: "figure:band_01:C5AFDC",
            figure: "band_01",
          },
          {
            id: "b",
            name: "Bram",
            outfit: "claude",
            avatarKey: "figure:beat_12:DA785A",
            figure: "beat_12",
          },
        ],
        home: "Studio",
        rooms: [
          { id: "r0", title: "Lab", state: "working", members: ["a", "b"] },
        ],
        signals: [],
      },
      "auto",
    );

    for (let cycle = 0; cycle < 8; cycle++) {
      const controller = new AgentTowerStageController(host, events);
      controller.updateScene({
        ...scene,
        plan: office,
        characterMode: cycle % 2 === 0 ? "minis" : "bots",
        focus: { floor: office.suites[0]!.floor, room: "r0" },
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      await Promise.resolve();
      await Promise.resolve();
      // Simulate opening & closing the 1-click 81 Gallery overlay.
      controller.updateScene({
        ...scene,
        plan: office,
        characterMode: cycle % 2 === 0 ? "minis" : "bots",
        focus: { floor: office.suites[0]!.floor, room: "r0" },
        pocket: { suspended: true },
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      controller.dispose();
    }

    expect(activeListeners.length).toBeGreaterThanOrEqual(16);
    expect(activeListeners.every((count) => count === 0)).toBe(true);
  });

  it("parks at 0 FPS without disposing WebGL and reattaches cleanly on return with 0 rebuilds", () => {
    const controller = new AgentTowerStageController(host, events);
    const host2 = document.createElement("div");
    Object.defineProperties(host2, {
      clientWidth: { configurable: true, value: 1120 },
      clientHeight: { configurable: true, value: 800 },
    });
    const events2 = { select: vi.fn(), fail: vi.fn(), focus: vi.fn() };
    try {
      controller.updateScene(scene);
      vi.advanceTimersByTime(32);
      const canvas = host.querySelector("canvas");
      expect(canvas).not.toBeNull();
      expect(controller.rebuilds).toBe(1);
      expect(gpu.environment).toHaveBeenCalledTimes(1);

      // Park controller: 0 draws, 0 dispose, canvas detached, reset hotkey ignored.
      controller.park();
      expect(host.childElementCount).toBe(0);
      expect(gpu.release).not.toHaveBeenCalled();
      gpu.render.mockClear();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "0" }));
      vi.advanceTimersByTime(3000);
      expect(gpu.render).not.toHaveBeenCalled();
      expect(events.focus).not.toHaveBeenCalled();

      // Reattach to new host: reuses exact same canvas + WebGL2 + PMREM with 0 rebuilds.
      controller.attach(host2, events2);
      controller.updateScene(scene);
      vi.advanceTimersByTime(32);
      expect(host2.querySelector("canvas")).toBe(canvas);
      expect(controller.rebuilds).toBe(1);
      expect(gpu.environment).toHaveBeenCalledTimes(1);
      expect(gpu.render).toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
    expect(gpu.release).toHaveBeenCalledOnce();
    expect(gpu.loss).toHaveBeenCalledOnce();
  });

  it("preserves Crew on theme, season, and night window switches and avoids redundant measureControls on identical elements", async () => {
    const office = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
      },
      "auto",
    );
    const model = { pivot: new T.Group(), animate: vi.fn(), stride: 1 };
    const instanceSpy = vi
      .spyOn(Models.prototype, "instance")
      .mockResolvedValue(model);
    const overlayEl = document.createElement("div");
    const rectSpy = vi.spyOn(overlayEl, "getBoundingClientRect");

    const controller = new AgentTowerStageController(host, events);
    try {
      const baseInput: SceneInput = {
        ...scene,
        plan: office,
        controls: [overlayEl],
        reduce: true,
      };
      controller.updateScene(baseInput);
      vi.advanceTimersByTime(32);
      await Promise.resolve();
      expect(controller.rebuilds).toBe(1);
      expect(instanceSpy).toHaveBeenCalledTimes(1);
      expect(rectSpy).toHaveBeenCalledTimes(1);

      // Fresh array with same control node must NOT trigger measureControls().
      controller.updateScene({ ...baseInput, controls: [overlayEl] });
      expect(rectSpy).toHaveBeenCalledTimes(1);

      // Night window switch & season switch must NOT trigger full tower rebuild or Crew reload.
      controller.updateScene({
        ...baseInput,
        day: "night",
        controls: [overlayEl],
      });
      vi.advanceTimersByTime(32);
      controller.updateScene({
        ...baseInput,
        day: "night",
        season: "spring",
        controls: [overlayEl],
      });
      vi.advanceTimersByTime(32);
      expect(controller.rebuilds).toBe(1);
      expect(instanceSpy).toHaveBeenCalledTimes(1);

      // Theme switch rebuilds shell incrementally while keeping Crew body mounted,
      // and defers disposing the previous theme's rendered materials until after
      // the next render so Three.js programCache refcounts never hit 0 mid-swap.
      const prevScene = gpu.render.mock.calls.at(-1)?.[0] as
        | T.Scene
        | undefined;
      const oldMaterials = new Set<T.Material>();
      prevScene?.traverse((node) => {
        if (node instanceof T.Mesh) {
          const mats = Array.isArray(node.material)
            ? node.material
            : [node.material];
          for (const m of mats) oldMaterials.add(m);
        }
      });
      expect(oldMaterials.size).toBeGreaterThan(0);

      const disposeOrder: string[] = [];
      const renderImpl = gpu.render.getMockImplementation();
      gpu.render.mockImplementation((...args) => {
        disposeOrder.push("render");
        return renderImpl?.(...args);
      });
      const matDisposeSpy = vi
        .spyOn(T.Material.prototype, "dispose")
        .mockImplementation(function (this: T.Material) {
          if (oldMaterials.has(this)) disposeOrder.push("old-dispose");
        });
      controller.updateScene({
        ...baseInput,
        day: "night",
        season: "spring",
        theme: "midnight",
        controls: [overlayEl],
      });
      vi.advanceTimersByTime(32);
      expect(controller.rebuilds).toBe(1);
      expect(instanceSpy).toHaveBeenCalledTimes(1);
      expect(model.pivot.parent).not.toBeNull();
      expect(disposeOrder[0]).toBe("render");
      expect(disposeOrder.includes("old-dispose")).toBe(true);
      matDisposeSpy.mockRestore();
    } finally {
      controller.dispose();
    }
  });

  it("uses synchronous compile() in warmup so immediate dispose or rebuildTheme never throws in dangling compileAsync timers (P0-2)", () => {
    gpu.compileAsync.mockImplementation(() => {
      window.setTimeout(() => {
        throw new TypeError("dangling compileAsync poller");
      }, 10);
      return Promise.resolve();
    });
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene({ ...scene, reduce: true });
      vi.advanceTimersByTime(32);
      // Fire idle warmup timeout (120ms fallback in jsdom), then dispose immediately.
      vi.advanceTimersByTime(150);
      expect(gpu.compile).toHaveBeenCalled();
      expect(gpu.compileAsync).not.toHaveBeenCalled();
      expect(gpu.renderTarget).toBeNull();
    } finally {
      controller.dispose();
    }
    expect(() => vi.advanceTimersByTime(100)).not.toThrow();
  });

  it("wakes 0-FPS still sleep on resize, async asset arrival, hover highlight, and reduced-motion SSE updates (P0-3)", async () => {
    let resolveModel!: (value: ModelInstanceResult) => void;
    const pendingModel = new Promise<ModelInstanceResult>((resolve) => {
      resolveModel = resolve;
    });
    vi.spyOn(Models.prototype, "instance").mockReturnValueOnce(pendingModel);

    const office = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
      },
      "auto",
    );
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene({ ...scene, plan: office, reduce: false });
      // Settle past 9s calm into 0-FPS still sleep (no needs_you alerts).
      vi.advanceTimersByTime(12_000);
      gpu.render.mockClear();
      vi.advanceTimersByTime(2_000);
      expect(gpu.render).not.toHaveBeenCalled();

      // 1. ResizeObserver / measure() in still sleep MUST repaint the cleared canvas.
      resize();
      vi.advanceTimersByTime(32);
      expect(gpu.render).toHaveBeenCalled();

      // Return to still sleep, then resolve async model arrival.
      vi.advanceTimersByTime(1_000);
      gpu.render.mockClear();
      resolveModel({ pivot: new T.Group(), animate: vi.fn(), stride: 1 });
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(32);
      expect(gpu.render).toHaveBeenCalled();

      // 2. Under reduced-motion, highlight() and SSE online/perspective/plaque/state updates MUST paint.
      controller.updateScene({ ...scene, plan: office, reduce: true });
      vi.advanceTimersByTime(32);
      gpu.render.mockClear();
      controller.highlight(office.slots[0]!.key);
      vi.advanceTimersByTime(32);
      expect(gpu.render).toHaveBeenCalled();

      gpu.render.mockClear();
      controller.updateScene({
        ...scene,
        plan: office,
        online: true,
        perspective: true,
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      expect(gpu.render).toHaveBeenCalled();

      gpu.render.mockClear();
      const updatedOffice = plan(
        {
          people: [{ id: "a", name: "Ada", outfit: "codex" }],
          home: "Studio",
          rooms: [
            {
              id: "r0",
              title: "Lab Renamed",
              state: "working",
              members: ["a"],
            },
          ],
          signals: [{ actor: "a", room: "r0", state: "working", task: "t2" }],
        },
        "auto",
      );
      controller.updateScene({
        ...scene,
        plan: updatedOffice,
        online: true,
        perspective: true,
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      expect(gpu.render).toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("keeps needs_you approval pulses alive in idle, settles calm scenes to 0-FPS still, and converges SSE chair/yaw transitions (P1-1)", async () => {
    const animate = vi.fn();
    vi.spyOn(Models.prototype, "instance").mockResolvedValue({
      pivot: new T.Group(),
      animate,
      stride: 1,
    });
    const alertPlan = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "needs_you", members: ["a"] }],
        signals: [
          { actor: "a", room: "r0", state: "needs_you", decision: "d1" },
        ],
      },
      "auto",
    );
    const calmPlan = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
      },
      "auto",
    );
    const donePlan = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "done", members: ["a"] }],
        signals: [{ actor: "a", room: "r0", state: "done", task: "t1" }],
      },
      "auto",
    );

    const controller = new AgentTowerStageController(host, events);
    try {
      // With needs_you slot: past 9.5s stays in 12fps idle (pulse never freezes).
      controller.updateScene({ ...scene, plan: alertPlan });
      vi.advanceTimersByTime(32);
      await Promise.resolve();
      vi.advanceTimersByTime(11_000);
      gpu.render.mockClear();
      vi.advanceTimersByTime(1_000);
      expect(gpu.render.mock.calls.length).toBeGreaterThanOrEqual(8);

      // Without alerts (calm): past 9.5s settles cleanly to 0-FPS still.
      controller.updateScene({ ...scene, plan: calmPlan });
      vi.advanceTimersByTime(12_000);
      gpu.render.mockClear();
      vi.advanceTimersByTime(2_000);
      expect(gpu.render).not.toHaveBeenCalled();

      // SSE state change from still (idle -> done) wakes live briefly so chair/pose converge fully.
      animate.mockClear();
      controller.updateScene({ ...scene, plan: donePlan });
      vi.advanceTimersByTime(1_500);
      expect(animate.mock.calls.length).toBeGreaterThanOrEqual(5);
      // After convergence and 9.5s calm, settles back to 0-FPS still.
      vi.advanceTimersByTime(11_000);
      gpu.render.mockClear();
      vi.advanceTimersByTime(2_000);
      expect(gpu.render).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("updates Office Bot poses on state transitions under reduced-motion and keeps bowing bots dirty without additive neck drift (P1-2)", async () => {
    const head = new T.Object3D();
    head.name = "Head";
    const pivot = new T.Group();
    pivot.add(head);
    const markDirty = vi.fn();
    const animate = vi.fn(() => {
      // Real rig restores sampled Head quaternion every animate() call.
      head.quaternion.identity();
    });
    vi.spyOn(Models.prototype, "instance").mockResolvedValue({
      pivot,
      animate,
      markDirty,
      stride: 1,
    });

    const mkPlan = (state: "idle" | "needs_you" | "working" | "done") =>
      plan(
        {
          people: [{ id: "a", name: "Ada", outfit: "codex" }],
          home: "Studio",
          rooms: [{ id: "r0", title: "Lab", state, members: ["a"] }],
          signals: [
            {
              actor: "a",
              room: "r0",
              state,
              task: "t1",
              ...(state === "done"
                ? { completedAt: "2027-01-02T00:00:05Z" }
                : {}),
            },
          ],
          snapshotAt:
            state === "done" ? "2027-01-02T00:00:06Z" : "2027-01-02T00:00:01Z",
        },
        "auto",
      );

    const controller = new AgentTowerStageController(host, events);
    try {
      // Under reduce: true, every state transition (idle -> needs_you -> working) must re-animate.
      controller.updateScene({ ...scene, plan: mkPlan("idle"), reduce: true });
      vi.advanceTimersByTime(32);
      await Promise.resolve();
      vi.advanceTimersByTime(32);
      expect(animate).toHaveBeenCalledWith(
        "idle",
        expect.any(Number),
        expect.any(Number),
        10,
      );

      animate.mockClear();
      controller.updateScene({
        ...scene,
        plan: mkPlan("needs_you"),
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      expect(animate).toHaveBeenCalledWith(
        "needs_you",
        expect.any(Number),
        expect.any(Number),
        10,
      );

      animate.mockClear();
      controller.updateScene({
        ...scene,
        plan: mkPlan("working"),
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      expect(animate).toHaveBeenCalledWith(
        "working",
        expect.any(Number),
        expect.any(Number),
        10,
      );

      // Normal motion completion bow: non-selected bot runs animate() every frame
      // while bowing (no additive Head rotation accumulation) and marks skeleton dirty.
      controller.updateScene({
        ...scene,
        plan: mkPlan("working"),
        reduce: false,
      });
      vi.advanceTimersByTime(32);
      animate.mockClear();
      markDirty.mockClear();
      controller.updateScene({ ...scene, plan: mkPlan("done"), reduce: false });
      for (let f = 0; f < 5; f++) {
        vi.advanceTimersByTime(16);
      }
      expect(animate.mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(markDirty).toHaveBeenCalled();
      // Peak nod is 0.32 rad; without per-frame reset it would accumulate > 0.6 rad.
      expect(Math.abs(head.rotation.x)).toBeLessThanOrEqual(0.35);
    } finally {
      controller.dispose();
    }
  });

  it("refuses to park/reattach closed or context-lost stages and routes Crew loading to the newly attached host (P1-3)", async () => {
    let resolveModel!: (value: ModelInstanceResult) => void;
    vi.spyOn(Models.prototype, "instance").mockImplementation(
      () =>
        new Promise<ModelInstanceResult>((resolve) => {
          resolveModel = resolve;
        }),
    );
    const office = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
      },
      "auto",
    );

    const loading1 = vi.fn();
    const loading2 = vi.fn();
    const host2 = document.createElement("div");
    Object.defineProperties(host2, {
      clientWidth: { configurable: true, value: 1120 },
      clientHeight: { configurable: true, value: 800 },
    });

    const controller = new AgentTowerStageController(host, {
      ...events,
      loading: loading1,
    });
    try {
      controller.updateScene({ ...scene, plan: office, reduce: true });
      vi.advanceTimersByTime(32);
      expect(controller.canPark()).toBe(true);
      controller.park();

      // Reattach to Mount #2: syncs progress immediately and routes future arrivals to loading2.
      loading1.mockClear();
      expect(controller.attach(host2, { ...events, loading: loading2 })).toBe(
        true,
      );
      expect(loading2).toHaveBeenCalledWith({ loaded: 0, total: 1 });

      resolveModel({ pivot: new T.Group(), animate: vi.fn(), stride: 1 });
      await Promise.resolve();
      await Promise.resolve();
      expect(loading2).toHaveBeenCalledWith({ loaded: 1, total: 1 });
      expect(loading1).not.toHaveBeenCalled();

      // WebGL context loss makes canPark() false and attach() fail so helper recreates stage.
      const canvas = host2.querySelector("canvas")!;
      canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      expect(controller.canPark()).toBe(false);

      const poolPark = vi.fn();
      const fakePool: StudioStageKeepalivePool = {
        claim: <T>() => controller as unknown as T,
        park: poolPark,
        disposeIfOtherTenant: vi.fn(),
        disposeAll: vi.fn(),
      };
      releaseTowerStage(fakePool, "t1", controller);
      expect(poolPark).not.toHaveBeenCalled();
      expect(gpu.release).toHaveBeenCalledTimes(1);

      // Even if a closed controller were returned by claim(), mountOrClaimTowerStage builds a fresh one.
      const fresh = mountOrClaimTowerStage(fakePool, "t1", host2, {
        focus: vi.fn(),
        select: vi.fn(),
        pocket: vi.fn(),
        loading: vi.fn(),
        overflow: vi.fn(),
        fail: vi.fn(),
      });
      expect(fresh).not.toBe(controller);
      expect(fresh.canPark()).toBe(true);
      fresh.dispose();
    } finally {
      controller.dispose();
    }
  });

  it("initializes replacement floor scale.y from active focus floor on rebuildTheme to prevent upper-floor pop-in (P3-2)", () => {
    const multiFloor = plan(
      {
        people: [
          { id: "a", name: "Ada", outfit: "codex" },
          { id: "b", name: "Bob", outfit: "codex" },
          { id: "c", name: "Cal", outfit: "codex" },
          { id: "d", name: "Dee", outfit: "codex" },
        ],
        home: "Studio",
        rooms: [
          { id: "r0", title: "Room A", state: "working", members: ["a"] },
          { id: "r1", title: "Room B", state: "working", members: ["b"] },
          { id: "r2", title: "Room C", state: "working", members: ["c"] },
          { id: "r3", title: "Room D", state: "working", members: ["d"] },
        ],
        signals: [],
      },
      "tower",
    );
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene({
        ...scene,
        plan: multiFloor,
        focus: { floor: 1, room: null },
        reduce: true,
      });
      vi.advanceTimersByTime(32);

      // Switch theme while focused on floor 1: upper floors must immediately be scale.y = 0, visible = false.
      controller.updateScene({
        ...scene,
        plan: multiFloor,
        focus: { floor: 1, room: null },
        theme: "midnight",
        reduce: false,
      });
      vi.advanceTimersByTime(32);
      const renderedScene = gpu.render.mock.calls.at(-1)?.[0] as T.Scene;
      const hiddenUpperFloors: number[] = [];
      renderedScene.traverse((obj) => {
        if (obj.scale.y === 0 && !obj.visible) {
          hiddenUpperFloors.push(obj.id);
        }
      });
      expect(hiddenUpperFloors.length).toBeGreaterThan(0);
    } finally {
      controller.dispose();
    }
  });

  it("refuses attach() when WebGL context is silently lost while parked (PR1 R2 P2-1)", () => {
    const controller = new AgentTowerStageController(host, events);
    const host2 = document.createElement("div");
    Object.defineProperties(host2, {
      clientWidth: { configurable: true, value: 1120 },
      clientHeight: { configurable: true, value: 800 },
    });
    try {
      controller.updateScene(scene);
      vi.advanceTimersByTime(32);
      controller.park();
      // Simulate silent GPU TDR while parked (webglcontextlost listener aborted by park()).
      const renderer = (
        controller as unknown as {
          renderer?: { getContext?: () => { isContextLost?: () => boolean } };
        }
      ).renderer;
      renderer!.getContext = () => ({ isContextLost: () => true });

      expect(controller.canPark()).toBe(false);
      expect(controller.attach(host2, events)).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  it("renders 3D cross-Agent handoff arcs, uses static dashed lines in reduced-motion, and still settles calm scenes to 0-FPS still (B4)", () => {
    const handoffPlan = plan(
      {
        people: [
          { id: "a", name: "Ada", outfit: "codex" },
          { id: "b", name: "Bob", outfit: "claude" },
        ],
        home: "Studio",
        rooms: [
          { id: "r0", title: "Lab", state: "working", members: ["a", "b"] },
        ],
        signals: [
          { actor: "a", room: "r0", state: "working" },
          { actor: "b", room: "r0", state: "working" },
        ],
        handoffs: [
          {
            fromActor: "a",
            toActor: "b",
            room: "r0",
            kind: "recent_handoff",
          },
        ],
      },
      "auto",
    );
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene({
        ...scene,
        plan: handoffPlan,
        reduce: false,
      });
      vi.advanceTimersByTime(32);
      const renderedScene = gpu.render.mock.calls.at(-1)?.[0] as T.Scene;
      const hasDashedLine = () => {
        let found = false;
        renderedScene.traverse((obj) => {
          if (obj instanceof T.Line && obj.visible) found = true;
        });
        return found;
      };
      expect(hasDashedLine()).toBe(false);

      // Calm alert-free scene with active handoff arcs must still drop to 0-FPS still!
      vi.advanceTimersByTime(10_500);
      gpu.render.mockClear();
      vi.advanceTimersByTime(2_000);
      expect(gpu.render).not.toHaveBeenCalled();

      // Reduced-motion switches handoff arcs to static dashed line with 0 moving orbs.
      controller.updateScene({
        ...scene,
        plan: handoffPlan,
        reduce: true,
      });
      vi.advanceTimersByTime(32);
      expect(hasDashedLine()).toBe(true);
    } finally {
      controller.dispose();
    }
  });

  it("executes smooth fly-in + self-settling arrival halo and returns cleanly to 0-FPS still (B1)", () => {
    const targetPlan = plan(
      {
        people: [
          { id: "a", name: "Ada", outfit: "codex" },
          { id: "b", name: "Bob", outfit: "claude" },
        ],
        home: "Studio",
        rooms: [
          { id: "r0", title: "Lab", state: "working", members: ["a"] },
          { id: "r1", title: "Design", state: "idle", members: ["b"] },
        ],
        signals: [{ actor: "a", room: "r0", state: "working" }],
      },
      "tower",
    );
    const slot = targetPlan.slots.find((s) => s.id === "a")!;
    const controller = new AgentTowerStageController(host, events);
    try {
      controller.updateScene({
        ...scene,
        plan: targetPlan,
        focus: { floor: slot.floor, room: slot.room },
        selected: slot.key,
        flyIn: { key: slot.key, token: 1 },
        reduce: false,
      });
      vi.advanceTimersByTime(60);
      expect(gpu.render).toHaveBeenCalled();
      // Arrival halo expires at 1100ms and calm scene returns cleanly to 0-FPS still.
      vi.advanceTimersByTime(11_000);
      gpu.render.mockClear();
      vi.advanceTimersByTime(2_000);
      expect(gpu.render).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });
});
