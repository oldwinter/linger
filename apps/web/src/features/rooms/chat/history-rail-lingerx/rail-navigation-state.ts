import { flushSync } from "react-dom";

import { isMacLikePlatform } from "@/features/search/search-shortcut";

import type { ReadingFollowIntent } from "../use-room-timeline-scroll";

const OPEN_OVERLAY_SELECTOR =
  "dialog[open], [role='menu'], [role='listbox'], [role='alertdialog'], [role='dialog']:not(dialog)";

const EDITABLE_FIELD_SELECTOR =
  "input, textarea, select, .xterm, [contenteditable='true']";

export const COMPETING_SURFACE_SELECTOR =
  ".app-navigation, .panel-sidebar, .room-profile-panel, [data-testid='btw-side-cabin']";

export const HISTORY_RAIL_OVERLAY_ATTR = "data-history-rail-overlay";
export const HISTORY_RAIL_OWNER_ATTR = "data-history-rail-owner";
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

interface HeaderSlotRecord {
  readonly candidates: Map<symbol, boolean>;
  readonly listeners: Set<() => void>;
  owner: symbol | null;
}

let activationClock = 0;
const registeredRails = new Map<symbol, RegisteredRail>();
const headerSlotRecords = new WeakMap<Element, HeaderSlotRecord>();
const activeHeaderSlots = new Set<Element>();
const overlayOwnerListeners = new Set<() => void>();
let activeOverlayOwner: {
  readonly close: () => void;
  readonly getTimeline?: () => HTMLElement | null;
  readonly kind: "hover" | "pinned";
  readonly ownerId: string;
} | null = null;

function notifyOverlayOwnerListeners(): void {
  for (const listener of overlayOwnerListeners) {
    listener();
  }
}

function flushOverlayClose(close: () => void): void {
  const run = () => {
    close();
    notifyOverlayOwnerListeners();
  };
  try {
    flushSync(run);
  } catch {
    run();
  }
}

function pruneStaleOverlayOwner(): void {
  if (!activeOverlayOwner?.getTimeline) return;
  if (isElementVisibleInDom(activeOverlayOwner.getTimeline())) return;
  const stale = activeOverlayOwner;
  activeOverlayOwner = null;
  flushOverlayClose(stale.close);
}

/**
 * Synchronous external-store subscription for the single active overlay owner
 * across all mounted rail instances (used with `useSyncExternalStore`).
 */
export function subscribeHistoryRailOverlayOwner(
  listener: () => void,
): () => void {
  overlayOwnerListeners.add(listener);
  return () => {
    overlayOwnerListeners.delete(listener);
  };
}

export function getHistoryRailOverlayOwner(): string | null {
  return activeOverlayOwner?.ownerId ?? null;
}

/**
 * Enforces strict single-overlay ownership across all mounted rail instances
 * for both hover and keyboard/click triggers:
 * - A hover open is refused whenever another visible rail already owns an open
 *   overlay or an unrelated modal dialog is open.
 * - An explicit pinned open synchronously flushes and unmounts any prior rail
 *   overlay BEFORE claiming ownership so two DOM overlays can never coexist
 *   even mid-commit when an earlier rail in tree order opens while a later
 *   rail closes.
 */
export function claimHistoryRailOverlay(
  ownerId: string,
  kind: "hover" | "pinned",
  close: () => void,
  getTimeline?: () => HTMLElement | null,
): boolean {
  pruneStaleOverlayOwner();
  if (getTimeline && !isElementVisibleInDom(getTimeline())) {
    return false;
  }
  if (activeOverlayOwner && activeOverlayOwner.ownerId !== ownerId) {
    if (kind === "hover") {
      return false;
    }
    const previous = activeOverlayOwner;
    activeOverlayOwner = null;
    flushOverlayClose(previous.close);
  }
  if (kind === "hover" && hasCompetingOverlayOpen(null, ownerId)) {
    return false;
  }
  const previousId = activeOverlayOwner?.ownerId ?? null;
  activeOverlayOwner = { close, getTimeline, kind, ownerId };
  if (previousId !== ownerId) {
    notifyOverlayOwnerListeners();
  }
  return true;
}

export function releaseHistoryRailOverlay(ownerId: string): void {
  if (activeOverlayOwner?.ownerId === ownerId) {
    activeOverlayOwner = null;
    notifyOverlayOwnerListeners();
  }
}

export function reconcileAllHeaderPortalSlots(): void {
  for (const slot of [...activeHeaderSlots]) {
    reconcileHeaderPortalSlot(slot);
  }
}

function getOrCreateSlotRecord(slot: Element): HeaderSlotRecord {
  let record = headerSlotRecords.get(slot);
  if (!record) {
    record = { candidates: new Map(), listeners: new Set(), owner: null };
    headerSlotRecords.set(slot, record);
  }
  return record;
}

function reconcileHeaderPortalSlot(slot: Element): void {
  const record = headerSlotRecords.get(slot);
  if (!record) return;
  if (!slot.isConnected) {
    activeHeaderSlots.delete(slot);
    if (record.owner !== null) {
      record.owner = null;
      for (const listener of record.listeners) listener();
    }
    return;
  }
  let bestToken: symbol | null = null;
  let bestTime = -1;
  for (const [token, eligible] of record.candidates) {
    if (!eligible) continue;
    const entry = registeredRails.get(token);
    if (!entry || !isElementVisibleInDom(entry.getTimeline())) continue;
    if (entry.lastActivatedAt > bestTime) {
      bestTime = entry.lastActivatedAt;
      bestToken = token;
    }
  }
  if (record.owner !== bestToken) {
    record.owner = bestToken;
    for (const listener of record.listeners) listener();
  }
  if (record.candidates.size === 0 && record.listeners.size === 0) {
    activeHeaderSlots.delete(slot);
  }
}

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
  for (const slot of [...activeHeaderSlots]) {
    const record = headerSlotRecords.get(slot);
    if (record?.candidates.delete(token)) {
      reconcileHeaderPortalSlot(slot);
    }
  }
}

export function markRailActivated(token: symbol): void {
  const entry = registeredRails.get(token);
  if (!entry) return;
  activationClock += 1;
  entry.lastActivatedAt = activationClock;
  for (const slot of [...activeHeaderSlots]) {
    reconcileHeaderPortalSlot(slot);
  }
}

/**
 * Reactively subscribes to ownership changes for a shared Room header slot so
 * when a newly active rail claims the slot, the previous owner immediately
 * unmounts its portal (guaranteeing at most one trigger button per header).
 */
export function subscribeHeaderPortalSlot(
  slot: Element | null,
  listener: () => void,
): () => void {
  if (!slot) return () => undefined;
  const record = getOrCreateSlotRecord(slot);
  record.listeners.add(listener);
  activeHeaderSlots.add(slot);
  return () => {
    record.listeners.delete(listener);
    if (record.candidates.size === 0 && record.listeners.size === 0) {
      activeHeaderSlots.delete(slot);
    }
  };
}

export function getHeaderPortalSlotOwner(slot: Element | null): symbol | null {
  if (!slot || !slot.isConnected) return null;
  return headerSlotRecords.get(slot)?.owner ?? null;
}

/**
 * Ensures at most one visible rail portals a compact trigger into a shared
 * Room header slot at any time, notifying prior owners synchronously on handoff.
 */
export function claimHeaderPortalSlot(
  slot: Element | null,
  token: symbol,
  eligible: boolean,
): boolean {
  if (!slot || !slot.isConnected) return false;
  const record = getOrCreateSlotRecord(slot);
  activeHeaderSlots.add(slot);
  if (eligible) {
    record.candidates.set(token, true);
  } else {
    record.candidates.delete(token);
  }
  reconcileHeaderPortalSlot(slot);
  return record.owner === token;
}

export function releaseHeaderPortalSlot(
  slot: Element | null,
  token: symbol,
): void {
  if (!slot) return;
  const record = headerSlotRecords.get(slot);
  if (!record) return;
  record.candidates.delete(token);
  reconcileHeaderPortalSlot(slot);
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
  ownerId?: string,
): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState === "hidden") return false;
  if (!isElementVisibleInDom(timelineElement)) return false;

  const active = document.activeElement;
  const inOwnOverlay =
    active instanceof HTMLElement &&
    Boolean(
      (ownOverlay && ownOverlay.contains(active)) ||
      (ownerId
        ? active.closest(
            `[${HISTORY_RAIL_OWNER_ATTR}="${CSS.escape(ownerId)}"]`,
          )
        : !ownOverlay &&
          active.closest(`[${HISTORY_RAIL_OVERLAY_ATTR}="true"]`)),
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

function isInClosedPopover(overlay: HTMLElement): boolean {
  // The Agent composer keeps Network Activity and its roles mounted when closed.
  const popover = overlay.closest<HTMLElement>("[popover]");
  if (!popover || popover.matches("dialog[open]")) return false;
  try {
    return !popover.matches(":popover-open");
  } catch {
    // Older engines may not recognize the native popover selector.
    return !isElementVisibleInDom(popover);
  }
}

function hasCompetingOverlayOpen(
  ownOverlay?: HTMLElement | null,
  ownerId?: string,
): boolean {
  const overlays = document.querySelectorAll(OPEN_OVERLAY_SELECTOR);
  for (const overlay of overlays) {
    if (
      ownOverlay &&
      (overlay === ownOverlay || ownOverlay.contains(overlay))
    ) {
      continue;
    }
    if (overlay instanceof HTMLElement) {
      if (isInClosedPopover(overlay)) continue;
      if (ownerId) {
        const overlayOwner =
          overlay.getAttribute(HISTORY_RAIL_OWNER_ATTR) ??
          overlay
            .closest(`[${HISTORY_RAIL_OWNER_ATTR}]`)
            ?.getAttribute(HISTORY_RAIL_OWNER_ATTR);
        if (overlayOwner === ownerId) {
          continue;
        }
      } else if (
        overlay.getAttribute(HISTORY_RAIL_OVERLAY_ATTR) === "true" ||
        overlay.closest(`[${HISTORY_RAIL_OVERLAY_ATTR}="true"]`)
      ) {
        continue;
      }
    }
    return true;
  }
  return false;
}

/**
 * Matches the Prompt History toggle shortcut without hijacking macOS system
 * shortcuts (`⌘⌥H` Hide Others), Chrome macOS Page Setup (`⌘⌥P`), DevTools
 * (`⌘⌥I/J/C/U`), Firefox Console (`⌘⌥K`), international `AltGraph` typing
 * (`Ctrl+Alt+KeyO` -> `ó`), or text editing:
 * - `Cmd/Ctrl+Alt+O` anywhere in an active Room (checks chord FIRST before any
 *   DOM scan, and exempts ONLY this rail instance's own dialog so a second
 *   press toggles closed without opening a sibling rail).
 * - `Alt+J` when focus is outside editable fields.
 */
export function isHistoryRailShortcut(
  event: KeyboardEvent,
  options?: {
    readonly ownOverlay?: HTMLElement | null;
    readonly ownerId?: string;
    readonly ownerToken?: symbol;
    readonly timelineElement?: HTMLElement | null;
  },
): boolean {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.getModifierState?.("AltGraph")
  ) {
    return false;
  }

  // Never swallow Windows/Linux AltGr printable characters (e.g. Polish/Spanish
  // AltGr+O -> "ó" which reports ctrlKey + altKey + code "KeyO").
  const isAltGraphPrintable =
    event.ctrlKey &&
    event.altKey &&
    !event.metaKey &&
    event.key.length === 1 &&
    event.key.toLowerCase() !== "o";
  if (isAltGraphPrintable) {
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

  // Step 2: Verify no other visible rail overlay or unrelated modal/menu is
  // open and our timeline is active.
  pruneStaleOverlayOwner();
  if (
    activeOverlayOwner &&
    options?.ownerId &&
    activeOverlayOwner.ownerId !== options.ownerId
  ) {
    return false;
  }
  if (hasCompetingOverlayOpen(options?.ownOverlay, options?.ownerId)) {
    return false;
  }
  if (
    options?.timelineElement !== undefined &&
    !isTimelineSurfaceActive(
      options.timelineElement,
      options.ownOverlay,
      options.ownerToken,
      options.ownerId,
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
    readonly liveOriginScrollTop?: number;
    readonly programmaticNavActive: boolean;
    readonly userInteracted: boolean;
  },
): boolean {
  if (options.programmaticNavActive) {
    return false;
  }
  const effectiveOriginTop =
    options.liveOriginScrollTop ?? anchor.originScrollTop;
  const hasScrollableRange = metrics.scrollHeight > metrics.clientHeight;
  const nearBottom = hasScrollableRange && isNearBottomMetrics(metrics);

  // If the reader intervened/reversed and is already within the origin zone
  // (e.g. canceled a smooth jump 30px from bottom), clear the chip immediately
  // even if the viewport never left the origin zone.
  if (options.userInteracted) {
    if (anchor.wasAtBottom && nearBottom) {
      return true;
    }
    if (
      !anchor.wasAtBottom &&
      Math.abs(metrics.scrollTop - effectiveOriginTop) <=
        ORIGIN_RETURN_TOLERANCE_PX
    ) {
      return true;
    }
  }

  if (!options.hasLeftOriginZone) {
    return false;
  }
  if (!options.hasSettledFromJump && !options.userInteracted) {
    return false;
  }
  if (anchor.wasAtBottom && nearBottom) {
    return true;
  }
  if (!anchor.wasAtBottom) {
    if (
      anchor.direction === "up" &&
      metrics.scrollTop >= effectiveOriginTop - ORIGIN_RETURN_TOLERANCE_PX
    ) {
      return true;
    }
    if (
      anchor.direction === "down" &&
      metrics.scrollTop <= effectiveOriginTop + ORIGIN_RETURN_TOLERANCE_PX
    ) {
      return true;
    }
    if (options.userInteracted && nearBottom) {
      return true;
    }
  }
  return false;
}
