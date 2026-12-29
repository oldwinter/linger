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

import {
  useArrivalLiveAnnouncement,
  type AnotherMeArrival,
} from "./another-me-arrived";
import {
  computeCollapsedVisibleCount,
  floatingArrivalMeasurementsEqual,
  observeFloatingArrivalLayout,
  shouldUseCompactArrivalEntry,
  type FloatingArrivalMeasurement,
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
}

const EMPTY_MEASUREMENT: FloatingArrivalMeasurement = {
  layout: null,
  listOverflows: false,
  measuredCardHeight: 0,
};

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

function BottomArrivalContent({
  item,
  onDismiss,
  onOpen,
}: {
  readonly item: AnotherMeArrival;
  readonly onDismiss: (
    restoreFocus: boolean,
    preferAction: "dismiss" | "open",
  ) => void;
  readonly onOpen: (arrival: AnotherMeArrival) => void;
}) {
  const t = useT();
  const handleEscape =
    (preferAction: "dismiss" | "open") =>
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "Escape") {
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
        </p>
        <p className="line-clamp-3 text-sm wrap-anywhere text-muted-foreground">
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
        aria-label={t(m.dismiss)}
        className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        data-voice-close
        onClick={handleDismissClick}
        onKeyDown={handleEscape("dismiss")}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={14} />
      </button>
    </>
  );
}

function CompactArrivalEntry({
  extraCount,
  item,
  onDismiss,
  onOpen,
  onScheduleFocusRestore,
}: {
  readonly extraCount: number;
  readonly item: AnotherMeArrival;
  readonly onDismiss: (messageId: string) => void;
  readonly onOpen: (arrival: AnotherMeArrival) => void;
  readonly onScheduleFocusRestore: (
    dismissedId: string,
    preferAction: "dismiss" | "open",
  ) => void;
}) {
  const t = useT();
  const handleEscape =
    (preferAction: "dismiss" | "open") =>
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onScheduleFocusRestore(item.messageId, preferAction);
        onDismiss(item.messageId);
      }
    };
  const handleDismissClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail === 0) {
      onScheduleFocusRestore(item.messageId, "dismiss");
    }
    onDismiss(item.messageId);
  };

  return (
    <div
      className="another-me-arrived-card pointer-events-auto flex h-9 max-w-full shrink-0 items-center gap-2 rounded-full border border-border/90 bg-popover px-2.5 text-foreground shadow-md"
      data-compact-entry="true"
      data-desktop-no-drag=""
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
        {extraCount > 0
          ? ` · ${t(posMessages.moreArrivals, { count: extraCount })}`
          : ""}
      </p>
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
        aria-label={t(m.dismiss)}
        className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        data-voice-close
        onClick={handleDismissClick}
        onKeyDown={handleEscape("dismiss")}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={12} />
      </button>
    </div>
  );
}

function FloatingArrivalCard({
  item,
  onDismiss,
  onOpen,
  onScheduleFocusRestore,
}: {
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
      className="another-me-arrived-card pointer-events-auto flex w-full shrink-0 items-start gap-2.5 rounded-xl border border-border/90 bg-popover p-3 text-foreground shadow-md"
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
  const listRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const pendingFocusRestoreRef = useRef<PendingFocusRestore | null>(null);
  const [measurement, setMeasurement] =
    useState<FloatingArrivalMeasurement>(EMPTY_MEASUREMENT);
  const [expanded, setExpanded] = useState(false);

  const floatingActive = position === "top-right" && items.length > 0;
  const floatingLayout = floatingActive ? measurement.layout : null;
  const minimalEntry =
    floatingActive &&
    shouldUseCompactArrivalEntry(
      items.length,
      floatingLayout,
      measurement.measuredCardHeight,
    );
  const collapsedVisibleCount = useMemo(
    () =>
      floatingActive
        ? computeCollapsedVisibleCount(
            items.length,
            floatingLayout,
            measurement.measuredCardHeight,
          )
        : null,
    [
      floatingActive,
      floatingLayout,
      items.length,
      measurement.measuredCardHeight,
    ],
  );
  const hasOverflowToggle = !minimalEntry && collapsedVisibleCount !== null;
  const isExpanded = hasOverflowToggle && expanded;
  const constrained = Boolean(
    minimalEntry || hasOverflowToggle || measurement.listOverflows,
  );
  const isScrollable = Boolean(
    floatingLayout &&
    !minimalEntry &&
    (isExpanded || measurement.listOverflows),
  );
  const visibleItems = useMemo(
    () =>
      hasOverflowToggle && !isExpanded
        ? items.slice(0, collapsedVisibleCount)
        : items,
    [collapsedVisibleCount, hasOverflowToggle, isExpanded, items],
  );
  const hiddenCount = items.length - visibleItems.length;

  const handleMeasure = useCallback((next: FloatingArrivalMeasurement) => {
    setMeasurement((prev) =>
      floatingArrivalMeasurementsEqual(prev, next) ? prev : next,
    );
  }, []);

  useLayoutEffect(() => {
    if (!floatingActive) {
      setMeasurement(EMPTY_MEASUREMENT);
      return undefined;
    }
    const aside = asideRef.current;
    const container = aside?.parentElement;
    if (!aside || !container) return undefined;
    return observeFloatingArrivalLayout({
      aside,
      container,
      getList: () => listRef.current,
      onMeasure: handleMeasure,
    });
  }, [floatingActive, handleMeasure]);

  // Restore focus to a surviving neighbor card (or compact entry) or the
  // previously focused outside element after Escape or keyboard dismiss.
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
      const neighborCard =
        findCardElement(asideRef.current, pending.neighborId) ??
        asideRef.current.querySelector<HTMLElement>(
          '[data-testid="another-me-arrived-compact-entry"]',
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

  const handleOverflowToggleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
  ) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    if (isExpanded) {
      setExpanded(false);
    }
    const fallback = previousFocusRef.current;
    if (fallback?.isConnected) {
      fallback.focus();
      return;
    }
    const firstCard = asideRef.current?.querySelector<HTMLElement>(
      '[data-testid="another-me-arrived-card"]',
    );
    if (firstCard && focusCardAction(firstCard, "open")) {
      return;
    }
    event.currentTarget.blur();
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
          <BottomArrivalContent
            item={latest}
            onDismiss={(restoreFocus, preferAction) => {
              if (restoreFocus) {
                scheduleFocusRestore(null, preferAction);
              }
              if (onDismissAll) onDismissAll();
              else onDismiss(latest.messageId);
            }}
            onOpen={onOpen}
          />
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
        width: minimalEntry ? undefined : `${floatingLayout.width}px`,
        maxWidth: minimalEntry ? `${floatingLayout.width}px` : undefined,
      }
    : undefined;

  return (
    <>
      {liveRegion}
      <aside
        aria-label={t(m.anotherMeArrived)}
        className="another-me-arrived-floating pointer-events-none absolute z-[47] flex flex-col items-end gap-1.5"
        data-compact={floatingLayout?.compact ? "true" : undefined}
        data-compact-entry={minimalEntry ? "true" : undefined}
        data-constrained={constrained ? "true" : undefined}
        data-desktop-no-drag=""
        data-notification-position="top-right"
        data-testid="another-me-arrived-banner"
        onFocusCapture={handleFocusCapture}
        ref={asideRef}
        style={floatingStyle}
      >
        {minimalEntry ? (
          <CompactArrivalEntry
            extraCount={items.length - 1}
            item={items[0]!}
            onDismiss={onDismiss}
            onOpen={onOpen}
            onScheduleFocusRestore={scheduleFocusRestore}
          />
        ) : (
          <>
            <div
              className={`another-me-arrived-list pointer-events-auto flex min-h-0 flex-col gap-2 ${
                isScrollable
                  ? "workspace-scrollbar -mx-2.5 -mt-1 w-[calc(100%+1.25rem)] overflow-y-auto overscroll-contain px-2.5 pt-1 pb-2.5"
                  : "w-full overflow-visible"
              }`}
              data-scrollable={isScrollable ? "true" : undefined}
              data-testid="another-me-arrived-list"
              ref={listRef}
            >
              {visibleItems.map((item) => (
                <FloatingArrivalCard
                  key={item.messageId}
                  item={item}
                  onDismiss={onDismiss}
                  onOpen={onOpen}
                  onScheduleFocusRestore={scheduleFocusRestore}
                />
              ))}
            </div>
            {hasOverflowToggle ? (
              <button
                aria-expanded={isExpanded}
                className="pointer-events-auto inline-flex h-7 shrink-0 items-center rounded-full border border-border/90 bg-popover px-3 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                data-desktop-no-drag=""
                data-testid="another-me-arrived-overflow-toggle"
                onClick={() => setExpanded((prev) => !prev)}
                onKeyDown={handleOverflowToggleKeyDown}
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
