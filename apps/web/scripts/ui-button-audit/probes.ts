import { createHash } from "node:crypto";

export interface RectBox {
  readonly bottom: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly width: number;
}

export interface AncestorClipInfo {
  readonly className: string;
  readonly id: string;
  readonly overflowX: string;
  readonly overflowY: string;
  readonly rect: RectBox;
  readonly tag: string;
  readonly testId: string;
}

export interface ViewportSize {
  readonly height: number;
  readonly width: number;
}

export interface EffectiveVisibilityResult {
  readonly clippedByAncestor: boolean;
  readonly clippedByViewport: boolean;
  readonly clippingAncestor: AncestorClipInfo | null;
  readonly layoutArea: number;
  readonly visibleArea: number;
  readonly visibleHeight: number;
  readonly visibleRatio: number;
  readonly visibleRect: RectBox;
  readonly visibleWidth: number;
}

const HARD_CLIP_OVERFLOW_VALUES = new Set(["clip", "hidden"]);
const SCROLL_OVERFLOW_VALUES = new Set(["auto", "scroll"]);

export function isClippingOverflow(value: string): boolean {
  return HARD_CLIP_OVERFLOW_VALUES.has(value.trim().toLowerCase());
}

export function isScrollableOverflow(value: string): boolean {
  return SCROLL_OVERFLOW_VALUES.has(value.trim().toLowerCase());
}

function rectArea(rect: RectBox): number {
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}

function makeRect(
  left: number,
  top: number,
  right: number,
  bottom: number,
): RectBox {
  const clampedRight = Math.max(left, right);
  const clampedBottom = Math.max(top, bottom);
  return {
    bottom: clampedBottom,
    height: clampedBottom - top,
    left,
    right: clampedRight,
    top,
    width: clampedRight - left,
  };
}

/**
 * Intersects an element's layout rect against every overflow-clipping ancestor
 * and the viewport. Catches popovers/dropdowns clipped to 0x0 visible pixels by
 * an ancestor with `overflow: hidden | clip` even when jsdom reports visible.
 *
 * Content placed below/above the current fold inside a scrollable ancestor
 * (`overflow: auto | scroll`) remains reachable via scrolling and is not blamed
 * on an outer `h-dvh overflow-hidden` app shell along that scroll axis.
 */
export function computeEffectiveVisibility(
  rect: RectBox,
  ancestors: readonly AncestorClipInfo[],
  viewport: ViewportSize,
): EffectiveVisibilityResult {
  const layoutArea = rectArea(rect);
  let left = rect.left;
  let top = rect.top;
  let right = rect.right;
  let bottom = rect.bottom;
  let clippingAncestor: AncestorClipInfo | null = null;
  let clippedByAncestor = false;
  let scrollableXEncountered = false;
  let scrollableYEncountered = false;

  for (const ancestor of ancestors) {
    if (isScrollableOverflow(ancestor.overflowX)) {
      scrollableXEncountered = true;
    }
    if (isScrollableOverflow(ancestor.overflowY)) {
      scrollableYEncountered = true;
    }
    const clipsX =
      !scrollableXEncountered && isClippingOverflow(ancestor.overflowX);
    const clipsY =
      !scrollableYEncountered && isClippingOverflow(ancestor.overflowY);
    if (!clipsX && !clipsY) continue;

    const prevArea = Math.max(0, right - left) * Math.max(0, bottom - top);
    const nextLeft = clipsX ? Math.max(left, ancestor.rect.left) : left;
    const nextRight = clipsX ? Math.min(right, ancestor.rect.right) : right;
    const nextTop = clipsY ? Math.max(top, ancestor.rect.top) : top;
    const nextBottom = clipsY ? Math.min(bottom, ancestor.rect.bottom) : bottom;
    const nextArea =
      Math.max(0, nextRight - nextLeft) * Math.max(0, nextBottom - nextTop);

    if (nextArea + 1 < prevArea) {
      clippedByAncestor = true;
      if (
        clippingAncestor === null ||
        nextArea === 0 ||
        nextArea < prevArea * 0.5
      ) {
        clippingAncestor = ancestor;
      }
    }

    left = nextLeft;
    right = nextRight;
    top = nextTop;
    bottom = nextBottom;
  }

  const areaBeforeViewport =
    Math.max(0, right - left) * Math.max(0, bottom - top);
  const vpLeft = Math.max(left, 0);
  const vpRight = Math.min(right, viewport.width);
  const vpTop = Math.max(top, 0);
  const vpBottom = Math.min(bottom, viewport.height);
  const visibleRect = makeRect(vpLeft, vpTop, vpRight, vpBottom);
  const visibleArea = rectArea(visibleRect);
  const clippedByViewport = visibleArea + 1 < areaBeforeViewport;
  const visibleRatio = layoutArea > 0 ? visibleArea / layoutArea : 0;

  return {
    clippedByAncestor,
    clippedByViewport,
    clippingAncestor,
    layoutArea,
    visibleArea,
    visibleHeight: visibleRect.height,
    visibleRatio,
    visibleRect,
    visibleWidth: visibleRect.width,
  };
}

export interface ButtonDescriptor {
  readonly ariaChecked: string | null;
  readonly ariaControls: string | null;
  readonly ariaCurrent: string | null;
  readonly ariaExpanded: string | null;
  readonly ariaHaspopup: string | null;
  readonly ariaLabel: string;
  readonly ariaPressed: string | null;
  readonly ariaSelected: string | null;
  readonly dataVoiceRisk: string | null;
  readonly disabled: boolean;
  readonly href: string | null;
  readonly id: string;
  readonly inPressedRadioGroup?: boolean;
  readonly index: number;
  readonly name: string;
  readonly role: string;
  readonly selector: string;
  readonly tag: string;
  readonly target: string | null;
  readonly testId: string;
  readonly title: string;
  readonly type: string | null;
}

export type ButtonSafetyDecision =
  | { readonly kind: "safe" }
  | { readonly kind: "skip_destructive"; readonly reason: string }
  | { readonly kind: "skip_external"; readonly reason: string }
  | { readonly kind: "skip_disabled"; readonly reason: string };

const DESTRUCTIVE_LABEL_PATTERNS: readonly RegExp[] = [
  /\b(?:log\s*out|sign\s*out)\b/i,
  /\b(?:delete|remove|purge|destroy|revoke|disconnect|uninstall|wipe|factory\s*reset)\b/i,
  /\b(?:archive\s+room|leave\s+room|cancel\s+task|stop\s+agent|clear\s+all)\b/i,
];

export function classifyButtonSafety(
  button: ButtonDescriptor,
  options: { readonly allowDestructive?: boolean } = {},
): ButtonSafetyDecision {
  if (button.disabled) {
    return { kind: "skip_disabled", reason: "Button is disabled" };
  }
  if (
    button.target === "_blank" ||
    (button.href &&
      /^(?:https?:|mailto:|tel:)/i.test(button.href) &&
      !button.href.startsWith("http://127.0.0.1") &&
      !button.href.startsWith("http://localhost"))
  ) {
    return {
      kind: "skip_external",
      reason: `External target (${button.href ?? button.target ?? "unknown"})`,
    };
  }
  if (!options.allowDestructive) {
    if (
      button.dataVoiceRisk === "confirm" ||
      button.dataVoiceRisk === "never"
    ) {
      return {
        kind: "skip_destructive",
        reason: `Guarded by data-voice-risk="${button.dataVoiceRisk}"`,
      };
    }
    const labelSurface = `${button.name} ${button.ariaLabel} ${button.title} ${button.testId}`;
    for (const pattern of DESTRUCTIVE_LABEL_PATTERNS) {
      if (pattern.test(labelSurface)) {
        return {
          kind: "skip_destructive",
          reason: `Matched destructive guard ${pattern.source}`,
        };
      }
    }
  }
  return { kind: "safe" };
}

export interface RevealedElementProbe {
  readonly hitTestMatchesSelf: boolean;
  readonly hitTestTopDescriptor: string;
  readonly id: string;
  readonly layoutRect: RectBox;
  readonly opacity: number;
  readonly pointerEvents?: string;
  readonly role: string;
  readonly selector: string;
  readonly tag: string;
  readonly testId: string;
  readonly textPreview: string;
  readonly visibility: EffectiveVisibilityResult;
}

export interface ClickProbeResult {
  readonly afterAriaChecked: string | null;
  readonly afterAriaControls: string | null;
  readonly afterAriaExpanded: string | null;
  readonly afterAriaPressed: string | null;
  readonly afterAriaSelected: string | null;
  readonly afterUrl: string;
  readonly beforeUrl: string;
  readonly button: ButtonDescriptor;
  readonly buttonHitTestMatchesSelf: boolean;
  readonly buttonHitTestTopDescriptor: string;
  readonly buttonVisibility: EffectiveVisibilityResult;
  readonly clipboardAttempted: boolean;
  readonly consoleErrors: readonly string[];
  readonly controlledElementMissing: boolean;
  readonly controlledElementProbe: RevealedElementProbe | null;
  readonly customEventCount: number;
  readonly domMutationCount: number;
  readonly errorBoundaryDetected: boolean;
  readonly fileChooserOpened: boolean;
  readonly focusChanged: boolean;
  readonly httpServerErrors: readonly string[];
  readonly landmarkResized?: boolean;
  readonly networkRequestCount: number;
  readonly pageErrors: readonly string[];
  readonly revertFailed: boolean;
  readonly revertNote: string | null;
  readonly revealedElements: readonly RevealedElementProbe[];
  readonly route: string;
  readonly scrollChanged: boolean;
  readonly screenshotPath?: string;
}

export type AuditDefectKind =
  | "BROKEN_DISCLOSURE"
  | "CLIPPED_REVEALED_ELEMENT"
  | "CONSOLE_ERROR"
  | "DEAD_BUTTON"
  | "ERROR_BOUNDARY"
  | "HTTP_SERVER_ERROR"
  | "OBSCURED_BUTTON"
  | "OCCLUDED_REVEALED_ELEMENT"
  | "PAGE_ERROR"
  | "STUCK_TOGGLE";

export type AuditDefectSeverity = "critical" | "high" | "medium";

export interface AuditDefect {
  readonly buttonName: string;
  readonly buttonSelector: string;
  readonly detail: string;
  readonly kind: AuditDefectKind;
  readonly offendingAncestor?: string;
  readonly revealedSelector?: string;
  readonly route: string;
  readonly screenshotPath?: string;
  readonly severity: AuditDefectSeverity;
}

export function formatAncestorSummary(ancestor: AncestorClipInfo): string {
  const parts = [ancestor.tag.toLowerCase()];
  if (ancestor.testId) parts.push(`[data-testid="${ancestor.testId}"]`);
  else if (ancestor.id) parts.push(`#${ancestor.id}`);
  const classes = ancestor.className
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .join(".");
  if (classes) parts.push(`.${classes}`);
  return `${parts.join("")} (overflow-x: ${ancestor.overflowX}, overflow-y: ${ancestor.overflowY})`;
}

function isAlreadyActiveStateButton(button: ButtonDescriptor): boolean {
  return (
    button.ariaSelected === "true" ||
    button.ariaCurrent === "page" ||
    button.ariaCurrent === "true" ||
    button.ariaCurrent === "step" ||
    (button.role === "radio" && button.ariaChecked === "true") ||
    (button.ariaPressed === "true" && button.inPressedRadioGroup === true)
  );
}

function checkRevealedElementDefects(
  probe: ClickProbeResult,
  revealed: RevealedElementProbe,
  defects: AuditDefect[],
): void {
  const buttonName = probe.button.name || probe.button.ariaLabel || "<unnamed>";
  const { layoutRect, visibility } = revealed;
  const meaningfulLayout = layoutRect.width >= 8 && layoutRect.height >= 8;

  if (
    meaningfulLayout &&
    visibility.clippedByAncestor &&
    (visibility.visibleArea <= 1 || visibility.visibleRatio < 0.25)
  ) {
    const ancestorText = visibility.clippingAncestor
      ? formatAncestorSummary(visibility.clippingAncestor)
      : "unknown overflow ancestor";
    defects.push({
      buttonName,
      buttonSelector: probe.button.selector,
      detail: `Revealed element ${revealed.selector} (${Math.round(layoutRect.width)}x${Math.round(layoutRect.height)}px) was clipped to ${Math.round(visibility.visibleWidth)}x${Math.round(visibility.visibleHeight)}px (${Math.round(visibility.visibleRatio * 100)}% visible) by ${ancestorText}.`,
      kind: "CLIPPED_REVEALED_ELEMENT",
      offendingAncestor: ancestorText,
      revealedSelector: revealed.selector,
      route: probe.route,
      screenshotPath: probe.screenshotPath,
      severity: "critical",
    });
    return;
  }

  if (
    meaningfulLayout &&
    visibility.visibleArea > 16 &&
    !revealed.hitTestMatchesSelf &&
    revealed.opacity > 0.1 &&
    revealed.pointerEvents !== "none"
  ) {
    defects.push({
      buttonName,
      buttonSelector: probe.button.selector,
      detail: `Revealed element ${revealed.selector} is occluded at its visible center by ${revealed.hitTestTopDescriptor}.`,
      kind: "OCCLUDED_REVEALED_ELEMENT",
      revealedSelector: revealed.selector,
      route: probe.route,
      screenshotPath: probe.screenshotPath,
      severity: "high",
    });
  }
}

/**
 * Classifies all defects observed during a single button interaction probe.
 */
export function classifyClickOutcome(probe: ClickProbeResult): AuditDefect[] {
  const defects: AuditDefect[] = [];
  const buttonName = probe.button.name || probe.button.ariaLabel || "<unnamed>";

  if (probe.pageErrors.length > 0) {
    defects.push({
      buttonName,
      buttonSelector: probe.button.selector,
      detail: `Uncaught page error: ${probe.pageErrors.join(" | ")}`,
      kind: "PAGE_ERROR",
      route: probe.route,
      screenshotPath: probe.screenshotPath,
      severity: "critical",
    });
  }

  if (probe.errorBoundaryDetected) {
    defects.push({
      buttonName,
      buttonSelector: probe.button.selector,
      detail:
        "Clicking this control triggered a route/React error boundary or emptied #root.",
      kind: "ERROR_BOUNDARY",
      route: probe.route,
      screenshotPath: probe.screenshotPath,
      severity: "critical",
    });
  }

  if (probe.httpServerErrors.length > 0) {
    defects.push({
      buttonName,
      buttonSelector: probe.button.selector,
      detail: `Triggered HTTP 5xx server error(s): ${probe.httpServerErrors.join(", ")}`,
      kind: "HTTP_SERVER_ERROR",
      route: probe.route,
      screenshotPath: probe.screenshotPath,
      severity: "high",
    });
  }

  if (probe.consoleErrors.length > 0) {
    defects.push({
      buttonName,
      buttonSelector: probe.button.selector,
      detail: `Console error(s): ${probe.consoleErrors.join(" | ")}`,
      kind: "CONSOLE_ERROR",
      route: probe.route,
      screenshotPath: probe.screenshotPath,
      severity: "high",
    });
  }

  if (!probe.buttonHitTestMatchesSelf) {
    defects.push({
      buttonName,
      buttonSelector: probe.button.selector,
      detail: `Button center hit-test was intercepted by ${probe.buttonHitTestTopDescriptor}.`,
      kind: "OBSCURED_BUTTON",
      route: probe.route,
      screenshotPath: probe.screenshotPath,
      severity: "high",
    });
  }

  const expandedDisclosure =
    probe.button.ariaExpanded === "false" && probe.afterAriaExpanded === "true";

  if (probe.controlledElementProbe) {
    checkRevealedElementDefects(probe, probe.controlledElementProbe, defects);
  }

  const seenRevealed = new Set(
    probe.controlledElementProbe ? [probe.controlledElementProbe.selector] : [],
  );
  for (const revealed of probe.revealedElements) {
    if (seenRevealed.has(revealed.selector)) continue;
    seenRevealed.add(revealed.selector);
    checkRevealedElementDefects(probe, revealed, defects);
  }

  if (expandedDisclosure) {
    const alreadyFlaggedClipping = defects.some(
      (defect) =>
        defect.kind === "CLIPPED_REVEALED_ELEMENT" ||
        defect.kind === "OCCLUDED_REVEALED_ELEMENT",
    );
    if (probe.controlledElementMissing) {
      defects.push({
        buttonName,
        buttonSelector: probe.button.selector,
        detail: `aria-expanded flipped to "true", but aria-controls="${probe.afterAriaControls ?? ""}" did not resolve to any DOM element.`,
        kind: "BROKEN_DISCLOSURE",
        route: probe.route,
        screenshotPath: probe.screenshotPath,
        severity: "critical",
      });
    } else if (
      !alreadyFlaggedClipping &&
      !probe.landmarkResized &&
      probe.controlledElementProbe === null &&
      probe.revealedElements.every((item) => item.visibility.visibleArea <= 1)
    ) {
      defects.push({
        buttonName,
        buttonSelector: probe.button.selector,
        detail:
          'aria-expanded flipped from "false" to "true", but no visible panel, popover, menu, or region appeared on screen.',
        kind: "BROKEN_DISCLOSURE",
        route: probe.route,
        screenshotPath: probe.screenshotPath,
        severity: "critical",
      });
    }
  }

  if (probe.revertFailed) {
    defects.push({
      buttonName,
      buttonSelector: probe.button.selector,
      detail:
        probe.revertNote ??
        "Toggling/closing the opened disclosure or overlay failed to revert its state.",
      kind: "STUCK_TOGGLE",
      route: probe.route,
      screenshotPath: probe.screenshotPath,
      severity: "high",
    });
  }

  const urlChanged = probe.afterUrl !== probe.beforeUrl;
  const ariaStateChanged =
    probe.afterAriaExpanded !== probe.button.ariaExpanded ||
    probe.afterAriaPressed !== probe.button.ariaPressed ||
    probe.afterAriaSelected !== probe.button.ariaSelected ||
    probe.afterAriaChecked !== probe.button.ariaChecked;
  const hasObservableEffect =
    urlChanged ||
    ariaStateChanged ||
    probe.domMutationCount > 0 ||
    probe.networkRequestCount > 0 ||
    probe.focusChanged ||
    probe.scrollChanged ||
    probe.customEventCount > 0 ||
    probe.clipboardAttempted ||
    probe.fileChooserOpened ||
    probe.revealedElements.length > 0;

  if (
    !hasObservableEffect &&
    probe.buttonHitTestMatchesSelf &&
    !isAlreadyActiveStateButton(probe.button)
  ) {
    defects.push({
      buttonName,
      buttonSelector: probe.button.selector,
      detail:
        "Click produced zero observable effect (no route change, DOM mutation, ARIA state change, network request, focus shift, scroll, custom event, clipboard write, or file dialog).",
      kind: "DEAD_BUTTON",
      route: probe.route,
      screenshotPath: probe.screenshotPath,
      severity: "medium",
    });
  }

  return defects;
}

export interface RouteAuditSummary {
  readonly buttonsAudited: number;
  readonly buttonsDiscovered: number;
  readonly buttonsSkippedDestructive: number;
  readonly buttonsSkippedDisabled: number;
  readonly buttonsSkippedExternal: number;
  readonly defects: readonly AuditDefect[];
  readonly durationMs: number;
  readonly route: string;
}

export interface AuditRunReport {
  readonly baseUrl: string;
  readonly defects: readonly AuditDefect[];
  readonly generatedAt: string;
  readonly mode: "fixture" | "live";
  readonly routes: readonly RouteAuditSummary[];
  readonly totalAudited: number;
  readonly totalDiscovered: number;
  readonly totalSkipped: number;
}

export function formatMarkdownReport(report: AuditRunReport): string {
  const lines: string[] = [
    "# Linger Web UI Button Audit Report",
    "",
    `- Generated: ${report.generatedAt}`,
    `- Mode: \`${report.mode}\` (\`${report.baseUrl}\`)`,
    `- Controls discovered: **${report.totalDiscovered}** | Audited: **${report.totalAudited}** | Skipped (guarded/disabled/external): **${report.totalSkipped}**`,
    `- Total defects found: **${report.defects.length}**`,
    "",
    "## Route Summary",
    "",
    "| Route | Discovered | Audited | Skipped | Defects | Duration |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const route of report.routes) {
    const skipped =
      route.buttonsSkippedDestructive +
      route.buttonsSkippedDisabled +
      route.buttonsSkippedExternal;
    lines.push(
      `| \`${route.route}\` | ${route.buttonsDiscovered} | ${route.buttonsAudited} | ${skipped} | ${route.defects.length} | ${route.durationMs}ms |`,
    );
  }

  lines.push("", "## Defects", "");
  if (report.defects.length === 0) {
    lines.push("No button defects detected across audited routes.");
  } else {
    for (const [index, defect] of report.defects.entries()) {
      lines.push(
        `${index + 1}. **[${defect.severity.toUpperCase()} · ${defect.kind}]** \`${defect.route}\` — **${defect.buttonName}** (\`${defect.buttonSelector}\`)`,
      );
      lines.push(`   - ${defect.detail}`);
      if (defect.offendingAncestor) {
        lines.push(`   - Clipping ancestor: \`${defect.offendingAncestor}\``);
      }
      if (defect.screenshotPath) {
        lines.push(`   - Screenshot: \`${defect.screenshotPath}\``);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

export interface EvolutionFindingPayload {
  readonly change_kind: "bugfix";
  readonly estimated_score_impact: number;
  readonly evidence_paths: readonly string[];
  readonly id: string;
  readonly owner_role: "ux-auditor";
  readonly repro_command: string;
  readonly schema_version: 1;
  readonly severity: "p1" | "p2";
  readonly source: "ux-audit";
  readonly summary: string;
  readonly title: string;
  readonly upstream_touch_risk: "low";
}

export function toEvolutionFindings(
  report: AuditRunReport,
  reproCommand = "pnpm --filter @linger/web run audit:buttons",
): EvolutionFindingPayload[] {
  return report.defects.map((defect) => {
    const title = `[UI Button Audit] ${defect.kind} on ${defect.route}: ${defect.buttonName}`;
    const canonical = JSON.stringify([
      "ux-audit",
      "ux-auditor",
      title.trim().toLowerCase(),
      reproCommand.trim(),
    ]);
    const id = createHash("sha256")
      .update(canonical)
      .digest("hex")
      .slice(0, 16);
    return {
      change_kind: "bugfix",
      estimated_score_impact: defect.severity === "critical" ? 8 : 4,
      evidence_paths: defect.screenshotPath ? [defect.screenshotPath] : [],
      id,
      owner_role: "ux-auditor",
      repro_command: reproCommand,
      schema_version: 1,
      severity: defect.severity === "critical" ? "p1" : "p2",
      source: "ux-audit",
      summary: `${defect.detail} Selector: ${defect.buttonSelector}.`,
      title,
      upstream_touch_risk: "low",
    };
  });
}
