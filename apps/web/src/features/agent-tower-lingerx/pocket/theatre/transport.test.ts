// @vitest-environment jsdom
import { FileLoader, Group } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { openVenue } from "./venue";
import type { Playback, Sound, Stage } from "./transport";

// Keep the real venue, transport and crank together. Only the devices and
// asset loading are doubles, so a failed first paint runs the real fallback.
const dispose = vi.fn();
const stage = {
  resize: vi.fn(),
  draw: vi.fn<Stage["draw"]>(),
  dispose,
  hit: () => -1,
  grip: (point) => point,
} satisfies Stage;
const sound = {
  wake: vi.fn<Sound["wake"]>(),
  run: vi.fn(() => 0),
  now: () => 2.5,
  close: vi.fn(),
  mute: vi.fn(),
  hush: vi.fn(),
};
vi.mock("./studio.js", () => ({ studio: () => ({ dispose }) }));
vi.mock("./stage.js", () => ({ performanceStage: () => stage }));
vi.mock("./audio.js", () => ({ voiceBox: () => sound }));
vi.mock("../figure-model", () => ({ loadFigure: async () => new Group() }));

let release: (() => void) | undefined;
afterEach(() => {
  release?.();
  release = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function mount() {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const canvas = document.createElement("canvas");
  const film = document.createElement("video");
  vi.spyOn(canvas, "getContext").mockReturnValue({
    getExtension: () => ({}),
  } as unknown as WebGL2RenderingContext);
  vi.spyOn(FileLoader.prototype, "loadAsync").mockResolvedValue(
    new ArrayBuffer(0),
  );
  vi.spyOn(film, "play").mockResolvedValue(undefined);
  vi.spyOn(film, "pause").mockImplementation(() => {});
  vi.spyOn(film, "load").mockImplementation(() => {});

  const targets = new Set<Element>();
  const sizes = new Set<Element>();
  let resize!: () => void;
  let deliver!: (entries: { isIntersecting: boolean }[]) => void;
  class Observer {
    target?: Element;
    constructor(private observed: Set<Element>) {}
    observe(target: Element) {
      this.target = target;
      this.observed.add(target);
    }
    disconnect() {
      if (this.target) this.observed.delete(this.target);
    }
  }
  vi.stubGlobal(
    "ResizeObserver",
    class extends Observer {
      constructor(callback: typeof resize) {
        super(sizes);
        resize = callback;
      }
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class extends Observer {
      constructor(callback: typeof deliver) {
        super(targets);
        deliver = callback;
      }
    },
  );
  const windowEvents = vi.spyOn(window, "addEventListener");
  const documentEvents = vi.spyOn(document, "addEventListener");
  const pointerEvents = vi.spyOn(canvas, "addEventListener");
  const ready = vi.fn<Parameters<typeof openVenue>[4]>();
  const publish = vi.fn<(state: Playback) => void>();
  const close = openVenue(
    canvas,
    film,
    "beat_12",
    () => ({ muted: false, reduced: false }),
    ready,
    publish,
  );
  release = close;
  await vi.advanceTimersByTimeAsync(0);
  expect(ready).toHaveBeenCalledOnce();
  const [mode, player] = ready.mock.calls[0]!;
  const listeners = [
    ...windowEvents.mock.calls,
    ...documentEvents.mock.calls,
    ...pointerEvents.mock.calls,
  ].flatMap(([name, , options]) =>
    typeof options === "object" && options.signal
      ? [{ name, signal: options.signal }]
      : [],
  );
  return {
    close,
    film,
    mode,
    publish,
    player,
    targets,
    sizes,
    resize,
    listeners,
    batch: (...changes: boolean[]) =>
      deliver(changes.map((isIntersecting) => ({ isIntersecting }))),
  };
}

it("detaches a failed first draw before playing the film and releases both transports on close", async () => {
  stage.draw.mockImplementationOnce(() => {
    throw Error("Failed first frame");
  });
  const { close, film, mode, player, targets, sizes, listeners, publish } =
    await mount();
  expect(mode).toBe("film");
  expect(dispose).toHaveBeenCalledOnce();
  expect(sizes.size).toBe(0);
  expect([...targets]).toEqual([film]);
  for (const type of [
    "blur",
    "focus",
    "pagehide",
    "freeze",
    "visibilitychange",
  ]) {
    const handlers = listeners.filter(({ name }) => name === type);
    expect(handlers.filter(({ signal }) => !signal.aborted)).toHaveLength(1);
  }
  player.act("toggle");
  await vi.advanceTimersByTimeAsync(20);
  expect(film.play).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  close();
  expect(film.pause).toHaveBeenCalledOnce();
  expect(film.hasAttribute("src")).toBe(false);
  expect(targets.size).toBe(0);
  expect(listeners.filter(({ signal }) => !signal.aborted)).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  publish.mockClear();
  window.dispatchEvent(new Event("focus"));
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(3000);
  expect(stage.draw).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalled();
});

it("ignores the old film's late rejection after a new play request", async () => {
  stage.draw.mockImplementationOnce(() => {
    throw Error("Failed first frame");
  });
  const { film, player, batch, publish } = await mount();
  let reject!: () => void;
  vi.mocked(film.play).mockReturnValueOnce(
    new Promise<void>((_, fail) => {
      reject = fail;
    }),
  );
  player.act("toggle");
  batch(true, false, true);
  expect(film.pause).toHaveBeenCalledOnce();
  expect(film.play).toHaveBeenCalledOnce();
  player.act("toggle");
  expect(film.play).toHaveBeenCalledTimes(2);
  reject();
  await vi.advanceTimersByTimeAsync(20);
  expect(film.pause).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenLastCalledWith(
    expect.objectContaining({ playing: true, notice: undefined }),
  );
});

it("interrupts playback on a leave and return in one batch, then resumes only on request", async () => {
  const { mode, player, batch, publish } = await mount();
  expect(mode).toBe("live");
  player.act("toggle");
  expect(sound.run).toHaveBeenCalledWith(0);
  batch(false, true);
  expect(sound.close).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenLastCalledWith(
    expect.objectContaining({ playing: false, started: true }),
  );
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(500);
  expect(sound.run).toHaveBeenCalledOnce();
  player.act("toggle");
  expect(sound.run).toHaveBeenNthCalledWith(2, 2.5);
});

it("blocks playback when a batch ends offscreen", async () => {
  const { player, batch, publish } = await mount();
  player.act("toggle");
  batch(true, false);
  expect(sound.close).toHaveBeenCalledOnce();
  player.act("toggle");
  expect(publish).toHaveBeenLastCalledWith(
    expect.objectContaining({ playing: false, notice: "hidden" }),
  );
  batch(true);
  expect(sound.run).toHaveBeenCalledOnce();
  player.act("toggle");
  expect(sound.run).toHaveBeenCalledTimes(2);
});

it.each(["visibilitychange", "intersection"])(
  "restores one silent frame without focus when %s returns the stage to view",
  async (last) => {
    const { player, batch, resize, publish, film, close } = await mount();
    expect(stage.draw).toHaveBeenCalledOnce();
    player.act("toggle");
    expect(sound.run).toHaveBeenCalledOnce();
    stage.draw.mockClear();

    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sound.close).toHaveBeenCalledOnce();
    resize();
    player.configure({ muted: false, reduced: false, season: "winter" });
    expect(stage.draw).not.toHaveBeenCalled();

    if (last === "intersection") batch(false);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    if (last === "intersection") {
      expect(stage.draw).not.toHaveBeenCalled();
      batch(true);
    }
    await vi.advanceTimersByTimeAsync(1500);
    expect(vi.getTimerCount()).toBe(0);
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ playing: false, started: true }),
    );
    expect
      .soft(stage.draw)
      .toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ time: 2.5, season: "winter", greeting: 0 }),
      );
    player.act("toggle");
    expect(sound.wake).toHaveBeenCalledOnce();
    expect(sound.run).toHaveBeenCalledOnce();
    expect(film.play).not.toHaveBeenCalled();

    stage.draw.mockClear();
    batch(false);
    resize();
    close();
    batch(true);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(1500);
    expect(stage.draw).not.toHaveBeenCalled();
  },
);

it("ignores a late audio wake after leaving, even after playback has been requested again", async () => {
  const { player, batch } = await mount();
  let wake!: () => void;
  sound.wake.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      wake = resolve;
    }),
  );
  player.act("toggle");
  batch(false, true);
  expect(sound.run).not.toHaveBeenCalled();
  player.act("toggle");
  expect(sound.run).toHaveBeenCalledOnce();
  wake();
  await vi.advanceTimersByTimeAsync(50);
  expect(sound.run).toHaveBeenCalledOnce();
});
