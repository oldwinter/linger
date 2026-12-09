import { describe, expect, it } from "vitest";

import {
  classifyButtonSafety,
  classifyClickOutcome,
  computeEffectiveVisibility,
  formatMarkdownReport,
  toEvolutionFindings,
  type AncestorClipInfo,
  type AuditRunReport,
  type ButtonDescriptor,
  type ClickProbeResult,
  type RectBox,
  type RevealedElementProbe,
} from "../../scripts/ui-button-audit/probes";

const VIEWPORT = { height: 900, width: 1440 };

function makeRect(
  left: number,
  top: number,
  width: number,
  height: number,
): RectBox {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    top,
    width,
  };
}

function makeButton(
  overrides: Partial<ButtonDescriptor> = {},
): ButtonDescriptor {
  return {
    ariaChecked: null,
    ariaControls: null,
    ariaCurrent: null,
    ariaExpanded: null,
    ariaHaspopup: null,
    ariaLabel: "Expand background tasks",
    ariaPressed: null,
    ariaSelected: null,
    dataVoiceRisk: null,
    disabled: false,
    href: null,
    id: "",
    index: 0,
    name: "Expand background tasks",
    role: "button",
    selector: 'button[aria-label="Expand background tasks"]',
    tag: "button",
    target: null,
    testId: "",
    title: "",
    type: "button",
    ...overrides,
  };
}

function makeBaseProbe(
  overrides: Partial<ClickProbeResult> = {},
): ClickProbeResult {
  const rect = makeRect(900, 740, 80, 24);
  return {
    afterAriaChecked: null,
    afterAriaControls: null,
    afterAriaExpanded: null,
    afterAriaPressed: null,
    afterAriaSelected: null,
    afterUrl: "http://127.0.0.1:3000/t/t1/rooms/r1/chat",
    beforeUrl: "http://127.0.0.1:3000/t/t1/rooms/r1/chat",
    button: makeButton(),
    buttonHitTestMatchesSelf: true,
    buttonHitTestTopDescriptor: 'button[aria-label="Expand background tasks"]',
    buttonVisibility: computeEffectiveVisibility(rect, [], VIEWPORT),
    clipboardAttempted: false,
    consoleErrors: [],
    controlledElementMissing: false,
    controlledElementProbe: null,
    customEventCount: 0,
    domMutationCount: 1,
    errorBoundaryDetected: false,
    fileChooserOpened: false,
    focusChanged: false,
    httpServerErrors: [],
    landmarkResized: false,
    networkRequestCount: 0,
    pageErrors: [],
    revertFailed: false,
    revertNote: null,
    revealedElements: [],
    route: "/t/t1/rooms/r1/chat",
    scrollChanged: false,
    ...overrides,
  };
}

describe("UI button audit probes", () => {
  it("detects a bottom-full popover clipped to 0px height by an overflow-hidden dock ancestor", () => {
    const popoverRect = makeRect(580, 582, 420, 152);
    const clippingDock: AncestorClipInfo = {
      className: "@container relative room-notice-enter room-readable pb-1",
      id: "",
      overflowX: "hidden",
      overflowY: "hidden",
      rect: makeRect(232, 740, 768, 36),
      tag: "DIV",
      testId: "agent-streaming-status-dock",
    };

    const visibility = computeEffectiveVisibility(
      popoverRect,
      [clippingDock],
      VIEWPORT,
    );
    expect(visibility.clippedByAncestor).toBe(true);
    expect(visibility.visibleWidth).toBe(420);
    expect(visibility.visibleHeight).toBe(0);
    expect(visibility.visibleArea).toBe(0);
    expect(visibility.clippingAncestor).toEqual(clippingDock);

    const controlledProbe: RevealedElementProbe = {
      hitTestMatchesSelf: false,
      hitTestTopDescriptor: "<clipped>",
      id: "tasks-popover-1",
      layoutRect: popoverRect,
      opacity: 1,
      pointerEvents: "auto",
      role: "region",
      selector: 'section[data-testid="background-tasks-popover"]',
      tag: "section",
      testId: "background-tasks-popover",
      textPreview: "Background tasks (2)",
      visibility,
    };

    const defects = classifyClickOutcome(
      makeBaseProbe({
        afterAriaControls: "tasks-popover-1",
        afterAriaExpanded: "true",
        button: makeButton({ ariaExpanded: "false" }),
        controlledElementProbe: controlledProbe,
      }),
    );

    expect(defects).toHaveLength(1);
    expect(defects[0]?.kind).toBe("CLIPPED_REVEALED_ELEMENT");
    expect(defects[0]?.severity).toBe("critical");
    expect(defects[0]?.offendingAncestor).toContain(
      'div[data-testid="agent-streaming-status-dock"]',
    );
  });

  it("passes when the upward-anchored popover sits outside overflow-hidden and is hit-testable", () => {
    const popoverRect = makeRect(580, 582, 420, 152);
    const openDock: AncestorClipInfo = {
      className: "@container relative room-readable pb-1",
      id: "",
      overflowX: "visible",
      overflowY: "visible",
      rect: makeRect(232, 740, 768, 36),
      tag: "DIV",
      testId: "agent-streaming-status-dock",
    };

    const visibility = computeEffectiveVisibility(
      popoverRect,
      [openDock],
      VIEWPORT,
    );
    expect(visibility.clippedByAncestor).toBe(false);
    expect(visibility.visibleRatio).toBe(1);

    const defects = classifyClickOutcome(
      makeBaseProbe({
        afterAriaControls: "tasks-popover-1",
        afterAriaExpanded: "true",
        button: makeButton({ ariaExpanded: "false" }),
        controlledElementProbe: {
          hitTestMatchesSelf: true,
          hitTestTopDescriptor:
            'section[data-testid="background-tasks-popover"]',
          id: "tasks-popover-1",
          layoutRect: popoverRect,
          opacity: 1,
          pointerEvents: "auto",
          role: "region",
          selector: 'section[data-testid="background-tasks-popover"]',
          tag: "section",
          testId: "background-tasks-popover",
          textPreview: "Background tasks (2)",
          visibility,
        },
      }),
    );

    expect(defects).toEqual([]);
  });

  it("flags dead buttons with zero observable effect while sparing already-selected tabs and radio chips", () => {
    const deadDefects = classifyClickOutcome(
      makeBaseProbe({
        button: makeButton({
          ariaLabel: "Open settings",
          name: "Open settings",
        }),
        domMutationCount: 0,
      }),
    );
    expect(deadDefects.map((defect) => defect.kind)).toEqual(["DEAD_BUTTON"]);

    const selectedTabDefects = classifyClickOutcome(
      makeBaseProbe({
        button: makeButton({
          ariaSelected: "true",
          name: "Active",
          role: "tab",
        }),
        domMutationCount: 0,
      }),
    );
    expect(selectedTabDefects).toEqual([]);

    const pressedRadioChipDefects = classifyClickOutcome(
      makeBaseProbe({
        button: makeButton({
          ariaPressed: "true",
          inPressedRadioGroup: true,
          name: "All",
        }),
        domMutationCount: 0,
      }),
    );
    expect(pressedRadioChipDefects).toEqual([]);

    const checkedRadioDefects = classifyClickOutcome(
      makeBaseProbe({
        button: makeButton({
          ariaChecked: "true",
          name: "System",
          role: "radio",
        }),
        domMutationCount: 0,
      }),
    );
    expect(checkedRadioDefects).toEqual([]);
  });

  it("does not misclassify scrollable overflow-y: auto containers as hard clipping", () => {
    const formBelowFold = makeRect(200, 960, 800, 320);
    const scrollMain: AncestorClipInfo = {
      className: "workspace-scrollbar min-h-0 flex-1 overflow-y-auto",
      id: "",
      overflowX: "auto",
      overflowY: "auto",
      rect: makeRect(56, 0, 1384, 900),
      tag: "MAIN",
      testId: "",
    };
    const appShell: AncestorClipInfo = {
      className: "app-shell relative flex h-dvh min-h-0 overflow-hidden",
      id: "",
      overflowX: "hidden",
      overflowY: "hidden",
      rect: makeRect(0, 0, 1440, 900),
      tag: "DIV",
      testId: "",
    };

    const visibility = computeEffectiveVisibility(
      formBelowFold,
      [scrollMain, appShell],
      VIEWPORT,
    );
    expect(visibility.clippedByAncestor).toBe(false);
    expect(visibility.clippedByViewport).toBe(true);
  });

  it("guards destructive, external, and disabled buttons by default", () => {
    expect(classifyButtonSafety(makeButton({ name: "Log out" })).kind).toBe(
      "skip_destructive",
    );
    expect(
      classifyButtonSafety(
        makeButton({ dataVoiceRisk: "confirm", name: "Send" }),
      ).kind,
    ).toBe("skip_destructive");
    expect(
      classifyButtonSafety(
        makeButton({ href: "https://example.com", target: "_blank" }),
      ).kind,
    ).toBe("skip_external");
    expect(classifyButtonSafety(makeButton({ disabled: true })).kind).toBe(
      "skip_disabled",
    );
    expect(
      classifyButtonSafety(makeButton({ name: "Expand background tasks" }))
        .kind,
    ).toBe("safe");
  });

  it("formats Markdown reports and evolution intake findings with deterministic IDs", () => {
    const report: AuditRunReport = {
      baseUrl: "http://127.0.0.1:3000",
      defects: [
        {
          buttonName: "Expand background tasks",
          buttonSelector: 'button[aria-label="Expand background tasks"]',
          detail: "Clipped to 420x0px",
          kind: "CLIPPED_REVEALED_ELEMENT",
          offendingAncestor: 'div[data-testid="agent-streaming-status-dock"]',
          route: "/t/t1/rooms/r1/chat",
          screenshotPath: "screenshots/001.png",
          severity: "critical",
        },
      ],
      generatedAt: "2026-12-09T09:00:00.000Z",
      mode: "fixture",
      routes: [
        {
          buttonsAudited: 20,
          buttonsDiscovered: 22,
          buttonsSkippedDestructive: 1,
          buttonsSkippedDisabled: 1,
          buttonsSkippedExternal: 0,
          defects: [],
          durationMs: 1200,
          route: "/t/t1/rooms/r1/chat",
        },
      ],
      totalAudited: 20,
      totalDiscovered: 22,
      totalSkipped: 2,
    };

    const markdown = formatMarkdownReport(report);
    expect(markdown).toContain("CLIPPED_REVEALED_ELEMENT");
    expect(markdown).toContain("Expand background tasks");

    const findings = toEvolutionFindings(report);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      change_kind: "bugfix",
      owner_role: "ux-auditor",
      schema_version: 1,
      severity: "p1",
      source: "ux-audit",
    });
    expect(findings[0]!.id).toMatch(/^[a-f0-9]{16}$/);
  });
});
