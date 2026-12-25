import { useId, useState } from "react";

import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";

import { lifeAlchemyMessages as m } from "./life-alchemy.messages";
import {
  LIFE_ALCHEMY_STAMP_KINDS,
  isSensitiveLifeAlchemyError,
  type LifeTicket,
  type LifeTicketSourceKind,
  type LifeTicketStampKind,
} from "./queries";
import { StampEmblem } from "./stamp-emblem";
import {
  renderTicketStubPngBlob,
  triggerBlobDownload,
} from "./ticket-share-exporter";

const MAX_REFLECTION_LENGTH = 280;

export function sourceKindMessage(kind: LifeTicketSourceKind) {
  switch (kind) {
    case "daily_report":
      return m.sourceDailyReport;
    case "weekly_report":
      return m.sourceWeeklyReport;
    case "pocket_note":
      return m.sourcePocketNote;
    case "meeting":
      return m.sourceMeeting;
    case "work_item":
      return m.sourceWorkItem;
    case "tracking_item":
      return m.sourceTrackingItem;
    default:
      return m.sourcePocketNote;
  }
}

function stampKindMessage(kind: LifeTicketStampKind) {
  switch (kind) {
    case "paper":
      return m.stampPaper;
    case "compass":
      return m.stampCompass;
    case "lantern":
      return m.stampLantern;
    case "sprout":
      return m.stampSprout;
    case "archive":
      return m.stampArchive;
    case "spark":
      return m.stampSpark;
    default:
      return m.stampPaper;
  }
}

function localizeTicketTitle(
  ticket: LifeTicket,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const month = ticket.month_key;
  if (ticket.title === `Sample receipt · ${month}`) {
    return t(m.titleSampleReceipt, { month });
  }
  if (ticket.title === `Month receipt · ${month}`) {
    return t(m.titleMonthReceipt, { month });
  }
  if (ticket.title === `Blank stub · ${month}`) {
    return t(m.titleBlankStub, { month });
  }
  if (ticket.title === `Steady closure · ${month}`) {
    return t(m.titleSteadyClosure, { month });
  }
  if (ticket.title === `Shared rooms · ${month}`) {
    return t(m.titleSharedRooms, { month });
  }
  if (ticket.title === `Margin notes · ${month}`) {
    return t(m.titleMarginNotes, { month });
  }
  return ticket.title;
}

function localizeTicketSubtitle(
  ticket: LifeTicket,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (ticket.is_sample) {
    return t(m.subtitleSample);
  }
  const s = ticket.stats_json ?? {
    active_days: 0,
    daily_reports: 0,
    meetings: 0,
    pocket_notes: 0,
    tasks_resolved: 0,
    tracking_done: 0,
    weekly_reports: 0,
  };
  const subtitle = typeof ticket.subtitle === "string" ? ticket.subtitle : "";
  const finished = (s.tasks_resolved ?? 0) + (s.tracking_done ?? 0);
  const total =
    (s.pocket_notes ?? 0) +
    (s.meetings ?? 0) +
    finished +
    (s.daily_reports ?? 0) +
    (s.weekly_reports ?? 0);
  if (subtitle.startsWith("Quiet month on record.")) {
    return t(m.subtitleBlank);
  }
  if (/^\d+ finished items across \d+ recorded days\.$/u.test(subtitle)) {
    return t(m.subtitleSteadyClosure, { days: s.active_days ?? 0, finished });
  }
  if (/^\d+ meetings paired with \d+ Pocket Notes\.$/u.test(subtitle)) {
    return t(m.subtitleSharedRooms, {
      meetings: s.meetings ?? 0,
      notes: s.pocket_notes ?? 0,
    });
  }
  if (/^\d+ Pocket Notes gathered over \d+ days\.$/u.test(subtitle)) {
    return t(m.subtitleMarginNotes, {
      days: s.active_days ?? 0,
      notes: s.pocket_notes ?? 0,
    });
  }
  if (/^\d+ fragments distilled from \d+ recorded days\.$/u.test(subtitle)) {
    return t(m.subtitleDefault, { days: s.active_days ?? 0, total });
  }
  return subtitle;
}

function localizeSampleHighlightText(
  isSample: boolean,
  id: string,
  text: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (!isSample) return text;
  if (id === "hl_sample_01") return t(m.sampleHighlight1);
  if (id === "hl_sample_02") return t(m.sampleHighlight2);
  if (id === "hl_sample_03") return t(m.sampleHighlight3);
  return text;
}

function localizeSampleFlippedNote(
  ticket: LifeTicket,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const note =
    typeof ticket.flipped_note === "string" ? ticket.flipped_note : "";
  if (ticket.is_sample && note.startsWith("Example back-of-stub reflection.")) {
    return t(m.sampleFlippedNote);
  }
  return note;
}

export function TicketStubCard({
  ticket,
  onSaveAnnotation,
  isSaving,
  onStatusNotice,
}: {
  ticket: LifeTicket;
  onSaveAnnotation: (input: {
    ticketId: string;
    flippedNote?: string;
    stampKind: LifeTicketStampKind;
  }) => Promise<void>;
  isSaving: boolean;
  onStatusNotice: (text: string, isError?: boolean) => void;
}) {
  const { t } = useTranslation();
  const noteInputId = useId();
  const [flipped, setFlipped] = useState(false);
  const [draftNoteOverride, setDraftNoteOverride] = useState<string | null>(
    null,
  );
  const [draftStampOverride, setDraftStampOverride] =
    useState<LifeTicketStampKind | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [exporting, setExporting] = useState(false);

  const stats = ticket.stats_json ?? {
    active_days: 0,
    daily_reports: 0,
    meetings: 0,
    pocket_notes: 0,
    tasks_resolved: 0,
    tracking_done: 0,
    weekly_reports: 0,
  };
  const highlights = Array.isArray(ticket.highlights) ? ticket.highlights : [];
  const baseFlippedNote =
    typeof ticket.flipped_note === "string" ? ticket.flipped_note : "";
  const draftNote = draftNoteOverride ?? baseFlippedNote;
  const draftStamp = draftStampOverride ?? ticket.stamp_kind;
  const isDirty =
    !ticket.is_sample &&
    (draftNote !== baseFlippedNote || draftStamp !== ticket.stamp_kind);

  const monthCode = (ticket.month_key ?? "").replace("-", ".");
  const finishedTotal =
    (stats.tasks_resolved ?? 0) + (stats.tracking_done ?? 0);
  const recapsTotal = (stats.daily_reports ?? 0) + (stats.weekly_reports ?? 0);
  const generatedDay = (ticket.generated_at ?? "").slice(0, 10);
  const displayTitle = localizeTicketTitle(ticket, t);
  const displaySubtitle = localizeTicketSubtitle(ticket, t);
  const displayFlippedNote = localizeSampleFlippedNote(ticket, t);
  const displayHighlights = highlights.map((item) => ({
    ...item,
    text: localizeSampleHighlightText(ticket.is_sample, item.id, item.text, t),
  }));

  function handleToggleFlip() {
    setSaveError(null);
    setSaveSuccess(false);
    setFlipped((prev) => !prev);
  }

  async function handleSaveBack() {
    if (ticket.is_sample || isSaving) return;
    setSaveError(null);
    setSaveSuccess(false);
    try {
      await onSaveAnnotation({
        ...(draftNoteOverride !== null
          ? { flippedNote: draftNoteOverride }
          : {}),
        stampKind: draftStamp,
        ticketId: ticket.id,
      });
      setDraftNoteOverride(null);
      setDraftStampOverride(null);
      setSaveSuccess(true);
    } catch (error) {
      setSaveError(
        isSensitiveLifeAlchemyError(error)
          ? t(m.sensitiveNoteBlocked)
          : t(m.updateFailed),
      );
    }
  }

  async function handleExportPng() {
    if (exporting) return;
    setExporting(true);
    try {
      const isDark =
        typeof document !== "undefined" &&
        document.documentElement.getAttribute("data-theme") === "dark";
      const blob = await renderTicketStubPngBlob(
        {
          ...ticket,
          flipped_note: displayFlippedNote,
          highlights: displayHighlights,
          subtitle: displaySubtitle,
          title: displayTitle,
        },
        {
          activeDays: t(m.statActiveDays),
          emptyHighlights: t(m.emptyHighlights),
          finished: t(m.statFinished),
          footer: ticket.redacted
            ? t(m.pngFooterRedacted)
            : t(m.pngFooterScrubbed),
          meetings: t(m.statMeetings),
          pocketNotes: t(m.statPocketNotes),
          redactedBadge: t(m.redactedBadge),
          reflectionLabel: t(m.reflectionLabel),
          sampleWatermark: t(m.pngSampleWatermark),
          selectedLines: t(m.highlightsLabel),
          sourceLabel: (kind) => t(sourceKindMessage(kind)),
          unmaskedBadge: t(m.unmaskedBadge),
        },
        isDark,
      );
      const suffix = ticket.is_sample
        ? "sample"
        : ticket.redacted
          ? "redacted"
          : "scrubbed";
      triggerBlobDownload(
        blob,
        `lingerx-ticket-${ticket.month_key}-${suffix}.png`,
      );
      onStatusNotice(t(m.exportSuccess, { month: ticket.month_key }));
    } catch {
      onStatusNotice(t(m.exportFailed), true);
    } finally {
      setExporting(false);
    }
  }

  return (
    <article
      className={`life-alchemy-ticket ${flipped ? "is-flipped" : ""}`}
      data-sample={ticket.is_sample ? "true" : "false"}
      data-testid={`life-ticket-${ticket.month_key}`}
    >
      <div className="life-alchemy-ticket-edge life-alchemy-ticket-edge--top" />

      {!flipped ? (
        <div className="life-alchemy-ticket-face">
          <header className="life-alchemy-ticket-head">
            <div className="min-w-0 flex-1">
              <div className="life-alchemy-serial tabular-nums">
                <span>{ticket.serial_no}</span>
                <span aria-hidden="true">·</span>
                <time dateTime={ticket.month_key}>{ticket.month_key}</time>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {ticket.is_sample ? (
                  <span className="life-alchemy-pill life-alchemy-pill--accent">
                    {t(m.sampleBadge)}
                  </span>
                ) : null}
                <span className="life-alchemy-pill">
                  {ticket.redacted ? t(m.redactedBadge) : t(m.unmaskedBadge)}
                </span>
                {ticket.redacted && ticket.redaction_count > 0 ? (
                  <span className="life-alchemy-meta-note tabular-nums">
                    {t(m.redactedCountLabel, { count: ticket.redaction_count })}
                  </span>
                ) : null}
              </div>
              <h3 className="life-alchemy-ticket-title mt-3">{displayTitle}</h3>
              {displaySubtitle ? (
                <p className="life-alchemy-ticket-subtitle mt-1">
                  {displaySubtitle}
                </p>
              ) : null}
            </div>
            <div className="shrink-0 pl-2 pt-1">
              <StampEmblem
                kind={ticket.stamp_kind}
                monthCode={monthCode}
                size={56}
              />
            </div>
          </header>

          <div
            aria-hidden="true"
            className="life-alchemy-tear-line"
            role="presentation"
          />

          <dl className="life-alchemy-stats-grid tabular-nums">
            <div>
              <dt>{t(m.statActiveDays)}</dt>
              <dd>{stats.active_days ?? 0}</dd>
            </div>
            <div>
              <dt>{t(m.statPocketNotes)}</dt>
              <dd>{stats.pocket_notes ?? 0}</dd>
            </div>
            <div>
              <dt>{t(m.statMeetings)}</dt>
              <dd>{stats.meetings ?? 0}</dd>
            </div>
            <div>
              <dt>{t(m.statFinished)}</dt>
              <dd>{finishedTotal}</dd>
            </div>
          </dl>

          <div className="life-alchemy-highlights">
            <div className="flex items-center justify-between gap-2">
              <span className="life-alchemy-section-kicker">
                {t(m.highlightsLabel)}
              </span>
              {recapsTotal > 0 ? (
                <span className="life-alchemy-meta-note tabular-nums">
                  {t(m.statRecaps)} {recapsTotal}
                </span>
              ) : null}
            </div>
            {highlights.length === 0 ? (
              <p className="life-alchemy-empty-lines mt-2">
                {t(m.emptyHighlights)}
              </p>
            ) : (
              <ul className="mt-2.5 space-y-2.5">
                {displayHighlights.slice(0, 6).map((item, index) => (
                  <li
                    className="life-alchemy-highlight-row"
                    key={
                      item.id ||
                      `${item.source_kind}-${item.source_date}-${String(index)}`
                    }
                  >
                    <div className="life-alchemy-highlight-meta tabular-nums">
                      <time dateTime={item.source_date}>
                        {item.source_date}
                      </time>
                      <span aria-hidden="true">·</span>
                      <span>{t(sourceKindMessage(item.source_kind))}</span>
                    </div>
                    <p className="life-alchemy-highlight-text">{item.text}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {displayFlippedNote ? (
            <blockquote className="life-alchemy-note-preview">
              <span className="life-alchemy-section-kicker">
                {t(m.reflectionLabel)}
              </span>
              <p className="mt-1">{displayFlippedNote}</p>
            </blockquote>
          ) : null}
        </div>
      ) : (
        <div className="life-alchemy-ticket-face life-alchemy-ticket-face--back">
          <header className="flex items-center justify-between gap-3">
            <div>
              <p className="life-alchemy-section-kicker">{t(m.backHeading)}</p>
              <h3 className="life-alchemy-ticket-title mt-0.5 tabular-nums">
                {ticket.month_key}
              </h3>
            </div>
            <StampEmblem kind={draftStamp} monthCode={monthCode} size={48} />
          </header>

          <div
            aria-hidden="true"
            className="life-alchemy-tear-line"
            role="presentation"
          />

          <div>
            <p className="life-alchemy-section-kicker">
              {t(m.stampPickerLabel)}
            </p>
            <div className="life-alchemy-stamp-grid mt-2">
              {LIFE_ALCHEMY_STAMP_KINDS.map((kind) => {
                const selected = draftStamp === kind;
                return (
                  <button
                    aria-pressed={selected}
                    className={`life-alchemy-stamp-option ${selected ? "is-selected" : ""}`}
                    disabled={ticket.is_sample}
                    key={kind}
                    onClick={() => {
                      setDraftStampOverride(
                        kind === ticket.stamp_kind ? null : kind,
                      );
                      setSaveSuccess(false);
                      setSaveError(null);
                    }}
                    type="button"
                  >
                    <StampEmblem kind={kind} size={26} />
                    <span>{t(stampKindMessage(kind))}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mt-4">
            <div className="flex items-baseline justify-between gap-2">
              <label
                className="life-alchemy-section-kicker"
                htmlFor={noteInputId}
              >
                {t(m.reflectionLabel)}
              </label>
              <span className="life-alchemy-meta-note tabular-nums">
                {t(m.reflectionCharCount, {
                  count: draftNote.length,
                  max: MAX_REFLECTION_LENGTH,
                })}
              </span>
            </div>
            <textarea
              className="life-alchemy-note-input placeholder:text-app-placeholder mt-1.5"
              disabled={ticket.is_sample || isSaving}
              id={noteInputId}
              maxLength={MAX_REFLECTION_LENGTH}
              onChange={(event) => {
                const nextValue = event.target.value;
                setDraftNoteOverride(
                  nextValue === ticket.flipped_note ? null : nextValue,
                );
                setSaveSuccess(false);
                setSaveError(null);
              }}
              placeholder={t(m.reflectionPlaceholder)}
              rows={3}
              value={draftNote}
            />
            {ticket.is_sample ? (
              <p className="life-alchemy-meta-note mt-2">
                {t(m.reflectionSampleHint)}
              </p>
            ) : null}
            {saveError ? (
              <p className="life-alchemy-inline-error mt-2" role="alert">
                {saveError}
              </p>
            ) : null}
            {saveSuccess ? (
              <p className="life-alchemy-inline-status mt-2" role="status">
                {t(m.stubSaved)}
              </p>
            ) : null}
          </div>

          {!ticket.is_sample ? (
            <div className="mt-4 flex justify-end">
              <button
                className="life-alchemy-btn life-alchemy-btn--primary"
                disabled={isSaving}
                onClick={() => void handleSaveBack()}
                type="button"
              >
                {isSaving ? t(m.savingStub) : t(m.saveStub)}
              </button>
            </div>
          ) : null}
        </div>
      )}

      <footer className="life-alchemy-ticket-footer">
        <span className="life-alchemy-meta-note tabular-nums">
          {t(m.generatedAtLabel, { date: generatedDay })}
        </span>
        <div className="flex items-center gap-2">
          <button
            aria-label={t(a11y.saveTicketPngTarget, {
              month: ticket.month_key,
            })}
            className="life-alchemy-btn life-alchemy-btn--ghost"
            disabled={exporting}
            onClick={() => void handleExportPng()}
            type="button"
          >
            {exporting ? t(m.savingPng) : t(m.savePng)}
          </button>
          <button
            aria-label={t(
              flipped
                ? a11y.flipTicketToFrontTarget
                : a11y.flipTicketToBackTarget,
              { month: ticket.month_key },
            )}
            aria-pressed={flipped}
            className="life-alchemy-btn life-alchemy-btn--ghost"
            onClick={handleToggleFlip}
            title={!flipped && isDirty ? t(m.unsavedDraftIndicator) : undefined}
            type="button"
          >
            <span>{flipped ? t(m.flipToFront) : t(m.flipToBack)}</span>
            {!flipped && isDirty ? (
              <>
                <span
                  aria-hidden="true"
                  className="life-alchemy-unsaved-dot"
                  data-testid="ticket-unsaved-dot"
                />
                <span className="sr-only">
                  {` (${t(m.unsavedDraftIndicator)})`}
                </span>
              </>
            ) : null}
          </button>
        </div>
      </footer>

      <div className="life-alchemy-ticket-edge life-alchemy-ticket-edge--bottom" />
    </article>
  );
}
