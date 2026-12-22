// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setLanguage, translate } from "@/i18n/language";
import selectionWatchZhCN from "@/i18n/locales/lingerx/selection-watch-lingerx.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS,
  formatSelectionWatchRelocateHint,
  resolveSelectionWatchRelocateGuidance,
  type SelectionWatchPreviewRegion,
} from "./browser-selection-watch-model";
import { BrowserSelectionWatchPanel } from "./browser-selection-watch-panel";

// Unicode escape for Simplified Chinese "another" (avoiding CJK literals per english-only lint).
const ZH_ANOTHER = "\u53e6\u4e00\u4e2a";

describe("BrowserSelectionWatchPanel", () => {
  afterEach(async () => {
    globalThis.localStorage?.clear();
    await setLanguage("en");
  });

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

  it("guides single-region confirmation truthfully in English without asking for another region, and keeps Release note ignored", () => {
    render(
      <BrowserSelectionWatchPanel onEnableScheduledAutomation={vi.fn()} />,
    );

    const relocateButton = screen.getByTestId("selection-watch-relocate");
    const targetButton = screen.getByTestId("selection-watch-target");
    const unrelatedRegion = screen.getByTestId("selection-watch-unrelated");
    const selectorInput = screen.getByTestId("selection-watch-selector");

    expect(relocateButton).toHaveAttribute("aria-pressed", "false");
    expect(targetButton).toHaveAttribute("aria-pressed", "true");
    expect(targetButton).toHaveAttribute(
      "aria-label",
      "Service status, Maintenance scheduled, selected",
    );
    expect(unrelatedRegion.tagName).toBe("DIV");
    expect(unrelatedRegion).not.toHaveAttribute("role", "button");
    expect(unrelatedRegion).not.toHaveAttribute("tabindex");

    fireEvent.click(relocateButton);

    expect(relocateButton).toHaveAttribute("aria-pressed", "true");
    const hint = screen.getByRole("status");
    expect(hint).toHaveAttribute("aria-live", "polite");
    expect(hint).toHaveAttribute("aria-atomic", "true");
    expect(hint).toHaveTextContent("Service status");
    expect(hint.textContent?.toLowerCase()).not.toContain("another");
    expect(hint.textContent?.toLowerCase()).not.toContain("different");
    expect(targetButton).toHaveAttribute("aria-describedby", hint.id);
    expect(relocateButton).toHaveAttribute("aria-describedby", hint.id);
    expect(targetButton).toHaveAttribute("data-relocating", "true");
    expect(targetButton).toHaveAttribute(
      "aria-label",
      "Service status, Maintenance scheduled. Click to confirm the sample selection",
    );

    // Clicking the ignored Release note must neither select it nor exit relocate mode.
    fireEvent.click(unrelatedRegion);
    expect(selectorInput).toHaveValue("#service-status");
    expect(screen.getByRole("status")).toBeVisible();

    // Clicking Service status confirms the sample selection and dismisses relocate mode.
    fireEvent.click(targetButton);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(relocateButton).toHaveAttribute("aria-pressed", "false");
    expect(targetButton).toHaveAttribute("aria-pressed", "true");
    expect(targetButton).not.toHaveAttribute("aria-describedby");
    expect(selectorInput).toHaveValue("#service-status");
  });

  it("guides single-region confirmation and invalid-selector recovery truthfully in zh-CN", async () => {
    await setLanguage("zh-CN");
    render(
      <BrowserSelectionWatchPanel onEnableScheduledAutomation={vi.fn()} />,
    );

    const relocateButton = screen.getByRole("button", {
      name: zhCN.routinesHub.selectionWatchRelocate,
    });
    const targetButton = screen.getByTestId("selection-watch-target");
    const unrelatedRegion = screen.getByTestId("selection-watch-unrelated");
    const selectorInput = screen.getByTestId("selection-watch-selector");

    // 1. Default selection relocate mode
    fireEvent.click(relocateButton);
    const defaultHint = screen.getByRole("status");
    expect(defaultHint).toHaveTextContent("Service status");
    expect(defaultHint).toHaveTextContent(
      selectionWatchZhCN.selectionWatchLingerx.relocateHintSingleConfirm.replaceAll(
        "{region}",
        "Service status",
      ),
    );
    expect(defaultHint.textContent).not.toContain(ZH_ANOTHER);
    expect(unrelatedRegion).toHaveTextContent(
      zhCN.routinesHub.selectionWatchUnrelatedChange,
    );

    // Click Service status to confirm and exit relocate mode
    fireEvent.click(targetButton);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(selectorInput).toHaveValue("#service-status");

    // 2. Invalid/unmatched selector recovery in zh-CN
    fireEvent.change(selectorInput, { target: { value: "#does-not-exist" } });
    expect(targetButton).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(relocateButton);
    const restoreHint = screen.getByRole("status");
    expect(restoreHint).toHaveTextContent("Service status");
    expect(restoreHint).toHaveTextContent(
      selectionWatchZhCN.selectionWatchLingerx.relocateHintSingleRestore.replaceAll(
        "{region}",
        "Service status",
      ),
    );
    expect(restoreHint.textContent).not.toContain(ZH_ANOTHER);
    expect(
      within(targetButton).getByText(
        selectionWatchZhCN.selectionWatchLingerx.targetRestoreBadge,
      ),
    ).toBeVisible();

    // Clicking Service status restores #service-status and clears the hint
    fireEvent.click(targetButton);
    expect(selectorInput).toHaveValue("#service-status");
    expect(targetButton).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("updates relocate guidance live when selector changes and restores sample selection from invalid, empty, and unrelated selectors in English", () => {
    render(
      <BrowserSelectionWatchPanel onEnableScheduledAutomation={vi.fn()} />,
    );

    const relocateButton = screen.getByTestId("selection-watch-relocate");
    const targetButton = screen.getByTestId("selection-watch-target");
    const selectorInput = screen.getByTestId("selection-watch-selector");

    for (const unmatched of ["#does-not-exist", "", "#release-note"]) {
      fireEvent.change(selectorInput, { target: { value: unmatched } });
      expect(targetButton).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(relocateButton);
      const hint = screen.getByRole("status");
      expect(hint).toHaveTextContent(
        "Click Service status in the preview to restore the sample selection.",
      );
      expect(hint.textContent?.toLowerCase()).not.toContain("another");
      expect(within(targetButton).getByText("Click to restore")).toBeVisible();
      expect(targetButton).toHaveAttribute(
        "aria-label",
        "Service status, Maintenance scheduled. Click to restore the sample selection",
      );

      fireEvent.click(targetButton);
      expect(selectorInput).toHaveValue("#service-status");
      expect(targetButton).toHaveAttribute("aria-pressed", "true");
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    }

    // Live guidance transition when selector becomes invalid while relocate mode is open
    fireEvent.click(relocateButton);
    expect(screen.getByRole("status")).toHaveTextContent(
      /only offers Service status/u,
    );
    fireEvent.change(selectorInput, { target: { value: "#missing-live" } });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Click Service status in the preview to restore the sample selection.",
    );
  });

  it("cancels relocate mode on Escape and restores focus to the relocate button", () => {
    render(
      <BrowserSelectionWatchPanel onEnableScheduledAutomation={vi.fn()} />,
    );

    const relocateButton = screen.getByTestId("selection-watch-relocate");
    const targetButton = screen.getByTestId("selection-watch-target");

    fireEvent.click(relocateButton);
    expect(screen.getByRole("status")).toBeVisible();

    targetButton.focus();
    expect(document.activeElement).toBe(targetButton);

    fireEvent.keyDown(targetButton, { key: "Escape" });

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(relocateButton).toHaveAttribute("aria-pressed", "false");
    expect(document.activeElement).toBe(relocateButton);
  });

  it("uses multi-region wording only when more than one selectable region exists", async () => {
    const multiRegions: readonly SelectionWatchPreviewRegion[] = [
      ...DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS,
      {
        id: "incident-banner",
        label: "Incident banner",
        selector: "#incident-banner",
        currentValue: "No active incidents",
        selectable: true,
      },
    ];

    expect(
      resolveSelectionWatchRelocateGuidance(
        DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS,
        "#service-status",
      ),
    ).toEqual({ kind: "single-confirm", regionLabel: "Service status" });
    expect(
      resolveSelectionWatchRelocateGuidance(
        DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS,
        "#missing",
      ),
    ).toEqual({ kind: "single-restore", regionLabel: "Service status" });

    const multiSwitch = resolveSelectionWatchRelocateGuidance(
      multiRegions,
      "#service-status",
    );
    const multiSelect = resolveSelectionWatchRelocateGuidance(
      multiRegions,
      "#missing",
    );
    const none = resolveSelectionWatchRelocateGuidance(
      [DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS[1]!],
      "#service-status",
    );

    expect(multiSwitch).toEqual({ kind: "multi-switch" });
    expect(multiSelect).toEqual({ kind: "multi-select" });
    expect(none).toEqual({ kind: "none" });

    expect(formatSelectionWatchRelocateHint(multiSwitch, translate)).toBe(
      "Select a different highlighted region in the preview.",
    );
    expect(formatSelectionWatchRelocateHint(multiSelect, translate)).toBe(
      "Select a highlighted region in the preview.",
    );
    expect(formatSelectionWatchRelocateHint(none, translate)).toBe(
      "No selectable regions are available in this preview.",
    );

    await setLanguage("zh-CN");
    expect(formatSelectionWatchRelocateHint(multiSwitch, translate)).toBe(
      zhCN.routinesHub.selectionWatchRelocateHint,
    );
    expect(formatSelectionWatchRelocateHint(multiSelect, translate)).toBe(
      selectionWatchZhCN.selectionWatchLingerx.relocateHintMultiSelect,
    );
    expect(formatSelectionWatchRelocateHint(none, translate)).toBe(
      selectionWatchZhCN.selectionWatchLingerx.relocateHintNone,
    );
  });
});
