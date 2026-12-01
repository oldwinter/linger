import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Hint, HintCard } from "./computer-hint";

const originalInnerWidth = Object.getOwnPropertyDescriptor(
  window,
  "innerWidth",
);
const originalInnerHeight = Object.getOwnPropertyDescriptor(
  window,
  "innerHeight",
);
const originalClientWidth = Object.getOwnPropertyDescriptor(
  document.documentElement,
  "clientWidth",
);
const originalClientHeight = Object.getOwnPropertyDescriptor(
  document.documentElement,
  "clientHeight",
);

function restoreProperty(
  target: object,
  key: string,
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) {
    Object.defineProperty(target, key, descriptor);
  } else {
    delete (target as Record<string, unknown>)[key];
  }
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: height,
  });
  Object.defineProperty(document.documentElement, "clientWidth", {
    configurable: true,
    value: width,
  });
  Object.defineProperty(document.documentElement, "clientHeight", {
    configurable: true,
    value: height,
  });
}

function restoreViewport() {
  restoreProperty(window, "innerWidth", originalInnerWidth);
  restoreProperty(window, "innerHeight", originalInnerHeight);
  restoreProperty(document.documentElement, "clientWidth", originalClientWidth);
  restoreProperty(
    document.documentElement,
    "clientHeight",
    originalClientHeight,
  );
}

function mockRect(
  element: Element,
  rect: { left: number; top: number; width: number; height: number },
) {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    bottom: rect.top + rect.height,
    height: rect.height,
    left: rect.left,
    right: rect.left + rect.width,
    toJSON: () => ({}),
    top: rect.top,
    width: rect.width,
    x: rect.left,
    y: rect.top,
  });
}

describe("computer-hint viewport clamping and keyboard dismissal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    restoreViewport();
  });

  it("clamps floating Hint tooltips horizontally inside a 320px viewport for start, center, and end alignments", () => {
    setViewport(320, 640);

    // Right-edge start-aligned trigger would clip right without box-width clamping.
    const startView = render(
      <Hint align="start" floating text="Explanation near right edge">
        <button type="button">Right trigger</button>
      </Hint>,
    );
    const startTooltip = screen.getByRole("tooltip");
    const startTrigger = startTooltip.parentElement!;
    mockRect(startTrigger, { height: 24, left: 260, top: 200, width: 48 });
    mockRect(startTooltip, { height: 36, left: 0, top: 0, width: 220 });

    fireEvent.pointerEnter(startTrigger);
    const startLeft = Number.parseFloat(startTooltip.style.left);
    expect(startLeft).toBeGreaterThanOrEqual(12);
    expect(startLeft + 220).toBeLessThanOrEqual(320 - 12);
    startView.unmount();

    // Left-edge center-aligned trigger would clip left without box-width clamping.
    const centerView = render(
      <Hint align="center" floating text="Explanation near left edge">
        <button type="button">Left trigger</button>
      </Hint>,
    );
    const centerTooltip = screen.getByRole("tooltip");
    const centerTrigger = centerTooltip.parentElement!;
    mockRect(centerTrigger, { height: 24, left: 8, top: 200, width: 32 });
    mockRect(centerTooltip, { height: 36, left: 0, top: 0, width: 220 });

    fireEvent.pointerEnter(centerTrigger);
    const centerLeft = Number.parseFloat(centerTooltip.style.left);
    expect(centerLeft).toBe(12);
    expect(centerLeft + 220).toBeLessThanOrEqual(320 - 12);
    centerView.unmount();

    // Left-edge end-aligned trigger also stays inside the 12px margin.
    render(
      <Hint align="end" floating text="End-aligned near left edge">
        <button type="button">End trigger</button>
      </Hint>,
    );
    const endTooltip = screen.getByRole("tooltip");
    const endTrigger = endTooltip.parentElement!;
    mockRect(endTrigger, { height: 24, left: 20, top: 200, width: 40 });
    mockRect(endTooltip, { height: 36, left: 0, top: 0, width: 220 });

    fireEvent.pointerEnter(endTrigger);
    expect(Number.parseFloat(endTooltip.style.left)).toBe(12);
  });

  it("flips a top-placed floating Hint below the trigger when space above would clip", () => {
    setViewport(360, 640);
    render(
      <Hint floating placement="top" text="Near the top bar">
        <button type="button">Top trigger</button>
      </Hint>,
    );
    const tooltip = screen.getByRole("tooltip");
    const trigger = tooltip.parentElement!;
    mockRect(trigger, { height: 28, left: 100, top: 10, width: 60 });
    mockRect(tooltip, { height: 40, left: 0, top: 0, width: 180 });

    fireEvent.pointerEnter(trigger);
    const top = Number.parseFloat(tooltip.style.top);
    expect(top).toBeGreaterThanOrEqual(10 + 28 + 6);
    expect(top + 40).toBeLessThanOrEqual(640 - 12);
  });

  it("clamps floating HintCard inside a 320px viewport and dismisses a pinned card on Escape", () => {
    setViewport(320, 640);
    render(
      <HintCard
        align="start"
        content={<span>Copy command instructions</span>}
        floating
        focusable
      >
        <span>Offline details</span>
      </HintCard>,
    );
    const card = screen
      .getByText("Copy command instructions")
      .closest("[data-hint-card]") as HTMLElement;
    const trigger = card.parentElement!;
    mockRect(trigger, { height: 24, left: 220, top: 180, width: 80 });
    mockRect(card, { height: 96, left: 0, top: 0, width: 296 });

    // Tapping pins the card open and clamps its horizontal box inside 320px.
    fireEvent.pointerUp(trigger);
    expect(card).toHaveClass("visible");
    const left = Number.parseFloat(card.style.left);
    expect(left).toBe(12);
    expect(left + 296).toBeLessThanOrEqual(320 - 12);

    // Escape dismisses the pinned card cleanly.
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(card).not.toHaveClass("visible");
  });
});
