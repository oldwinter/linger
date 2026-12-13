import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { SegmentedTabs } from "./segmented-tabs";

function Views() {
  const [value, setValue] = useState<"a" | "b" | "c">("a");
  return (
    <SegmentedTabs
      items={[
        { id: "a", label: "Accounts" },
        { id: "b", label: "Files" },
        { id: "c", label: "Another AI" },
      ]}
      label="Sources"
      onChange={setValue}
      value={value}
    />
  );
}

describe("SegmentedTabs", () => {
  it("moves selection and focus with the arrow keys, wrapping at the ends", () => {
    render(<Views />);
    const accounts = screen.getByRole("tab", { name: "Accounts" });
    expect(accounts).toHaveAttribute("aria-selected", "true");
    expect(accounts).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute(
      "tabindex",
      "-1",
    );

    accounts.focus();
    fireEvent.keyDown(accounts, { key: "ArrowRight" });
    const files = screen.getByRole("tab", { name: "Files" });
    expect(files).toHaveAttribute("aria-selected", "true");
    expect(files).toHaveFocus();

    fireEvent.keyDown(files, { key: "ArrowLeft" });
    fireEvent.keyDown(screen.getByRole("tab", { name: "Accounts" }), {
      key: "ArrowLeft",
    });
    const anotherAi = screen.getByRole("tab", { name: "Another AI" });
    expect(anotherAi).toHaveFocus();

    fireEvent.keyDown(anotherAi, { key: "Home" });
    expect(screen.getByRole("tab", { name: "Accounts" })).toHaveFocus();
    expect(screen.getByRole("tab", { name: "Accounts" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    fireEvent.keyDown(screen.getByRole("tab", { name: "Accounts" }), {
      key: "End",
    });
    expect(screen.getByRole("tab", { name: "Another AI" })).toHaveFocus();
    expect(screen.getByRole("tab", { name: "Another AI" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("does not change selection from a click or arrow key while disabled", () => {
    render(
      <SegmentedTabs
        disabled
        items={[
          { id: "a", label: "Accounts" },
          { id: "b", label: "Files" },
        ]}
        label="Sources"
        onChange={() => {
          throw new Error("disabled tabs must not change");
        }}
        value="a"
      />,
    );
    const accounts = screen.getByRole("tab", { name: "Accounts" });
    const files = screen.getByRole("tab", { name: "Files" });
    expect(accounts).toBeDisabled();
    expect(files).toBeDisabled();
    fireEvent.click(files);
    accounts.focus();
    fireEvent.keyDown(accounts, { key: "ArrowRight" });
    expect(accounts).toHaveAttribute("aria-selected", "true");
  });

  it("applies horizontal overflow containment and non-shrinking single-line tab classes", () => {
    render(
      <SegmentedTabs
        className="custom-track"
        items={[
          { id: "speed", label: "Pure Speed" },
          { id: "agent", label: "Real Agent Probe" },
        ]}
        label="Benchmark ranking axis"
        onChange={() => {}}
        value="speed"
      />,
    );

    const tablist = screen.getByRole("tablist", {
      name: "Benchmark ranking axis",
    });
    expect(tablist).toHaveClass(
      "max-w-full",
      "shrink-0",
      "overflow-x-auto",
      "p-[3px]",
      "custom-track",
    );

    for (const tab of screen.getAllByRole("tab")) {
      expect(tab).toHaveClass(
        "shrink-0",
        "whitespace-nowrap",
        "px-2",
        "text-[11px]",
        "sm:px-3",
        "sm:text-xs",
      );
    }
  });

  it("auto-scrolls the active tab into view when the tablist overflows horizontally (#938)", () => {
    const { rerender } = render(
      <SegmentedTabs
        items={[
          { id: "hardware", label: "Hardware Monitor" },
          { id: "network", label: "Network" },
          { id: "usage", label: "Usage & Context" },
        ]}
        label="System telemetry view"
        onChange={() => {}}
        value="hardware"
      />,
    );

    const tablist = screen.getByRole("tablist", {
      name: "System telemetry view",
    });
    Object.defineProperty(tablist, "scrollWidth", {
      configurable: true,
      value: 378,
    });
    Object.defineProperty(tablist, "clientWidth", {
      configurable: true,
      value: 348,
    });

    const usageTab = screen.getByRole("tab", { name: "Usage & Context" });
    const scrollIntoView = vi.fn();
    usageTab.scrollIntoView = scrollIntoView;

    rerender(
      <SegmentedTabs
        items={[
          { id: "hardware", label: "Hardware Monitor" },
          { id: "network", label: "Network" },
          { id: "usage", label: "Usage & Context" },
        ]}
        label="System telemetry view"
        onChange={() => {}}
        value="usage"
      />,
    );

    expect(scrollIntoView).toHaveBeenCalledWith({
      block: "nearest",
      inline: "nearest",
    });
  });

  it("renders a 2-column mobile grid that switches to wrapping inline tabs when layout is responsive (#1156)", () => {
    function ResponsiveViews() {
      const [value, setValue] = useState<"a" | "b" | "c" | "d">("a");
      return (
        <SegmentedTabs
          items={[
            { id: "a", label: "Commute Briefing" },
            { id: "b", label: "Bot FM" },
            { id: "c", label: "Voice Studio" },
            { id: "d", label: "World Radio" },
          ]}
          label="Briefing workspace"
          layout="responsive"
          onChange={setValue}
          value={value}
        />
      );
    }

    render(<ResponsiveViews />);
    const tablist = screen.getByRole("tablist", { name: "Briefing workspace" });
    expect(tablist).toHaveClass(
      "grid",
      "w-full",
      "max-w-full",
      "grid-cols-2",
      "sm:inline-flex",
      "sm:w-fit",
      "sm:flex-wrap",
    );
    expect(tablist).not.toHaveClass("overflow-x-auto");

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(4);
    for (const tab of tabs) {
      expect(tab).toHaveClass("w-full", "min-w-0", "justify-center");
    }

    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: "End" });
    expect(tabs[3]).toHaveAttribute("aria-selected", "true");
    expect(tabs[3]).toHaveFocus();
  });
});
