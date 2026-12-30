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
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { arrivalNotificationPositionMessages as posMessages } from "@/features/settings/arrival-notification-position.messages";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  useArrivalLiveAnnouncement,
  type AnotherMeArrival,
} from "./another-me-arrived";
import { isFocusLostToBody, tryFocusElement } from "./another-me-arrived-focus";
import {
  canExpandCompactArrivalEntry,
  computeCollapsedVisibleCount,
  EMPTY_FLOATING_ARRIVAL_MEASUREMENT,
  floatingArrivalMeasurementsEqual,
  observeFloatingArrivalLayout,
  restoreArrivalFocus,
  shouldUseCompactArrivalEntry,
  type FloatingArrivalMeasurement,
  type ObserveFloatingArrivalLayoutHandle,
} from "./another-me-arrived-layout";
import {
  DEFAULT_ARRIVAL_NOTIFICATION_POSITION,
  type ArrivalNotificationPosition,
} from "./arrival-notification-position";
import { ActorAvatar } from "./members/actor-avatar";
import { roomListMessages as m } from "./room-list.messages";

interface PendingFocusRestore {
  readonly dismissedId: string | null;
  readonly fallback: HTMLElement | null;
  readonly neighborId: string | null;
  readonly preferAction: "dismiss" | "open";
  readonly preferOutsideFirst?: boolean;
}

function BottomArrivalContent({
  compact,
  dismissesAll,
  item,
  onDismiss,
  onOpen,
  totalCount,
}: {
  readonly compact: boolean;
  readonly dismissesAll: boolean;
  readonly item: AnotherMeArrival;
  readonly onDismiss: (
    restoreFocus: boolean,
    preferAction: "dismiss" | "open",
  ) => void;
  readonly onOpen: (arrival: AnotherMeArrival) => void;
  readonly totalCount: number;
}) {
  const t = useT();
  const dismissLabel = dismissesAll
    ? t(posMessages.dismissAllArrivals, { count: totalCount })
    : t(m.dismiss);
  const countLabel =
    totalCount > 1 ? t(posMessages.totalArrivals, { count: totalCount }) : null;

  const handleEscape =
    (preferAction: "dismiss" | "open") =>
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onDismiss(true, preferAction);
      }
    };
  const handleDismissClick = (event: MouseEvent<HTMLButtonElement>) => {
    onDismiss(event.detail === 0, "dismiss");
  };

  return (
    <>
      <ActorAvatar
        actorId={item.actorId}
        kind="agent"
        name={item.name}
        size="sm"
      />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-foreground">
          {item.name}
          {countLabel ? (
            <span className="ml-1.5 text-xs font-normal text-muted-foreground">
              {`· ${countLabel}`}
            </span>
          ) : null}
        </p>
        <p
          className={`${compact ? "line-clamp-2" : "line-clamp-3"} text-sm wrap-anywhere text-muted-foreground`}
        >
          {item.text}
        </p>
      </div>
      <Button
        data-arrival-open=""
        onClick={() => onOpen(item)}
        onKeyDown={handleEscape("open")}
        size="compact"
        type="button"
      >
        {t(commonMessages.open)}
      </Button>
      <button
        aria-label={dismissLabel}
        className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        data-voice-close
        onClick={handleDismissClick}
        onKeyDown={handleEscape("dismiss")}
        title={dismissLabel}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={14} />
      </button>
    </>
  );
}

function CompactArrivalEntry({
  canExpand,
  item,
  onDismiss,
  onDismissAll,
  onExpand,
  onOpen,
  onOverflowToggleKeyDown,
  onScheduleFocusRestore,
  toggleRef,
  totalCount,
}: {
  readonly canExpand: boolean;
  readonly item: AnotherMeArrival;
  readonly onDismiss: (messageId: string) => void;
  readonly onDismissAll?: () => void;
  readonly onExpand: () => void;
  readonly onOpen: (arrival: AnotherMeArrival) => void;
  readonly onOverflowToggleKeyDown: (
    event: KeyboardEvent<HTMLButtonElement>,
  ) => void;
  readonly onScheduleFocusRestore: (
    dismissedId: string | null,
    preferAction: "dismiss" | "open",
  ) => void;
  readonly toggleRef?: RefObject<HTMLButtonElement | null>;
  readonly totalCount: number;
}) {
  const t = useT();
  const dismissesAll = totalCount > 1 && Boolean(onDismissAll);
  const dismissLabel = dismissesAll
    ? t(posMessages.dismissAllArrivals, { count: totalCount })
    : t(m.dismiss);
  const countLabel =
    totalCount > 1
      ? t(posMessages.totalArrivals, { count: totalCount })
      : t(posMessages.totalArrivalsOne);

  const triggerDismiss = (
    restoreFocus: boolean,
    preferAction: "dismiss" | "open",
  ) => {
    if (restoreFocus) {
      onScheduleFocusRestore(
        dismissesAll ? null : item.messageId,
        preferAction,
      );
    }
    if (dismissesAll && onDismissAll) {
      onDismissAll();
    } else {
      onDismiss(item.messageId);
    }
  };

  const handleEscape =
    (preferAction: "dismiss" | "open") =>
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        triggerDismiss(true, preferAction);
      }
    };

  const handleDismissClick = (event: MouseEvent<HTMLButtonElement>) => {
    triggerDismiss(event.detail === 0, "dismiss");
  };

  return (
    <div
      className="another-me-arrived-card town-dropdown-enter pointer-events-auto flex h-9 max-w-full shrink-0 items-center gap-2 rounded-full border border-border/90 bg-popover px-2.5 text-foreground shadow-md"
      data-compact-entry="true"
      data-desktop-no-drag=""
      data-dismiss-scope={dismissesAll ? "all" : "single"}
      data-message-id={item.messageId}
      data-testid="another-me-arrived-compact-entry"
    >
      <ActorAvatar
        actorId={item.actorId}
        kind="agent"
        name={item.name}
        size="xs"
      />
      <p className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
        {item.name}
        {` · ${countLabel}`}
      </p>
      {canExpand ? (
        <button
          aria-expanded="false"
          className="inline-flex h-6 shrink-0 items-center rounded-full border border-border/80 bg-transparent px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          data-testid="another-me-arrived-overflow-toggle"
          onClick={onExpand}
          onKeyDown={onOverflowToggleKeyDown}
          ref={toggleRef}
          type="button"
        >
          {t(posMessages.expandArrivals)}
        </button>
      ) : null}
      <button
        className="inline-flex h-6 shrink-0 items-center rounded-full border border-border bg-transparent px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        data-arrival-open=""
        onClick={() => onOpen(item)}
        onKeyDown={handleEscape("open")}
        type="button"
      >
        {t(commonMessages.open)}
      </button>
      <button
        aria-label={dismissLabel}
        className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        data-voice-close
        onClick={handleDismissClick}
        onKeyDown={handleEscape("dismiss")}
        title={dismissLabel}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={12} />
      </button>
    </div>
  );
}

function FloatingArrivalCard({
  compact,
  item,
  onDismiss,
  onOpen,
  onScheduleFocusRestore,
}: {
  readonly compact: boolean;
  readonly item: AnotherMeArrival;
  readonly onDismiss: (messageId: string) => void;
  readonly onOpen: (arrival: AnotherMeArrival) => void;
  readonly onScheduleFocusRestore: (
    dismissedId: string,
    preferAction: "dismiss" | "open",
  ) => void;
}) {
  const t = useT();
  const handleCardEscape =
    (preferAction: "dismiss" | "open") =>
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onScheduleFocusRestore(item.messageId, preferAction);
        onDismiss(item.messageId);
      }
    };
  const handleCardDismissClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail === 0) {
      onScheduleFocusRestore(item.messageId, "dismiss");
    }
    onDismiss(item.messageId);
  };

  return (
    <div
      className={`another-me-arrived-card town-dropdown-enter pointer-events-auto flex w-full shrink-0 items-start gap-2.5 rounded-xl border border-border/90 bg-popover ${compact ? "px-3 py-2.5" : "p-3"} text-foreground shadow-md`}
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
  const liveAnnouncement = useArrivalLiveAnnouncement(
    announceLive ? items : [],
  );
  const asideRef = useRef<HTMLElement | null>(null);
  const containerRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const overflowToggleRef = useRef<HTMLButtonElement | null>(null);
  const pendingToggleFocusRef = useRef(false);
  const observerHandleRef = useRef<ObserveFloatingArrivalLayoutHandle | null>(
    null,
  );
  const activeMessageIdsRef = useRef<readonly string[]>([]);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const hadFocusInsideRef = useRef(false);
  const focusedMessageIdRef = useRef<string | null>(null);
  const focusedActionRef = useRef<"dismiss" | "open">("open");
  const pendingFocusRestoreRef = useRef<PendingFocusRestore | null>(null);
  const [measurement, setMeasurement] = useState<FloatingArrivalMeasurement>(
    EMPTY_FLOATING_ARRIVAL_MEASUREMENT,
  );
  const [topSlotEl, setTopSlotEl] = useState<HTMLElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [shortBottomViewport, setShortBottomViewport] = useState(false);

  useLayoutEffect(() => {
    if (position !== "bottom" || items.length === 0) {
      setShortBottomViewport(false);
      return undefined;
    }
    const win =
      asideRef.current?.ownerDocument?.defaultView ??
      (typeof window !== "undefined" ? window : null);
    if (!win) return undefined;
    const query =
      typeof win.matchMedia === "function"
        ? win.matchMedia("(max-height: 360px)")
        : null;
    const syncShortViewport = () => {
      const matched =
        query && typeof query.matches === "boolean" && query.matches;
      const smallInnerHeight = win.innerHeight > 0 && win.innerHeight <= 360;
      setShortBottomViewport(matched || smallInnerHeight);
    };
    syncShortViewport();
    if (query && typeof query.addEventListener === "function") {
      query.addEventListener("change", syncShortViewport);
      return () => {
        query.removeEventListener("change", syncShortViewport);
      };
    }
    win.addEventListener("resize", syncShortViewport);
    return () => {
      win.removeEventListener("resize", syncShortViewport);
    };
  }, [items.length, position]);

  useLayoutEffect(() => {
    activeMessageIdsRef.current = items.map((entry) => entry.messageId);
    observerHandleRef.current?.scheduleMeasure();
  }, [items]);

  const floatingActive = position === "top-right" && items.length > 0;
  const floatingLayout = floatingActive ? measurement.layout : null;
  const flowSafeSlot = floatingLayout?.flowSafeSlot ?? null;
  const wantsCompactEntry =
    floatingActive &&
    shouldUseCompactArrivalEntry(
      items,
      floatingLayout,
      measurement.measuredCardHeights,
    );
  const canExpandCompact =
    wantsCompactEntry && canExpandCompactArrivalEntry(floatingLayout);
  const collapsedVisibleCount = useMemo(
    () =>
      floatingActive && !wantsCompactEntry
        ? computeCollapsedVisibleCount(
            items,
            floatingLayout,
            measurement.measuredCardHeights,
          )
        : null,
    [
      floatingActive,
      floatingLayout,
      items,
      measurement.measuredCardHeights,
      wantsCompactEntry,
    ],
  );

  // When a floating compact entry has vertical room to expand (`canExpandCompact`),
  // user expansion renders the bounded scrollable card list with a "Show fewer"
  // toggle back to the compact pill.
  const showCompactEntry =
    wantsCompactEntry && (!canExpandCompact || !expanded);
  const hasListToggle =
    !showCompactEntry && (canExpandCompact || collapsedVisibleCount !== null);
  const isExpanded = hasListToggle && expanded;
  const constrained = Boolean(
    showCompactEntry || hasListToggle || measurement.listOverflows,
  );
  const isScrollable = Boolean(
    floatingLayout &&
    !showCompactEntry &&
    (isExpanded || measurement.listOverflows),
  );
  const visibleItems = useMemo(() => {
    if (showCompactEntry) return items.slice(0, 1);
    if (!isExpanded && collapsedVisibleCount !== null) {
      return items.slice(0, collapsedVisibleCount);
    }
    return items;
  }, [collapsedVisibleCount, isExpanded, items, showCompactEntry]);
  const hiddenCount = items.length - visibleItems.length;

  const setListElement = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node;
    observerHandleRef.current?.syncList(node);
  }, []);

  const handleMeasure = useCallback((next: FloatingArrivalMeasurement) => {
    setMeasurement((prev) =>
      floatingArrivalMeasurementsEqual(prev, next) ? prev : next,
    );
  }, []);

  useLayoutEffect(() => {
    const aside = asideRef.current;
    const container =
      aside?.closest<HTMLElement>(".app-work-surface") ??
      aside?.parentElement ??
      null;
    if (container) {
      containerRef.current = container;
      const slot = container.querySelector<HTMLElement>(
        ":scope > [data-arrival-top-slot]",
      );
      setTopSlotEl(slot);
    }
    if (!floatingActive || !aside || !container) {
      observerHandleRef.current = null;
      setMeasurement(EMPTY_FLOATING_ARRIVAL_MEASUREMENT);
      return undefined;
    }
    const handle = observeFloatingArrivalLayout({
      container,
      getActiveMessageIds: () => activeMessageIdsRef.current,
      getAside: () => asideRef.current,
      getList: () => listRef.current,
      onMeasure: handleMeasure,
    });
    observerHandleRef.current = handle;
    return () => {
      handle.disconnect();
      if (observerHandleRef.current === handle) {
        observerHandleRef.current = null;
      }
    };
  }, [floatingActive, handleMeasure]);

  const runUnifiedFocusRestore = useCallback(
    (request: {
      readonly aside: HTMLElement | null;
      readonly fallback: HTMLElement | null;
      readonly neighborId: string | null;
      readonly preferAction: "dismiss" | "open";
      readonly preferOutsideFirst?: boolean;
    }) => {
      if (request.preferOutsideFirst) {
        const restoredOutside = restoreArrivalFocus({
          aside: null,
          container: containerRef.current,
          fallback: request.fallback,
          neighborId: null,
          preferAction: request.preferAction,
        });
        if (restoredOutside) {
          hadFocusInsideRef.current = false;
          return true;
        }
      }
      const restored = restoreArrivalFocus({
        aside: request.aside,
        container: containerRef.current,
        fallback: request.fallback,
        neighborId: request.neighborId,
        preferAction: request.preferAction,
      });
      const active =
        containerRef.current?.ownerDocument?.activeElement ??
        (typeof document !== "undefined" ? document.activeElement : null);
      hadFocusInsideRef.current = Boolean(
        request.aside &&
        active instanceof Node &&
        request.aside.contains(active),
      );
      return restored;
    },
    [],
  );

  // Unified commit-time focus handoff across:
  // 1) Explicit Escape / keyboard dismiss,
  // 2) Expand <-> Show fewer toggle transitions (with fallback if toggle unmounts),
  // 3) Reflow / portal / compact-list / position switches or item clearance that
  //    drop focus onto document.body while focus was inside the banner.
  useLayoutEffect(() => {
    const liveAside = position === "top-right" ? asideRef.current : null;
    const pending = pendingFocusRestoreRef.current;
    if (pending) {
      if (
        pending.dismissedId &&
        items.some((entry) => entry.messageId === pending.dismissedId)
      ) {
        return;
      }
      pendingFocusRestoreRef.current = null;
      pendingToggleFocusRef.current = false;
      runUnifiedFocusRestore({
        aside: pending.preferOutsideFirst ? asideRef.current : liveAside,
        fallback: pending.fallback,
        neighborId: pending.neighborId,
        preferAction: pending.preferAction,
        preferOutsideFirst: pending.preferOutsideFirst,
      });
      return;
    }

    if (pendingToggleFocusRef.current) {
      pendingToggleFocusRef.current = false;
      if (tryFocusElement(overflowToggleRef.current)) {
        hadFocusInsideRef.current = true;
        return;
      }
      runUnifiedFocusRestore({
        aside: asideRef.current,
        fallback: previousFocusRef.current,
        neighborId: focusedMessageIdRef.current,
        preferAction: "open",
      });
      return;
    }

    if (!hadFocusInsideRef.current) return;
    const doc =
      asideRef.current?.ownerDocument ??
      containerRef.current?.ownerDocument ??
      (typeof document !== "undefined" ? document : null);
    if (!isFocusLostToBody(doc)) {
      const active = doc?.activeElement;
      if (
        asideRef.current &&
        active instanceof Node &&
        !asideRef.current.contains(active)
      ) {
        hadFocusInsideRef.current = false;
      }
      return;
    }

    runUnifiedFocusRestore({
      aside: items.length > 0 ? asideRef.current : null,
      fallback: previousFocusRef.current,
      neighborId: focusedMessageIdRef.current,
      preferAction: focusedActionRef.current,
    });
  }, [
    collapsedVisibleCount,
    expanded,
    flowSafeSlot,
    hasListToggle,
    items,
    position,
    runUnifiedFocusRestore,
    showCompactEntry,
    topSlotEl,
  ]);

  // If the entire banner unmounts while a keyboard dismiss was pending or while
  // focus was inside the banner and fell to document.body, restore cleanly.
  useEffect(() => {
    return () => {
      const pending = pendingFocusRestoreRef.current;
      if (pending) {
        pendingFocusRestoreRef.current = null;
        pendingToggleFocusRef.current = false;
        hadFocusInsideRef.current = false;
        restoreArrivalFocus({
          aside: null,
          container: containerRef.current,
          fallback: pending.fallback,
          neighborId: null,
          preferAction: pending.preferAction,
        });
        return;
      }
      if (!hadFocusInsideRef.current) return;
      hadFocusInsideRef.current = false;
      const doc =
        containerRef.current?.ownerDocument ??
        (typeof document !== "undefined" ? document : null);
      if (!isFocusLostToBody(doc)) return;
      restoreArrivalFocus({
        aside: null,
        container: containerRef.current,
        fallback: previousFocusRef.current,
        neighborId: null,
        preferAction: focusedActionRef.current,
      });
    };
  }, []);

  const handleFocusCapture = (event: FocusEvent<HTMLElement>) => {
    hadFocusInsideRef.current = true;
    const target = event.target;
    if (target instanceof HTMLElement) {
      const card = target.closest<HTMLElement>("[data-message-id]");
      focusedMessageIdRef.current = card?.dataset.messageId ?? null;
      focusedActionRef.current = target.hasAttribute("data-voice-close")
        ? "dismiss"
        : "open";
    }
    const from = event.relatedTarget;
    const doc = asideRef.current?.ownerDocument;
    if (
      from instanceof HTMLElement &&
      from !== doc?.body &&
      from !== doc?.documentElement &&
      asideRef.current &&
      !asideRef.current.contains(from)
    ) {
      previousFocusRef.current = from;
    }
  };

  const handleBlurCapture = (event: FocusEvent<HTMLElement>) => {
    const nextTarget = event.relatedTarget;
    if (
      nextTarget instanceof Node &&
      asideRef.current &&
      asideRef.current.contains(nextTarget)
    ) {
      return;
    }
    // Clear internal focus tracking when the blurred control is still mounted
    // (e.g. user intentionally clicked blank space, blurred to document.body,
    // or moved focus outside). Removal-induced detachment skips connected blur
    // and keeps `hadFocusInsideRef` true so commit/unmount rescue runs cleanly.
    if (event.target instanceof Node && event.target.isConnected) {
      hadFocusInsideRef.current = false;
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

  const handleToggleExpanded = () => {
    pendingToggleFocusRef.current = true;
    setExpanded((prev) => !prev);
  };

  const handleOverflowToggleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
  ) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (isExpanded) {
      pendingFocusRestoreRef.current = {
        dismissedId: null,
        fallback: previousFocusRef.current,
        neighborId: null,
        preferAction: "open",
        preferOutsideFirst: true,
      };
      setExpanded(false);
      return;
    }
    runUnifiedFocusRestore({
      aside: asideRef.current,
      fallback: previousFocusRef.current,
      neighborId: null,
      preferAction: "open",
      preferOutsideFirst: true,
    });
  };

  const liveRegion = announceLive ? (
    <div
      aria-atomic="true"
      aria-live="polite"
      className="sr-only"
      data-testid="another-me-arrived-live-region"
    >
      {liveAnnouncement}
    </div>
  ) : null;

  if (items.length === 0) return liveRegion;

  if (position === "bottom") {
    const latest = items[0]!;
    const dismissesAll = items.length > 1 && Boolean(onDismissAll);
    return (
      <>
        {liveRegion}
        <aside
          aria-label={t(m.anotherMeArrived)}
          className={`flex min-w-0 shrink-0 items-center gap-3 border-t border-app-border bg-app-surface px-3 ${shortBottomViewport ? "py-1.5" : "py-2"}`}
          data-dismiss-scope={dismissesAll ? "all" : "single"}
          data-notification-position="bottom"
          data-testid="another-me-arrived-banner"
          onBlurCapture={handleBlurCapture}
          onFocusCapture={handleFocusCapture}
          ref={asideRef}
        >
          <BottomArrivalContent
            compact={shortBottomViewport}
            dismissesAll={dismissesAll}
            item={latest}
            onDismiss={(restoreFocus, preferAction) => {
              if (restoreFocus) {
                scheduleFocusRestore(null, preferAction);
              }
              if (onDismissAll) onDismissAll();
              else onDismiss(latest.messageId);
            }}
            onOpen={onOpen}
            totalCount={items.length}
          />
        </aside>
      </>
    );
  }

  // F2 + P3: Dedicated document-flow safe slot for extreme short space. When
  // `[data-arrival-top-slot]` is available in RoomShell, portal the top slot
  // before `.app-page-card` so DOM and Tab order match visual order without
  // overwriting the user's `top-right` preference.
  if (flowSafeSlot !== null) {
    const useTopPortal = flowSafeSlot === "top" && topSlotEl !== null;
    const slotClassName =
      flowSafeSlot === "top"
        ? `another-me-arrived-safe-slot ${useTopPortal ? "" : "order-first "}relative z-[47] flex min-w-0 shrink-0 items-center justify-end border-b border-border/60 bg-app-surface px-2.5 py-1`
        : "another-me-arrived-safe-slot relative z-[47] flex min-w-0 shrink-0 items-center justify-end border-t border-border/60 bg-app-surface px-2.5 py-1";
    const safeSlotAside = (
      <aside
        aria-label={t(m.anotherMeArrived)}
        className={slotClassName}
        data-compact="true"
        data-compact-entry="true"
        data-constrained="true"
        data-desktop-no-drag=""
        data-notification-position="top-right"
        data-safe-slot={flowSafeSlot}
        data-testid="another-me-arrived-banner"
        onBlurCapture={handleBlurCapture}
        onFocusCapture={handleFocusCapture}
        ref={asideRef}
      >
        <CompactArrivalEntry
          canExpand={false}
          item={items[0]!}
          onDismiss={onDismiss}
          onDismissAll={onDismissAll}
          onExpand={handleToggleExpanded}
          onOpen={onOpen}
          onOverflowToggleKeyDown={handleOverflowToggleKeyDown}
          onScheduleFocusRestore={scheduleFocusRestore}
          toggleRef={overflowToggleRef}
          totalCount={items.length}
        />
      </aside>
    );
    return (
      <>
        {liveRegion}
        {useTopPortal ? createPortal(safeSlotAside, topSlotEl) : safeSlotAside}
      </>
    );
  }

  const floatingStyle: CSSProperties = floatingLayout
    ? {
        left: "auto",
        maxHeight: `${floatingLayout.maxHeight}px`,
        right: `${floatingLayout.right}px`,
        top: `${floatingLayout.top}px`,
        width: showCompactEntry ? undefined : `${floatingLayout.width}px`,
        maxWidth: showCompactEntry ? `${floatingLayout.width}px` : undefined,
      }
    : {
        left: "auto",
        maxHeight: "calc(100% - var(--app-header-height, 56px) - 24px)",
        maxWidth: "calc(100% - 2rem)",
        right: "calc(env(safe-area-inset-right, 0px) + 16px)",
        top: "calc(env(safe-area-inset-top, 0px) + var(--app-header-height, 56px) + 8px)",
        width: "min(20.5rem, calc(100% - 2rem))",
      };

  const scrollableListStyle: CSSProperties | undefined = isScrollable
    ? {
        marginInline: "-10px",
        marginTop: "-4px",
        width: "calc(100% + 20px)",
      }
    : undefined;

  return (
    <>
      {liveRegion}
      <aside
        aria-label={t(m.anotherMeArrived)}
        className="another-me-arrived-floating pointer-events-none absolute z-[47] flex flex-col items-end gap-1.5"
        data-compact={floatingLayout?.compact ? "true" : undefined}
        data-compact-entry={showCompactEntry ? "true" : undefined}
        data-constrained={constrained ? "true" : undefined}
        data-desktop-no-drag=""
        data-notification-position="top-right"
        data-testid="another-me-arrived-banner"
        onBlurCapture={handleBlurCapture}
        onFocusCapture={handleFocusCapture}
        ref={asideRef}
        style={floatingStyle}
      >
        {showCompactEntry ? (
          <CompactArrivalEntry
            canExpand={canExpandCompact}
            item={items[0]!}
            onDismiss={onDismiss}
            onDismissAll={onDismissAll}
            onExpand={handleToggleExpanded}
            onOpen={onOpen}
            onOverflowToggleKeyDown={handleOverflowToggleKeyDown}
            onScheduleFocusRestore={scheduleFocusRestore}
            toggleRef={overflowToggleRef}
            totalCount={items.length}
          />
        ) : (
          <>
            <div
              className={`another-me-arrived-list pointer-events-auto flex min-h-0 flex-col ${
                floatingLayout?.compact ? "gap-1.5" : "gap-2"
              } ${
                isScrollable
                  ? "workspace-scrollbar overflow-y-auto overscroll-contain px-2.5 pt-1 pb-2.5"
                  : "w-full overflow-visible"
              }`}
              data-scrollable={isScrollable ? "true" : undefined}
              data-testid="another-me-arrived-list"
              ref={setListElement}
              style={scrollableListStyle}
            >
              {visibleItems.map((item) => (
                <FloatingArrivalCard
                  compact={Boolean(floatingLayout?.compact)}
                  key={item.messageId}
                  item={item}
                  onDismiss={onDismiss}
                  onOpen={onOpen}
                  onScheduleFocusRestore={scheduleFocusRestore}
                />
              ))}
            </div>
            {hasListToggle ? (
              <button
                aria-expanded={isExpanded}
                className="pointer-events-auto inline-flex h-7 shrink-0 items-center rounded-full border border-border/90 bg-popover px-3 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                data-desktop-no-drag=""
                data-testid="another-me-arrived-overflow-toggle"
                onClick={handleToggleExpanded}
                onKeyDown={handleOverflowToggleKeyDown}
                ref={overflowToggleRef}
                type="button"
              >
                {isExpanded
                  ? t(posMessages.collapseArrivals)
                  : t(posMessages.moreArrivals, { count: hiddenCount })}
              </button>
            ) : null}
          </>
        )}
      </aside>
    </>
  );
}
