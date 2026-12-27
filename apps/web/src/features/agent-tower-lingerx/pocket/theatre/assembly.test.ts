// @vitest-environment jsdom
import { BoxGeometry, FileLoader, Group, Mesh, Scene } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { disposeTree } from "../../geometry";
import { loadFigure } from "../figure-model";
import { cabinet } from "./cabinet.js";
import { openVenue } from "./venue";

const scene = new Scene();
const dispose = vi.fn(() => disposeTree(scene));
vi.mock("./studio.js", () => ({ studio: () => ({ scene, dispose }) }));
vi.mock("../figure-model", () => ({ loadFigure: vi.fn() }));

afterEach(() => {
  scene.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("shares immutable parts while keeping the three moving contact materials separate", async () => {
  const parts = await cabinet(scene, async () => {});
  const wheels: Mesh[] = [];
  scene.traverse((node) => {
    if (
      node instanceof Mesh &&
      node.geometry.parameters?.shapes?.holes?.length === 4
    )
      wheels.push(node);
  });
  expect(wheels).toHaveLength(3);
  expect(new Set(wheels.map((wheel) => wheel.geometry)).size).toBe(1);
  expect(new Set(wheels.map((wheel) => wheel.material)).size).toBe(3);
  const release = vi.fn();
  wheels[0]!.geometry.addEventListener("dispose", release);
  parts.cams.forEach((drive) => drive(4));
  expect(wheels[0]!.parent!.parent!.rotation.x).not.toBe(
    wheels[1]!.parent!.parent!.rotation.x,
  );
  disposeTree(scene);
  expect(release).toHaveBeenCalledOnce();
});

it.each(["close", "loss", "timer"])(
  "halts a partial stage at a construction boundary on %s",
  async (event) => {
    vi.useFakeTimers();
    const canvas = document.createElement("canvas");
    const film = document.createElement("video");
    const ready = vi.fn();
    const released = vi.fn();
    let resume!: () => void;
    const step = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const pause = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockReturnValue(step);
    vi.stubGlobal(
      "scheduler",
      event === "timer" ? undefined : { yield: pause },
    );
    vi.spyOn(canvas, "getContext").mockReturnValue({
      getExtension: () => ({}),
      isContextLost: () => false,
    } as unknown as WebGL2RenderingContext);
    vi.spyOn(film, "load").mockImplementation(() => {});
    vi.spyOn(FileLoader.prototype, "loadAsync").mockResolvedValue(
      new ArrayBuffer(0),
    );
    vi.mocked(loadFigure).mockImplementation(async () => {
      const geometry = new BoxGeometry();
      geometry.addEventListener("dispose", released);
      return new Group().add(new Mesh(geometry));
    });
    const close = openVenue(
      canvas,
      film,
      "beat_12",
      () => ({ muted: false, reduced: false }),
      ready,
      vi.fn(),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(scene.children.length).toBeGreaterThanOrEqual(3);
    expect(ready).not.toHaveBeenCalled();
    if (event !== "timer") expect(pause).toHaveBeenCalledTimes(2);
    if (event === "loss") {
      canvas.dispatchEvent(new Event("webglcontextlost"));
      expect(ready).toHaveBeenCalledWith("film", expect.anything());
    }
    close();
    resume();
    await vi.runAllTimersAsync();
    expect(dispose).toHaveBeenCalledOnce();
    expect(released).toHaveBeenCalledTimes(3);
    expect(ready).toHaveBeenCalledTimes(event === "loss" ? 1 : 0);
    expect(film.hasAttribute("src")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  },
);
