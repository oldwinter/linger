import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopHapticsBridge,
  DesktopHapticsMode,
  DesktopHapticsStateSnapshot,
} from "@/app/desktop-shell";
import { HistoryRailTickStrip } from "@/features/rooms/chat/history-rail-lingerx/chat-history-rail-parts";
import type { RailTickSlot } from "@/features/rooms/chat/history-rail-lingerx/prompt-projection";

import {
  composeEdcCrossing,
  primeHaptics,
  resetHapticsForTest,
  syncHapticsState,
  triggerConfirm,
  triggerHistoryTick,
  triggerTogglePreview,
} from "./haptics-lingerx";

interface MockLingerDesktop {
  platform?: string;
  haptics?: DesktopHapticsBridge;
}

function setDesktopMock(value: MockLingerDesktop | undefined) {
  const target = window as Window & { lingerDesktop?: MockLingerDesktop };
  if (value === undefined) {
    delete target.lingerDesktop;
  } else {
    target.lingerDesktop = value;
  }
}

function createHapticsBridge(
  initial: Partial<DesktopHapticsStateSnapshot> = {},
) {
  let state: DesktopHapticsStateSnapshot = {
    supported: true,
    mode: "edc",
    ...initial,
  };
  const listeners = new Set<(next: DesktopHapticsStateSnapshot) => void>();
  const ticks: string[] = [];

  const bridge: DesktopHapticsBridge = {
    getState: vi.fn(async () => state),
    setMode: vi.fn(async (mode: DesktopHapticsMode) => {
      state = { ...state, mode };
      for (const listener of listeners) listener(state);
      return state;
    }),
    tick: vi.fn(async (sequence: string) => {
      ticks.push(sequence);
    }),
    onState: vi.fn((listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  };

  return { bridge, ticks };
}

function mockReducedMotion(matches: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? matches : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

afterEach(() => {
  cleanup();
  resetHapticsForTest();
  setDesktopMock(undefined);
  vi.restoreAllMocks();
});

describe("composeEdcCrossing", () => {
  it("returns null whenever mode is off or dtMs is invalid", () => {
    expect(composeEdcCrossing("off", 200, false)).toBeNull();
    expect(composeEdcCrossing("off", 200, true)).toBeNull();
    expect(composeEdcCrossing("edc", -1, false)).toBeNull();
    expect(composeEdcCrossing("edc", Number.NaN, false)).toBeNull();
    expect(
      composeEdcCrossing("edc", Number.POSITIVE_INFINITY, false),
    ).toBeNull();
  });

  it("enforces subtle mode >= 35ms single alignment pulse", () => {
    expect(composeEdcCrossing("subtle", 0, false)).toBeNull();
    expect(composeEdcCrossing("subtle", 34.9, false)).toBeNull();
    expect(composeEdcCrossing("subtle", 34.9, true)).toBeNull();
    expect(composeEdcCrossing("subtle", 35, false)).toBe("alignment");
    expect(composeEdcCrossing("subtle", 250, true)).toBe("alignment");
  });

  it("maps edc velocity bands, 22ms saturation drop guard, and end-stops", () => {
    // Saturation drop guard < 22ms (even at end-stops).
    expect(composeEdcCrossing("edc", 0, false)).toBeNull();
    expect(composeEdcCrossing("edc", 21.9, false)).toBeNull();
    expect(composeEdcCrossing("edc", 21.9, true)).toBeNull();

    // End-stop (first/last tick) when >= 22ms.
    expect(composeEdcCrossing("edc", 22, true)).toBe("level,40,alignment");
    expect(composeEdcCrossing("edc", 80, true)).toBe("level,40,alignment");
    expect(composeEdcCrossing("edc", 240, true)).toBe("level,40,alignment");

    // Fast band: 22ms <= dt < 45ms.
    expect(composeEdcCrossing("edc", 22, false)).toBe("alignment");
    expect(composeEdcCrossing("edc", 44.9, false)).toBe("alignment");

    // Medium band: 45ms <= dt < 150ms.
    expect(composeEdcCrossing("edc", 45, false)).toBe("level");
    expect(composeEdcCrossing("edc", 149.9, false)).toBe("level");

    // Slow / deliberate band: dt >= 150ms.
    expect(composeEdcCrossing("edc", 150, false)).toBe("alignment,28,level");
    expect(composeEdcCrossing("edc", 500, false)).toBe("alignment,28,level");
  });
});

describe("haptics runtime gating and cadence", () => {
  it("mutes completely when prefers-reduced-motion: reduce is active", () => {
    mockReducedMotion(true);
    const { bridge, ticks } = createHapticsBridge({ mode: "edc" });
    setDesktopMock({ platform: "darwin", haptics: bridge });
    syncHapticsState({ supported: true, mode: "edc" });

    expect(triggerHistoryTick(false, 1000)).toBeNull();
    expect(triggerHistoryTick(true, 1300)).toBeNull();
    expect(triggerTogglePreview("edc")).toBeNull();
    expect(triggerConfirm()).toBeNull();
    expect(ticks).toEqual([]);
  });

  it("no-ops on pure Web, non-macOS shells, unsupported macOS, and off mode", async () => {
    mockReducedMotion(false);

    // Pure Web
    setDesktopMock(undefined);
    expect(triggerHistoryTick(false, 1000)).toBeNull();
    expect(triggerTogglePreview("edc")).toBeNull();
    expect(triggerConfirm()).toBeNull();

    // Windows desktop
    const win = createHapticsBridge({ supported: true, mode: "edc" });
    setDesktopMock({ platform: "win32", haptics: win.bridge });
    expect(triggerHistoryTick(false, 1000)).toBeNull();
    expect(win.ticks).toEqual([]);

    // Linux desktop
    const linux = createHapticsBridge({ supported: true, mode: "edc" });
    setDesktopMock({ platform: "linux", haptics: linux.bridge });
    expect(triggerHistoryTick(false, 1000)).toBeNull();
    expect(linux.ticks).toEqual([]);

    // macOS mode off
    const macOff = createHapticsBridge({ supported: true, mode: "off" });
    setDesktopMock({ platform: "darwin", haptics: macOff.bridge });
    primeHaptics();
    await waitFor(() =>
      expect(macOff.bridge.getState).toHaveBeenCalledTimes(1),
    );
    expect(triggerHistoryTick(false, 1000)).toBeNull();
    expect(triggerConfirm()).toBeNull();
    expect(macOff.ticks).toEqual([]);

    // macOS unsupported
    resetHapticsForTest();
    const macUnsupported = createHapticsBridge({
      supported: false,
      mode: "edc",
    });
    setDesktopMock({ platform: "darwin", haptics: macUnsupported.bridge });
    syncHapticsState({ supported: false, mode: "edc" });
    expect(triggerHistoryTick(false, 1000)).toBeNull();
    expect(macUnsupported.ticks).toEqual([]);
  });

  it("fails closed until persisted mode resolves", async () => {
    mockReducedMotion(false);
    let resolveOff!: (state: DesktopHapticsStateSnapshot) => void;
    const offState = new Promise<DesktopHapticsStateSnapshot>((resolve) => {
      resolveOff = resolve;
    });
    const off = createHapticsBridge();
    off.bridge.getState = vi.fn(() => offState);
    setDesktopMock({ platform: "darwin", haptics: off.bridge });

    primeHaptics();
    expect(triggerHistoryTick(false, 1000)).toBeNull();
    expect(off.bridge.tick).not.toHaveBeenCalled();

    resolveOff({ supported: true, mode: "off" });
    await waitFor(() => expect(off.bridge.getState).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(triggerHistoryTick(false, 1100)).toBeNull();
    expect(off.bridge.tick).not.toHaveBeenCalled();

    resetHapticsForTest();
    let resolveEdc!: (state: DesktopHapticsStateSnapshot) => void;
    const edcState = new Promise<DesktopHapticsStateSnapshot>((resolve) => {
      resolveEdc = resolve;
    });
    const edc = createHapticsBridge();
    edc.bridge.getState = vi.fn(() => edcState);
    setDesktopMock({ platform: "darwin", haptics: edc.bridge });

    primeHaptics();
    expect(triggerHistoryTick(false, 2000)).toBeNull();
    expect(edc.bridge.tick).not.toHaveBeenCalled();

    resolveEdc({ supported: true, mode: "edc" });
    await waitFor(() => expect(edc.bridge.getState).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(triggerHistoryTick(false, 2200)).toBe("alignment,28,level");
    expect(edc.bridge.tick).toHaveBeenCalledWith("alignment,28,level");
  });

  it("dispatches velocity-adaptive pulses and preserves cadence across saturation drops", () => {
    mockReducedMotion(false);
    const { bridge, ticks } = createHapticsBridge({
      supported: true,
      mode: "edc",
    });
    setDesktopMock({ platform: "darwin", haptics: bridge });
    syncHapticsState({ supported: true, mode: "edc" });

    // First crossing starts deliberate -> slow double pulse.
    expect(triggerHistoryTick(false, 1_000)).toBe("alignment,28,level");
    // Rapid crossings within 22ms are dropped without starving the next valid crossing.
    expect(triggerHistoryTick(false, 1_010)).toBeNull();
    expect(triggerHistoryTick(false, 1_020)).toBeNull();
    // 30ms since last emitted -> fast single alignment.
    expect(triggerHistoryTick(false, 1_030)).toBe("alignment");
    // 80ms since last emitted -> medium level.
    expect(triggerHistoryTick(false, 1_110)).toBe("level");
    // End-stop crossing 50ms later -> end-stop sequence.
    expect(triggerHistoryTick(true, 1_160)).toBe("level,40,alignment");
    // Confirmation pulse.
    expect(triggerConfirm()).toBe("level");

    expect(ticks).toEqual([
      "alignment,28,level",
      "alignment",
      "level",
      "level,40,alignment",
      "level",
    ]);
  });

  it("survives synchronous bridge throws, non-function/throwing unsubscribes, and stale getState() after live onState() (#3748 P1-C)", async () => {
    mockReducedMotion(false);
    for (const offReturn of [
      undefined,
      {},
      () => {
        throw new Error("haptics off boom");
      },
    ]) {
      setDesktopMock({
        platform: "darwin",
        haptics: {
          getState: vi.fn(() => {
            throw new Error("sync getState boom");
          }),
          setMode: vi.fn(),
          tick: vi.fn(() => {
            throw new Error("sync tick boom");
          }),
          onState: vi.fn(() => offReturn as () => void),
        },
      });
      expect(() => primeHaptics()).not.toThrow();
      expect(() => resetHapticsForTest()).not.toThrow();
    }

    let resolveInitial!: (s: DesktopHapticsStateSnapshot) => void;
    const listeners = new Set<(s: DesktopHapticsStateSnapshot) => void>();
    const tick = vi.fn();
    setDesktopMock({
      platform: "darwin",
      haptics: {
        getState: vi.fn(
          () =>
            new Promise<DesktopHapticsStateSnapshot>((resolve) => {
              resolveInitial = resolve;
            }),
        ),
        setMode: vi.fn(),
        tick,
        onState: vi.fn((cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        }),
      },
    });
    primeHaptics();
    for (const listener of listeners) {
      listener({ supported: true, mode: "off" });
    }
    resolveInitial({ supported: true, mode: "edc" });
    await Promise.resolve();
    expect(triggerHistoryTick(false, 2000)).toBeNull();
    expect(tick).not.toHaveBeenCalled();
  });
});

describe("HistoryRailTickStrip immediate hover highlight and haptics synchronization", () => {
  const sampleTicks: readonly RailTickSlot[] = [
    {
      isActive: false,
      key: "tick-1",
      preview: "First prompt",
      targetIndex: 1,
      targetMessageId: "msg-1",
      count: 1,
    },
    {
      isActive: false,
      key: "tick-2",
      preview: "Middle prompt",
      targetIndex: 2,
      targetMessageId: "msg-2",
      count: 1,
    },
    {
      isActive: true,
      key: "tick-3",
      preview: "Last prompt",
      targetIndex: 3,
      targetMessageId: "msg-3",
      count: 1,
    },
  ];

  it("highlights ticks immediately on mouseEnter before the 140ms hover card opens and fires matching haptics", () => {
    mockReducedMotion(false);
    const { bridge, ticks } = createHapticsBridge({
      supported: true,
      mode: "edc",
    });
    setDesktopMock({ platform: "darwin", haptics: bridge });
    syncHapticsState({ supported: true, mode: "edc" });

    let now = 2_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    const onHoverTick = vi.fn();
    const onSelectPrompt = vi.fn();
    const onPointerEnter = vi.fn();
    const onPointerLeave = vi.fn();

    const { container } = render(
      <HistoryRailTickStrip
        highlightedId={null}
        isOpen={false}
        onHoverTick={onHoverTick}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onSelectPrompt={onSelectPrompt}
        onWheel={vi.fn()}
        railRef={createRef<HTMLElement>()}
        shortcutLabel="Alt+J"
        ticks={sampleTicks}
      />,
    );

    const tickButtons = container.querySelectorAll<HTMLButtonElement>(
      "[data-tick-message-id]",
    );
    expect(tickButtons).toHaveLength(3);

    // Hover first tick (end-stop) while popover is STILL CLOSED (isOpen=false).
    fireEvent.mouseEnter(tickButtons[0]!);
    expect(tickButtons[0]!.getAttribute("data-highlighted")).toBe("true");
    expect(tickButtons[1]!.getAttribute("data-highlighted")).toBe("false");
    expect(onHoverTick).toHaveBeenCalledWith("msg-1");
    expect(ticks).toEqual(["level,40,alignment"]);

    // Re-entering the same tick does not double-fire.
    now += 200;
    fireEvent.mouseEnter(tickButtons[0]!);
    expect(ticks).toHaveLength(1);

    // Move to middle tick after 180ms -> immediate visual highlight + slow crossing pulse.
    now += 180;
    fireEvent.mouseEnter(tickButtons[1]!);
    expect(tickButtons[0]!.getAttribute("data-highlighted")).toBe("false");
    expect(tickButtons[1]!.getAttribute("data-highlighted")).toBe("true");
    expect(ticks).toEqual(["level,40,alignment", "alignment,28,level"]);

    // Move to last tick (end-stop) after 80ms -> immediate highlight + end-stop pulse.
    now += 80;
    fireEvent.mouseEnter(tickButtons[2]!);
    expect(tickButtons[2]!.getAttribute("data-highlighted")).toBe("true");
    expect(ticks).toEqual([
      "level,40,alignment",
      "alignment,28,level",
      "level,40,alignment",
    ]);

    // Leaving the rail clears the immediate hover highlight cleanly.
    const nav = container.querySelector('[data-testid="chat-history-rail"]')!;
    fireEvent.mouseLeave(nav);
    expect(tickButtons[2]!.getAttribute("data-highlighted")).toBe("false");
    expect(onPointerLeave).toHaveBeenCalledTimes(1);

    // Clicking a tick confirms with a restrained confirmation pulse.
    fireEvent.click(tickButtons[1]!);
    expect(onSelectPrompt).toHaveBeenCalledWith("msg-2");
    expect(ticks.at(-1)).toBe("level");
  });
});
