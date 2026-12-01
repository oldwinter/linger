import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HeaderAlertNotice } from "./header-alert-notice";

const originalInnerWidth = window.innerWidth;
const originalInnerHeight = window.innerHeight;

function setViewport(width: number, height = 720): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: height,
  });
}

afterEach(() => {
  setViewport(originalInnerWidth, originalInnerHeight);
  vi.restoreAllMocks();
});

describe("HeaderAlertNotice", () => {
  it("portals the alert card and clamps left, right, and maxWidth inside narrow viewports", () => {
    setViewport(320, 640);
    const onDismiss = vi.fn();
    const { container } = render(
      <MemoryRouter>
        <HeaderAlertNotice
          action={{ label: "Open Settings", to: "/settings/computers" }}
          dismissLabel="Dismiss notice"
          onDismiss={onDismiss}
          text="Background updates paused."
        />
      </MemoryRouter>,
    );

    const wrapper = container.firstElementChild as HTMLElement;
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(
      new DOMRect(168, 8, 28, 32),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Background updates paused." }),
    );
    const alert = screen.getByRole("alert");
    const popover = alert.parentElement as HTMLElement;
    expect(alert).toBeVisible();
    expect(popover.parentElement).toBe(document.body);
    expect(popover).toHaveClass("fixed");
    expect(popover.style.maxWidth).toBe("296px");
    // Unclamped right-aligned position would be 196 - 288 = -92px off-screen.
    expect(Number.parseFloat(popover.style.left)).toBe(12);
    expect(Number.parseFloat(popover.style.top)).toBe(40);

    // Resize to desktop width where the card right-aligns to the trigger.
    setViewport(1280, 800);
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(
      new DOMRect(1128, 12, 28, 32),
    );
    fireEvent(window, new Event("resize"));
    expect(Number.parseFloat(popover.style.left)).toBe(868);
    expect(popover.style.maxWidth).toBe("1256px");

    // Near the right viewport edge, clamp inside the right margin too.
    setViewport(360, 640);
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(
      new DOMRect(330, 8, 28, 32),
    );
    fireEvent(window, new Event("resize"));
    expect(Number.parseFloat(popover.style.left)).toBe(60);
    expect(Number.parseFloat(popover.style.left) + 288).toBeLessThanOrEqual(
      360 - 12,
    );

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps hover open when moving the pointer from the trigger into the portaled card", () => {
    setViewport(390, 720);
    render(
      <MemoryRouter>
        <HeaderAlertNotice
          dismissLabel="Dismiss notice"
          onDismiss={vi.fn()}
          text="Background updates paused."
        />
      </MemoryRouter>,
    );

    const trigger = screen.getByRole("button", {
      name: "Background updates paused.",
    });
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    const alert = screen.getByRole("alert");
    expect(alert).toBeVisible();

    fireEvent.pointerLeave(trigger, {
      pointerType: "mouse",
      relatedTarget: alert,
    });
    expect(screen.getByRole("alert")).toBeVisible();

    fireEvent.pointerLeave(alert.parentElement!, {
      pointerType: "mouse",
      relatedTarget: document.body,
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
