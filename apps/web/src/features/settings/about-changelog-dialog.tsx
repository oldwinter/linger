import {
  ArrowDown01Icon,
  ArrowUpRight01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { StatusPill } from "@/components/ui/status-pill";
import type { DesktopChangelogFeed } from "@/features/auth/desktop-update";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  loadBundledChangelogFeed,
  type NormalizedChangelogRelease,
  normalizeChangelogFeed,
  resolveAboutChangelog,
} from "./about-changelog-model";
import { aboutSettingsMessages as m } from "./about-settings.messages";

export interface AboutChangelogDialogProps {
  readonly currentVersion?: string;
  readonly getChangelog?: () => Promise<DesktopChangelogFeed | null>;
  readonly loadFallbackFeed?: () => Promise<DesktopChangelogFeed | null>;
  readonly onClose: () => void;
  readonly onOpenReleases: () => void;
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(locale: string): Intl.DateTimeFormat {
  const existing = dateFormatters.get(locale);
  if (existing) return existing;
  const created = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  });
  dateFormatters.set(locale, created);
  return created;
}

function formatReleaseDate(
  isoDate: string,
  locale: string,
): string | undefined {
  if (!isoDate) return undefined;
  const parsed = Date.parse(
    /^\d{4}-\d{2}-\d{2}$/u.test(isoDate) ? `${isoDate}T00:00:00Z` : isoDate,
  );
  if (!Number.isFinite(parsed)) return isoDate;
  try {
    return getDateFormatter(locale).format(new Date(parsed));
  } catch {
    return isoDate;
  }
}

/**
 * Lazy-loaded release changelog dialog opened from Settings › About.
 * Displays the current version (or latest available fallback for unbundled
 * patch builds) alongside browsable release history on both Desktop and Web,
 * without ever invoking update checks.
 */
export function AboutChangelogDialog({
  currentVersion,
  getChangelog,
  loadFallbackFeed = loadBundledChangelogFeed,
  onClose,
  onOpenReleases,
}: AboutChangelogDialogProps) {
  const { language, t } = useTranslation();
  const isZh = language === "zh-CN";
  const locale = formatLocale(language);
  const [feed, setFeed] = useState<DesktopChangelogFeed | null>(null);
  const [loading, setLoading] = useState(true);
  const [toggledVersions, setToggledVersions] = useState<
    Readonly<Record<string, boolean>>
  >({});

  useEffect(() => {
    let active = true;
    setLoading(true);

    const resolveFeed = async (): Promise<DesktopChangelogFeed | null> => {
      if (typeof getChangelog === "function") {
        try {
          const fromBridge = normalizeChangelogFeed(await getChangelog());
          if (fromBridge) return fromBridge;
        } catch {
          // Fall back to the bundled single-source changelog below.
        }
      }
      try {
        return normalizeChangelogFeed(await loadFallbackFeed());
      } catch {
        return null;
      }
    };

    void resolveFeed().then((nextFeed) => {
      if (!active) return;
      setFeed(nextFeed);
      setLoading(false);
    });

    return () => {
      active = false;
    };
  }, [getChangelog, loadFallbackFeed]);

  const resolved = useMemo(
    () =>
      resolveAboutChangelog({
        feed,
        currentVersion,
        isZh,
      }),
    [currentVersion, feed, isZh],
  );

  const toggleRelease = (version: string, currentlyExpanded: boolean) => {
    setToggledVersions((prev) => ({
      ...prev,
      [version]: !currentlyExpanded,
    }));
  };

  const footer = (
    <div className="flex flex-wrap items-center justify-between gap-2 w-full">
      <Button
        data-testid="about-changelog-view-all"
        onClick={onOpenReleases}
        size="compact"
        tone="ghost"
      >
        <span>{t(m.changelogViewAllReleases)}</span>
        <Icon icon={ArrowUpRight01Icon} size={13} />
      </Button>
      <Button
        data-testid="about-changelog-close"
        data-voice-close=""
        onClick={onClose}
        size="compact"
        tone="secondary"
      >
        {t(m.changelogClose)}
      </Button>
    </div>
  );

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(m.changelogDialogDescription)}
      footer={footer}
      onClose={onClose}
      size="lg"
      title={t(m.changelogDialogTitle)}
    >
      <div
        className="flex flex-col gap-3 px-5 pt-2 pb-5"
        data-testid="about-changelog-dialog"
      >
        {loading ? (
          <p
            className="rounded-xl border border-border bg-muted/40 px-4 py-3 text-xs text-muted-foreground"
            data-testid="about-changelog-loading"
            role="status"
          >
            {t(m.changelogLoading)}
          </p>
        ) : resolved.releases.length === 0 ? (
          <p
            className="rounded-xl border border-border bg-muted/40 px-4 py-3 text-xs leading-relaxed text-muted-foreground"
            data-testid="about-changelog-empty"
          >
            {t(m.changelogEmpty)}
          </p>
        ) : (
          <>
            {resolved.currentVersion &&
            !resolved.matchedCurrentVersion &&
            resolved.fallbackVersion ? (
              <p
                className="rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground"
                data-testid="about-changelog-fallback-notice"
                role="status"
              >
                {t(m.changelogFallbackNotice, {
                  version: resolved.currentVersion,
                  latestVersion: resolved.fallbackVersion,
                })}
              </p>
            ) : null}

            <ol
              className="flex flex-col gap-2.5"
              data-testid="about-changelog-list"
            >
              {resolved.releases.map((release) => {
                const isCurrent =
                  resolved.matchedCurrentVersion === release.version;
                const isLatest = resolved.latestVersion === release.version;
                const defaultExpanded =
                  resolved.defaultExpandedVersion === release.version;
                const expanded =
                  toggledVersions[release.version] ?? defaultExpanded;

                return (
                  <ReleaseEntryCard
                    expanded={expanded}
                    isCurrent={isCurrent}
                    isLatest={isLatest}
                    key={release.version}
                    locale={locale}
                    onToggle={() => toggleRelease(release.version, expanded)}
                    release={release}
                  />
                );
              })}
            </ol>
          </>
        )}
      </div>
    </ModalDialog>
  );
}

function ReleaseEntryCard({
  expanded,
  isCurrent,
  isLatest,
  locale,
  onToggle,
  release,
}: {
  readonly expanded: boolean;
  readonly isCurrent: boolean;
  readonly isLatest: boolean;
  readonly locale: string;
  readonly onToggle: () => void;
  readonly release: NormalizedChangelogRelease;
}) {
  const { t } = useTranslation();
  const formattedDate = formatReleaseDate(release.publishedAt, locale);

  return (
    <li
      className={cn(
        "overflow-hidden rounded-xl border bg-background transition-colors",
        isCurrent ? "border-foreground/20" : "border-border",
      )}
      data-testid={`about-changelog-release-${release.version}`}
    >
      <button
        aria-expanded={expanded}
        className="flex w-full items-start justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={onToggle}
        type="button"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
              {t(m.versionBadge, { version: release.version })}
            </span>
            {isCurrent ? (
              <StatusPill tone="info">{t(m.changelogCurrentBadge)}</StatusPill>
            ) : null}
            {isLatest && !isCurrent ? (
              <StatusPill tone="neutral">
                {t(m.changelogLatestBadge)}
              </StatusPill>
            ) : null}
            {formattedDate ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {formattedDate}
              </span>
            ) : null}
          </div>
          {release.headline ? (
            <p className="mt-1.5 text-xs font-medium leading-relaxed text-foreground/90 [overflow-wrap:anywhere]">
              {release.headline}
            </p>
          ) : null}
        </div>
        <span
          aria-hidden="true"
          className={cn(
            "mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-transform duration-150",
            expanded && "rotate-180",
          )}
        >
          <Icon icon={ArrowDown01Icon} size={14} />
        </span>
      </button>

      {expanded ? (
        <div className="border-t border-border/60 bg-muted/20 px-4 py-3.5 text-xs leading-relaxed text-foreground/85">
          {release.summary ? (
            <p className="mb-3 text-muted-foreground [overflow-wrap:anywhere]">
              {release.summary}
            </p>
          ) : null}

          {release.highlights.length > 0 ? (
            <div className="mb-3 last:mb-0">
              <p className="mb-2 text-[11px] font-semibold text-muted-foreground">
                {t(m.changelogHighlightsHeading)}
              </p>
              <ul className="flex flex-col gap-2">
                {release.highlights.map((item, index) => (
                  <li
                    className="rounded-lg border border-border/60 bg-background px-3 py-2"
                    key={`${release.version}-h-${index}`}
                  >
                    {item.title ? (
                      <p className="font-medium text-foreground [overflow-wrap:anywhere]">
                        {item.title}
                      </p>
                    ) : null}
                    {item.summary ? (
                      <p className="mt-0.5 text-muted-foreground [overflow-wrap:anywhere]">
                        {item.summary}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {release.fixes.length > 0 ? (
            <div>
              <p className="mb-1.5 text-[11px] font-semibold text-muted-foreground">
                {t(m.changelogFixesHeading)}
              </p>
              <ul className="flex list-disc flex-col gap-1.5 pl-4 text-muted-foreground">
                {release.fixes.map((fix, index) => (
                  <li
                    className="[overflow-wrap:anywhere]"
                    key={`${release.version}-f-${index}`}
                  >
                    {fix}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
