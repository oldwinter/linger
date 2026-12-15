import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { ActivityThoughtBlock } from "@/features/rooms/runtime-status/activity-thought-block";
import { TaskInputBubble } from "@/features/rooms/task-sidebar/adapters/task-input-bubble";

import { CollapsibleSpoiler } from "./collapsible-spoiler";

function mockContentHeight(height: number) {
  const original = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollHeight",
  );
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get() {
      return height;
    },
  });
  return () => {
    if (original) {
      Object.defineProperty(HTMLElement.prototype, "scrollHeight", original);
    } else {
      delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
    }
  };
}

describe("Wave 1D C-20 zero-dependency CollapsibleSpoiler", () => {
  let restoreHeight: (() => void) | undefined;

  afterEach(() => {
    restoreHeight?.();
    restoreHeight = undefined;
  });

  it("hides the toggle button when content fits within maxHeight", () => {
    restoreHeight = mockContentHeight(30);
    const { container } = render(
      <CollapsibleSpoiler hideLabel="Less" maxHeight={40} showLabel="More">
        <p>Short thought</p>
      </CollapsibleSpoiler>,
    );

    expect(screen.queryByRole("button")).toBeNull();
    expect(container.firstElementChild).not.toHaveAttribute("data-has-spoiler");
  });

  it("sets data-has-spoiler and toggles aria-expanded in uncontrolled mode", () => {
    restoreHeight = mockContentHeight(160);
    const { container } = render(
      <CollapsibleSpoiler
        hideLabel="Show less"
        maxHeight={40}
        showLabel="Show more"
      >
        <p>Long reasoning text</p>
      </CollapsibleSpoiler>,
    );

    expect(container.firstElementChild).toHaveAttribute("data-has-spoiler");
    const button = screen.getByRole("button", { name: "Show more" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    const controlsId = button.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    const region = document.getElementById(controlsId!);
    expect(region?.style.maxHeight).toBe("2.5rem");

    fireEvent.click(button);

    const hideButton = screen.getByRole("button", { name: "Show less" });
    expect(hideButton).toHaveAttribute("aria-expanded", "true");
    expect(region?.style.maxHeight).toBe("");
  });

  it("supports controlled expanded state and powers ActivityThoughtBlock and TaskInputBubble without Mantine", () => {
    restoreHeight = mockContentHeight(220);

    function ControlledHarness() {
      const [expanded, setExpanded] = useState(false);
      return (
        <CollapsibleSpoiler
          expanded={expanded}
          hideLabel="Collapse"
          maxHeight={50}
          onExpandedChange={setExpanded}
          showLabel="Expand"
        >
          <div>Controlled body</div>
        </CollapsibleSpoiler>
      );
    }

    render(
      <MemoryRouter>
        <ControlledHarness />
        <ul>
          <ActivityThoughtBlock text="Reasoning details for step 1" />
        </ul>
        <TaskInputBubble authorKind="human" body="Long delegated prompt" />
      </MemoryRouter>,
    );

    const controlledBtn = screen.getByRole("button", { name: "Expand" });
    fireEvent.click(controlledBtn);
    expect(screen.getByRole("button", { name: "Collapse" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    const showMoreButtons = screen.getAllByRole("button", {
      name: /Show more/i,
    });
    expect(showMoreButtons.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(showMoreButtons[0]!);
    expect(screen.getByRole("button", { name: /Show less/i })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });
});
