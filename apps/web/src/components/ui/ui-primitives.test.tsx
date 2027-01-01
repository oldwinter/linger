import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AutoHeight } from "./auto-height";
import { Button } from "./button";
import { ColorPalette } from "./color-palette";
import { FormFeedback } from "./form-feedback";
import { SettingsGroup, SettingsRow, SettingsRowText } from "./settings-group";
import { UnderlineTabs } from "./underline-tabs";

describe("UI primitives", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("supports roving tabIndex, arrow/Home/End navigation, and ResizeObserver re-measurement in UnderlineTabs", () => {
    let resizeCallback: ResizeObserverCallback | undefined;
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      disconnect = vi.fn();
      observe = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    function Harness() {
      const [tab, setTab] = useState<"first" | "second" | "third">("first");
      return (
        <UnderlineTabs
          items={[
            { id: "first", label: "First" },
            { id: "second", label: "Second" },
            { id: "third", label: "Third" },
          ]}
          label="Views"
          onChange={setTab}
          value={tab}
        />
      );
    }

    const { container } = render(<Harness />);
    const first = screen.getByRole("tab", { name: "First" });
    const second = screen.getByRole("tab", { name: "Second" });
    const third = screen.getByRole("tab", { name: "Third" });
    expect(first).toHaveAttribute("tabindex", "0");
    expect(second).toHaveAttribute("tabindex", "-1");
    expect(third).toHaveAttribute("tabindex", "-1");

    first.focus();
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute("aria-selected", "true");
    expect(second).toHaveAttribute("tabindex", "0");
    expect(first).toHaveAttribute("tabindex", "-1");

    fireEvent.keyDown(second, { key: "End" });
    expect(third).toHaveFocus();
    expect(third).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(third, { key: "Home" });
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(first, { key: "ArrowLeft" });
    expect(third).toHaveFocus();
    expect(third).toHaveAttribute("aria-selected", "true");

    third.style.padding = "0 12px";
    Object.defineProperty(third, "offsetLeft", {
      configurable: true,
      value: 140,
    });
    Object.defineProperty(third, "offsetWidth", {
      configurable: true,
      value: 84,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    const indicator = container.querySelector(".workspace-tab-indicator");
    expect(indicator).toHaveStyle({ left: "152px", width: "60px" });
  });

  it("hides icon-only Button children while loading and uses token classes for danger and info tones", () => {
    const { rerender } = render(
      <Button aria-label="Save" loading size="icon">
        <span data-testid="icon-child">icon</span>
      </Button>,
    );
    expect(screen.queryByTestId("icon-child")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    rerender(
      <Button aria-label="Compact save" loading size="compactIcon">
        <span data-testid="compact-icon-child">icon</span>
      </Button>,
    );
    expect(screen.queryByTestId("compact-icon-child")).toBeNull();

    rerender(
      <Button loading tone="danger">
        Delete
      </Button>,
    );
    const danger = screen.getByRole("button", { name: "Delete" });
    expect(danger).toHaveTextContent("Delete");
    expect(danger).toHaveClass(
      "hover:bg-(--app-danger-hover)",
      "hover:border-(--app-danger-border-hover)",
    );

    rerender(<Button tone="info">Notify</Button>);
    const info = screen.getByRole("button", { name: "Notify" });
    expect(info).toHaveClass("text-primary-foreground");
    expect(info).not.toHaveClass("text-white");
  });

  it("renders FormFeedback in a div container so rich block content is valid HTML", () => {
    render(
      <FormFeedback tone="danger">
        <div>Details</div>
      </FormFeedback>,
    );
    const alert = screen.getByRole("alert");
    expect(alert.tagName).toBe("DIV");
    expect(alert).toHaveTextContent("Details");
  });

  it("uses standard typography tokens and multi-line descriptions in SettingsGroup", () => {
    render(
      <SettingsGroup footer="Helpful footer note." label="Preferences">
        <SettingsRow>
          <SettingsRowText
            description="Long explanatory description that should wrap cleanly across lines."
            title="Notification policy"
          />
        </SettingsRow>
      </SettingsGroup>,
    );

    const title = screen.getByText("Notification policy");
    expect(title).toHaveClass("truncate", "text-sm", "leading-5");
    expect(title.className).not.toContain("text-[14px]");
    expect(title.className).not.toContain("leading-[18px]");

    const description = screen.getByText(
      "Long explanatory description that should wrap cleanly across lines.",
    );
    expect(description).toHaveClass("text-xs", "leading-4");
    expect(description).not.toHaveClass("truncate");
    expect(description.className).not.toContain("leading-[17px]");

    const footer = screen.getByText("Helpful footer note.");
    expect(footer).toHaveClass("text-xs", "leading-4");
    expect(footer.className).not.toContain("leading-[18px]");
  });

  it("cleans up ColorPalette drag listeners on unmount, lostpointercapture, and disabled transitions", () => {
    const onChange = vi.fn();
    const view = render(
      <ColorPalette aria-label="Accent" onChange={onChange} value="#9F56F2" />,
    );
    const field = screen.getByRole("slider", {
      name: /saturation and brightness/i,
    });
    vi.spyOn(field, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 100, 100),
    );
    const addSpy = vi.spyOn(field, "addEventListener");
    const removeSpy = vi.spyOn(field, "removeEventListener");

    fireEvent.pointerDown(field, { clientX: 50, clientY: 50, pointerId: 1 });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(addSpy).toHaveBeenCalledWith("pointermove", expect.any(Function));

    // Unmounting mid-drag removes every attached pointer listener.
    view.unmount();
    for (const type of [
      "pointermove",
      "pointerup",
      "pointercancel",
      "lostpointercapture",
    ]) {
      expect(removeSpy).toHaveBeenCalledWith(type, expect.any(Function));
    }

    onChange.mockClear();
    const { rerender } = render(
      <ColorPalette aria-label="Accent" onChange={onChange} value="#9F56F2" />,
    );
    const activeField = screen.getByRole("slider", {
      name: /saturation and brightness/i,
    });
    vi.spyOn(activeField, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 100, 100),
    );
    fireEvent.pointerDown(activeField, {
      clientX: 25,
      clientY: 25,
      pointerId: 2,
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    fireEvent(activeField, new Event("lostpointercapture"));
    fireEvent.pointerMove(activeField, {
      clientX: 75,
      clientY: 75,
      pointerId: 2,
    });
    expect(onChange).toHaveBeenCalledTimes(1);

    // Becoming disabled mid-drag cleans up listeners and ignores keyboard nudges.
    fireEvent.pointerDown(activeField, {
      clientX: 40,
      clientY: 40,
      pointerId: 3,
    });
    expect(onChange).toHaveBeenCalledTimes(2);
    rerender(
      <ColorPalette
        aria-label="Accent"
        disabled
        onChange={onChange}
        value="#9F56F2"
      />,
    );
    fireEvent.pointerMove(activeField, {
      clientX: 80,
      clientY: 80,
      pointerId: 3,
    });
    fireEvent.keyDown(activeField, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("keeps focus rings visible when expansion does not produce a transition", () => {
    const { container, rerender } = render(
      <AutoHeight open={false}>Details</AutoHeight>,
    );
    const shell = container.firstElementChild!;
    expect(shell).toHaveClass("overflow-hidden");
    rerender(<AutoHeight open>Details</AutoHeight>);
    expect(shell).not.toHaveClass("overflow-hidden");
    expect(shell).not.toHaveAttribute("inert");
  });

  it("renders appearing content even without ResizeObserver", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    render(<AutoHeight appear>Details</AutoHeight>);
    expect(screen.getByText("Details")).toBeVisible();
  });

  it("cancels AutoHeight appear animation frame on unmount and avoids redundant cancelAnimationFrame when appear is false", () => {
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockReturnValue(42);
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => {});
    try {
      const staticView = render(
        <AutoHeight>
          <div>Static</div>
        </AutoHeight>,
      );
      staticView.unmount();
      expect(rafSpy).not.toHaveBeenCalled();
      expect(cancelSpy).not.toHaveBeenCalled();

      const appearView = render(
        <AutoHeight appear>
          <div>Animated</div>
        </AutoHeight>,
      );
      expect(rafSpy).toHaveBeenCalledTimes(1);
      appearView.unmount();
      expect(cancelSpy).toHaveBeenCalledExactlyOnceWith(42);
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });
});
