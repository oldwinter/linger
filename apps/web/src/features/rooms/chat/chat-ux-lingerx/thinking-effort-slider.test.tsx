import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as haptics from "@/lib/haptics-lingerx";

import { ThinkingEffortSlider } from "./thinking-effort-slider";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mockSliderRect(element: HTMLElement, width = 200) {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, width, 28),
  );
}

describe("ThinkingEffortSlider", () => {
  it("enforces the 2 <= allowed.length <= 8 visibility boundary", () => {
    const onChooseEffort = vi.fn();

    const { rerender } = render(
      <ThinkingEffortSlider
        activeEffort="medium"
        allowed={["medium"]}
        onChooseEffort={onChooseEffort}
      />,
    );
    expect(screen.queryByTestId("thinking-effort-slider")).toBeNull();

    rerender(
      <ThinkingEffortSlider
        activeEffort="low"
        allowed={["low", "high"]}
        onChooseEffort={onChooseEffort}
      />,
    );
    expect(screen.getByTestId("thinking-effort-slider")).toBeVisible();

    rerender(
      <ThinkingEffortSlider
        activeEffort="s1"
        allowed={["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"]}
        onChooseEffort={onChooseEffort}
      />,
    );
    expect(screen.getByTestId("thinking-effort-slider")).toBeVisible();

    rerender(
      <ThinkingEffortSlider
        activeEffort="s1"
        allowed={["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"]}
        onChooseEffort={onChooseEffort}
      />,
    );
    expect(screen.queryByTestId("thinking-effort-slider")).toBeNull();
  });

  it("tracks multi-segment pointer drags smoothly with composite translateX, triggers ticks on boundary crossings, and commits exactly once on release", () => {
    const tickSpy = vi.spyOn(haptics, "triggerHistoryTick");
    const onChooseEffort = vi.fn();

    render(
      <ThinkingEffortSlider
        activeEffort="off"
        allowed={["off", "low", "medium", "high"]}
        onChooseEffort={onChooseEffort}
      />,
    );

    const slider = screen.getByTestId("thinking-effort-slider");
    const thumb = screen.getByTestId("thinking-effort-slider-thumb");
    mockSliderRect(slider, 200);

    expect(slider).toHaveAttribute("aria-hidden", "true");
    expect(slider).not.toHaveAttribute("aria-label");
    expect(slider).not.toHaveAttribute("aria-disabled");
    expect(thumb.style.transform).toBe("translateX(0%)");
    expect(thumb.className).toContain("motion-reduce:transition-none");

    // Start dragging on stop 0 (off)
    fireEvent.pointerDown(slider, { button: 0, clientX: 25, pointerId: 1 });
    expect(slider).toHaveAttribute("data-dragging", "true");
    expect(onChooseEffort).not.toHaveBeenCalled();

    // Move across low (75), medium (125), high (175)
    fireEvent.pointerMove(slider, { clientX: 75, pointerId: 1 });
    expect(slider).toHaveAttribute("data-active-effort", "low");
    expect(thumb.style.transform).toBe("translateX(100%)");

    fireEvent.pointerMove(slider, { clientX: 125, pointerId: 1 });
    expect(slider).toHaveAttribute("data-active-effort", "medium");
    expect(thumb.style.transform).toBe("translateX(200%)");

    fireEvent.pointerMove(slider, { clientX: 175, pointerId: 1 });
    expect(slider).toHaveAttribute("data-active-effort", "high");
    expect(thumb.style.transform).toBe("translateX(300%)");

    // Still 0 commits while dragging!
    expect(onChooseEffort).not.toHaveBeenCalled();
    expect(tickSpy).toHaveBeenCalledTimes(3);

    // Release commits exactly once
    fireEvent.pointerUp(slider, { clientX: 175, pointerId: 1 });
    expect(slider).toHaveAttribute("data-dragging", "false");
    expect(onChooseEffort).toHaveBeenCalledExactlyOnceWith("high");
  });

  it("reverts cleanly on pointercancel and lostpointercapture with zero commits", () => {
    const onChooseEffort = vi.fn();

    render(
      <ThinkingEffortSlider
        activeEffort="low"
        allowed={["off", "low", "medium", "high"]}
        onChooseEffort={onChooseEffort}
      />,
    );

    const slider = screen.getByTestId("thinking-effort-slider");
    mockSliderRect(slider, 200);

    // Cancel via pointercancel
    fireEvent.pointerDown(slider, { button: 0, clientX: 75, pointerId: 2 });
    fireEvent.pointerMove(slider, { clientX: 175, pointerId: 2 });
    expect(slider).toHaveAttribute("data-active-effort", "high");
    fireEvent.pointerCancel(slider, { pointerId: 2 });
    expect(slider).toHaveAttribute("data-dragging", "false");
    expect(slider).toHaveAttribute("data-active-effort", "low");
    expect(onChooseEffort).not.toHaveBeenCalled();

    // Cancel via lostpointercapture
    fireEvent.pointerDown(slider, { button: 0, clientX: 75, pointerId: 3 });
    fireEvent.pointerMove(slider, { clientX: 175, pointerId: 3 });
    expect(slider).toHaveAttribute("data-active-effort", "high");
    const lostEvent = new Event("lostpointercapture", { bubbles: true });
    Object.defineProperty(lostEvent, "pointerId", { value: 3 });
    fireEvent(slider, lostEvent);
    expect(slider).toHaveAttribute("data-dragging", "false");
    expect(slider).toHaveAttribute("data-active-effort", "low");
    expect(onChooseEffort).not.toHaveBeenCalled();
  });

  it("blocks pointer interactions when disabled", () => {
    const onChooseEffort = vi.fn();
    render(
      <ThinkingEffortSlider
        activeEffort="medium"
        allowed={["off", "low", "medium", "high"]}
        disabled
        onChooseEffort={onChooseEffort}
      />,
    );

    const slider = screen.getByTestId("thinking-effort-slider");
    mockSliderRect(slider, 200);
    expect(slider).toHaveAttribute("aria-hidden", "true");
    expect(slider).not.toHaveAttribute("aria-label");
    expect(slider).not.toHaveAttribute("aria-disabled");
    expect(slider).toHaveAttribute("data-disabled", "true");

    fireEvent.pointerDown(slider, { button: 0, clientX: 175, pointerId: 1 });
    fireEvent.pointerMove(slider, { clientX: 175, pointerId: 1 });
    fireEvent.pointerUp(slider, { clientX: 175, pointerId: 1 });

    expect(slider).toHaveAttribute("data-dragging", "false");
    expect(slider).toHaveAttribute("data-active-effort", "medium");
    expect(onChooseEffort).not.toHaveBeenCalled();
  });
});
