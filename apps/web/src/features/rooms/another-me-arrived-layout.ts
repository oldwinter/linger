import type { AnotherMeArrival } from "./another-me-arrived";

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

// Strictly scoped to chat composers, scroll-to-latest controls, and shell
// bottom bars — never matches arbitrary textareas on Settings or dialogs.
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
  '[data-testid="meeting-carry-bar"]',
].join(", ");

const OBSERVED_OBSTACLES_SELECTOR = `${TOP_OBSTACLE_SELECTOR}, ${RIGHT_SIDEBAR_SELECTOR}, ${BOTTOM_OBSTACLE_SELECTOR}`;

export interface FloatingArrivalLayout {
  readonly compact: boolean;
  readonly isNarrow: boolean;
  readonly maxHeight: number;
  /** True when extreme vertical tightness cannot fit a full card and switches to a compact operable entry. */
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
  readonly measuredCardHeight: number;
}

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

function isMeetingCarryBarElement(element: Element): boolean {
  return (
    element.tagName === "SECTION" && element.querySelector("audio") !== null
  );
}

function collectBottomFlowBars(
  container: HTMLElement,
  win: Window | null,
): HTMLElement[] {
  const children = Array.from(container.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement,
  );
  const pageCardIndex = children.findIndex((child) =>
    child.classList.contains("app-page-card"),
  );
  const bars: HTMLElement[] = [];
  if (pageCardIndex !== -1) {
    for (let index = pageCardIndex + 1; index < children.length; index += 1) {
      const child = children[index]!;
      if (child.dataset.testid === "another-me-arrived-banner") continue;
      if (child.dataset.testid === "another-me-arrived-live-region") continue;
      const pos = win?.getComputedStyle(child).position;
      if (pos === "fixed" || pos === "absolute") continue;
      bars.push(child);
    }
  }
  for (const section of container.querySelectorAll<HTMLElement>("section")) {
    if (isMeetingCarryBarElement(section) && !bars.includes(section)) {
      bars.push(section);
    }
  }
  return bars;
}

function nodeAffectsLayoutObstacles(
  node: Node,
  container: HTMLElement,
): boolean {
  if (!(node instanceof Element)) return false;
  if (node.parentElement === container) return true;
  if (
    node.matches(OBSERVED_OBSTACLES_SELECTOR) ||
    node.matches(PANEL_STATE_SELECTOR) ||
    node.matches(".app-room-surface") ||
    isMeetingCarryBarElement(node)
  ) {
    return true;
  }
  return Boolean(
    node.querySelector(OBSERVED_OBSTACLES_SELECTOR) ||
    node.querySelector(PANEL_STATE_SELECTOR) ||
    node.querySelector("section audio"),
  );
}

/**
 * Measures the live available space inside the `.app-work-surface` positioning
 * container so floating cards avoid actual titlebars, voice capsules, docked
 * right sidebars, maximized/full-width detail toolbars, scroll-to-latest
 * buttons, meeting carry bars, and multi-line composers.
 * Returns `null` when the container has no measured layout box (e.g. jsdom).
 */
export function computeFloatingArrivalLayout(
  container: HTMLElement,
): FloatingArrivalLayout | null {
  const containerRect = container.getBoundingClientRect();
  if (containerRect.width <= 0 || containerRect.height <= 0) return null;

  const doc = container.ownerDocument;
  const win = doc.defaultView;
  const viewportWidth = win?.innerWidth ?? containerRect.width;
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
  // evaluating top/bottom obstacles. Maximized and narrow full-width panels do
  // not reserve a right column; their top toolbars are cleared in step 2.
  let rightInset = 0;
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
  const availableWidth = Math.max(
    0,
    Math.floor(containerRect.width - right - edgePad),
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
  // mobile non-room chrome, desktop frame bar, room header, voice capsule,
  // wrapped banner, and maximized / narrow full-width detail panel toolbars.
  let topInset = 0;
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
  // scroll-to-latest button, meeting carry bar, and bottom mini bars.
  // Never skip a bottom obstacle when `relTop <= top`; clamp unconditionally so
  // extreme short windows drop to the compact operable entry above the input.
  let bottomLimit = containerRect.height - edgePad;
  let tightestBottomObstacleTop = Number.POSITIVE_INFINITY;

  const bottomCandidates = new Set<HTMLElement>(
    container.querySelectorAll<HTMLElement>(BOTTOM_OBSTACLE_SELECTOR),
  );
  for (const bar of collectBottomFlowBars(container, win)) {
    bottomCandidates.add(bar);
  }

  for (const obstacle of bottomCandidates) {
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
    tightestBottomObstacleTop = Math.min(tightestBottomObstacleTop, relTop);
    bottomLimit = Math.min(bottomLimit, relTop - COMPOSER_CLEARANCE_PX);
  }

  const rawAvailableHeight = Math.floor(bottomLimit - top);
  const minSingleCardHeight = touchSizedButtons
    ? MIN_SINGLE_CARD_HEIGHT_TOUCH_PX
    : MIN_SINGLE_CARD_HEIGHT_DESKTOP_PX;

  if (rawAvailableHeight < minSingleCardHeight) {
    // Extreme short vertical space: never let maxHeight hit 0 (which hides the
    // notice) and never cover the composer. Render a compact operable entry in
    // the safest vertical slot above the tightest bottom obstacle.
    let resolvedTop = top;
    let resolvedMaxHeight = Math.max(
      COMPACT_ENTRY_HEIGHT_PX,
      rawAvailableHeight,
    );
    if (Number.isFinite(tightestBottomObstacleTop)) {
      const maxTopWithClearance = Math.floor(
        tightestBottomObstacleTop -
          COMPOSER_CLEARANCE_PX -
          COMPACT_ENTRY_HEIGHT_PX,
      );
      if (top <= maxTopWithClearance) {
        resolvedTop = top;
        resolvedMaxHeight = Math.max(
          COMPACT_ENTRY_HEIGHT_PX,
          Math.floor(bottomLimit - resolvedTop),
        );
      } else if (tightestBottomObstacleTop >= COMPACT_ENTRY_HEIGHT_PX + 8) {
        resolvedTop = Math.max(
          4,
          Math.floor(tightestBottomObstacleTop - COMPACT_ENTRY_HEIGHT_PX - 6),
        );
        resolvedMaxHeight = Math.max(
          COMPACT_ENTRY_HEIGHT_PX,
          Math.floor(tightestBottomObstacleTop - resolvedTop - 4),
        );
      } else {
        resolvedTop = 4;
        resolvedMaxHeight = COMPACT_ENTRY_HEIGHT_PX;
      }
    }
    return {
      compact: true,
      isNarrow,
      maxHeight: resolvedMaxHeight,
      minimalEntry: true,
      right,
      top: resolvedTop,
      touchSizedButtons,
      width,
    };
  }

  return {
    compact: rawAvailableHeight < COMPACT_HEIGHT_THRESHOLD_PX,
    isNarrow,
    maxHeight: rawAvailableHeight,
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
    a.isNarrow === b.isNarrow &&
    a.minimalEntry === b.minimalEntry &&
    a.touchSizedButtons === b.touchSizedButtons
  );
}

export function floatingArrivalMeasurementsEqual(
  a: FloatingArrivalMeasurement,
  b: FloatingArrivalMeasurement,
): boolean {
  return (
    floatingArrivalLayoutsEqual(a.layout, b.layout) &&
    a.listOverflows === b.listOverflows &&
    a.measuredCardHeight === b.measuredCardHeight
  );
}

/**
 * Returns `true` when the floating container cannot fit even one complete,
 * unclipped card (plus the overflow pill when multiple arrivals exist) and
 * must render the compact operable entry instead of clipping text.
 */
export function shouldUseCompactArrivalEntry(
  itemCount: number,
  layout: FloatingArrivalLayout | null,
  measuredCardHeight = 0,
): boolean {
  if (!layout) return false;
  if (layout.minimalEntry) return true;
  const minCardHeight = layout.touchSizedButtons
    ? MIN_SINGLE_CARD_HEIGHT_TOUCH_PX
    : MIN_SINGLE_CARD_HEIGHT_DESKTOP_PX;
  const requiredCardHeight =
    measuredCardHeight > 0
      ? Math.max(minCardHeight, Math.ceil(measuredCardHeight))
      : minCardHeight;
  const requiredHeight =
    itemCount > 1
      ? requiredCardHeight + OVERFLOW_TOGGLE_RESERVE_PX
      : requiredCardHeight;
  return layout.maxHeight < requiredHeight;
}

/**
 * Returns how many complete, unclipped cards fit in the collapsed short-window
 * view, or `null` when all cards already fit without overflow (or when the
 * layout is already in compact-entry mode).
 */
export function computeCollapsedVisibleCount(
  itemCount: number,
  layout: FloatingArrivalLayout | null,
  measuredCardHeight = 0,
): number | null {
  if (
    !layout ||
    layout.minimalEntry ||
    layout.maxHeight <= 0 ||
    itemCount <= 1
  ) {
    return null;
  }
  const fallbackCardHeight = layout.touchSizedButtons
    ? layout.compact
      ? 116
      : 124
    : layout.compact
      ? 96
      : 104;
  const cardHeight =
    measuredCardHeight > 0
      ? Math.max(Math.ceil(measuredCardHeight), 72)
      : fallbackCardHeight;
  const gap = layout.compact ? 6 : 8;
  const fullStackHeight = itemCount * cardHeight + (itemCount - 1) * gap;
  if (fullStackHeight <= layout.maxHeight) return null;
  const availableForCards = layout.maxHeight - OVERFLOW_TOGGLE_RESERVE_PX;
  const fitCount = Math.floor((availableForCards + gap) / (cardHeight + gap));
  return Math.max(1, Math.min(itemCount - 1, fitCount));
}

function measureRenderedCardHeight(aside: HTMLElement): number {
  let maxHeight = 0;
  for (const card of aside.querySelectorAll<HTMLElement>(
    '[data-testid="another-me-arrived-card"]',
  )) {
    const height = Math.ceil(card.getBoundingClientRect().height);
    if (height > maxHeight) maxHeight = height;
  }
  return maxHeight;
}

export interface ObserveFloatingArrivalLayoutOptions {
  readonly aside: HTMLElement;
  readonly container: HTMLElement;
  readonly getList: () => HTMLElement | null;
  readonly onMeasure: (measurement: FloatingArrivalMeasurement) => void;
}

/**
 * Subscribes to container/obstacle resizes, structural obstacle DOM changes,
 * panel state attributes (`data-open`, `data-maximized`), and viewport resizes
 * with a single paired cleanup function. Avoids high-frequency full-subtree
 * `class`/`style` mutation observation during streaming or typing.
 */
export function observeFloatingArrivalLayout({
  aside,
  container,
  getList,
  onMeasure,
}: ObserveFloatingArrivalLayoutOptions): () => void {
  const win = container.ownerDocument.defaultView ?? window;
  const visualViewport = win.visualViewport;
  let disposed = false;
  let rafId: number | null = null;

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

  function runMeasure() {
    if (disposed) return;
    const layout = computeFloatingArrivalLayout(container);
    const measuredCardHeight = measureRenderedCardHeight(aside);
    const list = getList();
    if (list && resizeObserver && !observedResizeTargets.has(list)) {
      resizeObserver.observe(list);
      observedResizeTargets.add(list);
    }
    const listOverflows = Boolean(
      list &&
      layout &&
      !layout.minimalEntry &&
      layout.maxHeight > 0 &&
      (list.scrollHeight > list.clientHeight + 1 ||
        list.scrollHeight > layout.maxHeight + 1),
    );
    onMeasure({
      layout,
      listOverflows,
      measuredCardHeight,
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
      const list = getList();
      if (list) wanted.add(list);
      for (const el of container.querySelectorAll(
        OBSERVED_OBSTACLES_SELECTOR,
      )) {
        wanted.add(el);
      }
      for (const bar of collectBottomFlowBars(container, win)) {
        wanted.add(bar);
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
          let affectsLayout = false;
          for (const record of records) {
            if (aside.contains(record.target)) continue;
            for (const added of record.addedNodes) {
              if (nodeAffectsLayoutObstacles(added, container)) {
                affectsLayout = true;
                break;
              }
            }
            if (affectsLayout) break;
            for (const removed of record.removedNodes) {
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

  return () => {
    disposed = true;
    if (rafId !== null) {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (resizeObserver) {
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
  };
}
