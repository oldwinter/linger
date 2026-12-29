import { Cancel01Icon } from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { arrivalNotificationPositionMessages as posMessages } from "@/features/settings/arrival-notification-position.messages";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import type { AnotherMeArrival } from "./another-me-arrived";
import {
  DEFAULT_ARRIVAL_NOTIFICATION_POSITION,
  type ArrivalNotificationPosition,
} from "./arrival-notification-position";
import { ActorAvatar } from "./members/actor-avatar";
import { roomListMessages as m } from "./room-list.messages";

const NARROW_CONTAINER_BREAKPOINT_PX = 460;
const NARROW_VIEWPORT_BREAKPOINT_PX = 640;
const DESKTOP_FLOATING_WIDTH_PX = 328;
const COMPACT_HEIGHT_THRESHOLD_PX = 250;
const MIN_DOCKED_LEFT_COLUMN_PX = 240;
const COMPOSER_CLEARANCE_PX = 10;
const OVERFLOW_TOGGLE_RESERVE_PX = 36;

const TOP_OBSTACLE_SELECTOR = [
  ".room-header",
  ".desktop-frame-bar",
  '[data-testid="voice-call-shell-capsule"]',
  '[data-testid="wrapped-gift-banner"]',
  '[data-testid="side-chat-strip"]',
  ".side-chat-strip",
].join(", ");

const RIGHT_SIDEBAR_SELECTOR = [
  '.panel-sidebar[data-open="true"]:not([data-maximized])',
  ".room-profile-panel",
  '[data-testid="btw-side-cabin"]',
].join(", ");

const BOTTOM_OBSTACLE_SELECTOR = [
  ".room-composer-dock",
  ".app-room-surface textarea",
  ".app-page-card textarea",
  '[data-testid="bot-fm-mini-bar"]',
  '[data-testid="meeting-carry-bar"]',
].join(", ");

export interface FloatingArrivalLayout {
  readonly compact: boolean;
  readonly isNarrow: boolean;
  readonly maxHeight: number;
  readonly right: number;
  readonly top: number;
  readonly width: number;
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

/**
 * Measures the live available space inside the `.app-work-surface` positioning
 * container so floating cards avoid the actual titlebar, voice capsule, docked
 * right sidebars, and multi-line composer without overlapping interactive UI.
 * Returns `null` when the container has no measured layout box (e.g. jsdom).
 */
export function computeFloatingArrivalLayout(
  container: HTMLElement,
): FloatingArrivalLayout | null {
  const containerRect = container.getBoundingClientRect();
  if (containerRect.width <= 0 || containerRect.height <= 0) return null;

  const viewportWidth =
    container.ownerDocument.defaultView?.innerWidth ?? containerRect.width;
  const isNarrow =
    containerRect.width < NARROW_CONTAINER_BREAKPOINT_PX ||
    viewportWidth < NARROW_VIEWPORT_BREAKPOINT_PX;
  const edgePad = isNarrow ? 12 : 16;
  const verticalGap = isNarrow ? 8 : 12;

  // 1. Top obstacles: external web topbar (if overlapping container top), mobile
  // non-room bar, desktop frame bar, room header, voice capsule, wrapped banner.
  let topInset = 0;
  const doc = container.ownerDocument;
  const webTopbar = doc.querySelector<HTMLElement>(".app-web-topbar");
  if (webTopbar) {
    const barRect = webTopbar.getBoundingClientRect();
    const relBottom = barRect.bottom - containerRect.top;
    if (
      isRectVisible(barRect) &&
      relBottom > 0 &&
      relBottom < containerRect.height * 0.5
    ) {
      topInset = Math.max(topInset, relBottom);
    }
  }

  // Direct non-page top chrome bars (e.g., mobile navigation header on non-Room routes).
  for (const child of Array.from(container.children)) {
    if (
      !(child instanceof HTMLElement) ||
      child.classList.contains("app-page-card") ||
      child.dataset.testid === "another-me-arrived-banner"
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
      relBottom < containerRect.height * 0.35
    ) {
      topInset = Math.max(topInset, relBottom);
    }
  }

  for (const obstacle of container.querySelectorAll<HTMLElement>(
    TOP_OBSTACLE_SELECTOR,
  )) {
    const rect = obstacle.getBoundingClientRect();
    const relTop = rect.top - containerRect.top;
    const relBottom = rect.bottom - containerRect.top;
    if (
      isRectVisible(rect) &&
      relTop < containerRect.height * 0.5 &&
      relBottom > 0
    ) {
      topInset = Math.max(topInset, relBottom);
    }
  }

  const top = Math.max(verticalGap, Math.ceil(topInset + verticalGap));

  // 2. Right obstacles: embedded right sidebar (.panel-sidebar), profile panel,
  // or docked BTW cabin shrink `.app-room-surface` horizontally.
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
  const width = isNarrow
    ? availableWidth
    : Math.min(DESKTOP_FLOATING_WIDTH_PX, availableWidth);

  // 3. Bottom obstacles: multi-line composer dock, textarea, and bottom mini bars
  // that horizontally overlap the floating notification column.
  const columnRight = containerRect.right - right;
  const columnLeft = columnRight - width;
  let bottomLimit = containerRect.height - edgePad;

  for (const obstacle of container.querySelectorAll<HTMLElement>(
    BOTTOM_OBSTACLE_SELECTOR,
  )) {
    if (obstacle.closest('[data-testid="another-me-arrived-banner"]')) continue;
    const rect = obstacle.getBoundingClientRect();
    if (!isRectVisible(rect)) continue;
    if (
      width > 0 &&
      !horizontalOverlap(columnLeft, columnRight, rect.left, rect.right)
    ) {
      continue;
    }
    const relTop = rect.top - containerRect.top;
    if (relTop > top) {
      bottomLimit = Math.min(bottomLimit, relTop - COMPOSER_CLEARANCE_PX);
    }
  }

  const maxHeight = Math.max(0, Math.floor(bottomLimit - top));
  return {
    compact: maxHeight > 0 && maxHeight < COMPACT_HEIGHT_THRESHOLD_PX,
    isNarrow,
    maxHeight,
    right,
    top,
    width,
  };
}

function layoutsEqual(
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
    a.isNarrow === b.isNarrow
  );
}

/**
 * Returns how many complete, unclipped cards fit in the collapsed short-window
 * view, or `null` when all cards already fit without overflow.
 */
export function computeCollapsedVisibleCount(
  itemCount: number,
  layout: FloatingArrivalLayout | null,
): number | null {
  if (!layout || layout.maxHeight <= 0 || itemCount <= 1) return null;
  const cardHeight = layout.isNarrow ? 112 : layout.compact ? 96 : 100;
  const gap = layout.compact ? 6 : 8;
  const fullStackHeight = itemCount * cardHeight + (itemCount - 1) * gap;
  if (fullStackHeight <= layout.maxHeight) return null;
  const availableForCards = layout.maxHeight - OVERFLOW_TOGGLE_RESERVE_PX;
  const fitCount = Math.floor((availableForCards + gap) / (cardHeight + gap));
  return Math.max(1, Math.min(itemCount - 1, fitCount));
}

interface PendingFocusRestore {
  readonly dismissedId: string | null;
  readonly fallback: HTMLElement | null;
  readonly neighborId: string | null;
  readonly preferAction: "dismiss" | "open";
}

function findCardElement(
  aside: HTMLElement,
  messageId: string,
): HTMLElement | null {
  for (const card of aside.querySelectorAll<HTMLElement>(
    '[data-testid="another-me-arrived-card"]',
  )) {
    if (card.dataset.messageId === messageId) return card;
  }
  return null;
}

function focusCardAction(
  card: HTMLElement,
  preferAction: "dismiss" | "open",
): boolean {
  const preferred =
    preferAction === "dismiss"
      ? card.querySelector<HTMLElement>("button[data-voice-close]")
      : card.querySelector<HTMLElement>("button[data-arrival-open]");
  const target = preferred ?? card.querySelector<HTMLElement>("button");
  if (!target) return false;
  target.focus();
  return true;
}

export interface AnotherMeArrivedBannerProps {
  /** Single arrival convenience prop for backwards compatibility. */
  readonly arrival?: AnotherMeArrival;
  /** Active arrivals ordered newest first. */
  readonly arrivals?: readonly AnotherMeArrival[];
  /**
   * Renders an internal button-free persistent polite live region when `true`
   * (default). Shells that already host a permanently mounted live region pass
   * `false` to prevent duplicate announcements.
   */
  readonly announceLive?: boolean;
  readonly onDismiss: (messageId?: string) => void;
  readonly onDismissAll?: () => void;
  readonly onOpen: (arrival: AnotherMeArrival) => void;
  readonly position?: ArrivalNotificationPosition;
}

/** Another Me's new words, sitting where the person prefers in the window. */
export function AnotherMeArrivedBanner({
  announceLive = true,
  arrival,
  arrivals,
  onDismiss,
  onDismissAll,
  onOpen,
  position = DEFAULT_ARRIVAL_NOTIFICATION_POSITION,
}: AnotherMeArrivedBannerProps) {
  const t = useT();
  const items = useMemo<readonly AnotherMeArrival[]>(
    () => arrivals ?? (arrival ? [arrival] : []),
    [arrival, arrivals],
  );
  const asideRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const pendingFocusRestoreRef = useRef<PendingFocusRestore | null>(null);
  const [floatingLayout, setFloatingLayout] =
    useState<FloatingArrivalLayout | null>(null);
  const [constrained, setConstrained] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const collapsedVisibleCount = useMemo(
    () =>
      position === "top-right"
        ? computeCollapsedVisibleCount(items.length, floatingLayout)
        : null,
    [floatingLayout, items.length, position],
  );
  const hasOverflowToggle = collapsedVisibleCount !== null;
  const visibleItems = useMemo(
    () =>
      hasOverflowToggle && !expanded
        ? items.slice(0, collapsedVisibleCount)
        : items,
    [collapsedVisibleCount, expanded, hasOverflowToggle, items],
  );
  const hiddenCount = items.length - visibleItems.length;

  const measureFloating = useCallback(() => {
    const aside = asideRef.current;
    const container = aside?.parentElement;
    if (!aside || !container || position !== "top-right") {
      setFloatingLayout(null);
      setConstrained(false);
      return;
    }
    const next = computeFloatingArrivalLayout(container);
    setFloatingLayout((prev) => (layoutsEqual(prev, next) ? prev : next));
    const list = listRef.current;
    if (list && next && next.maxHeight > 0) {
      const overflow =
        list.scrollHeight > list.clientHeight + 1 ||
        list.scrollHeight > next.maxHeight + 1;
      setConstrained(overflow);
    } else {
      setConstrained(false);
    }
  }, [position]);

  useLayoutEffect(() => {
    if (position !== "top-right" || items.length === 0) {
      setFloatingLayout(null);
      setConstrained(false);
      return;
    }
    const aside = asideRef.current;
    const container = aside?.parentElement;
    if (!aside || !container) return;

    measureFloating();

    let rafId: number | null = null;
    const scheduleMeasure = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        measureFloating();
      });
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(scheduleMeasure)
        : null;

    const observed = new Set<Element>();
    const syncObservedTargets = () => {
      if (!resizeObserver) return;
      const wanted = new Set<Element>([container]);
      const webTopbar =
        container.ownerDocument.querySelector(".app-web-topbar");
      if (webTopbar) wanted.add(webTopbar);
      const roomSurface = container.querySelector(".app-room-surface");
      if (roomSurface) wanted.add(roomSurface);
      if (listRef.current) wanted.add(listRef.current);
      for (const el of container.querySelectorAll(
        `${TOP_OBSTACLE_SELECTOR}, ${RIGHT_SIDEBAR_SELECTOR}, ${BOTTOM_OBSTACLE_SELECTOR}`,
      )) {
        wanted.add(el);
      }
      for (const el of observed) {
        if (!wanted.has(el)) {
          resizeObserver.unobserve(el);
          observed.delete(el);
        }
      }
      for (const el of wanted) {
        if (!observed.has(el)) {
          resizeObserver.observe(el);
          observed.add(el);
        }
      }
    };

    syncObservedTargets();

    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((records) => {
            // Ignore mutations confined strictly inside the floating stack.
            const relevant = records.some(
              (record) => !aside.contains(record.target),
            );
            if (!relevant) return;
            syncObservedTargets();
            scheduleMeasure();
          })
        : null;

    mutationObserver?.observe(container, {
      attributeFilter: ["class", "data-maximized", "data-open", "style"],
      attributes: true,
      childList: true,
      subtree: true,
    });

    window.addEventListener("resize", scheduleMeasure);
    window.visualViewport?.addEventListener("resize", scheduleMeasure);

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
      window.visualViewport?.removeEventListener("resize", scheduleMeasure);
    };
  }, [items.length, measureFloating, position]);

  // Re-evaluate overflow once layout styles commit to DOM.
  useLayoutEffect(() => {
    if (position !== "top-right" || items.length === 0) return;
    if (collapsedVisibleCount === null && expanded) {
      setExpanded(false);
    }
    const list = listRef.current;
    if (!list || !floatingLayout || floatingLayout.maxHeight <= 0) {
      setConstrained(false);
      return;
    }
    setConstrained(
      collapsedVisibleCount !== null ||
        list.scrollHeight > list.clientHeight + 1 ||
        list.scrollHeight > floatingLayout.maxHeight + 1,
    );
  }, [collapsedVisibleCount, expanded, floatingLayout, items, position]);

  // Restore focus to a surviving neighbor card or the previously focused
  // outside element after Escape or keyboard dismiss.
  useLayoutEffect(() => {
    const pending = pendingFocusRestoreRef.current;
    if (!pending) return;
    if (
      pending.dismissedId &&
      items.some((entry) => entry.messageId === pending.dismissedId)
    ) {
      return;
    }
    pendingFocusRestoreRef.current = null;
    if (pending.neighborId && position === "top-right" && asideRef.current) {
      const neighborCard = findCardElement(
        asideRef.current,
        pending.neighborId,
      );
      if (neighborCard && focusCardAction(neighborCard, pending.preferAction)) {
        return;
      }
    }
    if (pending.fallback?.isConnected) {
      pending.fallback.focus();
    }
  }, [items, position]);

  // If the entire banner unmounts upon dismissing the last card (e.g. inside
  // RoomShell), still restore focus to the saved outside element.
  useEffect(() => {
    return () => {
      const pending = pendingFocusRestoreRef.current;
      if (!pending) return;
      pendingFocusRestoreRef.current = null;
      if (pending.fallback?.isConnected) {
        pending.fallback.focus();
      }
    };
  }, []);

  const handleFocusCapture = (event: FocusEvent<HTMLElement>) => {
    const from = event.relatedTarget;
    if (
      from instanceof HTMLElement &&
      asideRef.current &&
      !asideRef.current.contains(from)
    ) {
      previousFocusRef.current = from;
    }
  };

  const scheduleFocusRestore = (
    dismissedId: string | null,
    preferAction: "dismiss" | "open",
  ) => {
    let neighborId: string | null = null;
    if (position === "top-right" && dismissedId) {
      const idx = items.findIndex((entry) => entry.messageId === dismissedId);
      if (idx !== -1) {
        neighborId =
          items[idx + 1]?.messageId ?? items[idx - 1]?.messageId ?? null;
      }
    }
    pendingFocusRestoreRef.current = {
      dismissedId,
      fallback: previousFocusRef.current,
      neighborId,
      preferAction,
    };
  };

  const liveRegion = announceLive ? (
    <div
      aria-atomic="true"
      aria-live="polite"
      className="sr-only"
      data-testid="another-me-arrived-live-region"
      role="status"
    >
      {formatArrivalAnnouncement(items[0])}
    </div>
  ) : null;

  if (items.length === 0) return liveRegion;

  if (position === "bottom") {
    const latest = items[0]!;
    const dismissBottom = (
      restoreFocus: boolean,
      preferAction: "dismiss" | "open",
    ) => {
      if (restoreFocus) {
        scheduleFocusRestore(null, preferAction);
      }
      if (onDismissAll) onDismissAll();
      else onDismiss(latest.messageId);
    };
    const handleBottomEscape =
      (preferAction: "dismiss" | "open") =>
      (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          dismissBottom(true, preferAction);
        }
      };
    const handleBottomDismissClick = (event: MouseEvent<HTMLButtonElement>) => {
      dismissBottom(event.detail === 0, "dismiss");
    };
    return (
      <>
        {liveRegion}
        <aside
          aria-label={t(m.anotherMeArrived)}
          className="flex min-w-0 shrink-0 items-center gap-3 border-t border-app-border bg-app-surface px-3 py-2"
          data-notification-position="bottom"
          data-testid="another-me-arrived-banner"
          onFocusCapture={handleFocusCapture}
          ref={asideRef}
        >
          <ActorAvatar
            actorId={latest.actorId}
            kind="agent"
            name={latest.name}
            size="sm"
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground">
              {latest.name}
            </p>
            <p className="line-clamp-3 text-sm wrap-anywhere text-muted-foreground">
              {latest.text}
            </p>
          </div>
          <Button
            data-arrival-open=""
            onClick={() => onOpen(latest)}
            onKeyDown={handleBottomEscape("open")}
            size="compact"
            type="button"
          >
            {t(commonMessages.open)}
          </Button>
          <button
            aria-label={t(m.dismiss)}
            className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            data-voice-close
            onClick={handleBottomDismissClick}
            onKeyDown={handleBottomEscape("dismiss")}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </button>
        </aside>
      </>
    );
  }

  const floatingStyle: CSSProperties | undefined = floatingLayout
    ? {
        left: "auto",
        maxHeight: `${floatingLayout.maxHeight}px`,
        right: `${floatingLayout.right}px`,
        top: `${floatingLayout.top}px`,
        width: `${floatingLayout.width}px`,
      }
    : undefined;

  return (
    <>
      {liveRegion}
      <aside
        aria-label={t(m.anotherMeArrived)}
        className="another-me-arrived-floating pointer-events-none absolute z-[47] flex flex-col items-end gap-1.5"
        data-compact={floatingLayout?.compact ? "true" : undefined}
        data-constrained={constrained ? "true" : undefined}
        data-desktop-no-drag=""
        data-notification-position="top-right"
        data-testid="another-me-arrived-banner"
        onFocusCapture={handleFocusCapture}
        ref={asideRef}
        style={floatingStyle}
      >
        <div
          className="another-me-arrived-list workspace-scrollbar pointer-events-auto flex min-h-0 w-full flex-col gap-2 overflow-y-auto overscroll-contain"
          data-testid="another-me-arrived-list"
          ref={listRef}
        >
          {visibleItems.map((item) => {
            const handleCardEscape =
              (preferAction: "dismiss" | "open") =>
              (event: KeyboardEvent<HTMLButtonElement>) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  scheduleFocusRestore(item.messageId, preferAction);
                  onDismiss(item.messageId);
                }
              };
            const handleCardDismissClick = (
              event: MouseEvent<HTMLButtonElement>,
            ) => {
              if (event.detail === 0) {
                scheduleFocusRestore(item.messageId, "dismiss");
              }
              onDismiss(item.messageId);
            };
            return (
              <div
                key={item.messageId}
                className="another-me-arrived-card pointer-events-auto flex w-full shrink-0 items-start gap-2.5 rounded-xl border border-border/90 bg-popover p-3 text-foreground shadow-lg"
                data-desktop-no-drag=""
                data-message-id={item.messageId}
                data-testid="another-me-arrived-card"
              >
                <div className="mt-0.5 shrink-0">
                  <ActorAvatar
                    actorId={item.actorId}
                    kind="agent"
                    name={item.name}
                    size="sm"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="min-w-0 flex-1 truncate text-sm font-medium leading-5 text-foreground">
                      {item.name}
                    </p>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        data-arrival-open=""
                        onClick={() => onOpen(item)}
                        onKeyDown={handleCardEscape("open")}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        {t(commonMessages.open)}
                      </Button>
                      <button
                        aria-label={t(m.dismiss)}
                        className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                        data-voice-close
                        onClick={handleCardDismissClick}
                        onKeyDown={handleCardEscape("dismiss")}
                        type="button"
                      >
                        <Icon icon={Cancel01Icon} size={14} />
                      </button>
                    </div>
                  </div>
                  <p className="mt-1 line-clamp-2 text-xs leading-relaxed wrap-anywhere text-muted-foreground">
                    {item.text}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
        {hasOverflowToggle ? (
          <button
            aria-expanded={expanded}
            className="pointer-events-auto inline-flex h-7 shrink-0 items-center rounded-full border border-border/90 bg-popover px-3 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            data-desktop-no-drag=""
            data-testid="another-me-arrived-overflow-toggle"
            onClick={() => setExpanded((prev) => !prev)}
            type="button"
          >
            {expanded
              ? t(posMessages.collapseArrivals)
              : t(posMessages.moreArrivals, { count: hiddenCount })}
          </button>
        ) : null}
      </aside>
    </>
  );
}
