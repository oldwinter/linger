import { isMacLikePlatform } from "@/features/search/search-shortcut";

import type { ReadingFollowIntent } from "../use-room-timeline-scroll";

const OPEN_OVERLAY_SELECTOR =
  "dialog[open], [role='menu'], [role='listbox'], [role='alertdialog'], [role='dialog']:not(dialog)";

const EDITABLE_FIELD_SELECTOR =
  "input, textarea, select, .xterm, [contenteditable='true']";

const COMPETING_SURFACE_SELECTOR =
  ".app-navigation, .panel-sidebar, .room-profile-panel, [data-testid='btw-side-cabin']";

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
 * - macOS: ⌘⌥O (avoids macOS Hide Others ⌘⌥H, Chrome Page Setup ⌘⌥P,
 *   Chrome DevTools ⌘⌥I/J/C/U, Firefox Console ⌘⌥K, and all LingerX shortcuts)
 * - Windows/Linux: Ctrl Alt O
 */
export function historyRailShortcutLabel(): string {
  return isMacLikePlatform() ? "\u2318\u2325O" : "Ctrl Alt O";
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest(EDITABLE_FIELD_SELECTOR));
}

export function isElementVisibleInDom(element: HTMLElement | null): boolean {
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

interface RegisteredRail {
  readonly getTimeline: () => HTMLElement | null;
  lastActivatedAt: number;
  readonly token: symbol;
}

let activationClock = 0;
const registeredRails = new Map<symbol, RegisteredRail>();
const headerSlotOwners = new WeakMap<Element, symbol>();

export function registerRailInstance(
  token: symbol,
  getTimeline: () => HTMLElement | null,
): void {
  activationClock += 1;
  registeredRails.set(token, {
    getTimeline,
    lastActivatedAt: activationClock,
    token,
  });
}

export function unregisterRailInstance(token: symbol): void {
  registeredRails.delete(token);
}

export function markRailActivated(token: symbol): void {
  const entry = registeredRails.get(token);
  if (!entry) return;
  activationClock += 1;
  entry.lastActivatedAt = activationClock;
}

/**
 * Ensures at most one visible rail portals a compact trigger into a shared
 * Room header slot at any time.
 */
export function claimHeaderPortalSlot(
  slot: Element | null,
  token: symbol,
  eligible: boolean,
): boolean {
  if (!slot || !slot.isConnected) return false;
  const currentOwner = headerSlotOwners.get(slot);
  if (!eligible) {
    if (currentOwner === token) headerSlotOwners.delete(slot);
    return false;
  }
  if (!currentOwner || currentOwner === token) {
    headerSlotOwners.set(slot, token);
    return true;
  }
  const ownerEntry = registeredRails.get(currentOwner);
  if (!ownerEntry || !isElementVisibleInDom(ownerEntry.getTimeline())) {
    headerSlotOwners.set(slot, token);
    return true;
  }
  const myEntry = registeredRails.get(token);
  if (myEntry && myEntry.lastActivatedAt > ownerEntry.lastActivatedAt) {
    headerSlotOwners.set(slot, token);
    return true;
  }
  return false;
}

export function releaseHeaderPortalSlot(
  slot: Element | null,
  token: symbol,
): void {
  if (slot && headerSlotOwners.get(slot) === token) {
    headerSlotOwners.delete(slot);
  }
}

/**
 * Checks whether a chat timeline surface is currently visible and eligible to
 * handle room-scoped keyboard shortcuts (prevents hidden/inactive rooms,
 * background tabs, human profile panels, or duplicate mounted rails from
 * stealing shortcuts).
 */
export function isTimelineSurfaceActive(
  timelineElement: HTMLElement | null,
  ownOverlay?: HTMLElement | null,
  ownerToken?: symbol,
): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState === "hidden") return false;
  if (!isElementVisibleInDom(timelineElement)) return false;

  const active = document.activeElement;
  const inOwnOverlay =
    active instanceof HTMLElement &&
    Boolean(
      (ownOverlay && ownOverlay.contains(active)) ||
      active.closest(`[${HISTORY_RAIL_OVERLAY_ATTR}="true"]`),
    );

  if (inOwnOverlay) {
    return true;
  }

  // On narrow viewports, an open detail/profile panel covers the chat column.
  if (
    typeof window !== "undefined" &&
    window.innerWidth < 768 &&
    timelineElement?.closest(".app-room-layout[data-detail-open='true']")
  ) {
    return false;
  }

  if (
    active instanceof HTMLElement &&
    active !== document.body &&
    active !== document.documentElement
  ) {
    // Do not hijack shortcuts when focus lives in left navigation, right detail
    // panel, human profile panel, or /btw side cabin.
    if (active.closest(COMPETING_SURFACE_SELECTOR)) {
      return false;
    }

    // If focus sits inside a different room container than ours, let that room own it.
    const scopes = [
      ".room-chat-column",
      ".app-room-surface",
      ".room-timeline",
    ] as const;
    for (const selector of scopes) {
      const activeScope = active.closest(selector);
      const ownScope = timelineElement?.closest(selector) ?? null;
      if (activeScope && ownScope && activeScope !== ownScope) {
        return false;
      }
      if (activeScope && !ownScope && selector === ".room-timeline") {
        return false;
      }
    }

    // If focus is clearly inside our own chat column or timeline, we own it.
    // Shared room headers outside `.room-chat-column` fall through to the
    // single-owner tie-breaker below when multiple rails are mounted.
    const ownScope =
      timelineElement?.closest(".room-chat-column") ?? timelineElement;
    if (ownScope?.contains(active)) {
      return true;
    }
  }

  // With neutral focus (e.g., document.body) or focus outside any specific room
  // container, let only the single most recently active visible rail claim it.
  if (ownerToken && registeredRails.size > 1) {
    let bestToken: symbol | null = null;
    let bestTime = -1;
    for (const entry of registeredRails.values()) {
      const candidate = entry.getTimeline();
      if (!isElementVisibleInDom(candidate)) continue;
      if (entry.lastActivatedAt > bestTime) {
        bestTime = entry.lastActivatedAt;
        bestToken = entry.token;
      }
    }
    if (bestToken !== null && bestToken !== ownerToken) {
      return false;
    }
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
 * shortcuts (`⌘⌥H` Hide Others), Chrome macOS Page Setup (`⌘⌥P`), DevTools
 * (`⌘⌥I/J/C/U`), Firefox Console (`⌘⌥K`), or text editing:
 * - `Cmd/Ctrl+Alt+O` anywhere in an active Room (checks chord FIRST before any
 *   DOM scan, and exempts our own rail dialog so a second press toggles closed).
 * - `Alt+J` when focus is outside editable fields.
 */
export function isHistoryRailShortcut(
  event: KeyboardEvent,
  options?: {
    readonly ownOverlay?: HTMLElement | null;
    readonly ownerToken?: symbol;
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
    (event.code === "KeyO" || event.key.toLowerCase() === "o");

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
    !isTimelineSurfaceActive(
      options.timelineElement,
      options.ownOverlay,
      options.ownerToken,
    )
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

/** Finds an in-timeline message row by message ID or receipt group ID. */
export function findRailTimelineMessageElement(
  timeline: HTMLElement,
  messageId: string,
): HTMLElement | null {
  const direct = timeline.querySelector(
    `[data-message-id="${CSS.escape(messageId)}"]`,
  );
  if (direct instanceof HTMLElement) return direct;
  for (const candidate of timeline.querySelectorAll(
    "[data-receipt-message-ids]",
  )) {
    if (!(candidate instanceof HTMLElement)) continue;
    const ids = candidate.dataset.receiptMessageIds?.split(",");
    if (ids?.includes(messageId)) return candidate;
  }
  return null;
}

/** Resolves the upper-center scrollTop for jumping to an in-timeline prompt. */
export function resolvePromptJumpScrollTop(
  timeline: HTMLDivElement,
  messageId: string,
): number | null {
  const target = findRailTimelineMessageElement(timeline, messageId);
  if (!target) return null;
  const timelineRect = timeline.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  if (timelineRect.height <= 0 || targetRect.height <= 0) return null;
  const maxScrollTop = Math.max(
    0,
    timeline.scrollHeight - timeline.clientHeight,
  );
  const topLead = Math.max(32, Math.round(timelineRect.height * 0.24));
  return Math.max(
    0,
    Math.min(
      maxScrollTop,
      timeline.scrollTop + (targetRect.top - timelineRect.top) - topLead,
    ),
  );
}

/** Resolves exact signed mid-row return scrollTop (or live bottom if following). */
export function resolveReturnAnchorScrollTop(
  timeline: HTMLDivElement,
  anchor: {
    readonly anchorMessageId?: string | null;
    readonly anchorOffset?: number | null;
    readonly followIntent?: ReadingFollowIntent;
    readonly originScrollTop: number;
  },
): number {
  const maxScrollTop = Math.max(
    0,
    timeline.scrollHeight - timeline.clientHeight,
  );
  if (anchor.followIntent === "follow_bottom") {
    return maxScrollTop;
  }
  if (anchor.anchorMessageId) {
    const anchorEl = findRailTimelineMessageElement(
      timeline,
      anchor.anchorMessageId,
    );
    if (anchorEl) {
      const timelineRect = timeline.getBoundingClientRect();
      const anchorRect = anchorEl.getBoundingClientRect();
      if (timelineRect.height > 0 && anchorRect.height > 0) {
        const anchorDocTop =
          timeline.scrollTop + (anchorRect.top - timelineRect.top);
        return Math.max(
          0,
          Math.min(maxScrollTop, anchorDocTop - (anchor.anchorOffset ?? 0)),
        );
      }
    }
  }
  return Math.max(0, Math.min(maxScrollTop, anchor.originScrollTop));
}

/**
 * Determines whether arrival back at the bottom (or back past the pre-jump
 * reading anchor) should auto-dismiss the quiet return capsule. Never
 * dismisses while a programmatic jump/hop is in flight or before the viewport
 * has genuinely left the origin zone.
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
