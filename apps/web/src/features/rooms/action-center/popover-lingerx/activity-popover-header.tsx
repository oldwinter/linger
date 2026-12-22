import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
} from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";

import { activityPopoverMessages as pm } from "./activity-popover.messages";

export interface ActivityPopoverHeaderProps {
  readonly avatar: ReactNode;
  readonly index: number;
  readonly onClose: () => void;
  readonly onOpenInChat?: () => void;
  readonly onStep?: (delta: -1 | 1) => void;
  readonly openInChatLabel?: string;
  readonly subtitle?: string;
  readonly title: string;
  readonly titleId: string;
  readonly total: number;
}

/**
 * Orca-style floating panel top bar: source avatar + name on the left,
 * prev/next stepper, explicit "Open in chat" jump button, and close button on
 * the right. Marked data-desktop-no-drag so Electron titlebar drag never steals
 * header clicks.
 */
export function ActivityPopoverHeader({
  avatar,
  index,
  onClose,
  onOpenInChat,
  onStep,
  openInChatLabel,
  subtitle,
  title,
  titleId,
  total,
}: ActivityPopoverHeaderProps) {
  const { t } = useTranslation();
  const isMac =
    typeof navigator !== "undefined" &&
    /mac/i.test(navigator.platform || navigator.userAgent);
  const openShortcut = isMac ? "⌘⇧O" : "Ctrl+Shift+O";
  const resolvedOpenLabel = openInChatLabel ?? t(pm.openInChat);

  return (
    <header
      className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/75 bg-card/85 px-4"
      data-desktop-no-drag=""
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <span className="flex shrink-0 items-center justify-center">
          {avatar}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <h2
              className="truncate text-[13px] leading-5 font-semibold text-foreground"
              id={titleId}
            >
              {title}
            </h2>
            {subtitle ? (
              <>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-muted-foreground/45"
                >
                  ·
                </span>
                <span className="truncate text-xs text-muted-foreground">
                  {subtitle}
                </span>
              </>
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {total > 1 && index >= 0 && onStep ? (
          <div className="mr-1 hidden items-center gap-0.5 rounded-lg border border-border/70 bg-app-surface-soft/75 px-1 py-0.5 sm:inline-flex">
            <span className="px-1 text-[11px] tabular-nums text-muted-foreground">
              {index + 1}/{total}
            </span>
            <button
              aria-label={t(pm.previousItem)}
              className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-35"
              data-testid="activity-popover-prev"
              disabled={index <= 0}
              onClick={() => onStep(-1)}
              title={t(pm.previousItem)}
              type="button"
            >
              <Icon icon={ArrowUp01Icon} size={12} />
            </button>
            <button
              aria-label={t(pm.nextItem)}
              className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-35"
              data-testid="activity-popover-next"
              disabled={index >= total - 1}
              onClick={() => onStep(1)}
              title={t(pm.nextItem)}
              type="button"
            >
              <Icon icon={ArrowDown01Icon} size={12} />
            </button>
          </div>
        ) : null}

        {onOpenInChat ? (
          <button
            aria-label={resolvedOpenLabel}
            className="inline-flex h-7.5 max-w-44 items-center gap-1 rounded-lg border border-border bg-app-surface-soft/80 px-2.5 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="activity-popover-open-chat"
            onClick={onOpenInChat}
            title={t(pm.openInChatShortcut, { shortcut: openShortcut })}
            type="button"
          >
            <span className="truncate">{resolvedOpenLabel}</span>
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={ArrowUpRight01Icon}
              size={13}
            />
          </button>
        ) : null}

        <button
          aria-label={t(pm.closePanel)}
          className="inline-flex size-7.5 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="activity-popover-close"
          data-voice-close="true"
          onClick={onClose}
          title={t(pm.closePanel)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={15} />
        </button>
      </div>
    </header>
  );
}
