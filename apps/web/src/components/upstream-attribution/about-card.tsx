import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import { useId } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type { DesktopAboutLinkTarget } from "@/features/auth/desktop-update";
import { aboutActionMessages } from "@/features/settings/about-settings.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { upstreamAttributionMessages as m } from "./attribution.messages";
import {
  UPSTREAM_LINGER_COPYRIGHT,
  UPSTREAM_LINGER_LICENSE_URL,
  UPSTREAM_LINGER_NOTICE_URL,
  UPSTREAM_LINGER_REPO_URL,
} from "./constants";
import { UpstreamLingerMark } from "./index";

const ATTRIBUTION_LINKS = [
  {
    target: "upstream" as const,
    url: UPSTREAM_LINGER_REPO_URL,
    title: m.linkUpstreamRepo,
    hint: m.linkUpstreamRepoHint,
    spacing: "pb-3",
  },
  {
    target: "license" as const,
    url: UPSTREAM_LINGER_LICENSE_URL,
    title: m.linkLicense,
    hint: m.linkLicenseHint,
    spacing: "py-3",
  },
  {
    target: "notice" as const,
    url: UPSTREAM_LINGER_NOTICE_URL,
    title: m.linkNotice,
    hint: m.linkNoticeHint,
    spacing: "pt-3",
  },
] as const;

/**
 * Dedicated Settings › About section presenting unmodified upstream Linger
 * logo, copyright notice, Modified Apache License 2.0 Section 1(b) notice,
 * and external links to upstream source, LICENSE, and NOTICE.
 */
export function UpstreamAttributionAboutCard({
  onOpenLink,
}: {
  readonly onOpenLink: (
    target: DesktopAboutLinkTarget,
    fallbackUrl: string,
  ) => Promise<void> | void;
}) {
  const t = useT();
  const headingId = useId();

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-2xl border border-border bg-background p-6"
      data-upstream-attribution="about-card"
    >
      <div className="flex flex-col gap-1">
        <h2 className="text-sm font-medium text-foreground" id={headingId}>
          {t(m.aboutSectionHeading)}
        </h2>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t(m.aboutSectionDescription)}
        </p>
      </div>

      <div className="mt-4 flex items-center gap-3.5 rounded-xl border border-border/70 bg-muted/25 p-4">
        <UpstreamLingerMark className="size-9 rounded-lg border border-border/60" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">
              {t(m.poweredByLinger)}
            </span>
            <StatusPill tone="neutral">{t(m.aboutLicenseBadge)}</StatusPill>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {UPSTREAM_LINGER_COPYRIGHT}
          </p>
        </div>
      </div>

      <ul className="mt-4 divide-y divide-border/60">
        {ATTRIBUTION_LINKS.map((item) => (
          <li
            className={cn(
              "flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between",
              item.spacing,
            )}
            key={item.target}
          >
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t(item.title)}
              </p>
              <p className="text-xs text-muted-foreground">{t(item.hint)}</p>
            </div>
            <Button
              aria-label={t(aboutActionMessages.openAttribution, {
                target: t(item.title),
              })}
              onClick={() => void onOpenLink(item.target, item.url)}
              size="compact"
              tone="secondary"
            >
              <span>{t(m.open)}</span>
              <Icon icon={ArrowUpRight01Icon} size={13} />
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
