// @vitest-environment jsdom
import { BoxGeometry, FileLoader, Group, Mesh } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { loadFigure } from "../figure-model";
import { openVenue } from "./venue";

vi.mock("../figure-model", () => ({ loadFigure: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function setup() {
  vi.useFakeTimers();
  const canvas = document.createElement("canvas");
  const film = document.createElement("video");
  const ready = vi.fn();
  const publish = vi.fn();
  const start = () =>
    openVenue(
      canvas,
      film,
      "beat_12",
      () => ({ muted: false, reduced: false }),
      ready,
      publish,
    );
  return { start, canvas, ready, publish };
}

it("leaves the shared canvas untouched on a discarded Strict Mode mount", async () => {
  const { start, canvas, ready } = setup();
  const get = vi.spyOn(canvas, "getContext");
  const close = start();
  close();
  await vi.runAllTimersAsync();
  expect(get).not.toHaveBeenCalled();
  expect(ready).not.toHaveBeenCalled();
});

it("releases a bare context on exit and discards late figures without starting a player", async () => {
  const { start, canvas, ready, publish } = setup();
  const loseContext = vi.fn();
  vi.spyOn(canvas, "getContext").mockReturnValue({
    getExtension: (name: string) =>
      name === "WEBGL_lose_context" ? { loseContext } : {},
    isContextLost: () => false,
  } as unknown as WebGL2RenderingContext);
  let deliver!: (value: ArrayBuffer) => void;
  const sound = new Promise<ArrayBuffer>((resolve) => {
    deliver = resolve;
  });
  vi.spyOn(FileLoader.prototype, "loadAsync").mockReturnValue(sound);
  const disposed = vi.fn();
  vi.mocked(loadFigure).mockImplementation(async () => {
    const geometry = new BoxGeometry();
    geometry.addEventListener("dispose", disposed);
    return new Group().add(new Mesh(geometry));
  });
  const close = start();
  await vi.runAllTimersAsync();
  expect(loadFigure).toHaveBeenCalledTimes(3);
  close();
  close();
  expect(loseContext).toHaveBeenCalledOnce();
  deliver(new ArrayBuffer(0));
  await vi.runAllTimersAsync();
  expect(disposed).toHaveBeenCalledTimes(3);
  expect(ready).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});
