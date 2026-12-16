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

  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-4 py-2 text-xs text-foreground"
      data-testid="wrapped-gift-banner"
      role="region"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-foreground/10 text-foreground">
          <Icon icon={SparklesIcon} size={13} />
        </span>
        <div className="min-w-0">
          <span className="font-medium">
            {t(m.bannerTitle, { year: String(year) })}
          </span>
          <span className="ml-2 hidden text-muted-foreground sm:inline">
            {t(m.bannerSubtitle)}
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
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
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
