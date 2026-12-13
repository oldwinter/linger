import { useTranslation } from "@/i18n/use-translation";

import { lifeAlchemyMessages as m } from "./life-alchemy.messages";
import type {
  LifeUndercurrentActionKind,
  LifeUndercurrentSummary,
} from "./queries";

/**
 * Quiet 14-day undercurrent observation card. Never displays streak counters,
 * red dots, or daily check-in prompts. Remains in whisper-quiet collecting mode
 * until at least 14 distinct active days have settled.
 */
export function UndercurrentCard({
  summary,
  isPending,
  onAction,
  restoreExperimentId,
}: {
  summary: LifeUndercurrentSummary;
  isPending: boolean;
  onAction: (experimentId: string, action: LifeUndercurrentActionKind) => void;
  restoreExperimentId?: string;
}) {
  const { t } = useTranslation();
  const required = Math.max(14, summary.required_days);
  const ratio = Math.min(
    100,
    Math.round((summary.evidence_days / required) * 100),
  );

  if (summary.status === "muted") {
    const restoreId =
      summary.muted_experiment_id ??
      summary.experiment?.id ??
      restoreExperimentId;
    return (
      <section
        aria-label={t(m.undercurrentRegionLabel)}
        className="life-alchemy-undercurrent life-alchemy-undercurrent--quiet"
        data-testid="life-alchemy-undercurrent"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="life-alchemy-meta-note min-w-0 flex-1">
            {t(m.undercurrentMutedBody)}
          </p>
          {restoreId ? (
            <button
              className="life-alchemy-btn life-alchemy-btn--ghost shrink-0"
              disabled={isPending}
              onClick={() => onAction(restoreId, "unmute")}
              type="button"
            >
              {t(m.undercurrentUnmute)}
            </button>
          ) : null}
        </div>
      </section>
    );
  }

  if (summary.status === "dismissed") {
    return (
      <section
        aria-label={t(m.undercurrentRegionLabel)}
        className="life-alchemy-undercurrent life-alchemy-undercurrent--quiet"
        data-testid="life-alchemy-undercurrent"
      >
        <p className="life-alchemy-meta-note">
          {t(m.undercurrentDismissedBody)}
        </p>
      </section>
    );
  }

  if (summary.status === "collecting" || !summary.experiment) {
    return (
      <section
        aria-label={t(m.undercurrentRegionLabel)}
        className="life-alchemy-undercurrent life-alchemy-undercurrent--quiet"
        data-testid="life-alchemy-undercurrent"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="life-alchemy-section-kicker">
            {t(m.undercurrentHeading)}
          </span>
          <span className="life-alchemy-pill tabular-nums">
            {t(m.undercurrentCollectingBadge, {
              current: Math.min(summary.evidence_days, required),
              total: required,
            })}
          </span>
        </div>
        <div aria-hidden="true" className="life-alchemy-progress-track mt-2.5">
          <div
            className="life-alchemy-progress-fill"
            style={{ width: `${ratio}%` }}
          />
        </div>
        <p className="life-alchemy-meta-note mt-2">
          {t(m.undercurrentCollectingBody, { total: required })}
        </p>
      </section>
    );
  }

  const exp = summary.experiment;
  const isTrying = exp.status === "trying";
  const endsDate = exp.ends_at ? exp.ends_at.slice(0, 10) : "";
  const signal = exp.signal;
  const weekdayMsg = weekdayMessage(signal?.peak_label);
  const localizedWeekday = weekdayMsg ? t(weekdayMsg) : "";
  const isWeeklyPeak =
    exp.pattern_key === "weekly_rhythm_peak" && Boolean(localizedWeekday);
  const isNotesClosure = exp.pattern_key === "notes_to_closure_ratio";
  const expTitle = isWeeklyPeak
    ? t(m.undercurrentWeeklyTitle, { weekday: localizedWeekday })
    : isNotesClosure
      ? t(m.undercurrentNotesTitle)
      : exp.title;
  const expHypothesis = isWeeklyPeak
    ? t(m.undercurrentWeeklyHypothesis, {
        days: exp.evidence_days,
        weekday: localizedWeekday,
      })
    : isNotesClosure
      ? t(m.undercurrentNotesHypothesis)
      : exp.hypothesis;
  const notesMatch = isNotesClosure
    ? /^(\d+) Pocket Notes alongside (\d+) finished items\b/u.exec(
        exp.evidence_summary,
      )
    : null;
  const expEvidence =
    isWeeklyPeak && typeof signal?.ratio === "number"
      ? t(m.undercurrentWeeklyEvidence, {
          days: exp.evidence_days,
          percent: Math.round(signal.ratio * 100),
          weekday: localizedWeekday,
        })
      : notesMatch
        ? t(m.undercurrentNotesEvidence, {
            finished: Number(notesMatch[2]),
            notes: Number(notesMatch[1]),
          })
        : exp.evidence_summary ||
          t(m.undercurrentEvidenceLabel, { days: exp.evidence_days });

  return (
    <section
      aria-label={t(m.undercurrentRegionLabel)}
      className="life-alchemy-undercurrent"
      data-testid="life-alchemy-undercurrent"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="life-alchemy-section-kicker">
          {t(m.undercurrentHeading)}
        </span>
        <span className="life-alchemy-pill life-alchemy-pill--accent tabular-nums">
          {isTrying
            ? endsDate
              ? t(m.undercurrentTryingBadge, { date: endsDate })
              : t(m.undercurrentTryingNoDate)
            : t(m.undercurrentSurfacedBadge)}
        </span>
      </div>

      <h3 className="life-alchemy-ticket-title mt-2.5">{expTitle}</h3>
      <p className="life-alchemy-ticket-subtitle mt-1.5">{expHypothesis}</p>
      <p className="life-alchemy-meta-note mt-2 tabular-nums">{expEvidence}</p>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {!isTrying ? (
          <button
            className="life-alchemy-btn life-alchemy-btn--primary"
            disabled={isPending}
            onClick={() => onAction(exp.id, "try")}
            type="button"
          >
            {t(m.undercurrentTry)}
          </button>
        ) : null}
        <button
          className="life-alchemy-btn life-alchemy-btn--ghost"
          disabled={isPending}
          onClick={() => onAction(exp.id, "dismiss")}
          type="button"
        >
          {t(m.undercurrentDismiss)}
        </button>
        <button
          className="life-alchemy-btn life-alchemy-btn--ghost"
          disabled={isPending}
          onClick={() => onAction(exp.id, "mute")}
          type="button"
        >
          {t(m.undercurrentMute)}
        </button>
      </div>
    </section>
  );
}

function weekdayMessage(label: string | undefined) {
  switch (label) {
    case "Sunday":
      return m.weekdaySunday;
    case "Monday":
      return m.weekdayMonday;
    case "Tuesday":
      return m.weekdayTuesday;
    case "Wednesday":
      return m.weekdayWednesday;
    case "Thursday":
      return m.weekdayThursday;
    case "Friday":
      return m.weekdayFriday;
    case "Saturday":
      return m.weekdaySaturday;
    default:
      return null;
  }
}
