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
import { Models } from "./models";
import { elevation } from "./tower-builder";
import { Resonance } from "./resonance";
import { overview } from "./camera";
import { plan } from "./plan";

const gpu = vi.hoisted(() => ({
  render: vi.fn(),
  shadow: { needsUpdate: false },
  release: vi.fn(),
  loss: vi.fn(),
  environment: vi.fn(),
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
      clientHeight: { value: 800 },
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          resize = cb;
        }
        observe() {}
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
      expect(gpu.render.mock.calls.length).toBeGreaterThanOrEqual(29);
      expect(gpu.render.mock.calls.length).toBeLessThanOrEqual(31);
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
});
