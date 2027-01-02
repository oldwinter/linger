// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest";
import { PowerLoop } from "./power";
import { nextApprovalKey, resetKey } from "./stage-controller";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Studio scheduling", () => {
  it("steps down from 60fps live to 30fps ambient to 12fps settled idle, and wakes instantly on interaction", () => {
    vi.useFakeTimers();
    const paint = vi.fn(),
      frames = vi.spyOn(window, "requestAnimationFrame"),
      loop = new PowerLoop(paint);
    loop.show(true);
    expect(loop.state()).toBe("live");
    expect(loop.cadence()).toBe(60);

    // 4s..8s without explicit settle stays in 30fps ambient
    vi.advanceTimersByTime(4050);
    expect(loop.state()).toBe("ambient");
    expect(loop.cadence()).toBe(30);
    const ambientFrames = frames.mock.calls.length,
      ambientDraws = paint.mock.calls.length;
    vi.advanceTimersByTime(1000);
    expect(frames.mock.calls.length).toBe(ambientFrames);
    expect(paint.mock.calls.length - ambientDraws).toBeGreaterThanOrEqual(28);
    expect(paint.mock.calls.length - ambientDraws).toBeLessThanOrEqual(32);

    // Once settled (or after 8s idle), steps down to low-power 12fps idle
    loop.setBusy(false);
    expect(loop.state()).toBe("idle");
    expect(loop.cadence()).toBe(12);
    const idleDraws = paint.mock.calls.length;
    vi.advanceTimersByTime(1000);
    expect(paint.mock.calls.length - idleDraws).toBeGreaterThanOrEqual(11);
    expect(paint.mock.calls.length - idleDraws).toBeLessThanOrEqual(13);

    // Blurred + settled drops further to 6fps
    loop.blur(true);
    expect(loop.state()).toBe("idle");
    expect(loop.cadence()).toBe(6);
    const blurredDraws = paint.mock.calls.length;
    vi.advanceTimersByTime(1000);
    expect(paint.mock.calls.length - blurredDraws).toBeGreaterThanOrEqual(5);
    expect(paint.mock.calls.length - blurredDraws).toBeLessThanOrEqual(7);

    // Unblurring + interacting wakes immediately to 60fps live
    loop.blur(false);
    loop.interact();
    expect(loop.state()).toBe("live");
    expect(loop.cadence()).toBe(60);

    // Busy animation while blurred stays in ambient (not full live rAF)
    loop.setBusy(true);
    loop.blur(true);
    expect(loop.state()).toBe("ambient");

    // Hidden cancels all clocks
    loop.show(false);
    paint.mockClear();
    loop.interact();
    vi.advanceTimersByTime(5000);
    expect(loop.state()).toBe("hidden");
    expect(paint).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("wakes an idle 12fps loop on the next animation frame without resetting to 60fps live", () => {
    vi.useFakeTimers();
    const paint = vi.fn();
    const loop = new PowerLoop(paint);
    loop.show(true);
    vi.advanceTimersByTime(4100);
    loop.setBusy(false);
    expect(loop.state()).toBe("idle");
    expect(loop.cadence()).toBe(12);

    paint.mockClear();
    loop.wake();
    // Renders within one 60Hz frame (< 20ms) instead of waiting for the 84ms idle tick.
    vi.advanceTimersByTime(20);
    expect(paint).toHaveBeenCalledTimes(1);
    expect(loop.state()).toBe("idle");

    loop.show(false);
  });

  it("drops to true 0-FPS still sleep after extended calm and wakes across every wake path", () => {
    vi.useFakeTimers();
    const paint = vi.fn();
    const loop = new PowerLoop(paint);
    loop.show(true);
    loop.setBusy(false, true);

    // Past 9s calm without interaction enters 0-FPS still state with 0 timers.
    vi.advanceTimersByTime(9_100);
    expect(loop.state()).toBe("still");
    expect(loop.cadence()).toBe(0);
    paint.mockClear();
    vi.advanceTimersByTime(5_000);
    expect(paint).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // Passive invalidate() does NOT disturb still sleep.
    loop.invalidate(false);
    vi.advanceTimersByTime(1_000);
    expect(paint).not.toHaveBeenCalled();

    // Wake path 1: wake() paints one immediate frame and returns to still.
    loop.wake();
    vi.advanceTimersByTime(20);
    expect(paint).toHaveBeenCalledTimes(1);
    expect(loop.state()).toBe("still");
    paint.mockClear();
    vi.advanceTimersByTime(2_000);
    expect(paint).not.toHaveBeenCalled();

    // Wake path 2: allowStill=false (e.g. needs_you approval pulse) resumes 12fps idle.
    loop.setBusy(false, false);
    expect(loop.state()).toBe("idle");
    expect(loop.cadence()).toBe(12);
    vi.advanceTimersByTime(1_000);
    expect(paint.mock.calls.length).toBeGreaterThanOrEqual(11);

    // Clearing approval pulse returns cleanly to 0-FPS still.
    loop.setBusy(false, true);
    expect(loop.state()).toBe("still");
    paint.mockClear();
    vi.advanceTimersByTime(2_000);
    expect(paint).not.toHaveBeenCalled();

    // Wake path 3: interact() resumes 60fps live immediately.
    loop.interact();
    expect(loop.state()).toBe("live");
    expect(loop.cadence()).toBe(60);

    // Wake path 4: show(false) -> show(true) after returning to still paints fresh frame.
    loop.setBusy(false, true);
    vi.advanceTimersByTime(14_100);
    expect(loop.state()).toBe("still");
    loop.show(false);
    paint.mockClear();
    loop.show(true);
    vi.advanceTimersByTime(20);
    expect(paint).toHaveBeenCalledTimes(1);

    loop.show(false);
  });

  it("ignores form fields and modifier shortcuts for resetKey and nextApprovalKey", () => {
    for (const options of [
      { shiftKey: true },
      { ctrlKey: true },
      { altKey: true },
      { metaKey: true },
    ]) {
      expect(
        resetKey(new KeyboardEvent("keydown", { key: "0", ...options })),
      ).toBe(false);
      expect(
        nextApprovalKey(new KeyboardEvent("keydown", { key: "n", ...options })),
      ).toBe(false);
    }
    for (const tag of ["select", "textarea", "input"]) {
      const el = document.createElement(tag);
      const resetEvent = new KeyboardEvent("keydown", { key: "0" });
      el.dispatchEvent(resetEvent);
      expect(resetKey(resetEvent)).toBe(false);
      const nextEvent = new KeyboardEvent("keydown", { key: "n" });
      el.dispatchEvent(nextEvent);
      expect(nextApprovalKey(nextEvent)).toBe(false);
    }
    const reset = () => resetKey(new KeyboardEvent("keydown", { key: "0" }));
    const nextN = () =>
      nextApprovalKey(new KeyboardEvent("keydown", { key: "n" }));
    const el = document.createElement("div");
    document.body.append(el);
    try {
      el.tabIndex = 0;
      el.focus();
      for (const value of ["", "true", "plaintext-only"]) {
        el.setAttribute("contenteditable", value);
        expect(reset()).toBe(false);
        expect(nextN()).toBe(false);
      }
      el.removeAttribute("contenteditable");
      el.setAttribute("role", "dialog");
      el.setAttribute("aria-modal", "true");
      expect(reset()).toBe(false);
      expect(nextN()).toBe(false);
    } finally {
      el.remove();
    }
    expect(reset()).toBe(true);
    expect(nextN()).toBe(true);
    expect(nextApprovalKey(new KeyboardEvent("keydown", { key: "N" }))).toBe(
      true,
    );
  });
});
