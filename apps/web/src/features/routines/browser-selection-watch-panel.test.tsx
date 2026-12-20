// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { BrowserSelectionWatchPanel } from "./browser-selection-watch-panel";

describe("BrowserSelectionWatchPanel", () => {
  it("previews only the selected region and carries cadence and silence into the scheduled Automation draft", async () => {
    const onEnable = vi.fn();
    render(
      <BrowserSelectionWatchPanel onEnableScheduledAutomation={onEnable} />,
    );

    fireEvent.click(screen.getByTestId("selection-watch-target"));
    fireEvent.click(screen.getByRole("button", { name: "Preview extraction" }));

    const result = screen.getByTestId("selection-watch-result");
    expect(within(result).getByText("Operational")).toBeVisible();
    expect(within(result).getByText("Maintenance scheduled")).toBeVisible();
    expect(
      within(result).getByText("Unrelated page changes are ignored."),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("combobox", { name: "Recheck frequency" }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Every 60 minutes" }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Stay quiet when unchanged/i }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Set up scheduled rechecks" }),
    );

    expect(onEnable).toHaveBeenCalledWith(
      expect.objectContaining({
        cadenceKind: "every_n_minutes",
        intervalMinutes: 60,
        quietWhenUnchanged: false,
        mode: "recurring",
      }),
    );
    expect(onEnable.mock.calls[0]?.[0].instruction).toContain(
      "every 60 minutes",
    );
  });

  it("explains an invalid selector and keeps setup disabled until the selection is valid", () => {
    const onEnable = vi.fn();
    render(
      <BrowserSelectionWatchPanel onEnableScheduledAutomation={onEnable} />,
    );

    fireEvent.change(screen.getByTestId("selection-watch-selector"), {
      target: { value: "#missing" },
    });
    expect(
      screen.getByText(
        /This selector is not present in the controlled preview/u,
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Set up scheduled rechecks" }),
    ).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Pause preview" }));
    expect(
      screen.getByRole("button", { name: "Resume preview" }),
    ).toBeVisible();
    fireEvent.click(screen.getByTestId("selection-watch-target"));
    expect(
      screen.getByRole("button", { name: "Set up scheduled rechecks" }),
    ).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Resume preview" }));
    expect(
      screen.getByRole("button", { name: "Set up scheduled rechecks" }),
    ).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Delete draft" }));
    expect(
      screen.getByText("The selected-region draft was deleted."),
    ).toBeVisible();
  });
});
