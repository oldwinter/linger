import { isMacLikePlatform } from "@/features/search/search-shortcut";

const OPEN_OVERLAY_SELECTOR =
  "dialog[open], [role='menu'], [role='listbox'], [role='alertdialog'], [role='dialog']:not(dialog)";

const EDITABLE_FIELD_SELECTOR =
  "input, textarea, select, .xterm, [contenteditable='true']";

export interface ReturnAnchorSnapshot {
  readonly anchorMessageId: string | null;
  readonly jumpedAtMs: number;
  readonly originScrollTop: number;
  readonly targetMessageId: string;
  readonly wasAtBottom: boolean;
}

export interface TimelineScrollMetrics {
  readonly clientHeight: number;
  readonly scrollHeight: number;
  readonly scrollTop: number;
}

/** Label for the Prompt History shortcut; Mac reads ⌘⌥H, others Ctrl Alt H. */
export function historyRailShortcutLabel(): string {
  return isMacLikePlatform() ? "\u2318\u2325H" : "Ctrl Alt H";
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest(EDITABLE_FIELD_SELECTOR));
}

function hasCompetingOverlayOpen(ignoreElement?: HTMLElement | null): boolean {
  const overlays = document.querySelectorAll(OPEN_OVERLAY_SELECTOR);
  for (const overlay of overlays) {
    if (
      ignoreElement &&
      (overlay === ignoreElement || ignoreElement.contains(overlay))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Matches the Prompt History toggle shortcut without hijacking text editing:
 * - `Cmd/Ctrl+Alt+H` anywhere in a Room (aligned with Room shortcuts like
 *   `Cmd/Ctrl+Alt+S` Side Chat and `Cmd/Ctrl+Alt+B` /btw Cabin).
 * - `Alt+J` when focus is outside editable fields (avoids macOS Option typing).
 */
export function isHistoryRailShortcut(
  event: KeyboardEvent,
  options?: { readonly ignoreOverlay?: HTMLElement | null },
): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    return false;
  }
  if (hasCompetingOverlayOpen(options?.ignoreOverlay)) {
    return false;
  }

  const isPrimaryChord =
    (event.metaKey || event.ctrlKey) &&
    event.altKey &&
    !event.shiftKey &&
    (event.code === "KeyH" || event.key.toLowerCase() === "h");
  if (isPrimaryChord) {
    return true;
  }

  const isAltJ =
    event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    (event.code === "KeyJ" || event.key.toLowerCase() === "j");
  if (isAltJ && !isEditableTarget(event.target)) {
    return true;
  }

  return false;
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

const NEAR_BOTTOM_THRESHOLD_PX = 80;
const ORIGIN_RETURN_TOLERANCE_PX = 40;

export function isNearBottomMetrics(metrics: TimelineScrollMetrics): boolean {
  return (
    metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <=
    NEAR_BOTTOM_THRESHOLD_PX
  );
}

/**
 * Determines whether manual scrolling has returned the reader to the bottom
 * (or back past their pre-jump reading anchor), so the quiet return capsule
 * should auto-dismiss. Requires that the viewport genuinely left the origin
 * zone first so early smooth-scroll frames leaving the bottom never misfire.
 */
export function shouldAutoDismissReturnAnchor(
  anchor: ReturnAnchorSnapshot,
  metrics: TimelineScrollMetrics,
  options: {
    readonly hasLeftOriginZone: boolean;
    readonly hasSettledFromJump: boolean;
    readonly userInteracted: boolean;
  },
): boolean {
  if (!options.hasLeftOriginZone) {
    return false;
  }
  if (!options.hasSettledFromJump && !options.userInteracted) {
    return false;
  }
  if (
    metrics.scrollHeight > metrics.clientHeight &&
    isNearBottomMetrics(metrics)
  ) {
    return true;
  }
  if (
    !anchor.wasAtBottom &&
    anchor.originScrollTop > 0 &&
    metrics.scrollTop >= anchor.originScrollTop - ORIGIN_RETURN_TOLERANCE_PX
  ) {
    return true;
  }
  return false;
}
