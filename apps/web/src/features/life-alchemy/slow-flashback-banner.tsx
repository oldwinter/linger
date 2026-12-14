import { Link } from "react-router";

import { useCoreModuleEnabled } from "@/features/core-modules";
import { useTranslation } from "@/i18n/use-translation";

import { lifeAlchemyMessages as m } from "./life-alchemy.messages";
import type { LifeSlowFlashback } from "./queries";
import { sourceKindMessage } from "./ticket-stub-card";

function distanceLabel(
  flashback: LifeSlowFlashback,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (flashback.distance_kind) {
    case "one_year":
      return t(m.distanceOneYear);
    case "six_months":
      return t(m.distanceSixMonths);
    case "three_months":
      return t(m.distanceThreeMonths);
    case "one_month":
      return t(m.distanceOneMonth);
    case "two_weeks":
      return t(m.distanceTwoWeeks);
    case "earlier":
    default:
      return Number.isFinite(flashback.days_ago) && flashback.days_ago > 0
        ? t(m.distanceEarlier, { days: flashback.days_ago })
        : t(m.distanceEarlierFallback);
  }
}

/** Single quiet cross-time slow flashback card (zero red dots, zero nagging). */
export function SlowFlashbackBanner({
  tenantId,
  flashback,
  isPending,
  onSaveToPocket,
  onSkip,
}: {
  tenantId: string;
  flashback: LifeSlowFlashback;
  isPending: boolean;
  onSaveToPocket: () => void;
  onSkip: () => void;
}) {
  const { t } = useTranslation();
  const personalKnowledgeEnabled = useCoreModuleEnabled("personal-knowledge");
  const isWeeklyReport = flashback.source_kind === "weekly_report";
  const isDailyReport = flashback.source_kind === "daily_report";
  const canOpenSource =
    personalKnowledgeEnabled &&
    Boolean(flashback.source_date) &&
    (isDailyReport || isWeeklyReport);
  const queryParam = isWeeklyReport ? "week" : "day";
  const sourceUrl = `/t/${encodeURIComponent(tenantId)}/library/wiki/graph?${queryParam}=${encodeURIComponent(flashback.source_date)}`;

  return (
    <section
      aria-label={t(m.flashbackRegionLabel)}
      className="life-alchemy-flashback"
      data-testid="life-alchemy-flashback"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
          <span className="life-alchemy-section-kicker">
            {t(m.flashbackHeading)}
          </span>
          <span aria-hidden="true" className="life-alchemy-meta-note">
            ·
          </span>
          <span className="life-alchemy-meta-note">
            {distanceLabel(flashback, t)}
          </span>
          <span aria-hidden="true" className="life-alchemy-meta-note">
            ·
          </span>
          <time
            className="life-alchemy-meta-note"
            dateTime={flashback.source_date}
          >
            {flashback.source_date}
          </time>
          <span className="life-alchemy-pill">
            {t(sourceKindMessage(flashback.source_kind))}
          </span>
        </div>
        {flashback.redacted ? (
          <span className="life-alchemy-pill">{t(m.redactedBadge)}</span>
        ) : null}
      </div>

      {flashback.title && flashback.title !== flashback.excerpt ? (
        <p className="life-alchemy-flashback-title mt-2.5">{flashback.title}</p>
      ) : null}
      <p className="life-alchemy-flashback-excerpt mt-1.5">
        {flashback.excerpt}
      </p>

      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        <button
          className="life-alchemy-btn life-alchemy-btn--primary"
          disabled={isPending}
          onClick={onSaveToPocket}
          type="button"
        >
          {isPending ? t(m.flashbackSaving) : t(m.flashbackSaveToPocket)}
        </button>
        <button
          className="life-alchemy-btn life-alchemy-btn--ghost"
          disabled={isPending}
          onClick={onSkip}
          type="button"
        >
          {t(m.flashbackSkip)}
        </button>
        {canOpenSource ? (
          <Link
            className="life-alchemy-btn life-alchemy-btn--ghost ml-auto"
            to={sourceUrl}
          >
            {t(m.flashbackOpenSource)}
          </Link>
        ) : null}
      </div>
    </section>
  );
}
