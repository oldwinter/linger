import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IslandWave } from "./voice-mode-mini-window";

let mockVoiceLevel = 0.6;

vi.mock("./voice-mode-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./voice-mode-session")>();
  return {
    ...actual,
    useVoiceModeLevel: () => mockVoiceLevel,
  };
});

describe("IslandWave GPU transforms and rAF discipline (C-26)", () => {
  let reducedMotion = false;
  let nextFrameId = 1;
  let scheduledFrames: Map<number, FrameRequestCallback>;
  let rafSpy: ReturnType<typeof vi.spyOn>;
  let cancelRafSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockVoiceLevel = 0.6;
    reducedMotion = false;
    nextFrameId = 1;
    scheduledFrames = new Map();
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches:
        query === "(prefers-reduced-motion: reduce)" ? reducedMotion : false,
      media: query,
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn(),
    }));
    rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        const id = nextFrameId++;
        scheduledFrames.set(id, cb);
        return id;
      });
    cancelRafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => {
        scheduledFrames.delete(id);
      });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("schedules zero rAF frames when inactive and applies static scaleY(1) rest transforms", () => {
    const { container, unmount } = render(<IslandWave active={false} />);
    const bars = [...container.querySelectorAll("i")];

    expect(bars).toHaveLength(4);
    expect(rafSpy).not.toHaveBeenCalled();
    for (const bar of bars) {
      expect(bar.style.height).toBe("");
      expect(bar.style.transform).toBe("scaleY(1.000)");
    }
    unmount();
  });

  it("uses transform: scaleY(...) without style.height reflows while active and cancels rAF when deactivated", () => {
    const { container, rerender, unmount } = render(<IslandWave active />);
    const bars = [...container.querySelectorAll("i")];

    expect(rafSpy).toHaveBeenCalledTimes(1);
    const frameEntry = [...scheduledFrames.entries()][0]!;
    scheduledFrames.clear();
    frameEntry[1](120);

    for (const bar of bars) {
      expect(bar.style.height).toBe("");
      expect(bar.style.transform).toMatch(/^scaleY\(\d+\.\d{3}\)$/u);
    }

    rerender(<IslandWave active={false} />);
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(scheduledFrames.size).toBe(0);
    for (const bar of bars) {
      expect(bar.style.height).toBe("");
      expect(bar.style.transform).toBe("scaleY(1.000)");
    }
    unmount();
  });

  it("skips rAF completely under prefers-reduced-motion while still scaling bars via transform", () => {
    reducedMotion = true;
    const { container, unmount } = render(<IslandWave active />);
    const bars = [...container.querySelectorAll("i")];

    expect(rafSpy).not.toHaveBeenCalled();
    for (const bar of bars) {
      expect(bar.style.height).toBe("");
      expect(bar.style.transform).toMatch(/^scaleY\([1-6]\.\d{3}\)$/u);
      expect(bar.style.transform).not.toBe("scaleY(1.000)");
    }
    unmount();
  });
});
