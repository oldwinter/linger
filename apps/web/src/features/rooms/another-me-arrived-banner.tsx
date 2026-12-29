import { Cancel01Icon } from "@hugeicons/core-free-icons";
import type { KeyboardEvent } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import type { AnotherMeArrival } from "./another-me-arrived";
import {
  DEFAULT_ARRIVAL_NOTIFICATION_POSITION,
  type ArrivalNotificationPosition,
} from "./arrival-notification-position";
import { ActorAvatar } from "./members/actor-avatar";
import { roomListMessages as m } from "./room-list.messages";

export interface AnotherMeArrivedBannerProps {
  /** Single arrival convenience prop for backwards compatibility. */
  readonly arrival?: AnotherMeArrival;
  /** Active arrivals ordered newest first. */
  readonly arrivals?: readonly AnotherMeArrival[];
  readonly onDismiss: (messageId?: string) => void;
  readonly onDismissAll?: () => void;
  readonly onOpen: (arrival: AnotherMeArrival) => void;
  readonly position?: ArrivalNotificationPosition;
}

/** Another Me's new words, sitting where the person prefers in the window. */
export function AnotherMeArrivedBanner({
  arrival,
  arrivals,
  onDismiss,
  onDismissAll,
  onOpen,
  position = DEFAULT_ARRIVAL_NOTIFICATION_POSITION,
}: AnotherMeArrivedBannerProps) {
  const t = useT();
  const items = arrivals ?? (arrival ? [arrival] : []);
  if (items.length === 0) return null;

  if (position === "bottom") {
    const latest = items[0]!;
    const dismissBottom = () => {
      if (onDismissAll) onDismissAll();
      else onDismiss(latest.messageId);
    };
    const handleBottomEscape = (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        dismissBottom();
      }
    };
    return (
      <aside
        aria-label={t(m.anotherMeArrived)}
        className="flex min-w-0 shrink-0 items-center gap-3 border-t border-app-border bg-app-surface px-3 py-2"
        data-notification-position="bottom"
        data-testid="another-me-arrived-banner"
      >
        <ActorAvatar
          actorId={latest.actorId}
          kind="agent"
          name={latest.name}
          size="sm"
        />
        <div className="min-w-0 flex-1" role="status" aria-live="polite">
          <p className="truncate text-sm font-medium text-foreground">
            {latest.name}
          </p>
          <p className="line-clamp-3 text-sm wrap-anywhere text-muted-foreground">
            {latest.text}
          </p>
        </div>
        <Button
          onClick={() => onOpen(latest)}
          onKeyDown={handleBottomEscape}
          size="compact"
          type="button"
        >
          {t(commonMessages.open)}
        </Button>
        <button
          aria-label={t(m.dismiss)}
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          data-voice-close
          onClick={dismissBottom}
          onKeyDown={handleBottomEscape}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </aside>
    );
  }

  return (
    <aside
      aria-label={t(m.anotherMeArrived)}
      className="another-me-arrived-floating pointer-events-none absolute z-[47] flex flex-col items-end gap-2"
      data-desktop-no-drag=""
      data-notification-position="top-right"
      data-testid="another-me-arrived-banner"
    >
      {items.map((item) => {
        const handleCardEscape = (event: KeyboardEvent<HTMLButtonElement>) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onDismiss(item.messageId);
          }
        };
        return (
          <div
            key={item.messageId}
            className="another-me-arrived-card pointer-events-auto flex w-full items-start gap-2.5 rounded-xl border border-border/90 bg-popover p-3 text-foreground shadow-lg"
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
            <div
              aria-atomic="true"
              aria-live="polite"
              className="min-w-0 flex-1"
              role="status"
            >
              <div className="flex items-center justify-between gap-2">
                <p className="min-w-0 flex-1 truncate text-sm font-medium leading-5 text-foreground">
                  {item.name}
                </p>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    onClick={() => onOpen(item)}
                    onKeyDown={handleCardEscape}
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
                    onClick={() => onDismiss(item.messageId)}
                    onKeyDown={handleCardEscape}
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
    </aside>
  );
}
