// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setLanguage, translate } from "@/i18n/language";
import selectionWatchZhCN from "@/i18n/locales/lingerx/selection-watch-lingerx.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS,
  formatSelectionWatchRelocateHint,
  getDistinctSelectableRegions,
  normalizeSelectionWatchSelector,
  resolveSelectionWatchPageUrl,
  resolveSelectionWatchPreviewRegions,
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

  it("previews only the selected region and carries user target URL, cadence, and silence into the scheduled Automation draft", async () => {
    const onEnable = vi.fn();
    render(
      <BrowserSelectionWatchPanel onEnableScheduledAutomation={onEnable} />,
    );

    expect(screen.getByTestId("selection-watch-preview-url")).toHaveTextContent(
      "No target page URL set",
    );
    expect(
      screen.getByRole("button", { name: "Set up scheduled rechecks" }),
    ).toBeDisabled();

    fireEvent.change(screen.getByTestId("selection-watch-url"), {
      target: { value: "https://ops.company.internal/status" },
    });
    expect(screen.getByTestId("selection-watch-preview-url")).toHaveTextContent(
      "https://ops.company.internal/status",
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
    const instruction = onEnable.mock.calls[0]?.[0].instruction ?? "";
    expect(instruction).toContain("https://ops.company.internal/status");
    expect(instruction).toContain("every 60 minutes");
    expect(instruction).not.toContain("example.test");
  });

  it("explains invalid URLs, reserved .test hosts, and invalid selectors and keeps setup disabled until valid", async () => {
    const onEnable = vi.fn();
    render(
      <BrowserSelectionWatchPanel
        initialPageUrl="https://ops.company.internal/status"
        onEnableScheduledAutomation={onEnable}
      />,
    );

    const urlInput = screen.getByTestId("selection-watch-url");
    const setupButton = screen.getByRole("button", {
      name: "Set up scheduled rechecks",
    });
    expect(setupButton).not.toBeDisabled();

    // Reject reserved .test placeholder hosts
    fireEvent.change(urlInput, {
      target: { value: "https://status.example.test/overview" },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/Reserved test hosts/u);
    expect(setupButton).toBeDisabled();

    // Reject non-http(s) or malformed URLs
    fireEvent.change(urlInput, {
      target: { value: "javascript:alert(1)" },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      /valid http:\/\/ or https:\/\//u,
    );
    expect(setupButton).toBeDisabled();

    // Restore valid URL and test selector + pause/resume/delete flow
    fireEvent.change(urlInput, {
      target: { value: "https://ops.company.internal/status" },
    });
    expect(setupButton).not.toBeDisabled();

    fireEvent.change(screen.getByTestId("selection-watch-selector"), {
      target: { value: "#missing" },
    });
    expect(
      screen.getByText(
        /This selector is not present in the controlled preview/u,
      ),
    ).toBeVisible();
    expect(setupButton).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Pause preview" }));
    expect(
      screen.getByRole("button", { name: "Resume preview" }),
    ).toBeVisible();
    fireEvent.click(screen.getByTestId("selection-watch-target"));
    expect(setupButton).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Resume preview" }));
    expect(setupButton).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Delete draft" }));
    expect(
      screen.getByText("The selected-region draft was deleted."),
    ).toBeVisible();

    // Check zh-CN reserved host validation copy
    await setLanguage("zh-CN");
    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.routinesHub.selectionWatchRestoreDraft,
      }),
    );
    fireEvent.change(screen.getByTestId("selection-watch-url"), {
      target: { value: "https://status.example.test/overview" },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      selectionWatchZhCN.selectionWatchLingerx.targetUrlReservedError,
    );
  });

  it("validates selection watch page URLs strictly and rejects synthetic test hosts", () => {
    expect(resolveSelectionWatchPageUrl("")).toEqual({ kind: "empty" });
    expect(resolveSelectionWatchPageUrl("   ")).toEqual({ kind: "empty" });
    expect(resolveSelectionWatchPageUrl("not a url")).toEqual({
      kind: "invalid",
    });
    expect(resolveSelectionWatchPageUrl("ftp://files.internal/a")).toEqual({
      kind: "invalid",
    });
    expect(
      resolveSelectionWatchPageUrl("https://status.example.test/overview"),
    ).toEqual({ kind: "reserved_test_host" });
    expect(resolveSelectionWatchPageUrl("https://demo.invalid/path")).toEqual({
      kind: "reserved_test_host",
    });
    expect(
      resolveSelectionWatchPageUrl("  https://ops.company.internal/status  "),
    ).toEqual({
      kind: "valid",
      url: "https://ops.company.internal/status",
    });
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

  it("cancels relocate mode on Escape after interactive focus or static panel clicks, ignores IME keyCode 229, and lets inactive Escape bubble", () => {
    const onParentEscape = vi.fn();
    const handleDocumentEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onParentEscape();
    };
    document.addEventListener("keydown", handleDocumentEscape);
    try {
      render(
        <div>
          <button data-testid="outside-control" type="button">
            Outside control
          </button>
          <BrowserSelectionWatchPanel onEnableScheduledAutomation={vi.fn()} />
        </div>,
      );

      const relocateButton = screen.getByTestId("selection-watch-relocate");
      const targetButton = screen.getByTestId("selection-watch-target");
      const unrelatedRegion = screen.getByTestId("selection-watch-unrelated");
      const outsideButton = screen.getByTestId("outside-control");

      // 1. Inactive Escape bubbles cleanly to outer handlers.
      targetButton.focus();
      fireEvent.keyDown(targetButton, { key: "Escape" });
      expect(onParentEscape).toHaveBeenCalledTimes(1);

      // 2. Escape from a focused control inside the panel cancels relocate mode and does not bubble.
      fireEvent.click(relocateButton);
      expect(screen.getByRole("status")).toBeVisible();
      targetButton.focus();
      fireEvent.keyDown(targetButton, { key: "Escape" });
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(relocateButton).toHaveAttribute("aria-pressed", "false");
      expect(document.activeElement).toBe(relocateButton);
      expect(onParentEscape).toHaveBeenCalledTimes(1);

      // 3. IME Escape with isComposing=false and keyCode=229 must NOT cancel relocate mode.
      fireEvent.click(relocateButton);
      targetButton.focus();
      fireEvent.keyDown(targetButton, {
        isComposing: false,
        key: "Escape",
        keyCode: 229,
      });
      expect(screen.getByRole("status")).toBeVisible();

      // 4. Clicking static Release note moves focus to document.body, yet Escape still cancels relocate mode.
      fireEvent.click(unrelatedRegion);
      targetButton.blur();
      expect(document.activeElement).toBe(document.body);
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(relocateButton).toHaveAttribute("aria-pressed", "false");
      expect(document.activeElement).toBe(relocateButton);

      // 5. Clicking the static hint banner also retains panel-local Escape ownership.
      fireEvent.click(relocateButton);
      const hint = screen.getByRole("status");
      fireEvent.click(hint);
      relocateButton.blur();
      expect(document.activeElement).toBe(document.body);
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(document.activeElement).toBe(relocateButton);

      // 6. Interacting with an outside control relinquishes body-fallback Escape ownership.
      fireEvent.click(relocateButton);
      fireEvent.click(outsideButton);
      outsideButton.focus();
      fireEvent.keyDown(outsideButton, { key: "Escape" });
      expect(screen.getByRole("status")).toBeVisible();
    } finally {
      document.removeEventListener("keydown", handleDocumentEscape);
    }
  });

  it("assigns distinct per-instance DOM IDs and scopes aria-describedby and Escape across simultaneous panels", () => {
    render(
      <div>
        <BrowserSelectionWatchPanel onEnableScheduledAutomation={vi.fn()} />
        <BrowserSelectionWatchPanel onEnableScheduledAutomation={vi.fn()} />
      </div>,
    );

    const panels = screen.getAllByTestId("selection-watch-panel");
    expect(panels).toHaveLength(2);
    const panelOne = panels[0]!;
    const panelTwo = panels[1]!;

    const titleIdOne = panelOne.getAttribute("aria-labelledby");
    const titleIdTwo = panelTwo.getAttribute("aria-labelledby");
    expect(titleIdOne).toBeTruthy();
    expect(titleIdTwo).toBeTruthy();
    expect(titleIdOne).not.toBe(titleIdTwo);

    const relocateOne = within(panelOne).getByTestId(
      "selection-watch-relocate",
    );
    const relocateTwo = within(panelTwo).getByTestId(
      "selection-watch-relocate",
    );
    expect(relocateOne.id).not.toBe(relocateTwo.id);

    // Panel 1 stays valid (#service-status); Panel 2 becomes invalid (#missing).
    fireEvent.change(within(panelTwo).getByTestId("selection-watch-selector"), {
      target: { value: "#missing" },
    });

    fireEvent.click(relocateOne);
    fireEvent.click(relocateTwo);

    const hintOne = within(panelOne).getByRole("status");
    const hintTwo = within(panelTwo).getByRole("status");
    expect(hintOne.id).not.toBe(hintTwo.id);

    const targetOne = within(panelOne).getByTestId("selection-watch-target");
    const targetTwo = within(panelTwo).getByTestId("selection-watch-target");
    expect(targetOne).toHaveAttribute("aria-describedby", hintOne.id);
    expect(targetTwo).toHaveAttribute("aria-describedby", hintTwo.id);
    expect(
      document.getElementById(targetOne.getAttribute("aria-describedby")!),
    ).toBe(hintOne);
    expect(
      document.getElementById(targetTwo.getAttribute("aria-describedby")!),
    ).toBe(hintTwo);
    expect(hintOne).toHaveTextContent(/only offers Service status/u);
    expect(hintTwo).toHaveTextContent(
      "Click Service status in the preview to restore the sample selection.",
    );

    // Clicking static Release note in panel 2 then pressing Escape cancels ONLY panel 2.
    fireEvent.click(within(panelTwo).getByTestId("selection-watch-unrelated"));
    relocateTwo.blur();
    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(within(panelTwo).queryByRole("status")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(relocateTwo);
    expect(within(panelOne).getByRole("status")).toBeVisible();
  });

  it("normalizes padded selectors, filters blank entries, deduplicates identical selectable selectors, and keeps CSS ID case sensitivity", async () => {
    expect(normalizeSelectionWatchSelector("  #service-status  ")).toBe(
      "#service-status",
    );

    const duplicateAndBlankRegions: readonly SelectionWatchPreviewRegion[] = [
      {
        id: "status-primary",
        label: "Service status",
        selector: "  #service-status  ",
        currentValue: "Maintenance scheduled",
        selectable: true,
      },
      {
        id: "status-duplicate",
        label: "Duplicate status",
        selector: "#service-status",
        currentValue: "Maintenance scheduled",
        selectable: true,
      },
      {
        id: "blank-entry",
        label: "Blank region",
        selector: "   ",
        currentValue: "Empty",
        selectable: true,
      },
      DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS[1]!,
    ];

    expect(
      resolveSelectionWatchPreviewRegions(duplicateAndBlankRegions).map(
        (region) => ({
          id: region.id,
          selectable: region.selectable,
          selector: region.selector,
        }),
      ),
    ).toEqual([
      {
        id: "status-primary",
        selectable: true,
        selector: "#service-status",
      },
      {
        id: "release-note",
        selectable: false,
        selector: "#release-note",
      },
    ]);
    expect(
      getDistinctSelectableRegions(duplicateAndBlankRegions).map(
        (region) => region.selector,
      ),
    ).toEqual(["#service-status"]);
    expect(
      resolveSelectionWatchRelocateGuidance(
        duplicateAndBlankRegions,
        "#service-status",
      ),
    ).toEqual({ kind: "single-confirm", regionLabel: "Service status" });
    expect(
      resolveSelectionWatchRelocateGuidance(
        duplicateAndBlankRegions,
        " #service-status ",
      ),
    ).toEqual({ kind: "single-confirm", regionLabel: "Service status" });
    expect(
      resolveSelectionWatchRelocateGuidance(
        duplicateAndBlankRegions,
        "#Service-Status",
      ),
    ).toEqual({ kind: "single-restore", regionLabel: "Service status" });

    const blankOnlyRegions: readonly SelectionWatchPreviewRegion[] = [
      {
        id: "blank-only",
        label: "Blank region",
        selector: "\t  \n",
        currentValue: "Empty",
        selectable: true,
      },
    ];
    expect(resolveSelectionWatchRelocateGuidance(blankOnlyRegions, "")).toEqual(
      { kind: "none" },
    );

    const multiRegions: readonly SelectionWatchPreviewRegion[] = [
      ...DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS,
      {
        id: "incident-banner",
        label: "Incident banner",
        selector: " #incident-banner ",
        currentValue: "No active incidents",
        selectable: true,
      },
    ];

    const multiSwitch = resolveSelectionWatchRelocateGuidance(
      multiRegions,
      "#incident-banner",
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

  it("renders only one deduplicated selectable button alongside single-confirm guidance in both English and zh-CN when duplicate or blank selectable entries are provided", async () => {
    const duplicatePreviewRegions: readonly SelectionWatchPreviewRegion[] = [
      {
        id: "status-primary",
        label: "Service status",
        selector: " #service-status ",
        currentValue: "Maintenance scheduled",
        selectable: true,
      },
      {
        id: "status-duplicate",
        label: "Duplicate service status",
        selector: "#service-status",
        currentValue: "Maintenance scheduled",
        selectable: true,
      },
      {
        id: "blank-selectable",
        label: "Blank selectable",
        selector: "   ",
        currentValue: "Ignored empty selector",
        selectable: true,
      },
      DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS[1]!,
    ];

    // 1. English
    const { unmount } = render(
      <BrowserSelectionWatchPanel
        onEnableScheduledAutomation={vi.fn()}
        previewRegions={duplicatePreviewRegions}
      />,
    );

    const enTargets = screen.getAllByTestId("selection-watch-target");
    expect(enTargets).toHaveLength(1);
    expect(enTargets[0]).toHaveAttribute("aria-pressed", "true");
    expect(enTargets[0]).toHaveTextContent("Service status");
    expect(
      screen.queryByText("Duplicate service status"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Blank selectable")).not.toBeInTheDocument();
    expect(screen.getByTestId("selection-watch-unrelated")).toHaveTextContent(
      "Release note",
    );

    fireEvent.click(screen.getByTestId("selection-watch-relocate"));
    const enHint = screen.getByRole("status");
    expect(enHint).toHaveTextContent(
      "This read-only preview only offers Service status. Click Service status in the preview to confirm the sample selection.",
    );
    expect(enHint.textContent?.toLowerCase()).not.toContain("another");
    unmount();

    // 2. Simplified Chinese (zh-CN)
    await setLanguage("zh-CN");
    render(
      <BrowserSelectionWatchPanel
        onEnableScheduledAutomation={vi.fn()}
        previewRegions={duplicatePreviewRegions}
      />,
    );

    const zhTargets = screen.getAllByTestId("selection-watch-target");
    expect(zhTargets).toHaveLength(1);
    expect(zhTargets[0]).toHaveAttribute("aria-pressed", "true");
    expect(zhTargets[0]).toHaveTextContent("Service status");
    expect(
      screen.queryByText("Duplicate service status"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Blank selectable")).not.toBeInTheDocument();
    expect(screen.getByTestId("selection-watch-unrelated")).toHaveTextContent(
      zhCN.routinesHub.selectionWatchUnrelatedChange,
    );

    fireEvent.click(screen.getByTestId("selection-watch-relocate"));
    const zhHint = screen.getByRole("status");
    expect(zhHint).toHaveTextContent(
      selectionWatchZhCN.selectionWatchLingerx.relocateHintSingleConfirm.replaceAll(
        "{region}",
        "Service status",
      ),
    );
    expect(zhHint.textContent).not.toContain(ZH_ANOTHER);
  });

  it("rejects URLs containing embedded userinfo credentials and RFC 2606 example domains", () => {
    expect(
      resolveSelectionWatchPageUrl("https://user:secret@status.acme.io/board"),
    ).toEqual({ kind: "invalid" });
    expect(
      resolveSelectionWatchPageUrl("https://token-only@status.acme.io/board"),
    ).toEqual({ kind: "invalid" });
    for (const placeholder of [
      "https://status.example/board",
      "https://example.com/status",
      "https://api.example.net/health",
      "https://docs.example.org/page",
    ]) {
      expect(resolveSelectionWatchPageUrl(placeholder)).toEqual({
        kind: "reserved_test_host",
      });
    }
    expect(
      resolveSelectionWatchPageUrl("https://status.lingerx.dev/health"),
    ).toEqual({
      kind: "valid",
      url: "https://status.lingerx.dev/health",
    });
  });
});
