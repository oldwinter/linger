import { isMacLikePlatform } from "@/features/search/search-shortcut";

import type { ReadingFollowIntent } from "../use-room-timeline-scroll";

const OPEN_OVERLAY_SELECTOR =
  "dialog[open], [role='menu'], [role='listbox'], [role='alertdialog'], [role='dialog']:not(dialog)";

const EDITABLE_FIELD_SELECTOR =
  "input, textarea, select, .xterm, [contenteditable='true']";

const COMPETING_SURFACE_SELECTOR =
  ".app-navigation, .panel-sidebar, [data-testid='btw-side-cabin']";

export const HISTORY_RAIL_OVERLAY_ATTR = "data-history-rail-overlay";
export const MIN_RETURN_DISPLACEMENT_PX = 64;
const NEAR_BOTTOM_THRESHOLD_PX = 80;
const ORIGIN_RETURN_TOLERANCE_PX = 40;

export interface ReturnAnchorSnapshot {
  readonly anchorMessageId: string | null;
  readonly anchorOffset: number | null;
  readonly direction: "up" | "down";
  readonly followIntent: ReadingFollowIntent;
  readonly hopId: number;
  readonly jumpedAtMs: number;
  readonly originScrollTop: number;
  readonly targetMessageId: string;
  readonly targetScrollTop: number;
  readonly wasAtBottom: boolean;
}

export interface TimelineScrollMetrics {
  readonly clientHeight: number;
  readonly scrollHeight: number;
  readonly scrollTop: number;
}

/**
 * Label for the Prompt History shortcut:
 * - macOS: ⌘⌥P (avoids macOS Hide Others ⌘⌥H and Chrome DevTools ⌘⌥I/J/C/U)
 * - Windows/Linux: Ctrl Alt P
 */
export function historyRailShortcutLabel(): string {
  return isMacLikePlatform() ? "\u2318\u2325P" : "Ctrl Alt P";
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest(EDITABLE_FIELD_SELECTOR));
}

function isElementVisibleInDom(element: HTMLElement | null): boolean {
  if (!element || !element.isConnected) return false;
  if (element.closest("[hidden], [inert], [aria-hidden='true']")) {
    return false;
  }
  let current: HTMLElement | null = element;
  while (current && current !== document.documentElement) {
    if (
      current.style.display === "none" ||
      current.style.visibility === "hidden"
    ) {
      return false;
    }
    const computed = window.getComputedStyle(current);
    if (computed.display === "none" || computed.visibility === "hidden") {
      return false;
    }
    current = current.parentElement;
  }
  return true;
}

/**
 * Checks whether a chat timeline surface is currently visible and eligible to
 * handle room-scoped keyboard shortcuts (prevents hidden/inactive rooms or
 * background tabs from stealing shortcuts when focus is in another room, the
 * navigation sidebar, the right panel, or a /btw side cabin).
 */
export function isTimelineSurfaceActive(
  timelineElement: HTMLElement | null,
  ownOverlay?: HTMLElement | null,
): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState === "hidden") return false;
  if (!isElementVisibleInDom(timelineElement)) return false;

  const active = document.activeElement;
  if (
    !(active instanceof HTMLElement) ||
    active === document.body ||
    active === document.documentElement
  ) {
    return true;
  }

  // Focus inside this rail's own popover/sheet always belongs to this surface.
  if (
    (ownOverlay && ownOverlay.contains(active)) ||
    active.closest(`[${HISTORY_RAIL_OVERLAY_ATTR}="true"]`)
  ) {
    return true;
  }

  // Do not hijack shortcuts when focus lives in left navigation, right detail
  // panel, or /btw side cabin.
  if (active.closest(COMPETING_SURFACE_SELECTOR)) {
    return false;
  }

  // If focus sits inside a different room column than ours, let that room own it.
  const activeColumn = active.closest(".room-chat-column");
  const ownColumn = timelineElement?.closest(".room-chat-column") ?? null;
  if (activeColumn && ownColumn && activeColumn !== ownColumn) {
    return false;
  }

  return true;
}

function hasCompetingOverlayOpen(ownOverlay?: HTMLElement | null): boolean {
  const overlays = document.querySelectorAll(OPEN_OVERLAY_SELECTOR);
  for (const overlay of overlays) {
    if (
      ownOverlay &&
      (overlay === ownOverlay || ownOverlay.contains(overlay))
    ) {
      continue;
    }
    if (
      overlay instanceof HTMLElement &&
      (overlay.getAttribute(HISTORY_RAIL_OVERLAY_ATTR) === "true" ||
        overlay.closest(`[${HISTORY_RAIL_OVERLAY_ATTR}="true"]`))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Matches the Prompt History toggle shortcut without hijacking macOS system
 * shortcuts (`⌘⌥H` Hide Others) or text editing:
 * - `Cmd/Ctrl+Alt+P` anywhere in an active Room (checks chord FIRST before any
 *   DOM scan, and exempts our own rail dialog so a second press toggles closed).
 * - `Alt+J` when focus is outside editable fields.
 */
export function isHistoryRailShortcut(
  event: KeyboardEvent,
  options?: {
    readonly ownOverlay?: HTMLElement | null;
    readonly timelineElement?: HTMLElement | null;
  },
): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    return false;
  }

  // Step 1: Pure O(1) key chord check before touching the DOM.
  const isPrimaryChord =
    (event.metaKey || event.ctrlKey) &&
    event.altKey &&
    !event.shiftKey &&
    (event.code === "KeyP" || event.key.toLowerCase() === "p");

  const isAltJ =
    !isPrimaryChord &&
    event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    (event.code === "KeyJ" || event.key.toLowerCase() === "j");

  if (!isPrimaryChord && !isAltJ) {
    return false;
  }

  if (isAltJ && isEditableTarget(event.target)) {
    return false;
  }

  // Step 2: Verify no unrelated modal/menu is open and our timeline is active.
  if (hasCompetingOverlayOpen(options?.ownOverlay)) {
    return false;
  }
  if (
    options?.timelineElement !== undefined &&
    !isTimelineSurfaceActive(options.timelineElement, options.ownOverlay)
  ) {
    return false;
  }

  return true;
}

/**
 * Moves the active popover highlight index with clean wraparound.
 */
export function stepHighlightedIndex(
  currentIndex: number,
  delta: 1 | -1,
  total: number,
): number {
  if (total <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= total) {
    return delta > 0 ? 0 : total - 1;
  }
  return (((currentIndex + delta) % total) + total) % total;
}

export function isNearBottomMetrics(metrics: TimelineScrollMetrics): boolean {
  return (
    metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <=
    NEAR_BOTTOM_THRESHOLD_PX
  );
}

/**
 * Determines whether manual scrolling has returned the reader to the bottom
 * (or back past their pre-jump reading anchor), so the quiet return capsule
 * should auto-dismiss. Never dismisses while a programmatic jump/hop is in
 * flight or before the viewport has genuinely left the origin zone.
 */
export function shouldAutoDismissReturnAnchor(
  anchor: ReturnAnchorSnapshot,
  metrics: TimelineScrollMetrics,
  options: {
    readonly hasLeftOriginZone: boolean;
    readonly hasSettledFromJump: boolean;
    readonly programmaticNavActive: boolean;
    readonly userInteracted: boolean;
  },
): boolean {
  if (options.programmaticNavActive) {
    return false;
  }
  if (!options.hasLeftOriginZone) {
    return false;
  }
  if (!options.hasSettledFromJump && !options.userInteracted) {
    return false;
  }
  if (
    anchor.wasAtBottom &&
    metrics.scrollHeight > metrics.clientHeight &&
    isNearBottomMetrics(metrics)
  ) {
    return true;
  }
  if (!anchor.wasAtBottom) {
    if (
      anchor.direction === "up" &&
      metrics.scrollTop >= anchor.originScrollTop - ORIGIN_RETURN_TOLERANCE_PX
    ) {
      return true;
    }
    if (
      anchor.direction === "down" &&
      metrics.scrollTop <= anchor.originScrollTop + ORIGIN_RETURN_TOLERANCE_PX
    ) {
      return true;
    }
  }
  return false;
}
