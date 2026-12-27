import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { RailActionCenterButton } from "./rail-action-center-button";

describe("RailActionCenterButton", () => {
  it("suppresses the collapsed floating tooltip pill when Live Center is active so it never covers the panel search box (S1-19)", () => {
    const { rerender } = render(
      <RailActionCenterButton
        active={false}
        expanded={false}
        hasBackgroundTasks={false}
        onClick={vi.fn()}
        runningCount={0}
      />,
    );

    const inactiveBtn = screen.getByRole("button", { name: "Action Center" });
    expect(inactiveBtn).toHaveAttribute("title", "Action Center");
    expect(inactiveBtn).not.toHaveAttribute("data-tooltip-suppressed");
    expect(
      inactiveBtn.querySelector(".primary-navigation-label"),
    ).not.toBeNull();

    rerender(
      <RailActionCenterButton
        active
        expanded={false}
        hasBackgroundTasks={false}
        onClick={vi.fn()}
        runningCount={0}
      />,
    );

    const activeCollapsedBtn = screen.getByRole("button", {
      name: "Action Center",
    });
    expect(activeCollapsedBtn).toHaveAttribute("aria-pressed", "true");
    expect(activeCollapsedBtn).toHaveAttribute(
      "data-tooltip-suppressed",
      "true",
    );
    expect(activeCollapsedBtn).not.toHaveAttribute("title");
    expect(
      activeCollapsedBtn.querySelector(".primary-navigation-label"),
    ).toBeNull();

    // When expanded, the inline label renders normally even while active.
    rerender(
      <RailActionCenterButton
        active
        expanded
        hasBackgroundTasks={false}
        onClick={vi.fn()}
        runningCount={0}
      />,
    );
    const activeExpandedBtn = screen.getByRole("button", {
      name: "Action Center",
    });
    expect(activeExpandedBtn).not.toHaveAttribute("data-tooltip-suppressed");
    expect(
      activeExpandedBtn.querySelector(".primary-navigation-label"),
    ).not.toBeNull();
  });
});
