import { Cancel01Icon } from "@hugeicons/core-free-icons";
import type { KeyboardEvent, MouseEvent, RefObject } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { arrivalNotificationPositionMessages as posMessages } from "@/features/settings/arrival-notification-position.messages";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import type { AnotherMeArrival } from "./another-me-arrived";
import { ActorAvatar } from "./members/actor-avatar";
import { roomListMessages as m } from "./room-list.messages";

export function BottomArrivalContent({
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

  // On ultra-short viewports (<= 360px tall), render an operable single-row
  // bottom bar so the composer retains a complete single line, pending image
  // controls, and an unobstructed Jump-to-Latest button.
  if (compact) {
    const compactCountLabel =
      totalCount > 1
        ? t(posMessages.totalArrivals, { count: totalCount })
        : t(posMessages.totalArrivalsOne);
    return (
      <>
        <ActorAvatar
          actorId={item.actorId}
          kind="agent"
          name={item.name}
          size="xs"
        />
        <p className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {item.name}
          {` · ${compactCountLabel}`}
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
      </>
    );
  }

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

export function CompactArrivalEntry({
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

export function FloatingArrivalCard({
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
