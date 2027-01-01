import type { AnotherMeArrival } from "./another-me-arrived";
import { restoreArrivalFocus } from "./another-me-arrived-focus";
import {
  getComposerSafeSlotCompression,
  measureSafeSlotVerticalFootprint,
} from "./chat/composer-viewport-budget";

export { restoreArrivalFocus };

const NARROW_CONTAINER_BREAKPOINT_PX = 460;
const NARROW_VIEWPORT_BREAKPOINT_PX = 640;
const TOUCH_BUTTON_VIEWPORT_BREAKPOINT_PX = 768;
const DESKTOP_FLOATING_WIDTH_PX = 320;
const MIN_DESKTOP_FLOATING_WIDTH_PX = 280;
const DESKTOP_COLUMN_WIDTH_RATIO = 0.36;
const COMPACT_HEIGHT_THRESHOLD_PX = 250;
const MIN_DOCKED_LEFT_COLUMN_PX = 240;
const COMPOSER_CLEARANCE_PX = 10;
const OVERFLOW_TOGGLE_RESERVE_PX = 36;
const COMPACT_ENTRY_HEIGHT_PX = 40;
const FLOW_SAFE_SLOT_HYSTERESIS_PX = 12;
const MIN_SINGLE_CARD_HEIGHT_DESKTOP_PX = 90;
const MIN_SINGLE_CARD_HEIGHT_TOUCH_PX = 108;

const TOP_OBSTACLE_SELECTOR = [
  ".room-header",
  ".desktop-frame-bar",
  '[data-testid="voice-call-shell-capsule"]',
  '[data-testid="wrapped-gift-banner"]',
  '[data-testid="side-chat-strip"]',
  ".side-chat-strip",
  '[data-testid="panel-tab-toolbar"]',
  '[data-testid="panel-launcher-toolbar"]',
  '.panel-sidebar[data-open="true"] .panel-sidebar-body > :first-child',
  ".room-profile-panel > header",
].join(", ");

const RIGHT_SIDEBAR_SELECTOR = [
  '.panel-sidebar[data-open="true"]:not([data-maximized="true"])',
  ".room-profile-panel",
  '[data-testid="btw-side-cabin"]',
].join(", ");

const PANEL_STATE_SELECTOR = ".panel-sidebar, .room-profile-panel";

// Strictly scoped to chat composers, scroll-to-latest controls, and explicitly
// marked shell bottom bars (`data-meeting-carry-bar`, `bot-fm-mini-bar`) —
// never matches ordinary `<section>` elements containing `<audio>` or non-chat
// textareas on Settings or dialogs.
const BOTTOM_OBSTACLE_SELECTOR = [
  ".room-composer-dock",
  ".message-composer-box",
  ".app-room-surface .message-composer-input",
  ".app-room-surface .room-composer-dock textarea",
  "button[data-agent-working]",
  '[data-testid="jump-to-latest-button"]',
  '[data-testid="temporary-chat-scroll-to-bottom"]',
  '[data-testid="activity-scroll-to-bottom"]',
  '[data-testid="bot-fm-mini-bar"]',
  "[data-meeting-carry-bar]",
  '[data-testid="meeting-carry-bar"]',
].join(", ");

const OBSERVED_OBSTACLES_SELECTOR = `${TOP_OBSTACLE_SELECTOR}, ${RIGHT_SIDEBAR_SELECTOR}, ${BOTTOM_OBSTACLE_SELECTOR}`;

export type SafeSlotPlacement = "bottom" | "top" | null;

export interface FloatingArrivalLayout {
  readonly compact: boolean;
  /**
   * When extreme vertical tightness leaves less than `COMPACT_ENTRY_HEIGHT_PX`
   * between top chrome and bottom obstacles (e.g. 420x300 with multi-line
   * draft), dock the compact entry in an in-flow flex slot so neither the top
   * toolbar nor the composer is ever occluded.
   */
  readonly flowSafeSlot: SafeSlotPlacement;
  readonly isNarrow: boolean;
  readonly maxHeight: number;
  /** True when floating vertical space cannot fit a full card cleanly. */
  readonly minimalEntry: boolean;
  readonly right: number;
  readonly top: number;
  /** True below 768px or on coarse pointers where `.ui-button-compact` grows to 44px. */
  readonly touchSizedButtons: boolean;
  readonly width: number;
}

export interface FloatingArrivalMeasurement {
  readonly layout: FloatingArrivalLayout | null;
  readonly listOverflows: boolean;
  /** Per-message measured heights for the current geometry bucket to prevent 3->2->3 oscillation. */
  readonly measuredCardHeights: Readonly<Record<string, number>>;
}

export const EMPTY_FLOATING_ARRIVAL_MEASUREMENT: FloatingArrivalMeasurement = {
  layout: null,
  listOverflows: false,
  measuredCardHeights: {},
};

/** Plain-text screen reader announcement for the latest arrival (contains no button labels). */
export function formatArrivalAnnouncement(
  arrival: AnotherMeArrival | undefined,
): string {
  if (!arrival) return "";
  return `${arrival.name}: ${arrival.text}`;
}

function isRectVisible(rect: DOMRect): boolean {
  return rect.width > 0 && rect.height > 0;
}

function horizontalOverlap(
  aLeft: number,
  aRight: number,
  bLeft: number,
  bRight: number,
): boolean {
  return Math.min(aRight, bRight) - Math.max(aLeft, bLeft) > 0;
}

function isInsideClosedPanelSidebar(element: Element): boolean {
  const sidebar = element.closest(".panel-sidebar");
  return Boolean(sidebar && sidebar.getAttribute("data-open") !== "true");
}

function measureSafeAreaInsets(
  doc: Document,
  win: Window | null,
): {
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
} {
  const zero = { bottom: 0, left: 0, right: 0, top: 0 };
  if (!win || !doc.body) return zero;
  const probe = doc.createElement("div");
  probe.dataset.arrivalSafeAreaProbe = "true";
  probe.style.cssText =
    "position:fixed;inset:0;visibility:hidden;pointer-events:none;" +
    "padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);";
  doc.body.appendChild(probe);
  try {
    const style = win.getComputedStyle(probe);
    const parse = (v: string) => {
      const n = Number.parseFloat(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    return {
      bottom: parse(style.paddingBottom),
      left: parse(style.paddingLeft),
      right: parse(style.paddingRight),
      top: parse(style.paddingTop),
    };
  } finally {
    probe.remove();
  }
}

function nodeAffectsLayoutObstacles(
  node: Node,
  container: HTMLElement,
): boolean {
  if (!(node instanceof Element)) return false;
  if (node.hasAttribute("data-arrival-safe-area-probe")) return false;
  if (node.parentElement === container) return true;
  if (
    node.matches(OBSERVED_OBSTACLES_SELECTOR) ||
    node.matches(PANEL_STATE_SELECTOR) ||
    node.matches(".app-room-surface")
  ) {
    return true;
  }
  return Boolean(
    node.querySelector(OBSERVED_OBSTACLES_SELECTOR) ||
    node.querySelector(PANEL_STATE_SELECTOR),
  );
}

function hasPrePageCardTopChrome(container: HTMLElement): boolean {
  const doc = container.ownerDocument;
  if (doc.documentElement.hasAttribute("data-desktop-shell")) return true;
  for (const child of Array.from(container.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.classList.contains("app-page-card")) break;
    if (
      child.hasAttribute("data-arrival-top-slot") ||
      child.dataset.testid === "another-me-arrived-banner" ||
      child.dataset.testid === "another-me-arrived-live-region"
    ) {
      continue;
    }
    const rect = child.getBoundingClientRect();
    if (isRectVisible(rect)) return true;
  }
  return false;
}

/**
 * Measures the live available space inside the `.app-work-surface` positioning
 * container so floating cards avoid actual titlebars, voice capsules, docked
 * right sidebars, maximized/full-width detail toolbars, scroll-to-latest
 * buttons, explicitly marked meeting carry bars, and multi-line composers.
 * Returns `null` when the container has no measured layout box (e.g. jsdom).
 */
export function computeFloatingArrivalLayout(
  container: HTMLElement,
  options?: { readonly wasInFlowSafeSlot?: boolean },
): FloatingArrivalLayout | null {
  const containerRect = container.getBoundingClientRect();
  if (containerRect.width <= 0 || containerRect.height <= 0) return null;

  const doc = container.ownerDocument;
  const win = doc.defaultView;
  const viewportWidth = win?.innerWidth ?? containerRect.width;
  const viewportHeight = win?.innerHeight ?? containerRect.height;
  const safeInsets = measureSafeAreaInsets(doc, win);
  const containerStyle = win?.getComputedStyle(container);
  const containerPadLeft = Math.max(
    0,
    Number.parseFloat(containerStyle?.paddingLeft ?? "0") || 0,
  );
  const containerPadRight = Math.max(
    0,
    Number.parseFloat(containerStyle?.paddingRight ?? "0") || 0,
  );
  const containerPadTop = Math.max(
    0,
    Number.parseFloat(containerStyle?.paddingTop ?? "0") || 0,
  );
  const containerPadBottom = Math.max(
    0,
    Number.parseFloat(containerStyle?.paddingBottom ?? "0") || 0,
  );
  const leftSafeInset = Math.max(
    containerPadLeft,
    Math.max(0, safeInsets.left - containerRect.left),
  );
  const rightSafeInset = Math.max(
    containerPadRight,
    Math.max(0, containerRect.right - (viewportWidth - safeInsets.right)),
  );
  const topSafeInset = Math.max(
    containerPadTop,
    Math.max(0, safeInsets.top - containerRect.top),
  );
  const bottomSafeInset = Math.max(
    containerPadBottom,
    Math.max(0, containerRect.bottom - (viewportHeight - safeInsets.bottom)),
  );
  const isNarrow =
    containerRect.width < NARROW_CONTAINER_BREAKPOINT_PX ||
    viewportWidth < NARROW_VIEWPORT_BREAKPOINT_PX;
  const coarsePointer =
    typeof win?.matchMedia === "function" &&
    win.matchMedia("(pointer: coarse)").matches;
  const touchSizedButtons =
    viewportWidth < TOUCH_BUTTON_VIEWPORT_BREAKPOINT_PX || coarsePointer;
  const edgePad = isNarrow ? 12 : 16;
  const verticalGap = isNarrow ? 8 : 12;

  // 1. Right obstacles first so we know the horizontal floating column before
  // evaluating top/bottom obstacles. Clamp against both left and right safe
  // area insets so cards and close buttons never cross into notch/safe zones.
  let rightInset = rightSafeInset;
  const roomSurface = container.querySelector<HTMLElement>(".app-room-surface");
  if (roomSurface) {
    const mainRect = roomSurface.getBoundingClientRect();
    if (
      isRectVisible(mainRect) &&
      mainRect.width >= MIN_DOCKED_LEFT_COLUMN_PX
    ) {
      const insetFromMain = containerRect.right - mainRect.right;
      if (insetFromMain > 1) {
        rightInset = Math.max(rightInset, insetFromMain);
      }
    }
  }

  for (const sidebar of container.querySelectorAll<HTMLElement>(
    RIGHT_SIDEBAR_SELECTOR,
  )) {
    const rect = sidebar.getBoundingClientRect();
    const leftSpace = rect.left - containerRect.left;
    if (isRectVisible(rect) && leftSpace >= MIN_DOCKED_LEFT_COLUMN_PX) {
      rightInset = Math.max(rightInset, containerRect.right - rect.left);
    }
  }

  const right = Math.ceil(rightInset + edgePad);
  const leftBound = Math.ceil(leftSafeInset + edgePad);
  const availableWidth = Math.max(
    0,
    Math.floor(containerRect.width - right - leftBound),
  );
  const desktopTargetWidth = Math.min(
    DESKTOP_FLOATING_WIDTH_PX,
    Math.max(
      MIN_DESKTOP_FLOATING_WIDTH_PX,
      Math.floor(availableWidth * DESKTOP_COLUMN_WIDTH_RATIO),
    ),
  );
  const width = isNarrow
    ? availableWidth
    : Math.min(availableWidth, desktopTargetWidth);

  const columnRight = containerRect.right - right;
  const columnLeft = columnRight - width;

  // 2. Top obstacles overlapping the floating column: external web topbar,
  // container top safe/padding inset, mobile non-room chrome, desktop frame bar,
  // room header, voice capsule, wrapped banner, and detail panel toolbars.
  let topInset = topSafeInset;
  const webTopbar = doc.querySelector<HTMLElement>(".app-web-topbar");
  if (webTopbar) {
    const barRect = webTopbar.getBoundingClientRect();
    const relBottom = barRect.bottom - containerRect.top;
    if (
      isRectVisible(barRect) &&
      relBottom > 0 &&
      relBottom < containerRect.height * 0.5 &&
      (width <= 0 ||
        horizontalOverlap(columnLeft, columnRight, barRect.left, barRect.right))
    ) {
      topInset = Math.max(topInset, relBottom);
    }
  }

  for (const child of Array.from(container.children)) {
    if (
      !(child instanceof HTMLElement) ||
      child.classList.contains("app-page-card") ||
      child.hasAttribute("data-arrival-top-slot") ||
      child.dataset.testid === "another-me-arrived-banner" ||
      child.dataset.testid === "another-me-arrived-live-region"
    ) {
      continue;
    }
    const rect = child.getBoundingClientRect();
    const relTop = rect.top - containerRect.top;
    const relBottom = rect.bottom - containerRect.top;
    if (
      isRectVisible(rect) &&
      relTop <= 4 &&
      relBottom > 0 &&
      relBottom < containerRect.height * 0.35 &&
      (width <= 0 ||
        horizontalOverlap(columnLeft, columnRight, rect.left, rect.right))
    ) {
      topInset = Math.max(topInset, relBottom);
    }
  }

  for (const obstacle of container.querySelectorAll<HTMLElement>(
    TOP_OBSTACLE_SELECTOR,
  )) {
    if (isInsideClosedPanelSidebar(obstacle)) continue;
    const rect = obstacle.getBoundingClientRect();
    const relTop = rect.top - containerRect.top;
    const relBottom = rect.bottom - containerRect.top;
    if (
      isRectVisible(rect) &&
      relTop < containerRect.height * 0.5 &&
      relBottom > 0 &&
      (width <= 0 ||
        horizontalOverlap(columnLeft, columnRight, rect.left, rect.right))
    ) {
      topInset = Math.max(topInset, relBottom);
    }
  }

  const top = Math.max(verticalGap, Math.ceil(topInset + verticalGap));

  // 3. Bottom obstacles overlapping the floating column: chat composer,
  // scroll-to-latest button, marked meeting carry bar, and bot-fm mini bar.
  // Never skip a bottom obstacle when `relTop <= top`; clamp unconditionally.
  let bottomLimit = containerRect.height - bottomSafeInset - edgePad;

  for (const obstacle of container.querySelectorAll<HTMLElement>(
    BOTTOM_OBSTACLE_SELECTOR,
  )) {
    if (obstacle.closest('[data-testid="another-me-arrived-banner"]')) continue;
    if (isInsideClosedPanelSidebar(obstacle)) continue;
    const rect = obstacle.getBoundingClientRect();
    if (!isRectVisible(rect)) continue;
    if (rect.bottom <= containerRect.top) continue;
    if (
      width > 0 &&
      !horizontalOverlap(columnLeft, columnRight, rect.left, rect.right)
    ) {
      continue;
    }
    const relTop = rect.top - containerRect.top;
    bottomLimit = Math.min(bottomLimit, relTop - COMPOSER_CLEARANCE_PX);
  }

  const rawAvailableHeight = Math.floor(bottomLimit - top);
  const minSingleCardHeight = touchSizedButtons
    ? MIN_SINGLE_CARD_HEIGHT_TOUCH_PX
    : MIN_SINGLE_CARD_HEIGHT_DESKTOP_PX;

  // F1 + F2: When vertical space between top chrome and bottom obstacles
  // cannot fit even the compact floating pill without overlapping one of them,
  // dock in an in-flow flex safe slot. While already docked, add back the
  // exact outer vertical footprint of the safe slot MINUS the live vertical
  // compression the safe slot imposed on the Room composer dock, so exit
  // hysteresis compares against the true uncompressed floating room at every
  // frame (including mid-transition) without oscillation.
  const activeSafeSlotEl = options?.wasInFlowSafeSlot
    ? container.querySelector<HTMLElement>(".another-me-arrived-safe-slot")
    : null;
  const activeSafeSlotFootprint = activeSafeSlotEl
    ? Math.min(72, measureSafeSlotVerticalFootprint(activeSafeSlotEl, win))
    : 0;
  const composerCompressionPx = options?.wasInFlowSafeSlot
    ? getComposerSafeSlotCompression(container)
    : 0;
  const effectiveAvailableHeight = options?.wasInFlowSafeSlot
    ? rawAvailableHeight + activeSafeSlotFootprint - composerCompressionPx
    : rawAvailableHeight;

  const flowThreshold = options?.wasInFlowSafeSlot
    ? COMPACT_ENTRY_HEIGHT_PX + FLOW_SAFE_SLOT_HYSTERESIS_PX
    : COMPACT_ENTRY_HEIGHT_PX;

  if (effectiveAvailableHeight < flowThreshold) {
    const flowSafeSlot: SafeSlotPlacement = hasPrePageCardTopChrome(container)
      ? "bottom"
      : "top";
    return {
      compact: true,
      flowSafeSlot,
      isNarrow,
      maxHeight: COMPACT_ENTRY_HEIGHT_PX,
      minimalEntry: true,
      right,
      top,
      touchSizedButtons,
      width,
    };
  }

  const floatingAvailableHeight = options?.wasInFlowSafeSlot
    ? effectiveAvailableHeight
    : rawAvailableHeight;

  if (floatingAvailableHeight < minSingleCardHeight) {
    return {
      compact: true,
      flowSafeSlot: null,
      isNarrow,
      maxHeight: floatingAvailableHeight,
      minimalEntry: true,
      right,
      top,
      touchSizedButtons,
      width,
    };
  }

  return {
    compact: floatingAvailableHeight < COMPACT_HEIGHT_THRESHOLD_PX,
    flowSafeSlot: null,
    isNarrow,
    maxHeight: floatingAvailableHeight,
    minimalEntry: false,
    right,
    top,
    touchSizedButtons,
    width,
  };
}

export function floatingArrivalLayoutsEqual(
  a: FloatingArrivalLayout | null,
  b: FloatingArrivalLayout | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.top === b.top &&
    a.right === b.right &&
    a.width === b.width &&
    a.maxHeight === b.maxHeight &&
    a.compact === b.compact &&
    a.flowSafeSlot === b.flowSafeSlot &&
    a.isNarrow === b.isNarrow &&
    a.minimalEntry === b.minimalEntry &&
    a.touchSizedButtons === b.touchSizedButtons
  );
}

function cardHeightsEqual(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function floatingArrivalMeasurementsEqual(
  a: FloatingArrivalMeasurement,
  b: FloatingArrivalMeasurement,
): boolean {
  return (
    floatingArrivalLayoutsEqual(a.layout, b.layout) &&
    a.listOverflows === b.listOverflows &&
    cardHeightsEqual(a.measuredCardHeights, b.measuredCardHeights)
  );
}

function fallbackCardHeightFor(layout: FloatingArrivalLayout): number {
  if (layout.touchSizedButtons) {
    return layout.compact ? 116 : 124;
  }
  return layout.compact ? 96 : 104;
}

function resolveCardHeight(
  messageId: string | undefined,
  layout: FloatingArrivalLayout,
  measuredCardHeights: Readonly<Record<string, number>>,
): number {
  const measured = messageId ? measuredCardHeights[messageId] : undefined;
  if (measured !== undefined && measured > 0) {
    return Math.ceil(measured);
  }
  return fallbackCardHeightFor(layout);
}

function sumCardHeights(
  items: readonly AnotherMeArrival[],
  layout: FloatingArrivalLayout,
  measuredCardHeights: Readonly<Record<string, number>>,
): number {
  if (items.length === 0) return 0;
  const gap = layout.compact ? 6 : 8;
  let total = 0;
  for (let index = 0; index < items.length; index += 1) {
    if (index > 0) total += gap;
    total += resolveCardHeight(
      items[index]?.messageId,
      layout,
      measuredCardHeights,
    );
  }
  return total;
}

/**
 * Returns `true` when the floating container cannot fit even one complete,
 * unclipped card (plus the overflow pill when multiple arrivals exist and do
 * not all fit together) and should render the compact operable entry.
 */
export function shouldUseCompactArrivalEntry(
  items: readonly AnotherMeArrival[],
  layout: FloatingArrivalLayout | null,
  measuredCardHeights: Readonly<Record<string, number>> = {},
): boolean {
  if (!layout || items.length === 0) return false;
  if (layout.flowSafeSlot !== null || layout.minimalEntry) return true;
  const totalHeight = sumCardHeights(items, layout, measuredCardHeights);
  if (totalHeight <= layout.maxHeight) return false;
  const minCardHeight = layout.touchSizedButtons
    ? MIN_SINGLE_CARD_HEIGHT_TOUCH_PX
    : MIN_SINGLE_CARD_HEIGHT_DESKTOP_PX;
  const measuredFirst = items[0]
    ? measuredCardHeights[items[0].messageId]
    : undefined;
  const firstCardHeight =
    measuredFirst !== undefined && measuredFirst > 0
      ? Math.ceil(measuredFirst)
      : minCardHeight;
  const requiredHeight =
    items.length > 1
      ? firstCardHeight + OVERFLOW_TOGGLE_RESERVE_PX
      : firstCardHeight;
  return layout.maxHeight < requiredHeight;
}

/**
 * Returns `true` when a compact entry has enough floating vertical room to
 * expand into the bounded scrollable card list without colliding with chrome.
 */
export function canExpandCompactArrivalEntry(
  layout: FloatingArrivalLayout | null,
): boolean {
  if (!layout || layout.flowSafeSlot !== null) return false;
  const minExpandHeight = layout.touchSizedButtons
    ? MIN_SINGLE_CARD_HEIGHT_TOUCH_PX
    : MIN_SINGLE_CARD_HEIGHT_DESKTOP_PX;
  return layout.maxHeight >= minExpandHeight;
}

/**
 * Returns how many complete, unclipped cards fit in the collapsed short-window
 * view using actual per-card measured heights (preventing `3 -> 2 -> 3`
 * oscillation on mixed card heights such as `78 / 78 / 97` at `278px`), or
 * `null` when all cards already fit without overflow.
 */
export function computeCollapsedVisibleCount(
  items: readonly AnotherMeArrival[],
  layout: FloatingArrivalLayout | null,
  measuredCardHeights: Readonly<Record<string, number>> = {},
): number | null {
  if (
    !layout ||
    layout.flowSafeSlot !== null ||
    layout.minimalEntry ||
    layout.maxHeight <= 0 ||
    items.length <= 1
  ) {
    return null;
  }
  const fullStackHeight = sumCardHeights(items, layout, measuredCardHeights);
  if (fullStackHeight <= layout.maxHeight) return null;

  const gap = layout.compact ? 6 : 8;
  const availableForCards = layout.maxHeight - OVERFLOW_TOGGLE_RESERVE_PX;
  let used = 0;
  let fitCount = 0;
  for (let index = 0; index < items.length - 1; index += 1) {
    const nextHeight = resolveCardHeight(
      items[index]?.messageId,
      layout,
      measuredCardHeights,
    );
    const added = fitCount === 0 ? nextHeight : gap + nextHeight;
    if (used + added > availableForCards) break;
    used += added;
    fitCount += 1;
  }
  return Math.max(1, Math.min(items.length - 1, fitCount));
}

function measureCardHeightsInDom(aside: HTMLElement): Record<string, number> {
  const heights: Record<string, number> = {};
  for (const card of aside.querySelectorAll<HTMLElement>(
    '[data-testid="another-me-arrived-card"]',
  )) {
    const id = card.dataset.messageId;
    if (!id) continue;
    const height = Math.ceil(card.getBoundingClientRect().height);
    if (height > 0) heights[id] = height;
  }
  return heights;
}

export interface ObserveFloatingArrivalLayoutOptions {
  readonly container: HTMLElement;
  readonly getActiveMessageIds: () => readonly string[];
  readonly getAside: () => HTMLElement | null;
  readonly getList: () => HTMLElement | null;
  readonly onMeasure: (measurement: FloatingArrivalMeasurement) => void;
}

export interface ObserveFloatingArrivalLayoutHandle {
  readonly disconnect: () => void;
  readonly scheduleMeasure: () => void;
  readonly syncList: (nextList: HTMLElement | null) => void;
}

/**
 * Subscribes to container/obstacle resizes, structural obstacle DOM changes,
 * panel state attributes (`data-open`, `data-maximized`), and viewport resizes
 * with a paired cleanup and explicit list observer bind/unbind across compact
 * entry <-> card list switches.
 */
export function observeFloatingArrivalLayout({
  container,
  getActiveMessageIds,
  getAside,
  getList,
  onMeasure,
}: ObserveFloatingArrivalLayoutOptions): ObserveFloatingArrivalLayoutHandle {
  const win = container.ownerDocument.defaultView ?? window;
  const visualViewport = win.visualViewport;
  let disposed = false;
  let rafId: number | null = null;
  let wasInFlowSafeSlot = false;
  let geometryBucket = "";
  let cachedCardHeights: Record<string, number> = {};
  let observedListTarget: HTMLElement | null = null;

  const observedResizeTargets = new Set<Element>();
  const resizeObserver =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(scheduleMeasure)
      : null;

  const observedPanelTargets = new Set<Element>();
  const panelStateObserver =
    typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          if (disposed) return;
          syncObservedTargets();
          scheduleMeasure();
        })
      : null;

  function syncListObserver(nextList: HTMLElement | null) {
    if (disposed) return;
    if (observedListTarget === nextList) return;
    if (observedListTarget && resizeObserver) {
      resizeObserver.unobserve(observedListTarget);
    }
    observedListTarget = nextList;
    if (observedListTarget && resizeObserver) {
      resizeObserver.observe(observedListTarget);
    }
  }

  function runMeasure() {
    if (disposed) return;
    const layout = computeFloatingArrivalLayout(container, {
      wasInFlowSafeSlot,
    });
    wasInFlowSafeSlot = Boolean(layout?.flowSafeSlot);

    const nextBucket = layout
      ? `${layout.width}:${layout.compact ? 1 : 0}:${layout.touchSizedButtons ? 1 : 0}`
      : "";
    if (nextBucket !== geometryBucket) {
      geometryBucket = nextBucket;
      cachedCardHeights = {};
    }

    const activeIds = new Set(getActiveMessageIds());
    const nextHeights: Record<string, number> = {};
    for (const [id, height] of Object.entries(cachedCardHeights)) {
      if (activeIds.has(id)) nextHeights[id] = height;
    }
    const liveAside = getAside();
    const domHeights = liveAside ? measureCardHeightsInDom(liveAside) : {};
    for (const [id, height] of Object.entries(domHeights)) {
      if (activeIds.has(id)) nextHeights[id] = height;
    }
    cachedCardHeights = nextHeights;

    const list = getList();
    syncListObserver(list);
    const listOverflows = Boolean(
      list &&
      layout &&
      layout.flowSafeSlot === null &&
      layout.maxHeight > 0 &&
      (list.scrollHeight > list.clientHeight + 1 ||
        list.scrollHeight > layout.maxHeight + 1),
    );
    onMeasure({
      layout,
      listOverflows,
      measuredCardHeights: nextHeights,
    });
  }

  function scheduleMeasure() {
    if (disposed || rafId !== null) return;
    rafId = win.requestAnimationFrame(() => {
      rafId = null;
      runMeasure();
    });
  }

  function syncObservedTargets() {
    if (disposed) return;
    if (resizeObserver) {
      const wanted = new Set<Element>([container]);
      const webTopbar =
        container.ownerDocument.querySelector(".app-web-topbar");
      if (webTopbar) wanted.add(webTopbar);
      const roomSurface = container.querySelector(".app-room-surface");
      if (roomSurface) wanted.add(roomSurface);
      for (const el of container.querySelectorAll(
        OBSERVED_OBSTACLES_SELECTOR,
      )) {
        wanted.add(el);
      }
      for (const el of observedResizeTargets) {
        if (!wanted.has(el)) {
          resizeObserver.unobserve(el);
          observedResizeTargets.delete(el);
        }
      }
      for (const el of wanted) {
        if (!observedResizeTargets.has(el)) {
          resizeObserver.observe(el);
          observedResizeTargets.add(el);
        }
      }
      syncListObserver(getList());
    }

    if (panelStateObserver) {
      const panels = Array.from(
        container.querySelectorAll(PANEL_STATE_SELECTOR),
      );
      const changed =
        panels.length !== observedPanelTargets.size ||
        panels.some((panel) => !observedPanelTargets.has(panel));
      if (changed) {
        panelStateObserver.disconnect();
        observedPanelTargets.clear();
        for (const panel of panels) {
          panelStateObserver.observe(panel, {
            attributeFilter: ["data-maximized", "data-open"],
            attributes: true,
          });
          observedPanelTargets.add(panel);
        }
      }
    }
  }

  syncObservedTargets();
  runMeasure();

  const structuralObserver =
    typeof MutationObserver !== "undefined"
      ? new MutationObserver((records) => {
          if (disposed) return;
          const liveAside = getAside();
          let affectsLayout = false;
          for (const record of records) {
            if (liveAside?.contains(record.target)) continue;
            if (
              record.target instanceof Element &&
              record.target.closest("[data-arrival-top-slot]")
            ) {
              continue;
            }
            for (const added of record.addedNodes) {
              if (
                added instanceof Element &&
                (added.getAttribute("data-testid") ===
                  "another-me-arrived-banner" ||
                  added.hasAttribute("data-arrival-top-slot"))
              ) {
                continue;
              }
              if (nodeAffectsLayoutObstacles(added, container)) {
                affectsLayout = true;
                break;
              }
            }
            if (affectsLayout) break;
            for (const removed of record.removedNodes) {
              if (
                removed instanceof Element &&
                (removed.getAttribute("data-testid") ===
                  "another-me-arrived-banner" ||
                  removed.hasAttribute("data-arrival-top-slot"))
              ) {
                continue;
              }
              if (nodeAffectsLayoutObstacles(removed, container)) {
                affectsLayout = true;
                break;
              }
            }
            if (affectsLayout) break;
          }
          if (!affectsLayout) return;
          syncObservedTargets();
          scheduleMeasure();
        })
      : null;

  if (structuralObserver) {
    structuralObserver.observe(container, {
      childList: true,
      subtree: true,
    });
  }

  win.addEventListener("resize", scheduleMeasure);
  if (visualViewport) {
    visualViewport.addEventListener("resize", scheduleMeasure);
  }

  return {
    disconnect() {
      disposed = true;
      if (rafId !== null) {
        win.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (resizeObserver) {
        if (observedListTarget) {
          resizeObserver.unobserve(observedListTarget);
          observedListTarget = null;
        }
        resizeObserver.disconnect();
        observedResizeTargets.clear();
      }
      if (panelStateObserver) {
        panelStateObserver.disconnect();
        observedPanelTargets.clear();
      }
      if (structuralObserver) {
        structuralObserver.disconnect();
      }
      win.removeEventListener("resize", scheduleMeasure);
      if (visualViewport) {
        visualViewport.removeEventListener("resize", scheduleMeasure);
      }
    },
    scheduleMeasure,
    syncList(nextList) {
      syncListObserver(nextList);
      if (nextList) scheduleMeasure();
    },
  };
}
