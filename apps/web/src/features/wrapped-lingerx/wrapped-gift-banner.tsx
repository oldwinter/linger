import { Cancel01Icon, SparklesIcon } from "@hugeicons/core-free-icons";
import { useSyncExternalStore } from "react";
import { useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import {
  dismissWrappedBanner,
  isWrappedBannerDismissed,
  isWrappedBannerSeason,
  subscribeWrappedBannerChange,
  targetWrappedBannerYear,
} from "./wrapped-storage";
import { wrappedLingerxMessages as m } from "./wrapped.messages";

/**
 * Lightweight, non-intrusive dismissible year-end gift banner.
 * Appears strictly during the seasonal window (Dec 1 – Jan 15 local time)
 * and persists dismissal cleanly in browser storage. Permanent entry points
 * (Avatar menu, Cmd+K, Settings › About) stay available year-round.
 */
export function WrappedGiftBanner({
  tenantId,
  now,
}: {
  readonly tenantId: string;
  readonly now?: Date;
}) {
  const t = useT();
  const navigate = useNavigate();
  const year = targetWrappedBannerYear(now);
  const eligible = isWrappedBannerSeason(now);

  const dismissed = useSyncExternalStore(
    subscribeWrappedBannerChange,
    () => isWrappedBannerDismissed(year),
    () => true,
  );

  if (!tenantId || !eligible || dismissed) {
    return null;
  }

  const title = t(m.bannerTitle, { year: String(year) });
  const subtitle = t(m.bannerSubtitle);

  return (
    <div
      aria-label={title}
      className="flex shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-app-surface-soft/75 px-3 py-2 text-xs text-foreground sm:px-4"
      data-desktop-no-drag=""
      data-testid="wrapped-gift-banner"
      role="region"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <span
          aria-hidden="true"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border/70 bg-app-surface text-foreground"
        >
          <Icon icon={SparklesIcon} size={13} />
        </span>
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <span
            className="min-w-0 truncate font-medium leading-5 sm:shrink-0"
            title={title}
          >
            {title}
          </span>
          <span
            className="hidden min-w-0 truncate text-muted-foreground sm:inline"
            title={subtitle}
          >
            {subtitle}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          data-testid="wrapped-gift-banner-open"
          onClick={() => {
            void navigate(`/t/${encodeURIComponent(tenantId)}/wrapped`);
          }}
          size="compact"
          tone="secondary"
        >
          <span>{t(m.bannerOpenCta)}</span>
        </Button>
        <button
          aria-label={t(m.bannerDismiss)}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="wrapped-gift-banner-dismiss"
          data-voice-close
          onClick={() => dismissWrappedBanner(year)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>
    </div>
  );
}
