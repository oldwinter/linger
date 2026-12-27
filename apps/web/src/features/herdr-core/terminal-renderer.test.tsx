import { expect, it, vi } from "vitest";
import type { WebglAddon } from "@xterm/addon-webgl";
import { setWebglAddonLoaderForTest, terminalRenderer } from "./terminal-webgl";
import { terminalOutput } from "./terminal-output";

const addons: { dispose: () => void; lose: () => void }[] = [];
class MockWebglAddon {
  dispose = vi.fn();
  lose = () => {};
  onContextLoss(fn: () => void) {
    this.lose = fn;
  }
  constructor() {
    addons.push(this);
  }
}

it("limits contexts to visible panes, releases slots and recovers a lost renderer", async () => {
  addons.length = 0;
  setWebglAddonLoaderForTest(async () => ({
    WebglAddon: MockWebglAddon as unknown as new () => WebglAddon,
  }));
  vi.useFakeTimers();
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.stubGlobal("IntersectionObserver", undefined);
  const loseContext = vi.fn();
  const getContext = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({
      isContextLost: () => false,
      getExtension: () => ({ loseContext }),
    } as unknown as WebGL2RenderingContext);
  const term = { loadAddon: vi.fn() };
  const host = document.createElement("div");
  const screen = document.createElement("div");
  screen.className = "xterm-screen";
  screen.append(
    document.createElement("canvas"),
    document.createElement("canvas"),
  );
  host.append(screen);
  const views = Array.from({ length: 6 }, (_, i) =>
    terminalRenderer(
      i === 0 ? host : document.createElement("div"),
      term,
      i !== 5,
    ),
  );
  try {
    await vi.waitFor(() => expect(addons).toHaveLength(4));
    expect(getContext).toHaveBeenCalledWith("webgl2", {
      failIfMajorPerformanceCaveat: true,
    });
    expect(loseContext).toHaveBeenCalledOnce();
    getContext.mockReturnValueOnce(null);
    views[0]!.show(false);
    expect(loseContext).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(addons).toHaveLength(5));
    expect(addons[0]!.dispose).toHaveBeenCalledOnce();
    addons[1]!.lose();
    expect(addons[1]!.dispose).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(addons).toHaveLength(6));
    addons[2]!.lose();
    views[2]!.show(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(addons).toHaveLength(6);
  } finally {
    views.forEach((v) => v.dispose());
    getContext.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
  for (const addon of addons) expect(addon.dispose).toHaveBeenCalledOnce();
});

it("accounts for each byte of coalesced bursts and never returns credit after disposal", () => {
  const callbacks: Array<() => void> = [];
  const write = vi.fn((_data: Uint8Array, parsed?: () => void) =>
    callbacks.push(parsed!),
  );
  const output = terminalOutput({ write, resize: vi.fn() }, () => false);
  const ack = vi.fn();
  output.enqueue(new Uint8Array(32000), ack);
  output.enqueue(new Uint8Array(64000), ack);
  output.drain();
  expect(write).toHaveBeenCalledTimes(1);
  expect(ack).not.toHaveBeenCalled();
  callbacks.shift()!();
  expect(ack).toHaveBeenCalledWith(96000);
  output.enqueue(new Uint8Array(2), ack);
  output.drain();
  output.dispose();
  callbacks.shift()!();
  expect(ack).toHaveBeenCalledTimes(1);
});
