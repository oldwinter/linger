// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest";
import { PowerLoop } from "./power";
import { resetKey } from "./stage-controller";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe("Studio scheduling", () => {
  it("sleeps on a timeout while ambient and cancels both clocks when hidden", () => {
    vi.useFakeTimers();
    const paint = vi.fn(),
      frames = vi.spyOn(window, "requestAnimationFrame"),
      loop = new PowerLoop(paint);
    loop.show(true);
    vi.advanceTimersByTime(4050);
    expect(loop.state()).toBe("ambient");
    const calls = frames.mock.calls.length,
      draws = paint.mock.calls.length;
    vi.advanceTimersByTime(1000);
    expect(frames.mock.calls.length).toBe(calls);
    expect(paint.mock.calls.length - draws).toBeGreaterThanOrEqual(29);
    expect(paint.mock.calls.length - draws).toBeLessThanOrEqual(31);
    loop.interact();
    expect(loop.state()).toBe("live");
    loop.blur(true);
    expect(loop.state()).toBe("ambient");
    loop.show(false);
    paint.mockClear();
    loop.interact();
    vi.advanceTimersByTime(5000);
    expect(loop.state()).toBe("hidden");
    expect(paint).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("ignores form fields and browser zoom shortcuts", () => {
    for (const options of [
      { shiftKey: true },
      { ctrlKey: true },
      { altKey: true },
      { metaKey: true },
    ]) {
      expect(
        resetKey(new KeyboardEvent("keydown", { key: "0", ...options })),
      ).toBe(false);
    }
    for (const tag of ["select", "textarea", "input"]) {
      const el = document.createElement(tag);
      const event = new KeyboardEvent("keydown", { key: "0" });
      el.dispatchEvent(event);
      expect(resetKey(event)).toBe(false);
    }
    const reset = () => resetKey(new KeyboardEvent("keydown", { key: "0" }));
    const el = document.createElement("div");
    document.body.append(el);
    try {
      el.tabIndex = 0;
      el.focus();
      for (const value of ["", "true", "plaintext-only"]) {
        el.setAttribute("contenteditable", value);
        expect(reset()).toBe(false);
      }
      el.removeAttribute("contenteditable");
      el.setAttribute("role", "dialog");
      el.setAttribute("aria-modal", "true");
      expect(reset()).toBe(false);
    } finally {
      el.remove();
    }
    expect(reset()).toBe(true);
  });
});
