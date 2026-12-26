// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTowerStageController, type SceneInput } from "./stage-controller";
import { overview } from "./camera";
import { plan } from "./plan";

const gpu = vi.hoisted(() => ({
  render: vi.fn(),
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
      shadowMap = {};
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
